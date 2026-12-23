const matchGuard = require('../matching');
const console = (()=>{const c=globalThis.console;const permitted=x=>typeof x==='string'&&/^\[(guard|pick|meta|stream|final)\]/.test(x);return {log:(...a)=>{if(permitted(a[0]))c.log(...a)},warn:()=>{},error:()=>{},debug:()=>{},info:()=>{}}})();

function logGuard(provider,query,rows,result,req) {
  const reasons={};for(const x of [...(result.accepted||[]),...(result.rejected||[])])reasons[x.reason]=(reasons[x.reason]||0)+1;
  const run=req.firstAirYear&&req.lastAirYear?`${req.firstAirYear}-${req.lastAirYear}`:'unknown';
  console.log(`[guard] provider=${provider} query=${JSON.stringify(query)} results=${rows.length} accepted=${result.picked.length} rejected=${result.rejected.length} reasons=${JSON.stringify(reasons)} run=${run}`);
}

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

// ============================================================================
//  providers/castletv.js  -  the Castle TV provider. Edit this file to change Castle.
// ============================================================================
const { createDecipheriv } = require('crypto');
// Extracted from Inside4ndroid/TMDB-Embed-API (MIT) providers/castletv.js

const CASTLE_BASE = 'https://api.hlowb.com';
const PKG = 'com.external.castle';
const CHANNEL = 'IndiaA';
const CLIENT = '1';
const LANG = 'en-US';

const API_HEADERS = {
    'User-Agent': 'okhttp/4.9.3',
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'Keep-Alive',
    'Referer': CASTLE_BASE
};

const PLAYBACK_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
    'Accept': 'video/webm,video/ogg,video/*;q=0.9,application/ogg;q=0.7,audio/*;q=0.6,*/*;q=0.5',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity',
    'Connection': 'keep-alive',
    'Sec-Fetch-Dest': 'video',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Site': 'cross-site',
    'DNT': '1'
};

function castleSafeParse(text) {
    const safe = text.replace(/([:{[,]\s*)(\d{16,})/g, '$1"$2"');
    return JSON.parse(safe);
}

function deriveKey(securityKey) {
    const keyBytes = Buffer.from(securityKey, 'base64');
    const suffix = Buffer.from('T!BgJB', 'utf8');
    const combined = Buffer.concat([keyBytes, suffix]);
    if (combined.length < 16) {
        return Buffer.concat([combined, Buffer.alloc(16 - combined.length, 0)]);
    }
    return combined.subarray(0, 16);
}

function decryptCastle(cipherText, securityKey) {
    const key = deriveKey(securityKey);
    const decipher = createDecipheriv('aes-128-cbc', key, key);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(cipherText, 'base64')),
        decipher.final()
    ]);
    return decrypted.toString('utf8');
}

async function castleRequest(url, options = {}) {
    const res = await fetch(url, {
        ...options,
        headers: { ...API_HEADERS, ...(options.headers || {}) },
        signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
        throw new Error(`[CastleTV] HTTP ${res.status}: ${res.statusText}`);
    }
    return res;
}

async function extractCipher(res) {
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed) throw new Error('[CastleTV] Empty response body');
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed.data && typeof parsed.data === 'string') {
            return parsed.data.trim();
        }
    } catch {
        // Not JSON — raw cipher text
    }
    return trimmed;
}

function unwrap(obj) {
    if (obj && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
        return obj.data;
    }
    return obj;
}

async function getSecurityKey() {
    const url = `${CASTLE_BASE}/v0.1/system/getSecurityKey/1?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}`;
    const res = await castleRequest(url);
    const json = await res.json();
    if (json.code !== 200 || !json.data) {
        throw new Error(`[CastleTV] Security key error: ${JSON.stringify(json)}`);
    }
    return json.data;
}

async function searchCastle(secKey, keyword) {
    const params = new URLSearchParams({
        channel: CHANNEL,
        clientType: CLIENT,
        keyword,
        lang: LANG,
        mode: '1',
        packageName: PKG,
        page: '1',
        size: '30'
    });
    const res = await castleRequest(`${CASTLE_BASE}/film-api/v1.1.0/movie/searchByKeyword?${params}`);
    const cipher = await extractCipher(res);
    return castleSafeParse(decryptCastle(cipher, secKey));
}

async function getCastleDetails(secKey, movieId) {
    const url = `${CASTLE_BASE}/film-api/v1.9.9/movie?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}&movieId=${movieId}&packageName=${PKG}`;
    const res = await castleRequest(url);
    const cipher = await extractCipher(res);
    return castleSafeParse(decryptCastle(cipher, secKey));
}

async function getVideoByLanguage(secKey, movieId, episodeId, languageId, resolution) {
    const body = {
        mode: '1',
        appMarket: 'GuanWang',
        clientType: CLIENT,
        woolUser: 'false',
        apkSignKey: 'ED0955EB04E67A1D9F3305B95454FED485261475',
        androidVersion: '13',
        movieId,
        episodeId,
        languageId,
        isNewUser: 'true',
        resolution: resolution.toString(),
        packageName: PKG
    };
    const url = `${CASTLE_BASE}/film-api/v2.0.1/movie/getVideo2?clientType=${CLIENT}&packageName=${PKG}&channel=${CHANNEL}&lang=${LANG}`;
    const res = await castleRequest(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const cipher = await extractCipher(res);
    return castleSafeParse(decryptCastle(cipher, secKey));
}

async function getVideoShared(secKey, movieId, episodeId, resolution) {
    const body = {
        mode: '1',
        appMarket: 'GuanWang',
        clientType: CLIENT,
        woolUser: 'false',
        apkSignKey: 'ED0955EB04E67A1D9F3305B95454FED485261475',
        androidVersion: '13',
        movieId,
        episodeId,
        isNewUser: 'true',
        resolution: resolution.toString(),
        packageName: PKG
    };
    const url = `${CASTLE_BASE}/film-api/v2.0.1/movie/getVideo2?clientType=${CLIENT}&packageName=${PKG}&channel=${CHANNEL}&lang=${LANG}`;
    const res = await castleRequest(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const cipher = await extractCipher(res);
    return castleSafeParse(decryptCastle(cipher, secKey));
}

function resolutionLabel(res) {
    const map = { 1: '480p', 2: '720p', 3: '1080p', 4: '4K' };
    return map[res] || `${res}p`;
}

const KNOWN_HEIGHTS = new Set([240, 360, 480, 540, 576, 720, 1080, 1440, 2160]);

function knownHeight(value) {
    const n = Number(value);
    return Number.isFinite(n) && KNOWN_HEIGHTS.has(n) ? n : null;
}

// Real height from a URL path, e.g. /720/index.m3u8, /720p/, 1280x720, _720_.
// Castle often labels every variant "1080p" while the path carries the truth,
// so the URL is checked before any label. Query string is ignored (tokens
// can contain misleading numbers).
function heightFromUrl(url) {
    if (!url) return null;
    let path = String(url);
    try { path = new URL(path).pathname; } catch { path = path.split(/[?#]/)[0]; }
    // WxH form first: 1920x1080, 1280x720, 854x480
    for (const m of path.matchAll(/(\d{3,4})\s*[xX]\s*(\d{3,4})/g)) {
        const h = knownHeight(m[2]);
        if (h) return h;
    }
    // Path segment that is exactly a height, optionally with p: /720/ /1080p/
    for (const seg of path.split('/')) {
        const m = /^(\d{3,4})p?$/i.exec(seg.trim());
        if (m) {
            const h = knownHeight(m[1]);
            if (h) return h;
        }
    }
    // Height bounded by separators: -720- _480. .1080p.
    for (const m of path.matchAll(/[-_.](\d{3,4})p?(?=[-_.\/]|$)/gi)) {
        const h = knownHeight(m[1]);
        if (h) return h;
    }
    return null;
}

// Height from a text label/description, e.g. "720p", "HD 720", "1280x720", "4K".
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

function resolutionNumToHeight(num) {
    const n = Number(num);
    const map = { 1: 480, 2: 720, 3: 1080, 4: 2160 };
    if (map[n]) return map[n];
    return knownHeight(n); // some entries carry the real height, e.g. 720
}

function heightToLabel(height) {
    if (!height) return null;
    return height >= 2160 ? '4K' : `${height}p`;
}

// Order matters: real URL height first, then the entry's own resolution
// number, then the (often wrong, all-"1080p") description, then the
// requested resolution as a last resort.
function streamQuality(url, description, resolutionNum, defaultQual) {
    const height =
        heightFromUrl(url) ||
        resolutionNumToHeight(resolutionNum) ||
        heightFromText(description) ||
        heightFromText(defaultQual);
    return heightToLabel(height) || defaultQual;
}

function qualityHeight(label) {
    return heightFromText(label);
}

function formatSize(bytes) {
    if (typeof bytes !== 'number' || bytes <= 0) return 'Unknown';
    if (bytes > 1000000000) return `${(bytes / 1000000000).toFixed(2)} GB`;
    return `${(bytes / 1000000).toFixed(0)} MB`;
}

function buildCastleStreams(raw, langLabel, titleLine, resolution) {
    const data = unwrap(raw);
    if (!data.videoUrl && !((data.videos || []).length)) return [];

    const defaultQual = resolutionLabel(resolution);

    const subtitles = (data.subtitles || [])
        .filter((s) => typeof s.url === 'string' && s.url.length > 0)
        .map((s, i) => ({
            url: s.url.replace(/ /g, '%20'),
            lang: s.abbreviate || s.title || 'Unknown',
            id: `castle-${s.languageId || s.abbreviate || i}`
        }));

    const streams = [];

    if (data.videos && data.videos.length > 0) {
        // Dedupe by language + quality + URL. Keying on URL alone collapsed
        // different resolutions that share one master URL into a single
        // (1080p) entry.
        const seen = new Set();
        for (const v of data.videos) {
            const videoUrl = v.url || data.videoUrl;
            if (!videoUrl) continue;
            const resNum = Number(v.resolution) || 0;
            const qual = streamQuality(
                videoUrl,
                v.resolutionDescription,
                resNum,
                defaultQual
            );
            const key = `${langLabel}|${qual}|${videoUrl}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const nameTag = langLabel ? `CastleTV ${langLabel}` : 'CastleTV';
            streams.push({
                name: `${nameTag} | ${qual}`,
                title: `${titleLine}\n${qual} | ${formatSize(v.size)} | Castle`,
                url: videoUrl,
                quality: qual,
                height: qualityHeight(qual),
                provider: 'CastleTV', language: langLabel || 'Unknown audio',
                headers: PLAYBACK_HEADERS,
                ...(subtitles.length ? { subtitles } : {})
            });
        }
    } else {
        const videoUrl = data.videoUrl;
        if (!videoUrl) return [];
        const qual = streamQuality(videoUrl, data.resolutionDescription, 0, defaultQual);
        const nameTag = langLabel ? `CastleTV ${langLabel}` : 'CastleTV';
        streams.push({
            name: `${nameTag} | ${qual}`,
            title: `${titleLine}\n${qual} | ${formatSize(data.size)} | Castle`,
            url: videoUrl,
            quality: qual,
            height: qualityHeight(qual),
            provider: 'CastleTV', language: langLabel || 'Unknown audio',
            headers: PLAYBACK_HEADERS,
            ...(subtitles.length ? { subtitles } : {})
        });
    }

    return streams;
}

function pickPreferredTracks(tracks) {
    if (!tracks || !tracks.length) return tracks || [];
    return tracks; // Query every advertised language, not just individual-video tracks.
}

async function getCastletvStreams(ctx) {
    const { tmdbId, type, season: seasonNum, episode: episodeNum } = ctx;
    console.log(`[CastleTV] Fetching streams for TMDB ID: ${tmdbId}, Type: ${type}`);

    try {
        const details = await ctx.getDetails();
        const title = (details && (details.title || details.name)) || '';
        const year = (details && (details.release_date || details.first_air_date || '').slice(0, 4)) || null;
        if (!title) {
            console.log(`[CastleTV] No TMDB title resolved for ${tmdbId}`);
            return [];
        }

        const season = seasonNum ?? 1;
        const episode = episodeNum || 1;
        const titleLine = type === 'series'
            ? `${title} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}${year ? ` (${year})` : ''}`
            : `${title}${year ? ` (${year})` : ''}`;

        const secKey = await getSecurityKey();

        const aliases = details.alternative_titles?.titles || details.alternative_titles?.results || [];
        const titles = [...new Set([title, details.original_title, details.original_name,
            ...aliases.map(a => a && (a.title || a.name))].filter(Boolean))];
        const queries = [...new Set([year ? `${title} ${year}` : title, ...titles.slice(0, 4)])];
        const req = {title, aliases: titles.slice(1), type, year: Number(year) || null, season, episode, firstAirYear:type==='series'?(ctx.firstAirYear||Number(String(details.first_air_date||'').slice(0,4))||null):null,lastAirYear:type==='series'?(ctx.lastAirYear||Number(String(details.last_air_date||'').slice(0,4))||null):null};
        const attempted = new Set();
        const extractSelected = async (candidate) => {
          const match=candidate.row;
          try {
        const castleId = (match.id || match.redirectId || match.redirectIdStr || '').toString();
        if (!castleId) return [];

        let castleDetails = await getCastleDetails(secKey, castleId);
        const metadata=unwrap(castleDetails);
        if(!matchGuard.metaIdentityOk(req,candidate,metadata,true)){
          console.log('[meta] provider=castletv accepted=0 rejected=1 reason=identity');return [];
        }
        console.log('[meta] provider=castletv accepted=1 rejected=0');
        let activeId = castleId;

        if (type === 'series') {
            const seasons = (unwrap(castleDetails).seasons || []);
            const seasonEntry = seasons.find((s) => Number(s.number) === season);
            if (seasons.length && !seasonEntry) return [];
            if (seasonEntry && seasonEntry.movieId && seasonEntry.movieId.toString() !== castleId) {
                castleDetails = await getCastleDetails(secKey, seasonEntry.movieId.toString());
                activeId = seasonEntry.movieId.toString();
            }
        }

        const episodes = (unwrap(castleDetails).episodes || []);
        let episodeId = null;

        if (type === 'series') {
            const ep = episodes.find((e) => Number(e.number) === episode);
            episodeId = ep && ep.id ? ep.id.toString() : null;
        } else {
            episodeId = episodes[0] && episodes[0].id ? episodes[0].id.toString() : null;
        }

        if (!episodeId) {
            console.log(`[CastleTV] No episode found (${season}/${episode})`);
            return [];
        }

        const epEntry = episodes.find((e) => e.id && e.id.toString() === episodeId);
        const allTracks = (epEntry && epEntry.tracks) || [];
        const tracks = pickPreferredTracks(allTracks);

        const streams = [];
        // Dedupe by name (language + quality) + URL, never URL alone:
        // the same master URL returned for 1080/720/480 requests, or for
        // two languages, must keep every quality/language entry.
        const seenStreams = new Set();
        const pushUnique = (stream) => {
            const key = JSON.stringify([stream.name,stream.language,stream.audio,stream.quality,stream.url,stream.headers,stream.subtitles]);
            if (seenStreams.has(key)) return;
            seenStreams.add(key);
            streams.push(stream);
        };

        if (tracks.length > 0) {
            const langJobs = tracks.map((track) =>
                Promise.allSettled(
                    [4, 3, 2, 1].map((resolution) =>
                        getVideoByLanguage(secKey, activeId, episodeId, String(track.languageId), resolution)
                            .then((raw) => ({ raw, resolution, track }))
                    )
                )
            );
            const allResults = await Promise.all(langJobs);

            for (const trackResults of allResults) {
                for (const r of trackResults) {
                    if (r.status !== 'fulfilled') continue;
                    const { raw, resolution, track } = r.value;
                    const langLabel = `[${track.languageName || track.abbreviate || 'Unknown'}]`;
                    for (const s of buildCastleStreams(raw, langLabel, titleLine, resolution)) {
                        pushUnique(s);
                    }
                }
            }
        }

        {
            const sharedResults = await Promise.allSettled(
                [4, 3, 2, 1].map((resolution) =>
                    getVideoShared(secKey, activeId, episodeId, resolution)
                        .then((raw) => ({ raw, resolution }))
                )
            );
            for (const r of sharedResults) {
                if (r.status !== 'fulfilled') continue;
                const { raw, resolution } = r.value;
                for (const s of buildCastleStreams(raw, '', titleLine, resolution)) {
                    if (!streams.some(x => x.url === s.url && x.quality === s.quality)) pushUnique(s);
                }
            }
        }

        console.log(`[CastleTV] Got ${streams.length} stream(s) for "${title}"`);
        return streams;
          } catch (e) { console.error('[CastleTV] selected title failed: ' + e.message); return []; }
        };
        for (const keyword of queries) {
          let rows=[];
          try { rows=unwrap(await (ctx.withSearch?ctx.withSearch(()=>searchCastle(secKey,keyword)):searchCastle(secKey,keyword))).rows||[]; }
          catch(e){console.error('[CastleTV] search failed: '+e.message);continue;}
          const seen = new Set();
          const adapted=rows.map(r=>{
            let y=Number(String(r.releaseDate||r.year||'').match(/(?:19|20)\d{2}/)?.[0])||0;
            if(!y&&r.publishTime){let v=Number(r.publishTime);if(v>0&&v<100000000000)v*=1000;const d=new Date(v);if(Number.isFinite(d.getTime()))y=d.getUTCFullYear();}
            return {title:r.title||r.name,id:String(r.id||r.redirectId||r.redirectIdStr||''),type:Number(r.movieType)===1?'series':Number(r.movieType)===2?'movie':null,year:y||null,row:r};
          }).filter(r=>r.id);
          const picked=guardWithExactRetries(req,adapted);
          logGuard('castletv',keyword,adapted,picked,req);
          const collected=[],successfulRows=new Set();
          let pickIndex=0;for(const candidate of picked.picked){
            pickIndex++;const rowKey=JSON.stringify(candidate);if(successfulRows.has(rowKey)){console.log(`[pick] provider=castletv index=${pickIndex} skipped=already-seen`);continue;}
            let streams=await extractSelected(candidate);
            if(ctx.decorateVariants)streams=ctx.decorateVariants(streams,candidate);
            console.log(`[pick] provider=castletv index=${pickIndex} streams=${streams.length}`);if(streams.length){successfulRows.add(rowKey);collected.push(...streams);ctx.emitStreams?.(streams);}
          }
          if(picked.picked.length)return collected;
        }
        return [];
    } catch (err) {
        // Never throw out of getStreams: a provider failure must return []
        // so the hub stays up and other providers still answer.
        console.error(`[CastleTV] Error: ${err.message}`);
        return [];
    }
}

module.exports = { id: 'castletv', name: 'CastleTV', getStreams: getCastletvStreams };