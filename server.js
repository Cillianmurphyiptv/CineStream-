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

// One bounded verification probe per provider; never log stream URLs or headers.
const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');
const verificationCache = new Map();
const hostFailures = new Map();
let verificationSlots = 0;
const verificationQueue = [];
async function withVerificationSlot(fn) {
    if (verificationSlots >= 3) await new Promise(resolve => verificationQueue.push(resolve));
    else verificationSlots++;
    try { return await fn(); } finally { const next=verificationQueue.shift();if(next)next();else verificationSlots--; }
}
function publicIPv4(address) {
    if (net.isIP(address) !== 4) return false;
    const [a,b] = address.split('.').map(Number);
    return a!==0 && a!==10 && a!==127 && a<224 && !(a===169&&b===254) &&
        !(a===172&&b>=16&&b<=31) && !(a===192&&b===168) && !(a===100&&b>=64&&b<=127);
}
function streamExpiry(url, ceiling) {
    const now = Date.now();
    try {
        const u = new URL(url);
        for (const name of ['Expires','expires','exp','expiry']) {
            const raw = u.searchParams.get(name);
            if (raw && /^\d{9,13}$/.test(raw)) {
                let value=Number(raw); if(value<1e12)value*=1000;
                if(value>now)ceiling=Math.min(ceiling,value-30000);
            }
        }
    } catch {}
    return ceiling;
}
function cooldownKey(stream) {
    try { const u=new URL(stream.url);return crypto.createHash('sha256').update(JSON.stringify([u.origin,stream.headers&&typeof stream.headers==='object'?stream.headers:{}])).digest('hex'); }
    catch{return '';}
}
function isInCooldown(stream) { const k=cooldownKey(stream),state=k&&hostFailures.get(k);return !!(state&&state.blockedUntil>Date.now()); }
async function verifyTopStream(stream) {
    if (process.env.NODE_ENV === 'test' && typeof globalThis.__streamProbe === 'function') return globalThis.__streamProbe(stream);
    let u;try { u=new URL(stream.url); } catch { return {verified:false,check:'invalid URL'}; }
    if (u.protocol!=='https:' || u.username || u.password || net.isIP(u.hostname)) return {verified:false,check:'URL not eligible for probe'};
    const headers=stream.headers&&typeof stream.headers==='object'?stream.headers:{};
    const secretKey=cooldownKey(stream);
    const cacheKey=crypto.createHash('sha256').update(JSON.stringify([u.href,headers])).digest('hex');
    const cached=verificationCache.get(cacheKey);
    if(cached&&cached.until>Date.now())return {...cached.result,cached:true};
    const host=hostFailures.get(secretKey);
    if(host&&host.blockedUntil>Date.now())return {verified:false,check:'server cooldown after repeated HTTP 403',cooldown:true};
    return withVerificationSlot(async()=>{
      if(isInCooldown(stream))return {verified:false,check:'server cooldown after repeated HTTP 403',cooldown:true};
      let addresses;
      try { addresses=await withTimeout(dns.lookup(u.hostname,{all:true,verbatim:true}),1200,'DNS'); }
      catch { return {verified:false,check:'DNS lookup failed'}; }
      if(!addresses.length||addresses.some(a=>a.family===4&&!publicIPv4(a.address)))return {verified:false,check:'non-public address'};
      const ip=addresses.find(a=>a.family===4&&publicIPv4(a.address));
      if(!ip)return {verified:false,check:'no public IPv4 address'};
      const cleanHeaders={};
      for(const [k,v] of Object.entries(headers))if(typeof v==='string'&&!/[\r\n]/.test(k+v)&&!['host','connection','transfer-encoding'].includes(k.toLowerCase()))cleanHeaders[k]=v;
      cleanHeaders.Range='bytes=0-4095';
      const result=await new Promise(resolve=>{
        let finished=false;
        const finish=value=>{if(!finished){finished=true;resolve(value);}};
        const request=https.request(u,{method:'GET',headers:cleanHeaders,lookup:(_host,opts,cb)=>opts.all?cb(null,[{address:ip.address,family:4}]):cb(null,ip.address,4)},res=>{
          if(res.statusCode===403){res.resume();finish({verified:false,check:'HTTP 403'});return;}
          if(res.statusCode!==200&&res.statusCode!==206){res.resume();finish({verified:false,check:'HTTP '+res.statusCode});return;}
          res.once('data',chunk=>{
            const bytes=Buffer.from(chunk).subarray(0,4096),text=bytes.toString('utf8').trimStart();
            const type=String(res.headers['content-type']||'');
            const media=/^#EXTM3U/.test(text)||/video\//i.test(type)||/^(application\/octet-stream|audio\/)/i.test(type)||bytes.subarray(0,64).includes(Buffer.from('ftyp'));
            finish({verified:!!bytes.length&&media&&!/^<!doctype html|^<html/i.test(text),check:media?'media response':'unrecognised response'});
            res.destroy();
          });
          res.once('end',()=>finish({verified:false,check:'empty response'}));
          res.once('error',()=>finish({verified:false,check:'probe failed'}));
        });
        request.setTimeout(2200,()=>request.destroy());
        request.once('error',()=>finish({verified:false,check:'probe failed'}));
        request.end();
      });
      if(result.check==='HTTP 403'){
        const prior=hostFailures.get(secretKey),count=(prior&&Date.now()-prior.last<30*60*1000?prior.count:0)+1;
        hostFailures.set(secretKey,{count,last:Date.now(),blockedUntil:count>=2?Date.now()+30*60*1000:0});
      } else if(result.verified){
        hostFailures.delete(secretKey);
        const until=streamExpiry(u.href,Date.now()+6*60*60*1000);
        if(until>Date.now())verificationCache.set(cacheKey,{result,until});
      }
      if(verificationCache.size>2000)verificationCache.delete(verificationCache.keys().next().value);
      if(hostFailures.size>2000)hostFailures.delete(hostFailures.keys().next().value);
      return result;
    });
}

// Shared per-instance cap; timed-out queued searches never start later.
const SEARCH_LIMIT=Math.max(1,Number(process.env.SEARCH_CONCURRENCY)||5);
let activeSearches=0;const searchWaiters=[];
async function limitedSearch(fn){
  if(activeSearches>=SEARCH_LIMIT)await new Promise((resolve,reject)=>{
    const waiter={resolve,reject};waiter.timer=setTimeout(()=>{const i=searchWaiters.indexOf(waiter);if(i>=0)searchWaiters.splice(i,1);reject(Error('search queue timed out'));},8000);searchWaiters.push(waiter);
  }); else activeSearches++;
  try{return await fn();}finally{const next=searchWaiters.shift();if(next){clearTimeout(next.timer);next.resolve();}else activeSearches--;}
}
// Preserve distinct audio/quality/server/subtitle variants and exact URL mirrors.
function dedupeVariantStreams(items) {
  const seen=new Set(),out=[];
  for(const item of items||[]){if(!item||!item.url)continue;
    const key=JSON.stringify([item.quality,item.height,item.language,item.audio,item.server,item.source,item.provider,item.subtitles,item.url,item.headers]);
    if(!seen.has(key)){seen.add(key);out.push(item);}
  }return out;
}
function decorateVariants(items, candidate) {
  const text=typeof candidate==='string'?candidate:String(candidate?.title||candidate?.name||candidate?.t||'');
  const languages=['English','Hindi','Tamil','Telugu','Malayalam','Bengali','Kannada','Marathi','Punjabi','Korean','Japanese','Chinese','Spanish','French','German','Arabic','Russian','Portuguese','Italian','Turkish'];
  const names=languages.filter(x=>new RegExp('\\b'+x+'\\b','i').test(text));
  const audio=/\bdual[ ._-]*audio\b/i.test(text)?'Dual Audio':/\bmulti(?:ple)?[ ._-]*audio\b/i.test(text)?'Multi Audio':null;
  const hint=audio?[audio,...names].join(' '):names.join(', ');
  const q=/\b(?:4k|uhd|2160p?)\b/i.test(text)?'4K':/\b(?:fhd|1080p?)\b/i.test(text)?'1080p':/\b(?:hd|720p?)\b/i.test(text)?'720p':null;
  return (items||[]).map(s=>{
    const v={...s};
    if(hint&&(!v.language||/^(unknown(?: audio)?|original|und)$/i.test(v.language))){v.language=hint;v.languageInferred=true;}
    if(audio&&!v.audio)v.audio=audio;
    if(q&&(!v.quality||/^(auto|unknown)$/i.test(v.quality))&&!v.height){v.quality=q;v.height=q==='4K'?2160:parseInt(q);v.qualityInferred=true;}
    return v;
  });
}
/** Runs one provider; never throws. Returns { streams, ms, error? }. */
async function providerRun(provider, ctx, timeoutMs) {
    const t0 = Date.now();
    try {
        const out = await withTimeout(provider.getStreams(ctx), timeoutMs, provider.id);
        const streams = (Array.isArray(out) ? out : []).map((s) => ({ ...s, provider: s.provider || provider.name || provider.id })).filter(s=>!isInCooldown(s));
        if(streams.length){
            const verification=streams[0].verified===true?{verified:true,check:streams[0].check||'provider verified'}:await verifyTopStream(streams[0]);
            streams[0]={...streams[0],verified:verification.verified,check:verification.check};
            if(verification.cooldown)streams.shift();
        }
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
const FIRST_REPLY_MS = Math.max(1, Number(process.env.FIRST_REPLY_MS) || 7000);
const JOB_TTL_MS = 15 * 60 * 1000;
const jobs = new Map();
const runningByKey = new Map();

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
        withSearch: limitedSearch,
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
    const cacheKey = [selected.map(p=>p.id).join('+'),target.type,target.tmdbId,target.season,target.episode].join(':');
    const suppliedJob = query.get('jobId');
    const now=Date.now();
    for(const [id,job] of jobs)if(job.done && now-job.finishedAt>JOB_TTL_MS)jobs.delete(id);
    let job;
    if(suppliedJob){
        job=jobs.get(suppliedJob);
        if(!job || job.key!==cacheKey)return send(res,404,{success:false,error:'JOB_NOT_FOUND',complete:true,partial:true});
        return send(res,200,job.snapshot());
    }
    const hit=CACHE_TTL_MS>0?cache.get(cacheKey):null;
    if(hit&&now<hit.until)return send(res,200,{...hit.body,cached:true});
    job=runningByKey.get(cacheKey);
    if(!job){
        if(inFlight>=MAX_IN_FLIGHT)return send(res,429,{success:false,error:'BUSY',complete:true,partial:true});
        inFlight++;
        const id=crypto.randomBytes(18).toString('base64url');
        const states=new Map(selected.map(p=>[p.id,{status:'pending'}]));
        const ctx=makeCtx(target,typeof tmdbKey==='string'?tmdbKey:undefined);
        job={id,key:cacheKey,done:false,finishedAt:0,states};
        job.snapshot=()=>{
          const streams=[],timings={},errors={},pendingProviders=[],providerDiagnostics={};
          for(const p of selected){
            const state=states.get(p.id);
            if(state.status==='pending'){pendingProviders.push(p.id);streams.push(...(state.streams||[]));providerDiagnostics[p.id]={status:'pending',count:(state.streams||[]).length};continue;}
            timings[p.id]=state.ms;
            if(state.error){streams.push(...(state.streams||[]));errors[p.id]=state.error;providerDiagnostics[p.id]={status:'failed',error:state.error,ms:state.ms,count:(state.streams||[]).length};}
            else {streams.push(...state.streams);providerDiagnostics[p.id]={status:state.streams.length?'ok':'empty',count:state.streams.length,ms:state.ms};}
          }
          return {success:true,tmdbId:target.tmdbId,type:target.type,count:streams.length,streams,
            complete:job.done,pendingProviders,partial:!job.done||Object.keys(errors).length>0,
            jobId:id,providerTimings:timings,providerDiagnostics,...(Object.keys(errors).length?{providerErrors:errors}:{})};
        };
        jobs.set(id,job);runningByKey.set(cacheKey,job);
        job.finished=Promise.all(selected.map(async p=>{
            const localCtx={...ctx,decorateVariants,emitStreams(batch){
              const state=states.get(p.id);if(state.status!=='pending')return;
              const tagged=(batch||[]).map(x=>({...x,provider:x.provider||p.name||p.id}));
              state.streams=dedupeVariantStreams([...(state.streams||[]),...tagged]);
            }};
            const result=await providerRun(p,localCtx,PROVIDER_TIMEOUT_MS);
            const previous=states.get(p.id).streams||[];
            // Final checked copies replace their matching interim unverified copies.
            const final=result.streams||[], finalKeys=new Set(final.map(x=>JSON.stringify([x.url,x.quality,x.height,x.language,x.audio,x.server,x.subtitles,x.headers])));
            const retained=previous.filter(x=>!finalKeys.has(JSON.stringify([x.url,x.quality,x.height,x.language,x.audio,x.server,x.subtitles,x.headers])));
            states.set(p.id,{...result,streams:dedupeVariantStreams([...retained,...final]),status:result.error?'failed':'done'});
        })).then(()=>{
            job.done=true;job.finishedAt=Date.now();runningByKey.delete(cacheKey);
            const body=job.snapshot();
            if(CACHE_TTL_MS>0){
              const allVerified=body.streams.every(x=>x.verified===true);
              let until=Date.now()+(body.streams.length?(allVerified&&!body.partial?6*60*60*1000:CACHE_TTL_MS):15000);
              for(const x of body.streams)until=streamExpiry(x.url,until);
              if(cache.size>500)cache.delete(cache.keys().next().value);
              if(until>Date.now())cache.set(cacheKey,{until,body});
            }
        }).finally(()=>{inFlight--;});
    }
    await Promise.race([job.finished,new Promise(resolve=>setTimeout(resolve,FIRST_REPLY_MS))]);
    return send(res,200,job.snapshot());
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
module.exports = { createServer, start, registry: { loadAll, list: providerList, get: providerGet, run: providerRun }, ...(process.env.NODE_ENV==='test'?{_test:{verifyTopStream,hostFailures,verificationCache,cooldownKey}}:{}) };
if (require.main === module) start();

