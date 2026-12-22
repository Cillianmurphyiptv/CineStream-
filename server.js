'use strict';
// ============================================================================
//  server.js  -  the web server. You almost never need to edit this file.
//
//  Where to change things:
//    * Castle        ->  providers/castletv.js
//    * MovieBox      ->  providers/moviebox.js
//    * New provider  ->  add a new file in the providers folder (see README.md)
//    * Keys/settings ->  Render > your service > Environment (not in the code)
// ============================================================================
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// One bad request/provider must never kill the whole service:
// a crashed process is what Render reports to callers as HTTP 502.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.message ? e.message : e));

// ---------- small helpers ----------
function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isPositiveInt(v) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0;
}


// ---------- TMDB lookup ----------
// Looks up the movie/series title and year from TMDB (providers use it to find the right film).
const tmdbCache = new Map();
const TTL_MS = 6 * 60 * 60 * 1000;

function resolveKey(requestKey) {
    if (requestKey && String(requestKey).trim()) return String(requestKey).trim();
    // Same env names as the old TMDB-Embed-API: TMDB_API_KEY, or TMDB_API_KEYS (JSON array or comma/newline list).
    const many = (process.env.TMDB_API_KEYS || '').trim();
    if (many) {
        let list;
        try { list = JSON.parse(many); } catch { list = many.split(/[\n,;]+/); }
        list = (Array.isArray(list) ? list : []).map((k) => String(k).trim()).filter(Boolean);
        if (list.length) return list[Math.floor(Math.random() * list.length)];
    }
    return (process.env.TMDB_API_KEY || '').trim();
}

/** @param {'movie'|'tv'} tmdbType */
async function getDetails(tmdbType, tmdbId, requestKey) {
    const key = resolveKey(requestKey);
    if (!key) throw new Error('TMDB key missing: set TMDB_API_KEY or send the x-tmdb-key header');

    const cacheKey = `${tmdbType}:${tmdbId}`;
    const hit = tmdbCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < TTL_MS) return hit.data;

    const url = new URL(`https://api.themoviedb.org/3/${tmdbType}/${tmdbId}`);
    url.searchParams.set('append_to_response', 'alternative_titles,external_ids');
    const headers = { accept: 'application/json' };
    if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
    else url.searchParams.set('api_key', key);

    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`TMDB request failed (HTTP ${res.status})`);
    const data = await res.json();
    tmdbCache.set(cacheKey, { data, ts: Date.now() });
    return data;
}


// ---------- provider loader (reads every .js file in the providers folder) ----------
const PROVIDERS_DIR = path.join(__dirname, 'providers');
const providers = new Map();

function loadAll() {
    providers.clear();
    let files = [];
    try { files = fs.readdirSync(PROVIDERS_DIR).sort(); } catch { /* no folder: no providers */ }
    for (const file of files) {
        if (!file.endsWith('.js') || file.startsWith('_')) continue;
        try {
            const mod = require(path.join(PROVIDERS_DIR, file));
            if (!mod || typeof mod.id !== 'string' || typeof mod.getStreams !== 'function') {
                console.error(`[providers] ${file} skipped: it must export { id, getStreams }`);
                continue;
            }
            providers.set(mod.id.toLowerCase(), mod);
        } catch (e) {
            console.error(`[providers] ${file} failed to load: ${e.message}`);
        }
    }
}

function disabledSet() {
    return new Set((process.env.DISABLED_PROVIDERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function providerList() {
    const off = disabledSet();
    return [...providers.values()].map((p) => ({ id: p.id, name: p.name || p.id, enabled: !off.has(p.id.toLowerCase()) }));
}

function providerGet(id) {
    const p = providers.get(String(id).toLowerCase());
    if (!p) return null;
    return { provider: p, enabled: !disabledSet().has(p.id.toLowerCase()) };
}

/** Runs one provider; never throws. Returns { streams, ms, error? }. */
async function providerRun(provider, ctx, timeoutMs) {
    const t0 = Date.now();
    try {
        const out = await withTimeout(provider.getStreams(ctx), timeoutMs, provider.id);
        const streams = (Array.isArray(out) ? out : []).map((s) => ({ ...s, provider: s.provider || provider.name || provider.id }));
        return { streams, ms: Date.now() - t0 };
    } catch (e) {
        console.error(`[registry] ${provider.id} failed: ${e.message}`);
        return { streams: [], ms: Date.now() - t0, error: e.message };
    }
}


// ---------- web server ----------
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS) || 25000;
const CACHE_TTL_MS = (process.env.CACHE_TTL_SECONDS === undefined ? 300 : Number(process.env.CACHE_TTL_SECONDS)) * 1000;
const MAX_IN_FLIGHT = Number(process.env.MAX_IN_FLIGHT) || 8;

const cache = new Map();
let inFlight = 0;

function send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
}

function bearerMatches(req, secret) {
    const given = Buffer.from(String(req.headers.authorization || ''));
    const expected = Buffer.from(`Bearer ${secret}`);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** /api/* is open like the old TMDB-Embed-API (so existing callers need no key), unless HUB_API_KEY is set. */
function apiAllowed(req) {
    const key = process.env.HUB_API_KEY;
    return !key || bearerMatches(req, key);
}

function parseTarget(parts, query) {
    // parts after /api/streams: [type, id] or [provider, type, id]
    const [provider, type, id] = parts.length === 3 ? parts : [null, parts[0], parts[1]];
    const t = type === 'tv' ? 'series' : type;
    if (!['movie', 'series'].includes(t)) return { error: 'INVALID_TYPE' };
    if (!/^\d{1,12}$/.test(String(id))) return { error: 'INVALID_TMDB_ID' };
    let season = null;
    let episode = null;
    if (t === 'series') {
        if (query.get('season') === null || !/^\d+$/.test(query.get('season')) || !Number.isSafeInteger(Number(query.get('season'))) || !isPositiveInt(query.get('episode'))) return { error: 'SEASON_AND_EPISODE_REQUIRED' };
        season = Number(query.get('season'));
        episode = Number(query.get('episode'));
    }
    return { provider, type: t, tmdbId: String(id), season, episode };
}

function makeCtx(target, tmdbKey) {
    let detailsPromise;
    return {
        tmdbId: target.tmdbId,
        type: target.type,
        season: target.season,
        episode: target.episode,
        getDetails() {
            detailsPromise ||= getDetails(target.type === 'series' ? 'tv' : 'movie', target.tmdbId, tmdbKey);
            return detailsPromise;
        }
    };
}

async function handleStreams(req, res, parts, query) {
    const target = parseTarget(parts, query);
    if (target.error) return send(res, 400, { success: false, error: target.error });

    let selected;
    if (target.provider) {
        const found = providerGet(target.provider);
        if (!found) return send(res, 404, { success: false, error: 'PROVIDER_NOT_FOUND' });
        if (!found.enabled) return send(res, 503, { success: false, error: 'PROVIDER_DISABLED' });
        selected = [found.provider];
    } else {
        const want = (query.get('providers') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        selected = providerList()
            .filter((p) => p.enabled && (!want.length || want.includes(p.id)))
            .map((p) => providerGet(p.id).provider);
    }

    const tmdbKey = req.headers['x-tmdb-key'];
    // The cache key never includes the TMDB key; results do not depend on it.
    const cacheKey = [selected.map((p) => p.id).join('+'), target.type, target.tmdbId, target.season, target.episode].join(':');
    const hit = CACHE_TTL_MS > 0 ? cache.get(cacheKey) : null;
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return send(res, 200, { ...hit.body, cached: true });

    if (inFlight >= MAX_IN_FLIGHT) return send(res, 429, { success: false, error: 'BUSY' });
    inFlight++;
    try {
        const ctx = makeCtx(target, typeof tmdbKey === 'string' ? tmdbKey : undefined);
        const results = await Promise.all(selected.map((p) => providerRun(p, ctx, PROVIDER_TIMEOUT_MS)));
        const providerTimings = {};
        const providerErrors = {};
        selected.forEach((p, i) => {
            providerTimings[p.id] = results[i].ms;
            if (results[i].error) providerErrors[p.id] = results[i].error;
        });
        const streams = results.flatMap((r) => r.streams);
        const body = {
            success: true,
            tmdbId: target.tmdbId,
            type: target.type,
            count: streams.length,
            providerTimings,
            ...(Object.keys(providerErrors).length ? { providerErrors } : {}),
            streams
        };
        // Only cache non-empty results so a transient failure is retried next time.
        if (CACHE_TTL_MS > 0 && streams.length) {
            if (cache.size > 500) cache.delete(cache.keys().next().value);
            cache.set(cacheKey, { ts: Date.now(), body });
        }
        send(res, 200, body);
    } finally {
        inFlight--;
    }
}

function readJson(req, limit = 8192) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); }
        });
        req.on('error', reject);
    });
}

const moviebox = () => providerGet('moviebox').provider;

/** Drop-in for the old Rust MovieBox service: POST /v1/search and /v1/streams, Bearer MOVIEBOX_API_KEY. */
async function handleV1(req, res, path) {
    const key = process.env.MOVIEBOX_API_KEY;
    if (!key) return send(res, 503, { success: false, error: 'MOVIEBOX_API_KEY not set on the server' });
    if (!bearerMatches(req, key)) return send(res, 401, { success: false, error: 'Unauthorized' });
    if (req.method !== 'POST') return send(res, 405, { success: false, error: 'METHOD_NOT_ALLOWED' });
    let body;
    try { body = await readJson(req); } catch { return send(res, 400, { success: false, error: 'Invalid JSON' }); }
    if (inFlight >= MAX_IN_FLIGHT) return send(res, 429, { success: false, error: 'BUSY' });
    inFlight++;
    try {
        if (path === '/v1/search') {
            const q = typeof body.query === 'string' ? body.query.trim() : '';
            if (!q || q.length > 200 || !['movie', 'series'].includes(body.type)) return send(res, 400, { success: false, error: 'Invalid search' });
            const items = await withTimeout(moviebox().search(q, body.type), 28000, 'search');
            return send(res, 200, {
                success: true,
                results: items.slice(0, 30).map((i) => ({
                    id: { provider: 'MovieBox', value: i.id }, title: i.title, media_type: i.type, year: i.year || null
                }))
            });
        }
        if (path === '/v1/streams') {
            const id = String(body.subject_id ?? '');
            const series = body.type === 'series';
            const okType = series || body.type === 'movie';
            if (!/^\d{1,40}$/.test(id) || !okType || (series && (!isPositiveInt(body.season) || !isPositiveInt(body.episode)))) {
                return send(res, 400, { success: false, count: 0, streams: [], error: 'Invalid subject or episode' });
            }
            const found = await withTimeout(moviebox().fetchStreams(id, body.type, series ? Number(body.season) : 0, series ? Number(body.episode) : 0), 38000, 'streams');
            const streams = found.map((f) => {
                const quality = f.height ? `${f.height}p` : 'Auto';
                return { label: `MovieBox · ${quality}`, url: f.url, quality, provider: 'MovieBox', headers: { 'User-Agent': 'Mozilla/5.0', Referer: f.referer } };
            });
            return send(res, 200, { success: true, count: streams.length, streams });
        }
        return send(res, 404, { success: false, error: 'NOT_FOUND' });
    } catch (e) {
        console.error('[v1]', e.message);
        return send(res, 502, { success: false, count: 0, streams: [], error: 'MovieBox unavailable' });
    } finally {
        inFlight--;
    }
}

function createServer() {
    return http.createServer(async (req, res) => {
        try {
            const url = new URL(req.url, 'http://localhost');
            const path = url.pathname.replace(/\/+$/, '') || '/';
            if (path.startsWith('/v1/')) return await handleV1(req, res, path);
            if (req.method !== 'GET') return send(res, 405, { success: false, error: 'METHOD_NOT_ALLOWED' });
            if (path === '/health' || path === '/api/health' || path === '/') {
                return send(res, 200, { ok: true, service: 'stream-hub', providers: providerList().length });
            }
            if (!apiAllowed(req)) return send(res, 401, { success: false, error: 'UNAUTHORIZED' });
            if (path === '/api/providers') return send(res, 200, { success: true, providers: providerList() });
            const m = /^\/api\/streams\/(.+)$/.exec(path);
            if (m) {
                const parts = m[1].split('/').map(decodeURIComponent);
                if (parts.length === 2 || parts.length === 3) return await handleStreams(req, res, parts, url.searchParams);
            }
            send(res, 404, { success: false, error: 'NOT_FOUND' });
        } catch (e) {
            console.error('[server]', e);
            if (!res.headersSent) send(res, 500, { success: false, error: 'INTERNAL_ERROR' });
        }
    });
}

function start() {
    const port = Number(process.env.PORT || process.env.API_PORT) || 10000;
    createServer().listen(port, '0.0.0.0', () => {
        console.log(`stream-hub listening on :${port} with providers: ${providerList().map((p) => p.id).join(', ')}`);
        if (!process.env.TMDB_API_KEY && !process.env.TMDB_API_KEYS) console.warn('[warn] No TMDB_API_KEY set: providers cannot look up titles.');
        if (!process.env.MOVIEBOX_API_KEY) console.warn('[info] MOVIEBOX_API_KEY not set: /v1/search and /v1/streams are disabled.');
    });
}

loadAll();
module.exports = { createServer, start, registry: { loadAll, list: providerList, get: providerGet, run: providerRun } };
if (require.main === module) start();

