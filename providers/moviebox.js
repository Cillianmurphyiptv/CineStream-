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
// providers/moviebox.js - MovieBox provider for the stream hub.
// Site + title matching + series seasons + every audio dub (language) + subtitles.
'use strict';
const H5 = process.env.MOVIEBOX_H5_BASE || 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const SITE = process.env.MOVIEBOX_SITE || 'https://movieboxonline.net';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const TIMEOUT_MS = 12000, SESSION_TTL_MS = 600000, MAX_BODY = 2000000;
let session = null;
function baseHeaders() {
    return { 'user-agent': UA, referer: SITE + '/', origin: SITE, 'x-client-info': JSON.stringify({ timezone: process.env.MOVIEBOX_TIMEZONE || 'Africa/Lagos' }) };
}
async function request(url, init = {}) {
    return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
}
async function readData(res, label) {
    if (!res.ok) throw new Error(label + ': HTTP ' + res.status);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error(label + ': response too large');
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(label + ': invalid JSON'); }
    if (json.code !== 0) throw new Error(label + ': API rejected request');
    if (json.data === undefined) throw new Error(label + ': data missing');
    return json.data;
}
async function getSession(force = false) {
    if (!force && session && Date.now() - session.ts < SESSION_TTL_MS) return { ...session.headers };
    const headers = baseHeaders();
    const res = await request(H5 + '/home?host=' + new URL(SITE).hostname, { headers });
    if (!res.ok) throw new Error('session: HTTP ' + res.status);
    let token = null;
    try { token = JSON.parse(res.headers.get('x-user') || '{}').token; } catch { }
    if (!token || typeof token !== 'string') throw new Error('session: guest token missing');
    headers.authorization = 'Bearer ' + token;
    headers.cookie = 'token=' + token;
    session = { headers, ts: Date.now() };
    return { ...session.headers };
}
async function withRetry(fn) {
    try { return await fn(false); } catch (e) { session = null; return fn(true); }
}
function extractYear(raw) {
    const m = /[12]\d{3}/.exec(String(raw ?? ''));
    return m ? m[0] : '';
}
function toCatalogItem(s) {
    if (!s || typeof s !== 'object') return null;
    const idRaw = s.subjectId ?? s.id;
    const id = typeof idRaw === 'number' ? String(idRaw) : typeof idRaw === 'string' ? idRaw : '';
    if (!id) return null;
    const stype = Number(s.subjectType ?? s.stype ?? 1);
    if (stype !== 1 && stype !== 2 && stype !== 5) return null; // 5 = mixed entry (movie or series), the old working code accepted it too
    const yearSrc = [s.releaseDate, s.year, s.releaseInfo].find((v) => typeof v === 'string');
    return { id, title: String(s.title ?? s.name ?? 'Unknown'), type: stype === 2 ? 'series' : stype === 1 ? 'movie' : 'any', year: extractYear(yearSrc) };
}
async function search(keyword, type) {
    const data = await withRetry(async (force) => {
        const headers = await getSession(force);
        const res = await request(H5 + '/subject/search', {
            method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ keyword, page: 1, perPage: 0, subjectType: 0 })
        });
        return readData(res, 'search');
    });
    return (Array.isArray(data.items) ? data.items : []).map(toCatalogItem).filter((i) => i && (!type || i.type === type || i.type === 'any'));
}
function rankMatches(items, titles, year, type, season, episode) {
    const req = { title: titles[0], aliases: titles.slice(1), year, type, season, episode };
    const rows = items.filter(x => x && x.id).map(x => ({...x, type: x.type === 'any' ? null : x.type}));
    return matchGuard.pickCandidates(req, rows);
}
// --- Quality / height parsing (2026-12-18 fix) -------------------------------
// MovieBox labels can lie or arrive in odd shapes ("720p", "1280x720",
// width-only 1280, "4K", arrays). Real height is read from the URL path
// first (same rule the index gateway uses), then the structured
// resolutions/resolution/height fields, then quality/description text.
const KNOWN_HEIGHTS = new Set([144, 240, 360, 480, 540, 576, 720, 1080, 1440, 2160]);
const WIDTH_TO_HEIGHT = { 256: 144, 426: 240, 640: 360, 854: 480, 960: 540, 1024: 576, 1280: 720, 1920: 1080, 2560: 1440, 3840: 2160 };
function knownHeight(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (KNOWN_HEIGHTS.has(n)) return n;
    return WIDTH_TO_HEIGHT[n] || null; // width mistaken for height: 1280 -> 720
}
function heightFromUrl(url) {
    if (!url) return null;
    let path = String(url);
    try { path = new URL(path).pathname; } catch { path = path.split(/[?#]/)[0]; }
    for (const m of path.matchAll(/(\d{3,4})\s*[xX]\s*(\d{3,4})/g)) {
        const h = knownHeight(m[2]);
        if (h) return h;
    }
    for (const seg of path.split('/')) {
        const m = /^(\d{3,4})p?$/i.exec(seg.trim());
        if (m) {
            const h = knownHeight(m[1]);
            if (h) return h;
        }
    }
    for (const m of path.matchAll(/[-_.](\d{3,4})p?(?=[-_.\\/]|$)/gi)) {
        const h = knownHeight(m[1]);
        if (h) return h;
    }
    return null;
}
function heightFromText(text) {
    if (!text) return null;
    const t = String(text);
    for (const m of t.matchAll(/(\d{3,4})\s*[xX]\s*(\d{3,4})/g)) {
        const h = knownHeight(m[2]);
        if (h) return h;
    }
    for (const m of t.matchAll(/(\d{3,4})\s*p\b/gi)) {
        const h = knownHeight(m[1]);
        if (h) return h;
    }
    if (/\b(4k|uhd|2160)\b/i.test(t)) return 2160;
    for (const m of t.matchAll(/\b(\d{3,4})\b/g)) {
        const h = knownHeight(m[1]);
        if (h) return h;
    }
    if (/\bfhd\b/i.test(t)) return 1080;
    if (/\bhd\b/i.test(t)) return 720;
    if (/\bsd\b/i.test(t)) return 480;
    return null;
}
function heightFromValue(value) {
    if (value == null) return null;
    if (Array.isArray(value)) {
        // One file listing several resolutions: label its real maximum.
        const heights = value.map(heightFromValue).filter(Boolean);
        return heights.length ? Math.max(...heights) : null;
    }
    if (typeof value === 'number') return knownHeight(value);
    return heightFromText(value);
}
function parseStreamHeight(item) {
    if (!item || typeof item !== 'object') return 0;
    return heightFromUrl(item.url)
        || heightFromValue(item.resolutions)
        || heightFromValue(item.resolution)
        || heightFromValue(item.height)
        || heightFromText(item.quality)
        || heightFromText(item.qualityLabel)
        || heightFromText(item.description)
        || 0;
}
function qualityLabel(height) {
    if (!height) return 'Auto';
    return height >= 2160 ? '4K' : height + 'p';
}
// Dedupe by language + height + URL. Keying on URL alone collapsed
// different resolutions/languages sharing one master URL into one entry.
function dedupeStreams(list) {
    const seen = new Set(), out = [];
    for (const s of list || []) {
        if (!s || !s.url) continue;
        const key = JSON.stringify([s.language,s.height,s.url,s.signName,s.signValue,s.subtitles]);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
    return out;
}
function isDeprecationNotice(url) {
    const l = url.toLowerCase();
    return l.includes('1c7de0bd3393702d9191801f15f88f8d') || l.includes('9a0461bc39da389663bf3dbb17091d3f')
        || l.includes('b164fbfb4347792950bdfbfb563d39d9') || l.includes('/notice.mp4')
        || (l.includes('macdn.aoneroom.com') && l.includes('/other/'));
}
function languageName(dub) {
    const name = String(dub?.lanName ?? '').trim();
    if (name) return name;
    const code = String(dub?.lanCode ?? '').trim();
    if (code) { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } }
    return 'Unknown audio';
}
async function fetchSubject(subjectId, type) {
    const headers = await getSession();
    const detailRes = await request(H5 + '/detail?' + new URLSearchParams({ subjectId }), { headers });
    const detail = await readData(detailRes, 'detail');
    const subject = detail.subject || {};
    if (String(subject.subjectId) !== String(subjectId)) throw new Error('detail: subject mismatch');
    const st = Number(subject.subjectType);
    if (st !== (type === 'series' ? 2 : 1)) {
        // Mixed entries (type 5): accept if its season list looks like the wanted kind.
        const seasons = Array.isArray(detail.resource?.seasons) ? detail.resource.seasons : [];
        const isSeries = seasons.some((x) => Number(x.maxEp) > 1 || Number(x.se) > 0);
        if (st !== 5 || !seasons.length || (type === 'series') !== isSeries) throw new Error('detail: media type mismatch');
    }
    const slug = subject.detailPath;
    if (typeof slug !== 'string' || !slug) throw new Error('detail: path missing');
    const dubs = Array.isArray(subject.dubs) ? subject.dubs : [];
    const audio = dubs.filter((d) => Number(d.type) === 0 && /^\d{1,40}$/.test(String(d.subjectId ?? '')));
    const own = audio.find((d) => String(d.subjectId) === String(subjectId));
    const variants = [{ id: String(subjectId), slug, language: languageName(own) }];
    for (const dub of audio) {
        const dubId = String(dub.subjectId);
        if (variants.some((v) => v.id === dubId)) continue;
        variants.push({ id: dubId, slug: String(dub.detailPath ?? ''), language: languageName(dub) });
    }
    return { subject, slug, variants };
}
async function fetchPlay(subjectId, slug, type, season, episode) {
    const headers = await getSession();
    let path = slug;
    if (!path) {
        const du = new URL(H5 + '/detail');
        du.searchParams.set('subjectId', subjectId);
        const vd = await readData(await request(du.href, { headers }), 'detail');
        if (String(vd.subject?.subjectId) !== String(subjectId)) throw new Error('detail: subject mismatch');
        path = String(vd.subject?.detailPath ?? '');
    }
    if (!path) throw new Error('detail: path missing');
    const referer = new URL(SITE + '/spa/videoPlayPage/movies/' + encodeURIComponent(path));
    referer.searchParams.set('id', subjectId);
    referer.searchParams.set('type', type === 'series' ? '/tv/detail' : '/movie/detail');
    referer.searchParams.set('detailSe', String(season));
    referer.searchParams.set('detailEp', String(episode));
    referer.searchParams.set('lang', 'en');
    const play = new URL(H5 + '/subject/play');
    for (const [k, v] of Object.entries({ subjectId, se: type === 'series' ? season : 0, ep: type === 'series' ? episode : 0, detailPath: path })) play.searchParams.set(k, String(v));
    // The public website exposes both play and download listings. The play
    // endpoint can be empty or temporarily fail; collect unlocked entries from
    // both without attempting to unlock or fabricate inaccessible qualities.
    const download = new URL(SITE + '/wefeed-h5api-bff/subject/download');
    for (const [k, v] of Object.entries({ subjectId, se: type === 'series' ? season : 0, ep: type === 'series' ? episode : 0, detailPath: path })) download.searchParams.set(k, String(v));
    const options = { headers: { ...headers, referer: referer.href } };
    const results = await Promise.allSettled([
        request(play.href, options).then(r => readData(r, 'play')),
        fetch(download.href, { ...options, redirect: 'error', signal: AbortSignal.timeout(4000) }).then(r => readData(r, 'download'))
    ]);
    const playData = results[0].status === 'fulfilled' ? results[0].value : {};
    const downloadData = results[1].status === 'fulfilled' ? results[1].value : {};
    const available = [
        ...(Array.isArray(playData.streams) ? playData.streams : []),
        ...(Array.isArray(downloadData.downloads) ? downloadData.downloads : [])
    ];
    const out = [], seen = new Set();
    for (const item of available) {
        if (item?.vipLocked === true || typeof item?.url !== 'string') continue;
        let u;
        try { u = new URL(item.url); } catch { continue; }
        if (u.protocol !== 'https:' || u.username || u.password) continue;
        if (isDeprecationNotice(item.url)) continue;
        const height = parseStreamHeight(item);
        // Per-variant dedupe: height + URL (language is this variant's).
        // URL alone collapsed same-master-URL resolutions into one entry.
        const seenKey = JSON.stringify([height,item.url,item.id,item.videoId,item.language,item.subtitles,item.signCookie]);
        if (seen.has(seenKey)) continue;
        seen.add(seenKey);
        // Signed cookie: the old working version sent this with each stream.
        let signName = '', signValue = '';
        if (typeof item.signCookie === 'string' && item.signCookie && !/[\r\n]/.test(item.signCookie)) {
            const n = String(item.signHeaderKey || 'Cookie');
            if (['cookie', 'authorization'].includes(n.toLowerCase())) { signName = n; signValue = item.signCookie; }
        }
        out.push({ url: item.url, height, referer: referer.href, signName, signValue, videoId: String(item.id ?? item.videoId ?? '') });
        if (out.length >= 200) break;
    }
    return out;
}
/** Subtitle tracks for one subject. The same list serves every quality. */
async function fetchCaptions(subjectId, slug, videoId) {
    if (!videoId || !/^\d{1,40}$/.test(videoId)) return [];
    try {
        const url = new URL(H5 + '/subject/caption');
        for (const [k, v] of Object.entries({ format: 'MP4', id: videoId, subjectId, detailPath: slug })) url.searchParams.set(k, String(v));
        const headers = await getSession();
        const data = await readData(await request(url.href, { headers: { ...headers, referer: SITE + '/play/' + encodeURIComponent(slug) } }), 'caption');
        const seen = new Set(), out = [];
        for (const caption of Array.isArray(data.captions) ? data.captions : []) {
            if (typeof caption?.url !== 'string') continue;
            let address;
            try { address = new URL(caption.url); } catch { continue; }
            if (address.protocol !== 'https:' || address.username || address.password || seen.has(caption.url)) continue;
            seen.add(caption.url);
            // The app reads exactly {url,lang}.
            out.push({ url: caption.url, lang: String(caption.lan || caption.lanCode || caption.lanName || 'und'), label: String(caption.lanName || caption.lan || 'Subtitle') });
        }
        return out;
    } catch (e) {
        console.error('[MovieBox] captions failed: ' + e.message);
        return [];
    }
}
async function fetchStreams(id, type, season, episode) {
    const subject = await fetchSubject(id, type);
    const out = [];
    let fallback = [];
    // Different quality files can have different caption IDs. Fetch captions for
    // every distinct video ID, then combine them for this language variant.
    async function captionsFor(variant, found) {
        const ids = [...new Set(found.map(f => f.videoId).filter(Boolean))];
        const lists = new Array(ids.length); let next = 0;
        await Promise.all(Array.from({length: Math.min(4, ids.length)}, async () => {
            while (next < ids.length) {
                const i = next++;
                lists[i] = await fetchCaptions(variant.id, variant.slug, ids[i]);
            }
        }));
        const seen = new Set(), result = [];
        for (const c of lists.flat()) {
            if (!c || !c.url || seen.has(c.url)) continue;
            seen.add(c.url); result.push(c);
        }
        return result;
    }
    const base = subject.variants[0];
    if (base) {
        try {
            const found = await fetchPlay(base.id, base.slug, type, season, episode);
            if (found.length) {
                fallback = await captionsFor(base, found);
                for (const f of found) out.push({ ...f, language: base.language, subtitles: fallback });
            }
        } catch (e) { console.error('[MovieBox] variant ' + base.id + ' (' + base.language + ') failed: ' + e.message); }
    }
    let cursor = 1;
    await Promise.all(Array.from({ length: Math.min(3, Math.max(1, subject.variants.length - 1)) }, async () => {
        while (cursor < subject.variants.length) {
            const variant = subject.variants[cursor++];
            try {
                const found = await fetchPlay(variant.id, variant.slug, type, season, episode);
                if (found.length) {
                    const own = await captionsFor(variant, found);
                    const captions = [], seen = new Set();
                    for (const c of [...fallback, ...own]) {
                        if (seen.has(c.url)) continue;
                        seen.add(c.url); captions.push(c);
                    }
                    for (const f of found) out.push({ ...f, language: variant.language, subtitles: captions });
                }
            } catch (e) { console.error('[MovieBox] variant ' + variant.id + ' (' + variant.language + ') failed: ' + e.message); }
        }
    }));
    return dedupeStreams(out).sort((a, b) => b.height - a.height);
}
async function getStreams(ctx) {
  try {
    const { tmdbId, type, season, episode } = ctx;
    const details = await ctx.getDetails();
    const primary = [details.title, details.name, details.original_title, details.original_name]
        .filter((t) => typeof t === 'string' && t.trim());
    const aliases = (details.alternative_titles?.titles ?? details.alternative_titles?.results ?? [])
        .map((x) => x && x.title).filter((t) => typeof t === 'string' && t.trim());
    const titles = [...new Set([...primary, ...aliases])];
    if (!primary.length) return [];
    const year = Number(String(details.release_date || details.first_air_date || '').slice(0, 4));
    // Query the main title and year first; aliases are only tried after a miss.
    const keywords = [...new Set([year ? primary[0] + ' ' + year : primary[0], primary[0], ...primary.slice(1), ...aliases].map(x => String(x || '').trim()).filter(Boolean))];
    const req = {title:titles[0], aliases:titles.slice(1), year, type, season, episode};
    const collected=[],successfulRows=new Set();
    const titleLine = type === 'series'
        ? titles[0] + ' S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0') + ' (' + (year || '?') + ')'
        : titles[0] + ' (' + (year || '?') + ')';
    const convert=(found)=>dedupeStreams(found).map(f=>{
        const quality=qualityLabel(f.height),language=f.language||'Unknown audio';
        return {name:'MovieBox ['+language+'] | '+quality,title:titleLine+'\n'+language+' | '+quality+' | MovieBox',url:f.url,quality,height:f.height||0,provider:'MovieBox',language,headers:{'User-Agent':UA,Referer:SITE+'/',...(f.signName?{[f.signName]:f.signValue}:{})},subtitles:f.subtitles??[]};
    });
    for(const keyword of keywords){
      let rows=[];try{rows=await(ctx.withSearch?ctx.withSearch(()=>search(keyword)):search(keyword));}catch(e){console.error('[MovieBox] search failed: '+e.message);continue;}
      const picked=guardWithExactRetries(req,rows.map(x=>({...x,type:x.type==='any'?null:x.type})));
      console.log('[MovieBox] query='+JSON.stringify(keyword)+' accepted='+picked.picked.length+' rejected='+JSON.stringify(picked.rejected));
      for(const candidate of picked.picked){
        const rowKey=JSON.stringify(candidate);if(successfulRows.has(rowKey))continue;
        let found=[];try{found=await fetchStreams(candidate.id,type,type==='series'?Number(season):0,type==='series'?Number(episode):0);}catch(e){console.error('[MovieBox] extraction failed: '+e.message);}
        let result=convert(found);if(ctx.decorateVariants)result=ctx.decorateVariants(result,candidate);
        if(result.length){successfulRows.add(rowKey);collected.push(...result);ctx.emitStreams?.(result);}
      }
      if(picked.picked.length)break;
    }
    return collected;

  } catch (e) {
    // Never throw out of getStreams: return [] so the hub stays up.
    console.error('[MovieBox] getStreams failed: ' + e.message);
    return [];
  }
}
module.exports = {
    id: 'moviebox', name: 'MovieBox', getStreams, search, fetchStreams,
    _internal: { toCatalogItem, extractYear, isDeprecationNotice, rankMatches, languageName, parseStreamHeight, heightFromUrl, heightFromText, qualityLabel, dedupeStreams }
};