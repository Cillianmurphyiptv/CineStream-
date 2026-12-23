const matchGuard = require('../matching');
// Preserve full-list guard decisions. Its duplicate-variant rejections can hide
// search entries whose actual links or unknown metadata have not been checked.
function guardWithExactRetries(req,rows){
  const result=matchGuard.pickWithReasons(req,rows),picked=[],used=new Set();
  const duplicateCounts=new Map();
  for(const x of result.rejected||[])if(x.reason==='duplicate variant')duplicateCounts.set(x.title,(duplicateCounts.get(x.title)||0)+1);
  for(const selected of result.picked){
    picked.push(selected);used.add(selected);
    for(const row of rows){
      if(used.has(row)||result.picked.includes(row))continue;
      const title=row.title||row.name||'', count=duplicateCounts.get(title)||0;
      if(!count)continue;
      const pair=matchGuard.pickWithReasons(req,[selected,row]);
      if(pair.picked.includes(selected)&&!pair.picked.includes(row)&&pair.rejected.some(x=>x.title===title&&x.reason==='duplicate variant')){
        used.add(row);picked.push(row);duplicateCounts.set(title,count-1);
      }
    }
  }
  return {...result,picked};
}

'use strict';
// ===========================================================================
//  providers/netmirror.js  -  the NetMirror provider for this hub.
//
//  NetMirror (net89.cc) hands out Netflix style streams, but the site sits
//  behind a Cloudflare check that blocks data centre IPs, so a provider that
//  runs on Render cannot talk to it directly.  Three different hosts are used
//  so that the provider keeps working from a blocked network:
//
//    * tv.imgcdn.kim  - the catalogue API.  search / post / episodes / player.
//                       This host is never challenged, so the title lookup and
//                       the episode list work from anywhere.
//    * net11.cc       - the same catalogue without the /mobile prefix plus the
//                       subtitle list.  Also never challenged.
//    * net89.cc       - the playback API.  It issues the signed stream links
//                       and only hands them to a session that passed the
//                       "ads click" check.  A session token can be supplied
//                       with NETMIRROR_TOKEN or through the Supabase
//                       app_config table (config_name = netmirror_token), so
//                       the token can be renewed without a redeploy.
//
//  When the playback host is unreachable directly the provider asks the
//  reader relay (r.jina.ai) to fetch the playlist for it.  The relay is not
//  challenged by the site and it forwards the session cookie, so the signed
//  links are the same ones the site hands to the app.
//
//  The returned stream is the signed master playlist on net89.cc.  The app
//  downloads it with the session cookie in the request headers, which is why
//  the headers are part of every stream.
//
//  If nothing signed can be produced the provider falls back to the
//  catalogue player (tv.imgcdn.kim), which serves the free preview clip plus
//  the full subtitle list.
// ===========================================================================

const fs = require('node:fs');
const path = require('node:path');

const APP_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 5 Build/TQ3A.230901.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/144.0.7559.132 Safari/537.36 /OS.Gatu v3.0';
const NEWTV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0';
const NEWTV = 'https://tv.imgcdn.kim';        // catalogue + free player
const MOBILE = 'https://net89.cc';             // playback API (Cloudflare protected)
const MIRROR = 'https://net11.cc';             // secondary API, never challenged
const RELAY = 'https://r.jina.ai/';            // reader relay for the protected host
const PLAY_REFERER = 'https://net89.cc/';
const EXT_NAME = 'ojplmecpdpgccookcobabopnaifgidhf';
const TOKEN_TTL_MS = 11 * 60 * 60 * 1000;     // a token older than this is stale
const TIMEOUT_MS = 12000;
const RELAY_TIMEOUT_MS = 20000;
const SESSION_FILE = process.env.NETMIRROR_SESSION_FILE
    || (process.env.RENDER_DISK_PATH ? path.join(process.env.RENDER_DISK_PATH, 'netmirror-session.json') : path.join(__dirname, '.netmirror-session.json'));

let tokenCache = { token: '', ts: 0 };
let supabaseCache = { token: '', ts: 0 };
let unlocking = null;
let refreshState = { last: 0, pending: null };
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000;   // do not ask the token service twice in a row
const REFRESH_AFTER_MS = 9 * 60 * 60 * 1000; // renew 3 hours before NetMirror's 12-hour session expiry

// ---------- small helpers ----------
function parseJson(text) {
    if (!text) return null;
    try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
function setCookieList(res) {
    const headers = res.headers;
    if (headers && typeof headers.getSetCookie === 'function') return headers.getSetCookie();
    const raw = headers && typeof headers.get === 'function' ? headers.get('set-cookie') : '';
    if (!raw) return [];
    return raw.split(/,(?=[^;,\s]+=[^;,\s]*;?)/g).map(s => s.trim()).filter(Boolean);
}
function mergeCookies(...parts) {
    const jar = new Map();
    for (const part of parts) {
        if (!part) continue;
        for (const segment of String(part).split(';')) {
            const trimmed = segment.trim();
            if (!trimmed) continue;
            const eq = trimmed.indexOf('=');
            if (eq <= 0) continue;
            jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
        }
    }
    return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}
function usableToken(value) {
    if (typeof value !== 'string' || !value.trim()) return '';
    let token = value.trim();
    try { token = decodeURIComponent(token); } catch { /* keep raw */ }
    if (!token || token.includes('::99')) return '';
    const stamp = token.split('::')[2];
    if (stamp && /^\d{10}$/.test(stamp) && Date.now() / 1000 - Number(stamp) >= 43200) return '';
    return token;
}
function decodeBase64(value) {
    const normalized = String(value || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized) return '';
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    try { return Buffer.from(padded, 'base64').toString('utf-8'); } catch { return ''; }
}
function originOf(value) {
    try {
        const url = new URL(String(value));
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
        return url.origin;
    } catch { return ''; }
}
async function httpGet(url, headers = {}, timeoutMs = TIMEOUT_MS) {
    try {
        const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
        const text = await res.text();
        return { status: res.status, headers: res.headers, text };
    } catch (error) {
        return { status: 0, headers: null, text: '', error: error && error.message };
    }
}
async function httpPost(url, body, headers = {}, timeoutMs = TIMEOUT_MS) {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: typeof body === 'string' ? body : JSON.stringify(body || {}),
            signal: AbortSignal.timeout(timeoutMs)
        });
        const text = await res.text();
        return { status: res.status, headers: res.headers, text };
    } catch (error) {
        return { status: 0, headers: null, text: '', error: error && error.message };
    }
}
function normTitle(value) {
    return String(value || '')
        .replace(/\s*[\[(](?:19|20)\d{2}[\])]\s*$/, '')
        .normalize('NFKD').replace(/\p{M}/gu, '')
        .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function oneLine(text, max = 180) {
    return String(text || '').replace(/\s+/g, ' ').slice(0, max);
}
function isChallenge(text) {
    return /just a moment|challenge-platform|cf-challenge|attention required|cf_clearance/i.test(String(text || ''));
}
function absoluteUrl(base, file) {
    const raw = String(file || '');
    if (raw.startsWith('//')) return 'https:' + raw;
    if (/^https?:\/\//i.test(raw)) return raw;
    return base + (raw.startsWith('/') ? '' : '/') + raw;
}
function qualityOf(source) {
    const label = String(source?.label || '').toLowerCase();
    const file = String(source?.file || '');
    const query = (file.match(/[?&]q=(\d{3,4})p/i) || [])[1];
    if (query) return { quality: query + 'p', height: Number(query) };
    if (label.includes('full hd') || label.includes('1080')) return { quality: '1080p', height: 1080 };
    if (label.includes('mid hd') || label.includes('720')) return { quality: '720p', height: 720 };
    if (label.includes('low hd') || label.includes('480')) return { quality: '480p', height: 480 };
    if (label.includes('360')) return { quality: '360p', height: 360 };
    return { quality: 'Auto', height: 0 };
}

// ---------- catalogue host (tv.imgcdn.kim, never challenged) ----------
function newtvHeaders(extra = {}) {
    return {
        'User-Agent': NEWTV_UA,
        'X-Requested-With': 'NetmirrorNewTV v1.0',
        'Ott': 'nf',
        Accept: 'application/json, text/plain, */*',
        ...extra
    };
}
async function newtvGet(pathname) {
    const url = `${NEWTV}/newtv${pathname}`;
    let directFailure = '';
    try {
        const res = await httpGet(url, newtvHeaders());
        if (res.status >= 200 && res.status < 300) {
            const data = parseJson(res.text);
            if (data) return data;
            directFailure = 'direct response was not JSON';
        } else {
            directFailure = `direct HTTP ${res.status}`;
        }
    } catch (error) {
        directFailure = String(error?.message || error);
    }
    // Render is receiving HTTP 403 from the catalogue origin. Retry the same
    // exact API through Jina, then parse its JSON body; do not switch to the
    // unrelated net89 mobile search route (that route returns no catalogue).
    try {
        // Jina's GET reader drops the catalogue's required `Ott: nf` header.
        // Its POST API supports customHeader, so forward the real NewTV headers
        // and get the raw JSON response instead of the "Missing OTT Value" page.
        const relayed = await httpPost(RELAY, {
            url,
            customHeader: newtvHeaders()
        }, {
            'x-respond-with': 'text',
            'x-no-cache': 'true'
        }, RELAY_TIMEOUT_MS);
        if (relayed.status >= 200 && relayed.status < 300) {
            const data = parseJson(stripRelayPreamble(relayed.text));
            if (data) {
                console.log(`[Netmirror] catalogue ${pathname.split('?')[0]} served via relay (${directFailure})`);
                return data;
            }
        }
        throw new Error(`relay HTTP ${relayed.status} or no JSON`);
    } catch (error) {
        throw new Error(`[Netmirror] catalogue failed for ${pathname.split('?')[0]}: ${directFailure}; relay ${String(error?.message || error)}`);
    }
}

// ---------- playback host (net89.cc, needs a session) ----------
function mobileHeaders(cookie) {
    const headers = {
        'User-Agent': APP_UA,
        'X-Requested-With': 'com.netmirror.app',
        Accept: 'application/json, text/plain, */*'
    };
    if (cookie) headers.Cookie = cookie;
    return headers;
}
function relayHeaders(token) {
    return {
        'User-Agent': APP_UA,
        'x-set-cookie': sessionCookie(token),
        'x-respond-with': 'text',
        'x-no-cache': 'true'
    };
}
function sessionCookie(token) {
    return `t_hash_t=${token}; hd=on; ott=nf`;
}
function normalizePlaylist(data) {
    const first = Array.isArray(data) ? data[0] : data;
    return {
        sources: Array.isArray(first?.sources) ? first.sources : [],
        tracks: Array.isArray(first?.tracks) ? first.tracks : []
    };
}
function stripRelayPreamble(text) {
    const raw = String(text || '');
    const start = raw.search(/[[{]/);
    if (start < 0) return '';
    const end = Math.max(raw.lastIndexOf(']'), raw.lastIndexOf('}'));
    return end > start ? raw.slice(start, end + 1) : raw.slice(start);
}

// ---------- the session token ----------
function loadStoredToken() {
    try {
        const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
        const token = usableToken(data?.token);
        if (token && Date.now() - Number(data?.ts || 0) < TOKEN_TTL_MS) return token;
    } catch { /* nothing stored */ }
    return '';
}
function storeToken(token) {
    try { fs.writeFileSync(SESSION_FILE, JSON.stringify({ token, ts: Date.now() })); } catch { /* read only disk is fine */ }
}
function supabaseConfig() {
    const url = String(process.env.NETMIRROR_SUPABASE_URL || process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const key = String(process.env.NETMIRROR_SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
    return url && key ? { url, key } : null;
}
// The token lives in the Supabase app_config table so it can be renewed
// without touching this file: config_name = netmirror_token.
async function supabaseToken() {
    const cfg = supabaseConfig();
    if (!cfg) return '';
    if (supabaseCache.token && Date.now() - supabaseCache.ts < 60000) return supabaseCache.token;
    try {
        const res = await httpGet(
            `${cfg.url}/rest/v1/app_config?config_name=eq.netmirror_token&select=config_value&limit=1`,
            { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key, Accept: 'application/json' },
            6000
        );
        const rows = parseJson(res.text);
        const value = Array.isArray(rows) ? String(rows?.[0]?.config_value ?? '') : '';
        const token = usableToken(value);
        if (token) {
            supabaseCache = { token, ts: Date.now() };
            return token;
        }
        if (value) console.log('[Netmirror] the stored Supabase token is expired');
    } catch (error) {
        console.error('[Netmirror] Supabase token lookup failed: ' + (error && error.message));
    }
    supabaseCache = { token: '', ts: 0 };
    return '';
}
function envToken() {
    return usableToken(process.env.NETMIRROR_TOKEN);
}
// How old is the token, judged by the stamp that is built into it.
function tokenAgeMs(token) {
    const stamp = Number(String(token || '').split('::')[2] || 0);
    if (!stamp || stamp < 1000000000) return Infinity;
    return Date.now() - stamp * 1000;
}
// The token service (the Supabase edge function) mints a new session.  It is
// asked for one when the current token is missing or getting old, so the
// provider heals itself without anybody touching the files again.
async function refreshToken(timeoutMs = 8000) {
    const url = String(process.env.NETMIRROR_REFRESH_URL || '').trim();
    if (!url) return '';
    if (refreshState.pending) return refreshState.pending;
    if (Date.now() - refreshState.last < REFRESH_COOLDOWN_MS) return '';
    refreshState.pending = (async () => {
        const headers = {};
        const secret = String(process.env.NETMIRROR_REFRESH_SECRET || '').trim();
        if (secret) headers['x-refresh-secret'] = secret;
        console.log('[Netmirror] asking the token service for a new session');
        const res = await httpPost(url, { source: 'netmirror-provider' }, headers, timeoutMs);
        const data = parseJson(res.text);
        const token = usableToken(String(data?.token || ''));
        if (token) {
            refreshState.last = Date.now();
            tokenCache = { token, ts: Date.now() };
            storeToken(token);
            console.log('[Netmirror] the token service returned a new session');
            return token;
        }
        if (!res.status) console.log('[Netmirror] the token service did not answer in time, the background run keeps trying');
        else console.error(`[Netmirror] the token service did not return a session (HTTP ${res.status}${data?.error ? ': ' + data.error : ''})`);
        return '';
    })().finally(() => { refreshState.pending = null; });
    return refreshState.pending;
}
// The session is looked after in the background, so a request never has to
// wait for a new one.  With a token service the service does the work,
// without one the provider tries to unlock a session itself (that only works
// when this IP is not challenged by the site).
function startSessionKeeper() {
    const service = String(process.env.NETMIRROR_REFRESH_URL || '').trim();
    const warm = () => {
        const token = currentToken();
        if (token && tokenAgeMs(token) < REFRESH_AFTER_MS) return;
        if (service) { refreshToken(60000); return; }
        if (!unlocking) startUnlock();
    };
    warm();
    const timer = setInterval(warm, 5 * 60 * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    if (service) console.log('[Netmirror] the session is kept fresh by the token service');
}
function currentToken() {
    if (tokenCache.token && Date.now() - tokenCache.ts < TOKEN_TTL_MS) return tokenCache.token;
    if (tokenCache.token) tokenCache = { token: '', ts: 0 };
    const stored = loadStoredToken();
    if (stored) {
        tokenCache = { token: stored, ts: Date.now() };
        return stored;
    }
    return envToken();
}
// Pick the freshest session out of several candidates.
function newestToken(...candidates) {
    let best = '';
    for (const candidate of candidates) {
        const token = usableToken(candidate);
        if (!token) continue;
        if (!best || tokenAgeMs(token) < tokenAgeMs(best)) best = token;
    }
    return best;
}
async function getToken() {
    // Manual Render token wins while fresh. This avoids an older Supabase
    // row overriding the user's explicitly configured NETMIRROR_TOKEN.
    const configured = envToken();
    if (configured && tokenAgeMs(configured) < REFRESH_AFTER_MS) {
        tokenCache = { token: configured, ts: Date.now() };
        return configured;
    }
    // 1. the token in Supabase, which is the one that can be renewed
    const fromSupabase = await supabaseToken();
    if (fromSupabase && tokenAgeMs(fromSupabase) < REFRESH_AFTER_MS) {
        tokenCache = { token: fromSupabase, ts: Date.now() };
        return fromSupabase;
    }
    // 2. the session is missing or old, so ask the token service for a new one.
    //    The wait is capped, a request must not stall behind a background run.
    const refreshed = await Promise.race([
        refreshToken(8000),
        new Promise(resolve => setTimeout(() => resolve(''), 8000))
    ]);
    if (refreshed) {
        tokenCache = { token: refreshed, ts: Date.now() };
        supabaseCache = { token: '', ts: 0 };
        return refreshed;
    }
    // 3. whatever session is around: the one on disk, the one that came with
    //    the deployment, or one that was unlocked here
    const known = newestToken(tokenCache.token, envToken(), loadStoredToken());
    if (known) {
        tokenCache = { token: known, ts: Date.now() };
        return known;
    }
    // 4. nothing at all: try to unlock one here, but only briefly so the
    //    request still fits into the hub's provider budget
    const unlocked = await Promise.race([
        startUnlock(),
        new Promise(resolve => setTimeout(() => resolve(''), 8000))
    ]);
    return unlocked || newestToken(tokenCache.token, envToken());
}

// ---------- session unlock (only works when the site is not challenging) ----------
async function discoverBase() {
    for (const domain of ['https://mobiledetects.com', 'https://mobiledetect.app', 'https://mobidetect.art']) {
        try {
            const res = await httpGet(`${domain}/check.php`, {
                'User-Agent': APP_UA,
                'X-Requested-With': 'com.netmirror.app',
                Accept: 'application/json, text/plain, */*'
            }, 4000);
            const body = parseJson(res.text);
            if (body && body.token_hash) {
                const origin = originOf(decodeBase64(body.token_hash));
                if (origin) return origin;
            }
        } catch { /* next */ }
    }
    return MOBILE;
}
async function unlockSession() {
    const base = await discoverBase();
    const home = await httpGet(`${base}/mobile/home?app=1`, {
        'User-Agent': APP_UA,
        'X-Requested-With': 'com.netmirror.app',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    }, 10000);
    const html = home.text || '';
    if (isChallenge(html)) {
        console.log('[Netmirror] unlock blocked by Cloudflare');
        return '';
    }
    const addhash = (html.match(/data-addhash=["']([^"']+)["']/) || [])[1];
    if (!addhash) {
        console.log('[Netmirror] unlock found no addhash');
        return '';
    }
    const initialCookie = setCookieList(home).map(c => c.split(';')[0].trim()).filter(Boolean).join('; ');
    const active = html.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
    const vsite = (active.match(/\b(?:var|let|const)\s+Vsite2?\s*=\s*["']([^"']+)["']/) || [])[1] || 'userver';
    const qury = (active.match(/\b(?:var|let|const)\s+Qury\s*=\s*["']([^"']+)["']/) || [])[1] || 'ffr455';
    const dynamic = active.match(/\b(?:var|let|const)\s+Msite\s*=\s*["'](https?:\/\/)["']\s*\+\s*Vsite2?\s*\+\s*["']([^"']+)["']/);
    const literal = active.match(/\b(?:var|let|const)\s+Msite\s*=\s*["'](https?:\/\/[^"']+)["']/);
    const host = base.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const msite = dynamic ? `${dynamic[1]}${vsite}${dynamic[2]}` : (literal ? literal[1] : `https://${vsite}.${host}/`);
    const opener = active.match(/window\.open\(\s*Msite\s*\+\s*["']([^"']*?)["']\s*\+\s*Qury\s*\+\s*["']([^"']*?)["']\s*\+\s*\w+(?:\s*\+\s*["']([^"']*?)["'])?/);
    let userverUrl;
    if (opener) {
        const suffix = opener[3] || '';
        userverUrl = `${msite}${opener[1] || ''}${qury}${opener[2] || ''}${addhash}${suffix}${suffix.endsWith('=') ? String(Math.random()) : ''}`;
    } else {
        userverUrl = `${msite.replace(/\/?$/, '/')}?${qury}=${addhash}&a=y&t=${Math.random()}`;
    }
    const ajax = active.match(/\$\.ajax\(\s*\{[\s\S]*?url\s*:\s*["']([^"']*verify[^"']*)["'][\s\S]*?data\s*:\s*\{\s*([a-zA-Z0-9_]+)\s*:/);
    const verifyUrl = ajax
        ? (ajax[1].startsWith('http') ? ajax[1] : (ajax[1].startsWith('/') ? base + ajax[1] : base + '/' + ajax[1]))
        : `${base}/mobile/verify2.php`;
    const verifyField = ajax ? (ajax[2] || 'verify') : 'verify';

    const trigger = async () => {
        const res = await httpGet(userverUrl, {
            'User-Agent': APP_UA,
            Referer: `${base}/mobile/home?app=1`,
            Cookie: mergeCookies(initialCookie),
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }, 8000);
        return res.status;
    };
    console.log(`[Netmirror] unlock base=${base} userver http=${await trigger()}`);

    const pollCookie = mergeCookies(`ext_name=${EXT_NAME}`, initialCookie, `addhash=${encodeURIComponent(addhash)}`);
    const started = Date.now();
    let lastTrigger = Date.now();
    let lastStatus = '';
    while (Date.now() - started < 60000) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (Date.now() - lastTrigger > 12000) {
            lastTrigger = Date.now();
            await trigger();
        }
        let res;
        try {
            res = await fetch(verifyUrl, {
                method: 'POST',
                headers: {
                    'User-Agent': APP_UA,
                    'X-Requested-With': 'XMLHttpRequest',
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    Referer: `${base}/mobile/home`,
                    Origin: base,
                    Cookie: pollCookie,
                    Accept: 'application/json, text/plain, */*'
                },
                body: `${verifyField}=${encodeURIComponent(addhash)}`,
                redirect: 'follow',
                signal: AbortSignal.timeout(10000)
            });
        } catch { continue; }
        const text = await res.text();
        const cookie = setCookieList(res).map(c => c.split(';')[0].trim()).join('; ');
        const data = parseJson(text);
        const status = String(data?.statusup || '').trim();
        if (status && status !== lastStatus) {
            lastStatus = status;
            console.log(`[Netmirror] unlock verify="${oneLine(status, 60)}"`);
        }
        if (status.toLowerCase().includes('all done')) {
            const direct = usableToken((cookie.match(/t_hash_t=([^;]+)/) || [])[1]);
            if (direct) return direct;
            const reload = await httpGet(`${base}/mobile/home?app=1`, {
                'User-Agent': APP_UA,
                'X-Requested-With': 'com.netmirror.app',
                Cookie: pollCookie,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }, 10000).catch(() => null);
            const cookie2 = reload ? setCookieList(reload).map(c => c.split(';')[0].trim()).join('; ') : '';
            const token = usableToken((cookie2.match(/t_hash_t=([^;]+)/) || [])[1]);
            if (token) return token;
        }
    }
    return '';
}
function startUnlock() {
    if (unlocking) return unlocking;
    unlocking = unlockSession()
        .then(token => {
            unlocking = null;
            if (token) {
                tokenCache = { token, ts: Date.now() };
                storeToken(token);
                console.log('[Netmirror] session unlocked');
            }
            return token;
        })
        .catch(error => {
            console.error('[Netmirror] unlock failed: ' + (error && error.message));
            unlocking = null;
            return '';
        });
    return unlocking;
}

// ---------- title matching ----------
function seasonNumberOf(value) {
    const text = String(value ?? '');
    const m = text.match(/\bS(?:eason)?\s*(\d{1,3})\b/i) || text.match(/(\d{1,3})\s*$/);
    return m ? Number(m[1]) : -1;
}
function episodeNumberOf(value) {
    const text = String(value ?? '');
    const m = text.match(/\bE(?:pisode)?\s*(\d{1,4})\b/i) || text.match(/(\d{1,4})\s*$/);
    return m ? Number(m[1]) : -1;
}

// ---------- catalogue ----------
async function* findPosts(titles, primary, year, type, season, episode, withSearch) {
    const stamp=Math.round(Date.now()/1000);
    const queries=[...new Set([year?`${primary[0]} ${year}`:primary[0],primary[0],...titles.slice(1)].filter(Boolean))];
    const attempted=new Set();
    const req={title:titles[0],aliases:titles.slice(1),year,type,season,episode};
    for(const query of queries){
      let found=[];
      try { const task=()=>newtvGet(`/search.php?s=${encodeURIComponent(query)}&t=${stamp}`);const data=await (withSearch?withSearch(task):task());found=Array.isArray(data?.searchResult)?data.searchResult:[]; }
      catch(e){console.error('[Netmirror] search failed: '+e.message);}
      if(!found.length)try{found=await relaySearch(query,stamp);}catch(e){console.error('[Netmirror] relay failed: '+e.message);}
      const rows=found.filter(item=>item&&item.id).map(item=>({id:String(item.id),title:item.t||item.title||item.name,year:item.y||item.year||null,row:item}));
      const picked=guardWithExactRetries(req,rows);
      console.log('[Netmirror] query='+JSON.stringify(query)+' accepted='+picked.picked.length+' rejected='+JSON.stringify(picked.rejected));
      for(const selected of picked.picked){
        const hit=selected.row;let post;
        try{post=await newtvGet(`/post.php?id=${encodeURIComponent(hit.id)}&t=${stamp}`);}catch{post=null;}
        if(!post||(type==='series'&&!post.season)){try{const r=await relayPost(String(hit.id),stamp);if(r&&(r.title||r.season))post=r;}catch{}}
        const title=String(post?.title||hit.t||hit.title||'');
        if(!matchGuard.metaIdentityOk(req,selected,{title},true))continue;
        yield {id:String(hit.id),post,title,candidateTitle:selected.title};
      }
      if(picked.picked.length)break;
    }
}
async function relaySearch(query, stamp) {
    if (!query) return [];
    const url = `${MOBILE}/mobile/search.php?s=${encodeURIComponent(query)}&t=${stamp}`;
    const res = await httpGet(RELAY + url, { 'User-Agent': APP_UA, 'x-respond-with': 'text', 'x-no-cache': 'true' }, RELAY_TIMEOUT_MS);
    const data = parseJson(stripRelayPreamble(res.text));
    return Array.isArray(data?.searchResult) ? data.searchResult : [];
}
async function relayPost(id, stamp) {
    const url = `${MOBILE}/mobile/post.php?id=${encodeURIComponent(id)}&t=${stamp}`;
    const res = await httpGet(RELAY + url, { 'User-Agent': APP_UA, 'x-respond-with': 'text', 'x-no-cache': 'true' }, RELAY_TIMEOUT_MS);
    return parseJson(stripRelayPreamble(res.text)) || {};
}
async function pickEpisode(postId, post, type, season, episode) {
    if (type !== 'series') return { playId: postId, episodeTitle: post?.title || '' };
    const seasons = Array.isArray(post?.season) ? post.season : [];
    let entry = seasons.find(item => seasonNumberOf(item?.s ?? item?.name) === Number(season));
    if (!entry || !entry.id) return null;
    const stamp = Math.round(Date.now() / 1000);
    let list;
    try { list = await newtvGet(`/episodes.php?id=${encodeURIComponent(entry.id)}&t=${stamp}&page=1`); }
    catch (error) { console.error('[Netmirror] episode list failed: ' + error.message); list = null; }
    let episodes = Array.isArray(list?.episodes) ? list.episodes : [];
    if (!episodes.length) {
        const url = `${MOBILE}/mobile/episodes.php?id=${encodeURIComponent(entry.id)}&t=${stamp}&page=1`;
        const res = await httpGet(RELAY + url, { 'User-Agent': APP_UA, 'x-respond-with': 'text', 'x-no-cache': 'true' }, RELAY_TIMEOUT_MS);
        const data = parseJson(stripRelayPreamble(res.text));
        episodes = Array.isArray(data?.episodes) ? data.episodes : [];
    }
    const wanted = episodes.find(row => episodeNumberOf(row?.ep) === Number(episode));
    if (!wanted || !wanted.id) return null;
    return { playId: String(wanted.id), episodeTitle: String(wanted.t || post?.title || '') };
}

// ---------- playback ----------
async function signedPlaylist(playId, title, token) {
    const stamp = Math.round(Date.now() / 1000);
    const path = `/mobile/playlist.php?id=${encodeURIComponent(playId)}&t=${encodeURIComponent(title || 'Title')}&tm=${stamp}`;
    const direct = await httpGet(MOBILE + path, mobileHeaders(sessionCookie(token)), 10000);
    if (direct.status >= 200 && direct.status < 300 && !isChallenge(direct.text)) {
        const data = parseJson(direct.text);
        if (data) {
            console.log('[Netmirror] signed playlist fetched directly');
            return normalizePlaylist(data);
        }
    }
    console.log(`[Netmirror] playback host answered ${direct.status || 'no answer'}${isChallenge(direct.text) ? ' (Cloudflare)' : ''}, trying the relay`);
    const relayed = await httpGet(RELAY + MOBILE + path, relayHeaders(token), RELAY_TIMEOUT_MS);
    const data = parseJson(stripRelayPreamble(relayed.text));
    if (!data) throw new Error(`[Netmirror] the relay returned no playlist (HTTP ${relayed.status})`);
    const playlist = normalizePlaylist(data);
    if (!playlist.sources.length) throw new Error('[Netmirror] the playlist carries no sources');
    console.log(`[Netmirror] signed playlist fetched through the relay -> ${playlist.sources.length} source(s)`);
    return playlist;
}
async function mirrorTracks(playId) {
    try {
        const res = await httpGet(`${MIRROR}/playlist.php?id=${encodeURIComponent(playId)}`, {
            'User-Agent': APP_UA,
            'X-Requested-With': 'XMLHttpRequest',
            Accept: 'application/json, text/plain, */*'
        }, 10000);
        const data = parseJson(res.text);
        const first = Array.isArray(data) ? data[0] : data;
        return Array.isArray(first?.tracks) ? first.tracks : [];
    } catch { return []; }
}
function subtitlesFromTracks(tracks, base) {
    const subtitles = [];
    const seen = new Set();
    for (const track of tracks) {
        if (!track || typeof track.file !== 'string' || !track.file) continue;
        if (String(track.kind || '').toLowerCase() !== 'captions') continue;
        const url = absoluteUrl(base || MIRROR, track.file);
        if (!/^https?:/i.test(url)) continue;
        const label = String(track.label || 'Subtitle');
        const subKey=JSON.stringify([url,label,track.language,track.srclang]);
        if (seen.has(subKey)) continue;
        seen.add(subKey);
        subtitles.push({ url, lang: label, label });
    }
    return subtitles;
}
function subtitlesFromMaster(text) {
    const subtitles = [];
    const seen = new Set();
    for (const line of String(text || '').split('\n')) {
        if (!/TYPE=SUBTITLES/.test(line)) continue;
        const uri = (/URI="([^"]+)"/.exec(line) || [])[1];
        if (!uri) continue;
        const lang = (/LANGUAGE="([^"]*)"/.exec(line) || [])[1] || '';
        const name = (/NAME="([^"]*)"/.exec(line) || [])[1] || 'Subtitle';
        const url = absoluteUrl('', uri);
        const subKey=JSON.stringify([url,lang,name]);
        if (seen.has(subKey)) continue;
        seen.add(subKey);
        subtitles.push({ url, lang: lang || name, label: name });
    }
    return subtitles;
}
async function newtvPreview(playId) {
    const player = await newtvGet(`/player.php?id=${encodeURIComponent(playId)}`);
    const link = String(player?.video_link || '');
    if (!link) return null;
    const res = await httpGet(link, { 'User-Agent': NEWTV_UA, Referer: PLAY_REFERER });
    if (res.status !== 200) return null;
    return { url: link, subtitles: subtitlesFromMaster(res.text) };
}

// ---------- provider ----------
async function getStreams(ctx) {
    try {
        const details = await ctx.getDetails();
        const primary = [details.title, details.name, details.original_title, details.original_name]
            .filter(value => typeof value === 'string' && value.trim());
        const aliases = (details.alternative_titles?.titles ?? details.alternative_titles?.results ?? [])
            .map(item => item && item.title).filter(value => typeof value === 'string' && value.trim());
        const titles = [...new Set([...primary, ...aliases])];
        if (!titles.length) { console.log('[Netmirror] empty reason=no-titles'); return []; }
        const year = Number(String(details.release_date || details.first_air_date || '').slice(0, 4));

        const extractSelected = async post => {
        try {
        console.log(`[Netmirror] catalogue hit "${post.title}" id=${post.id}`);

        const picked = await pickEpisode(post.id, post.post, ctx.type, ctx.season, ctx.episode);
        if (!picked) {
            console.log(`[Netmirror] empty reason=no-episode season=${ctx.season} episode=${ctx.episode}`);
            return [];
        }

        const token = await getToken();
        const streams = [];
        let subtitles = [];

        if (token) {
            try {
                const playlist = await signedPlaylist(picked.playId, picked.episodeTitle, token);
                subtitles = subtitlesFromTracks(playlist.tracks, MOBILE);
                const playbackHeaders = {
                    'User-Agent': APP_UA,
                    Referer: PLAY_REFERER,
                    Origin: MOBILE,
                    Cookie: sessionCookie(token)
                };
                for (const source of playlist.sources) {
                    if (!source || typeof source.file !== 'string') continue;
                    const url = absoluteUrl(MOBILE, source.file);
                    if (!/^https:/i.test(url)) continue;
                    const { quality, height } = qualityOf(source);
                    const language=String(source.language||source.lang||'Unknown audio');
                    if (streams.some(existing => existing.url === url && existing.quality === quality && existing.language === language)) continue;
                    streams.push({
                        name: `Netmirror [${language}] | ${quality}`,
                        title: `${post.title}${year ? ` (${year})` : ''}\nNetmirror | ${quality}`,
                        url, quality, height,
                        provider: 'Netmirror', sourceName: 'Netmirror', sourceKey: 'netmirror',
                        language,
                        kind: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'file',
                        headers: playbackHeaders,
                        subtitles
                    });
                }
                console.log(`[Netmirror] signed playlist ok -> ${streams.length} stream(s), ${subtitles.length} subtitle track(s)`);
            } catch (error) {
                console.error('[Netmirror] signed playlist failed: ' + (error && error.message));
            }
        } else {
            console.log('[Netmirror] no session token, falling back to the catalogue player');
            startUnlock();
        }

        if (!subtitles.length) {
            subtitles = subtitlesFromTracks(await mirrorTracks(picked.playId), MIRROR);
            if (subtitles.length) {
                console.log(`[Netmirror] subtitles taken from the mirror host -> ${subtitles.length} track(s)`);
                for (const stream of streams) stream.subtitles = subtitles;
            }
        }

        if (!streams.length) {
            const preview = await newtvPreview(picked.playId).catch(() => null);
            if (preview) {
                const merged = subtitles.length ? subtitles : preview.subtitles;
                streams.push({
                    name: 'Netmirror [Unknown audio] | Preview',
                    title: `${post.title}${year ? ` (${year})` : ''}\nNetmirror | Preview`,
                    url: preview.url, quality: 'Auto', height: 0,
                    provider: 'Netmirror', sourceName: 'Netmirror', sourceKey: 'netmirror',
                    language: 'Unknown audio', kind: 'hls',
                    headers: { 'User-Agent': NEWTV_UA, Referer: PLAY_REFERER },
                    subtitles: merged
                });
                console.log(`[Netmirror] catalogue player used -> ${merged.length} subtitle track(s)`);
            }
        }
        if (streams.length) console.log(`[Netmirror] tmdb=${ctx.tmdbId} -> ${streams.length} stream(s)`);
        return streams;
        } catch (e) { console.error('[Netmirror] selected title failed: ' + e.message); return []; }
        };
        const collected=[];for await (const post of findPosts(titles,primary,year,ctx.type,ctx.season,ctx.episode,ctx.withSearch)) { let streams=await extractSelected(post);if(ctx.decorateVariants)streams=ctx.decorateVariants(streams,{title:post.candidateTitle||post.title});if(streams.length){collected.push(...streams);ctx.emitStreams?.(streams);} }
        return collected;
    } catch (error) {
        console.error('[Netmirror] failed: ' + (error && error.message));
        return [];
    }
}

// A pinned session (NETMIRROR_TOKEN on Render, or the Supabase app_config
// row) or a session left on disk from an earlier run is used as it is.
//
// The site keeps only one live session, so a new one is only unlocked when
// the session in use is old.  That happens in the background.
const pinned = envToken();
if (pinned) {
    tokenCache = { token: pinned, ts: Date.now() };
    console.log('[Netmirror] using the pinned session');
} else {
    const stored = loadStoredToken();
    if (stored) {
        tokenCache = { token: stored, ts: Date.now() };
        console.log('[Netmirror] restored stored session');
    }
}
startSessionKeeper();

module.exports = {
    id: 'netmirror',
    name: 'Netmirror',
    getStreams,
    _internal: {
        normTitle, qualityOf, absoluteUrl, usableToken, mergeCookies,
        decodeBase64, originOf, seasonNumberOf, episodeNumberOf, isChallenge,
        newtvGet, mirrorTracks, stripRelayPreamble, normalizePlaylist
    }
};
