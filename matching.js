// matching.js - CineStream ADDON matching code, complete standalone copy
// Taken from the Beta app addon matching (AddonRuntimePrelude), 2026-12-22.
// Improved 2026-12-22: non-Latin titles, apostrophes, trailing article,
// part/number words, year tolerance, abbreviations, site junk, season/
// episode ranges, explain reasons, short titles need a year.
// Fix2 2026-12-22: reject words that are part of the real
// title do not reject; leading junk stripped from a
// candidate needs an exact year; a real leading title
// word (Free Guy, Hindi Medium) missing in the candidate
// never matches.
// This is the addon matching code, not the separate DirectMatchGuard.java.
//
// HOW TO USE IN GITLAB / RENDER (for the coding agent):
//   const { pickCandidates } = require('./matching');
//   const picked = pickCandidates(request, searchResults);
//   // Fetch stream links ONLY for picked. Empty list = no exact match,
//   // do not guess and do not fetch links for every candidate.
//   // For logging: pickWithReasons(request, searchResults) returns
//   // { picked: [...], rejected: [{ title, reason }] }.
//
// request shape:
//   { title, aliases: [], originalTitle, type: 'movie' or 'series',
//     year, firstAirYear, seasonYear, tmdbId, imdbId, season, episode }
//   firstAirYear / seasonYear are optional, series only: a candidate
//   year matching either one (or a candidate range containing one)
//   counts as a year match.
//
// candidate shape (one search result from a provider):
//   { title (or name), year, type, link (or url), tmdbId, imdbId,
//     quality, language, server }
//
// ID NAMESPACE: a provider's own numeric `id` is NOT a TMDB id and
// is never compared as one. A bare `tmdbId`/`imdbId` field is not
// provenance either (it may be copied from the request), and
// neither is a candidate-supplied idProvenance claim, a different
// script, or stray punctuation (V3). Identity is proved by the
// main title matching the request/trusted alias, or by an
// app-verified mapping on the REQUEST, e.g.
// verifiedIdMappings: [{ tmdbId: 19995, link: '<candidate link>' }]
// (or provider + providerId binding; a providerId,
// provider+title, or title alone binds nothing). Put the provider page link in
// `link`/`url` and its own id in e.g. `providerId`.
// Match guard 2026-12-22: non-Latin combining marks preserved
// (kal != kaal, dangal != dagal in Devanagari), no reordered-word
// or dropped-subtitle identity, year tolerance 1-2 only with
// strong evidence and no competing remake, contradictory
// season/episode evidence rejects, no candidate cap, same URL
// variants kept.
//
// Rules kept from the app: loose on style, strict on identity.
// The/A/An, quality words and dropped subtitles may differ. Wrong
// title, wrong year, wrong type, sequel, or wrong TMDB/IMDb id rejects.
// Missing year is unknown: allowed except for short/common
// titles, and never preferred over a dated identical entry.
// Season 0 specials stay separate (seasonOf).
// Rhino-safe __norm (same code as Beta prelude):
// NFC canonical normalization first (host bridge in
// Rhino, String.normalize in Node), fullwidth ASCII
// folded, Unicode letters/digits kept, Latin accents
// folded, apostrophes deleted, Indic/Arabic combining
// marks preserved (kal != kaal). No unicode property
// escapes: Rhino 1.7.15 parses this file as-is.
// Surrogate pairs pass through as both UTF-16 units.
var __ACCENT = {};
(function () {
  var groups = {
    a: '\u00e0\u00e1\u00e2\u00e3\u00e4\u00e5\u0101\u0103\u0105',
    c: '\u00e7\u0107\u0109\u010b\u010d',
    d: '\u010f\u0111\u00f0',
    e: '\u00e8\u00e9\u00ea\u00eb\u0113\u0115\u0117\u0119\u011b',
    g: '\u011d\u011f\u0121\u0123',
    h: '\u0125\u0127',
    i: '\u00ec\u00ed\u00ee\u00ef\u0129\u012b\u012d\u012f\u0131',
    j: '\u0135',
    k: '\u0137',
    l: '\u013a\u013c\u013e\u0140\u0142',
    n: '\u00f1\u0144\u0146\u0148\u014b',
    o: '\u00f2\u00f3\u00f4\u00f5\u00f6\u00f8\u014d\u014f\u0151',
    r: '\u0155\u0157\u0159',
    s: '\u015b\u015d\u015f\u0161\u0219',
    t: '\u0163\u0165\u0167\u021b',
    u: '\u00f9\u00fa\u00fb\u00fc\u0169\u016b\u016d\u016f\u0171\u0173',
    y: '\u00fd\u00ff\u0177',
    z: '\u017a\u017c\u017e',
    ae: '\u00e6', oe: '\u0153', ss: '\u00df',
    th: '\u00fe'
  };
  for (var base in groups) {
    var chars = groups[base];
    for (var i = 0; i < chars.length; i++) {
      __ACCENT[chars.charAt(i)] = base;
    }
  }
})();
function __isCombining(code) {
  return (code >= 0x0300 && code <= 0x036f)
    || (code >= 0x1ab0 && code <= 0x1aff)
    || (code >= 0x1dc0 && code <= 0x1dff)
    || (code >= 0x20d0 && code <= 0x20ff)
    || (code >= 0xfe20 && code <= 0xfe2f);
}
// Canonical Unicode equivalence (V3): NFC via the
// app's narrow host.normalizeUnicode bridge in Rhino
// (java.text.Normalizer), String.normalize in Node.
// Fullwidth ASCII/space fold to ASCII first (width
// compatibility only). Indic/Arabic marks are kept by
// __norm below: kal != kaal, dangal != dagal, while
// canonically equivalent spellings compare equal.
function __canonicalTitleText(s) {
  var raw = String(s || '');
  var folded = '';
  for (var i = 0; i < raw.length; i++) {
    var code = raw.charCodeAt(i);
    if (code >= 0xff01 && code <= 0xff5e) {
      folded += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3000) {
      folded += ' ';
    } else {
      folded += raw.charAt(i);
    }
  }
  try {
    if (typeof host !== 'undefined' && host
        && typeof host.normalizeUnicode === 'function') {
      return String(host.normalizeUnicode(folded));
    }
  } catch (e) {}
  try {
    if (folded.normalize) return folded.normalize('NFC');
  } catch (e2) {}
  return folded;
}
function __norm(s) {
  var raw = __canonicalTitleText(
    String(s || '').toLowerCase());
  var out = '';
  for (var i = 0; i < raw.length; i++) {
    var ch = raw.charAt(i);
    var code = raw.charCodeAt(i);
    if (ch === '&') { out += ' and '; continue; }
    if (ch === "'" || code === 0x2018 || code === 0x2019
        || code === 0x02bc || ch === '`' || code === 0x00b4) {
      continue;
    }
    if (__isCombining(code)) continue;
    if (__ACCENT[ch]) { out += __ACCENT[ch]; continue; }
    if ((ch >= 'a' && ch <= 'z')
        || (ch >= '0' && ch <= '9')) { out += ch; continue; }
    // Keep non-Latin letters/digits and their combining
    // marks (Devanagari matras/anusvara, Arabic vowel
    // marks: kal != kaal, dangal != dagal), plus ZWNJ/
    // ZWJ which join Indic/Arabic-script words. Drop
    // punctuation blocks as separators. No ASCII fallback.
    if (code === 0x200c || code === 0x200d) {
      out += ch; continue;
    }
    if (code >= 0x00aa
        && !(code >= 0x2000 && code <= 0x2bff)
        && !(code >= 0x3000 && code <= 0x303f)
        && !(code >= 0xff01 && code <= 0xff0f)
        && !(code >= 0xff1a && code <= 0xff20)
        && !(code >= 0xff3b && code <= 0xff40)
        && !(code >= 0xff5b && code <= 0xff65)
        && code !== 0x00d7 && code !== 0x00f7) {
      out += ch; continue;
    }
    out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}
function __year(s) {
  var m = /(19|20)\d\d/.exec(String(s || ''));
  return m ? parseInt(m[0], 10) : 0;
}
function __yearRangeIn(s) {
  var m = /((?:19|20)\d\d)\s*[-\u2013\u2014]\s*((?:19|20)\d\d)/
    .exec(String(s || ''));
  if (!m) return null;
  var from = parseInt(m[1], 10), to = parseInt(m[2], 10);
  return from <= to ? { from: from, to: to } : null;
}
function __wantedYears(req) {
  var out = [], values = [req && req.year];
  if (__typeOf(req && req.type) === 'series') {
    values.push(req && req.firstAirYear, req && req.seasonYear,
      req && req.runYears && req.runYears[0]);
  }
  values.forEach(function (y) {
    var n = __year(y);
    if (n && out.indexOf(n) < 0) out.push(n);
  });
  return out;
}
// A series run is accepted only with both real endpoints and explicit series type.
function __seriesRun(req, c, titleScore, info) {
  if (__typeOf(req && req.type) !== 'series' || titleScore < 96
      || __knownTypes(c).indexOf('series') < 0
      || __typeContradicts(req, c)) return null;
  var years = req && req.runYears;
  var first = __year(req && req.firstAirYear)
    || __year(years && years[0]);
  var last = __year(req && req.lastAirYear)
    || __year(years && years[1]);
  if (!first || !last || last <= first || !info.year
      || info.year < first || info.year > last) return null;
  return { first: first, last: last };
}
function __candYearInfo(c) {
  var field = c && (c.year || c.releaseDate
    || c.release_date || c.releaseYear
    || c.release_year);
  var range = __yearRangeIn(field)
    || __yearRangeIn(c && (c.title || c.name));
  var year = __year(field);
  if (!year && range) year = range.from;
  return { year: year, range: range };
}
function __yearRelation(wanted, info) {
  if (!wanted.length || (!info.year && !info.range)) {
    return { known: false, exact: false, diff: -1, want: 0 };
  }
  var best = null;
  wanted.forEach(function (w) {
    var diff;
    if (info.range && w >= info.range.from
        && w <= info.range.to) {
      diff = 0;
    } else if (info.range) {
      diff = w < info.range.from
        ? info.range.from - w : w - info.range.to;
    } else {
      diff = Math.abs(info.year - w);
    }
    if (!best || diff < best.diff) {
      best = { known: true, exact: diff === 0,
               diff: diff, want: w };
    }
  });
  return best;
}
var __RELEASE_TOKENS = { '480p': 1, '720p': 1,
  '1080p': 1, '2160p': 1, '360p': 1, '4k': 1, '8k': 1,
  uhd: 1, hd: 1, fhd: 1, webrip: 1, web: 1, dl: 1,
  webdl: 1, bluray: 1, brrip: 1, bdrip: 1, dvdrip: 1,
  dvd: 1, hdrip: 1, hdcam: 1, camrip: 1, cam: 1,
  hdts: 1, hdtv: 1, x264: 1, x265: 1, xvid: 1,
  divx: 1, hevc: 1, aac: 1, mp4: 1, mkv: 1, avi: 1,
  proper: 1, repack: 1, extended: 1, unrated: 1,
  remastered: 1, dual: 1, audio: 1, dubbed: 1,
  subbed: 1, esub: 1, subs: 1, subtitles: 1, multi: 1,
  hindi: 1, english: 1, tamil: 1, telugu: 1,
  malayalam: 1, kannada: 1, bengali: 1, marathi: 1,
  punjabi: 1, urdu: 1, complete: 1, hdr: 1, atmos: 1,
  dolby: 1, predvd: 1, hq: 1,
  download: 1, watch: 1, online: 1, free: 1, uncut: 1,
  imax: 1, org: 1, collection: 1,
  nf: 1, amzn: 1, dsnp: 1, hmax: 1, atvp: 1, ts: 1,
  tc: 1, rip: 1, brip: 1, webhd: 1,
  korean: 1, japanese: 1, chinese: 1, french: 1,
  spanish: 1, arabic: 1, thai: 1, turkish: 1,
  russian: 1, german: 1, italian: 1, portuguese: 1,
  hin: 1, eng: 1 };
var __JUNK_PHRASES = [
  ['full', 'movie'], ['full', 'film'],
  ['web', 'series'], ['directors', 'cut'],
  ['director', 'cut']
];
var __REJECT_PHRASES = [
  ['trailer'], ['teaser'], ['making', 'of'],
  ['behind', 'the', 'scenes'], ['recap'], ['review'],
  ['reaction'], ['soundtrack'], ['sample']
];
function __phraseIn(tokens, phrase) {
  for (var i = 0; i + phrase.length <= tokens.length; i++) {
    var hit = true;
    for (var j = 0; j < phrase.length; j++) {
      if (tokens[i + j] !== phrase[j]) { hit = false; break; }
    }
    if (hit) return true;
  }
  return false;
}
// Reject phrase in a candidate title, or ''. A phrase
// that is part of the requested title or an alias is
// NOT a reject reason: "Trailer Park Boys" and "Chain
// Reaction" are real titles. "Avatar Official Trailer"
// for a request "Avatar" still rejects.
function __rejectPhrase(title, req) {
  var tokens = __norm(title).split(' ')
    .filter(function (t) { return t; });
  var reqTokens = [];
  if (req) {
    __reqTitles(req).forEach(function (w) {
      reqTokens.push(__norm(w.raw).split(' ')
        .filter(function (t) { return t; }));
    });
  }
  for (var p = 0; p < __REJECT_PHRASES.length; p++) {
    var phrase = __REJECT_PHRASES[p];
    if (!__phraseIn(tokens, phrase)) continue;
    var inRequest = reqTokens.some(function (t) {
      return __phraseIn(t, phrase);
    });
    if (!inRequest) return phrase.join(' ');
  }
  return '';
}
function __isReleaseToken(t) {
  return !!__RELEASE_TOKENS[t]
    || /^\d{3,4}p$/.test(t)
    || /^\d{3,4}x\d{3,4}$/.test(t);
}
var __NUMBER_WORDS = { one: 1, two: 2, three: 3,
  four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20 };
var __ABBREV = { dr: 'doctor', mr: 'mister',
  mrs: 'missus', st: 'saint', vs: 'versus' };
var __PART_ROMAN = { i: 1, ii: 2, iii: 3, iv: 4,
  v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
function __equivTokens(tokens) {
  return tokens.map(function (t, i) {
    if (t === 'pt') return 'part';
    if (i > 0 && (tokens[i - 1] === 'part'
        || tokens[i - 1] === 'pt')
        && __PART_ROMAN[t]) {
      return String(__PART_ROMAN[t]);
    }
    if (__NUMBER_WORDS[t] && __NUMBER_WORDS[t] <= 20) {
      return String(__NUMBER_WORDS[t]);
    }
    if (__ABBREV[t]) return __ABBREV[t];
    if (t === 'v' && i > 0 && i < tokens.length - 1) {
      return 'versus';
    }
    return t;
  });
}
function __seasonMarkerEnd(t) {
  var n = t.length, last = t[n - 1], prev = t[n - 2];
  if (/^s\d{1,2}$/.test(last)
      || /^s\d{1,2}e\d{1,3}$/.test(last)
      || /^e\d{1,3}$/.test(last)) return 1;
  if (last === 'specials') return 1;
  if (/^\d{1,3}$/.test(last) && n > 2
      && (prev === 'season' || prev === 'seasons'
        || prev === 'series' || prev === 'episode'
        || prev === 'episodes' || prev === 'ep')) return 2;
  if (/^\d{1,3}$/.test(last) && n > 3
      && /^\d{1,3}$/.test(prev)
      && (t[n - 3] === 'season' || t[n - 3] === 'seasons'
        || t[n - 3] === 'episode'
        || t[n - 3] === 'episodes')) return 3;
  if (last === 'season' && n > 2
      && /^\d{1,2}(st|nd|rd|th)$/.test(prev)) return 2;
  return 0;
}
function __seasonMarkerStart(t) {
  if (t.length < 2) return 0;
  if (/^s\d{1,2}$/.test(t[0])
      || /^s\d{1,2}e\d{1,3}$/.test(t[0])) return 1;
  if (t.length > 2
      && (t[0] === 'season' || t[0] === 'series')
      && /^\d{1,2}$/.test(t[1])) return 2;
  return 0;
}
// Cleaned title plus the junk/language words stripped
// from its START, in order. Leading stripped words are
// tracked because they are ambiguous: "Download Avatar"
// is Avatar with site junk, but "Free Guy" is a real
// title whose first word happens to be a junk word.
function __cleanTitleInfo(g) {
  var tokens = __equivTokens(
    g.split(' ').filter(function (t) { return t; }));
  var leading = [];
  // "The Free Guy" / "The Hindi Medium": the article
  // hides the leading word; drop it (not junk) so the
  // real leading word is seen.
  if (tokens.length > 2
      && (tokens[0] === 'the' || tokens[0] === 'a'
        || tokens[0] === 'an')
      && (__isReleaseToken(tokens[1])
        || __JUNK_PHRASES.some(function (phrase) {
          return phrase.every(function (w, i) {
            return tokens[1 + i] === w;
          });
        }))) {
    tokens.shift();
  }
  var changed = true;
  while (changed && tokens.length > 1) {
    changed = false;
    for (var p = 0; p < __JUNK_PHRASES.length; p++) {
      var phrase = __JUNK_PHRASES[p];
      if (tokens.length > phrase.length
          && phrase.every(function (w, i) {
            return tokens[i] === w;
          })) {
        leading = leading.concat(phrase);
        tokens = tokens.slice(phrase.length);
        changed = true;
      }
      if (tokens.length > phrase.length
          && phrase.every(function (w, i) {
            return tokens[tokens.length - phrase.length + i] === w;
          })) {
        tokens = tokens.slice(0, tokens.length - phrase.length);
        changed = true;
      }
    }
    if (tokens.length > 1 && __isReleaseToken(tokens[0])) {
      leading.push(tokens[0]);
      tokens.shift(); changed = true;
    }
    if (tokens.length > 1
        && __isReleaseToken(tokens[tokens.length - 1])) {
      tokens.pop(); changed = true;
    }
    var endMark = __seasonMarkerEnd(tokens);
    if (endMark && tokens.length > endMark) {
      tokens = tokens.slice(0, tokens.length - endMark);
      changed = true;
    }
    var startMark = __seasonMarkerStart(tokens);
    if (startMark && tokens.length > startMark) {
      tokens = tokens.slice(startMark);
      changed = true;
    }
  }
  return { cleaned: tokens.join(' '), leading: leading };
}
function __cleanTitle(g) {
  return __cleanTitleInfo(g).cleaned;
}
// Leading-word verdict for one wanted/candidate title
// pair. '' = fine. 'missing' = the wanted title starts
// with a junk/language word that is part of its real
// name ("Free Guy", "Hindi Medium", "Russian Doll")
// and the candidate does not carry that same word at
// its start: never a match, any year. 'exact-year' =
// the candidate matches only because extra junk words
// were stripped from its start ("Download Avatar",
// "Hindi Avatar"): accept only on an exact year match,
// never missing or 1-2 years off. Trailing junk is not
// affected ("Avatar Hindi" keeps working as before).
function __leadingVerdict(wRaw, gRaw, wantedYears, gy) {
  var wLead = __cleanTitleInfo(__norm(wRaw)).leading;
  var gLead = __cleanTitleInfo(__norm(gRaw)).leading;
  if (wLead.length) {
    var suffix = gLead.slice(gLead.length - wLead.length);
    var same = suffix.length === wLead.length
      && suffix.every(function (t, i) {
        return t === wLead[i];
      });
    if (!same) return 'missing';
    gLead = gLead.slice(0, gLead.length - wLead.length);
  }
  if (gLead.length) {
    var exact = !!(gy && (wantedYears || []).indexOf(gy) >= 0);
    if (!exact) return 'exact-year';
  }
  return '';
}
function __stripArticle(cleaned) {
  var t = cleaned.split(' ').filter(function (x) { return x; });
  if (t.length < 2) return cleaned;
  var allArticle = t.every(function (x) {
    return x === 'the' || x === 'a' || x === 'an';
  });
  if (allArticle) return cleaned;
  if (t[0] === 'the' || t[0] === 'a' || t[0] === 'an') {
    return t.slice(1).join(' ');
  }
  var last = t[t.length - 1];
  if (last === 'the' || last === 'a' || last === 'an') {
    return t.slice(0, -1).join(' ');
  }
  return cleaned;
}
var __ROMAN = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6,
  vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12 };
function __romanForm(cleaned) {
  var t = cleaned.split(' ');
  if (t.length < 2) return cleaned;
  var changed = false;
  for (var i = 1; i < t.length; i++) {
    if (__ROMAN[t[i]]) {
      t[i] = String(__ROMAN[t[i]]);
      changed = true;
    }
  }
  return changed ? t.join(' ') : cleaned;
}
function __partInfo(cleaned) {
  var t = cleaned.split(' ').filter(function (x) { return x; });
  for (var i = 0; i + 1 < t.length; i++) {
    if (t[i] === 'part' && /^\d{1,2}$/.test(t[i + 1])) {
      var base = t.slice(0, i).concat(t.slice(i + 2));
      if (base.length) {
        return { base: base.join(' '),
                 part: parseInt(t[i + 1], 10) };
      }
    }
  }
  return { base: cleaned, part: 0 };
}
function __titleForms(cleaned, evidenceYears) {
  var forms = [];
  function add(f) {
    if (f && forms.indexOf(f) < 0) forms.push(f);
  }
  add(cleaned);
  add(__stripArticle(cleaned));
  var tokens = cleaned.split(' ');
  if (tokens.length > 1) {
    var last = tokens[tokens.length - 1];
    if (/^(19|20)\d\d$/.test(last)
        && (evidenceYears || []).indexOf(
             parseInt(last, 10)) >= 0) {
      var base = tokens.slice(0, -1).join(' ');
      add(base);
      add(__stripArticle(base));
    }
  }
  if (tokens.length > 2) {
    var y1 = tokens[tokens.length - 2];
    var y2 = tokens[tokens.length - 1];
    if (/^(19|20)\d\d$/.test(y1) && /^(19|20)\d\d$/.test(y2)
        && parseInt(y1, 10) <= parseInt(y2, 10)
        && (evidenceYears || []).some(function (y) {
          return y >= parseInt(y1, 10)
            && y <= parseInt(y2, 10);
        })) {
      var rangeBase = tokens.slice(0, -2).join(' ');
      add(rangeBase);
      add(__stripArticle(rangeBase));
    }
  }
  return forms;
}
function __colonParts(raw, evidenceYears) {
  var s = String(raw || '');
  var idx = s.indexOf(':');
  if (idx < 0) return null;
  var main = __cleanTitle(__norm(s.slice(0, idx)));
  var sub = __cleanTitle(__norm(s.slice(idx + 1)));
  var tokens = sub.split(' ');
  if (tokens.length > 1) {
    var last = tokens[tokens.length - 1];
    if (/^(19|20)\d\d$/.test(last)
        && (evidenceYears || []).indexOf(
             parseInt(last, 10)) >= 0) {
      sub = tokens.slice(0, -1).join(' ');
    }
  }
  return main ? { main: main, sub: sub } : null;
}
var __GENERIC_SUB = { movie: 1, film: 1, 'the movie': 1,
  'the film': 1, 'a movie': 1, 'a film': 1, series: 1,
  'the series': 1 };
// One wanted title vs one candidate title. Exact
// (cleaned) identity, article-insensitive identity,
// roman/digit only with matching year, the part rules
// ("Dune" 2021 matches "Dune: Part One" 2021, never
// "Part Two"), and the one-way colon rule: request
// "Title: Subtitle" may match candidate "Title"
// (subtitle dropped) only with matching year; request
// "Avatar" NEVER matches candidate
// "Avatar: The Way of Water", and differing real
// subtitles never match. A title that merely starts
// with the wanted title scores 0.
// wy is the wanted-year list, gy the candidate year.
function __pairScore(wRaw, gRaw, wy, gy) {
  var wanted = Array.isArray(wy) ? wy : (wy ? [wy] : []);
  var wClean = __cleanTitle(__norm(wRaw));
  var gClean = __cleanTitle(__norm(gRaw));
  if (!wClean || !gClean) return 0;
  if (__leadingVerdict(wRaw, gRaw, wanted, gy)) return 0;
  var evidence = wanted.concat(gy ? [gy] : []);
  var wPart = __partInfo(wClean);
  var gPart = __partInfo(gClean);
  if (gPart.part >= 2 && wPart.part !== gPart.part) return 0;
  if (wPart.part >= 2 && gPart.part !== wPart.part) return 0;
  var yearMatch = !!(gy && wanted.indexOf(gy) >= 0);
  if ((wPart.part === 1) !== (gPart.part === 1)) {
    if (!yearMatch) return 0;
    var wBase = __titleForms(wPart.base, evidence);
    var gBase = __titleForms(gPart.base, evidence);
    for (var b = 0; b < wBase.length; b++) {
      if (gBase.indexOf(wBase[b]) >= 0) return 93;
    }
    return 0;
  }
  var wForms = __titleForms(wClean, evidence);
  var gForms = __titleForms(gClean, evidence);
  var i, j;
  for (i = 0; i < wForms.length; i++) {
    for (j = 0; j < gForms.length; j++) {
      if (wForms[i] === gForms[j]) {
        return (wForms[i] === wClean
          || gForms[j] === gClean) ? 100 : 96;
      }
    }
  }
  if (yearMatch) {
    var wRoman = wForms.map(__romanForm);
    var gRoman = gForms.map(__romanForm);
    for (i = 0; i < wRoman.length; i++) {
      if (gRoman.indexOf(wRoman[i]) >= 0
          && (wRoman[i] !== wForms[i]
            || gRoman[gRoman.indexOf(wRoman[i])]
              !== gForms[gRoman.indexOf(wRoman[i])])) {
        return 94;
      }
    }
    var wp = __colonParts(wRaw, evidence);
    if (wp && wp.sub) {
      var gp = __colonParts(gRaw, evidence);
      var gMains = gp ? [gp.main] : gForms;
      var mainHit = gMains.some(function (g) {
        return __stripArticle(g)
          === __stripArticle(wp.main);
      });
      // Only an explicitly generic candidate subtitle
      // ("Title: The Movie") is identity-neutral. A
      // dropped subtitle alone does not prove identity:
      // "Dexter: New Blood" is not "Dexter".
      if (mainHit && gp && __GENERIC_SUB[gp.sub]) {
        return 92;
      }
    }
  }
  // Reordered words are a different title: The Lion
  // King is not The King Lion. No sorted-token match.
  return 0;
}
function __identityTitle(req, c) {
  var cleaned = __cleanTitle(__norm(
    (c && (c.title || c.name)) || ''));
  var forms = __titleForms(cleaned,
    __wantedYears(req).concat(
      [__candYearInfo(c || {}).year]));
  return __stripArticle(forms[forms.length - 1]);
}
function __reqTitles(req) {
  var out = [{ raw: req.title || '', main: true }];
  if (Array.isArray(req.aliases)) {
    req.aliases.forEach(function (a) {
      if (a) out.push({ raw: a, main: false });
    });
  }
  if (req.originalTitle) {
    out.push({ raw: req.originalTitle, main: false });
  }
  if (req.alternateTitle) {
    out.push({ raw: req.alternateTitle, main: false });
  }
  return out;
}
function __candTitles(c) {
  var out = [{ raw: c.title || c.name || '', main: true }];
  if (Array.isArray(c.aliases)) {
    c.aliases.forEach(function (a) {
      if (a) out.push({ raw: a, main: false });
    });
  }
  if (c.originalTitle) {
    out.push({ raw: c.originalTitle, main: false });
  }
  if (c.alternateTitle) {
    out.push({ raw: c.alternateTitle, main: false });
  }
  return out;
}
var __COMMON_SHORT = { it: 1, up: 1, us: 1, her: 1,
  cars: 1, run: 1, dune: 1, home: 1, soul: 1 };
function __isShortTitle(req) {
  var cleaned = __stripArticle(
    __cleanTitle(__norm(req.title || '')));
  if (!cleaned) return false;
  var letters = 0;
  for (var li = 0; li < cleaned.length; li++) {
    var lc = cleaned.charAt(li);
    if (lc !== ' ' && (lc < '0' || lc > '9')) letters++;
  }
  if (letters < 4) return true;
  var tokens = cleaned.split(' ');
  return tokens.length === 1 && !!__COMMON_SHORT[tokens[0]];
}
var __NUM_WORD = '(?:nineteen|eighteen|seventeen|'
  + 'sixteen|fifteen|fourteen|thirteen|twelve|eleven|'
  + 'twenty|ten|nine|eight|seven|six|five|four|three|'
  + 'two|one)';
function __numValue(s) {
  s = String(s || '').toLowerCase();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return __NUMBER_WORDS[s] || -1;
}
function __rangeValue(raw) {
  if (raw && typeof raw === 'object'
      && raw.from !== undefined && raw.to !== undefined) {
    var from = __strictInt(raw.from);
    var to = __strictInt(raw.to);
    return (from >= 0 && to >= from)
      ? { from: from, to: to } : null;
  }
  if (typeof raw === 'string') {
    var m = /^\s*(\d{1,3})\s*[-\u2013\u2014]\s*(\d{1,3})\s*$/
      .exec(raw);
    if (m) {
      var f = parseInt(m[1], 10), t = parseInt(m[2], 10);
      return t >= f ? { from: f, to: t } : null;
    }
  }
  return null;
}
// Declared range field value: "1-4", {from,to}, [from,to],
// a single exact number, or title-style "S1-S4" /
// "Seasons 1-3" / "Episodes 1-8". Null when the field
// does not parse as a range (see __rangeFieldInvalid).
function __rangeFieldValue(raw, kind) {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (Array.isArray(raw)) {
    if (raw.length !== 2) return null;
    var af = __strictInt(raw[0]), at = __strictInt(raw[1]);
    return af >= 0 && at >= af ? { from: af, to: at } : null;
  }
  var range = __rangeValue(raw);
  if (range) return range;
  var single = __strictInt(raw);
  if (single >= 0) return { from: single, to: single };
  if (typeof raw === 'string') {
    return kind === 'season'
      ? __seasonRangeOf({ title: raw })
      : __episodeRangeOf({ title: raw });
  }
  return null;
}
// A declared range field that is present but malformed
// ("4-2", "junk", {from:3}, false, 1.5) is contradictory
// evidence, never silently ignored unknown.
function __rangeFieldInvalid(raw, kind) {
  if (raw === undefined || raw === null || raw === '') {
    return false;
  }
  return !__rangeFieldValue(raw, kind);
}
// Season range evidence: "S1-S4", "S01-S05 Complete",
// "Seasons 1-3", "Season 1 - 4", explicit field
// "1-4" / {from,to}. Returns {from,to} or null.
function __seasonRangeOf(entry) {
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') return null;
  var declared = [entry.seasonRange, entry.season_range]
    .map(function (raw) {
      return __rangeFieldValue(raw, 'season');
    }).filter(function (r) { return !!r; });
  if (declared.length > 1
      && (declared[0].from !== declared[1].from
        || declared[0].to !== declared[1].to)) return null;
  if (declared.length) return declared[0];
  var range = __rangeValue(entry.season);
  if (range) return range;
  var t = String(entry.title || entry.name || '');
  var m = /\bs(?:easons?)?[\s._,-]*(\d{1,2})\s*[-\u2013\u2014]\s*s(?:easons?)?[\s._,-]*(\d{1,2})(?![0-9])/i.exec(t)
    || /\bseasons?[\s._,-]*(\d{1,2})\s*[-\u2013\u2014]\s*(\d{1,2})(?![0-9])/i.exec(t)
    || new RegExp('\\bseasons?[\\s._,-]*(' + __NUM_WORD
      + ')\\s*[-\\u2013\\u2014]\\s*(' + __NUM_WORD
      + ')(?![a-z])', 'i').exec(t)
    || /\bs(\d{1,2})\s*[-\u2013\u2014]\s*(\d{1,2})(?![0-9])/i.exec(t);
  if (!m) return null;
  var from = __numValue(m[1]), to = __numValue(m[2]);
  return from >= 0 && to >= from ? { from: from, to: to } : null;
}
// Episode range evidence: "E01-E08", "Episodes 1-8".
function __episodeRangeOf(entry) {
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') return null;
  var declared = [entry.episodeRange, entry.episode_range]
    .map(function (raw) {
      return __rangeFieldValue(raw, 'episode');
    }).filter(function (r) { return !!r; });
  if (declared.length > 1
      && (declared[0].from !== declared[1].from
        || declared[0].to !== declared[1].to)) return null;
  if (declared.length) return declared[0];
  var range = __rangeValue(entry.episode);
  if (range) return range;
  var t = String(entry.title || entry.name || '');
  var m = /\be(?:pisodes?)?[\s._,-]*(\d{1,3})\s*[-\u2013\u2014]\s*e(?:pisodes?)?[\s._,-]*(\d{1,3})(?![0-9])/i.exec(t)
    || /\bepisodes?[\s._,-]*(\d{1,3})\s*[-\u2013\u2014]\s*(\d{1,3})(?![0-9])/i.exec(t)
    || /\be(\d{1,3})\s*[-\u2013\u2014]\s*(\d{1,3})(?![0-9])/i.exec(t);
  if (!m) return null;
  var from = parseInt(m[1], 10), to = parseInt(m[2], 10);
  return to >= from ? { from: from, to: to } : null;
}
function __seasonEpisode(title) {
  var t = String(title || '');
  var m = /\bs(?:eason)?[\s._,-]*(\d{1,2})[\s._,-]*e(?:pisode|p)?[\s._,-]*(\d{1,3})(?![0-9])/i
      .exec(t)
    || /(?:^|[^a-z0-9])(\d{1,2})[x\u00d7](\d{1,3})(?![0-9])/i
      .exec(t);
  return m ? { season: parseInt(m[1], 10),
               episode: parseInt(m[2], 10) } : null;
}
// Season evidence of an entry: explicit field (number
// or "Season 1"/"Season One"/"1st Season"/"Series 1"/
// "S01"/"Specials" string), SxxEyy pair, "Season N",
// bare "S01", or a Specials container. For a range
// entry this returns the range start; use
// seasonRangeOf for the full range. Returns -1 when
// unknown; unknown is never inferred as the requested
// season, and never as season 0.
function __seasonOf(entry) {
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') return -1;
  if (__evidenceReason(entry)) return -1;
  var range = __seasonRangeOf(entry);
  if (range) return range.from;
  var raw = entry.season !== undefined ? entry.season
    : entry.seasonNumber !== undefined
      ? entry.seasonNumber : entry.season_number;
  if (raw !== undefined && raw !== null && raw !== '') {
    if (typeof raw === 'number') return __strictInt(raw);
    if (typeof raw === 'boolean') return -1;
    return __seasonFromText(String(raw));
  }
  return __seasonFromText(
    String(entry.title || entry.name || ''));
}
function __seasonFromText(t) {
  var rs = String(t || '').trim();
  if (/^\d{1,2}$/.test(rs)) return parseInt(rs, 10);
  var pair = __seasonEpisode(rs);
  if (pair) return pair.season;
  var m = /(\d{1,2})(?:st|nd|rd|th)[\s._,-]*season(?![a-z])/i
      .exec(rs)
    || new RegExp('\\b(?:season|series)[\\s._,-]*('
      + __NUM_WORD + ')(?![a-z])', 'i').exec(rs)
    || /\b(?:season|series)[\s._,-]*(\d{1,2})(?![0-9])/i
      .exec(rs)
    || /\bs(\d{1,2})(?![0-9e])/i.exec(rs);
  if (m) return __numValue(m[1]);
  if (/\bspecials\b/i.test(rs)) return 0;
  return -1;
}
// Episode evidence: explicit field, SxxEyy pair,
// "Episode 2" / "Ep. 2" / standalone "E02". For a
// range entry this returns the range start; use
// episodeRangeOf for the full range. The bare forms
// carry no season: they only count with explicit
// season context from their parent/season page.
// Returns -1 when unknown (episode 0 stays 0).
function __episodeOf(entry) {
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') return -1;
  if (__evidenceReason(entry)) return -1;
  var range = __episodeRangeOf(entry);
  if (range) return range.from;
  var raw = entry.episode !== undefined ? entry.episode
    : entry.episodeNumber !== undefined
      ? entry.episodeNumber : entry.episode_number;
  if (raw !== undefined && raw !== null && raw !== '') {
    if (typeof raw === 'number') return __strictInt(raw);
    if (typeof raw === 'boolean') return -1;
    var rs = String(raw).trim();
    if (/^\d{1,3}$/.test(rs)) return parseInt(rs, 10);
    return __episodeFromText(rs);
  }
  if (entry.number !== undefined
      && entry.season !== undefined) {
    return __strictInt(entry.number);
  }
  return __episodeFromText(
    String(entry.title || entry.name || ''));
}
function __episodeFromText(t) {
  var pair = __seasonEpisode(t);
  if (pair) return pair.episode;
  var m = new RegExp('\\bepisode[\\s._,-]*(' + __NUM_WORD
      + ')(?![a-z])', 'i').exec(t)
    || /\bepisode[\s._,-]*(\d{1,3})(?![0-9])/i.exec(t)
    || /\bep\.?[\s._,-]*(\d{1,3})(?![0-9])/i.exec(t)
    || /(?:^|[\s._,-])e(\d{1,3})(?![0-9])/i.exec(t);
  return m ? __numValue(m[1]) : -1;
}
// All independently present season evidence: explicit
// field, title pair/marker, and ranges kept separate.
// A range is container evidence, never an exact season.
function __pushUnique(list, v) {
  if (list.indexOf(v) < 0) list.push(v);
}
function __seasonEvidence(entry) {
  var values = [], ranges = [], invalid = false,
    invalidField = false;
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') {
    return { values: values, ranges: ranges,
      invalid: invalid, invalidField: invalidField };
  }
  // Gather every independently supplied season field, not just the first.
  // A declared field that is present but unparsable
  // (false, float, negative, junk text) is invalid
  // evidence at every stage, never silently unknown.
  [entry.season, entry.seasonNumber,
   entry.season_number].forEach(function (raw) {
    if (raw === undefined || raw === null || raw === '') return;
    var range = __rangeValue(raw);
    if (range) { ranges.push(range); return; }
    if (typeof raw === 'boolean') {
      invalidField = true; return;
    }
    var value = typeof raw === 'number' ? __strictInt(raw)
      : __seasonFromText(String(raw));
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      value = __strictInt(raw.trim());
    }
    if (value >= 0) __pushUnique(values, value);
    else invalidField = true;
  });
  [entry.seasonRange, entry.season_range]
    .forEach(function (raw) {
      var sr = __rangeFieldValue(raw, 'season');
      if (sr) ranges.push(sr);
      else if (__rangeFieldInvalid(raw, 'season')) {
        invalid = true;
      }
    });
  var title = String(entry.title || entry.name || '');
  var tr = __seasonRangeOf({ title: title });
  if (tr) ranges.push(tr);
  else {
    var tv = __seasonFromText(title);
    if (tv >= 0) __pushUnique(values, tv);
  }
  return { values: values, ranges: ranges,
    invalid: invalid, invalidField: invalidField };
}
function __episodeEvidence(entry) {
  var values = [], ranges = [], invalid = false,
    invalidField = false;
  if (typeof entry === 'string') entry = { title: entry };
  if (!entry || typeof entry !== 'object') {
    return { values: values, ranges: ranges,
      invalid: invalid, invalidField: invalidField };
  }
  // Check both explicit episode fields. The generic `number` field is
  // consulted only when no named episode field exists (its role can vary).
  // A declared field that is present but unparsable
  // (false, float, negative, junk text) is invalid
  // evidence at every stage, never silently unknown.
  [entry.episode, entry.episodeNumber,
   entry.episode_number].forEach(function (raw) {
    if (raw === undefined || raw === null || raw === '') return;
    var range = __rangeValue(raw);
    if (range) { ranges.push(range); return; }
    if (typeof raw === 'boolean') {
      invalidField = true; return;
    }
    var value = typeof raw === 'number' ? __strictInt(raw)
      : __episodeFromText(String(raw));
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      value = __strictInt(raw.trim());
    }
    if (value >= 0) __pushUnique(values, value);
    else invalidField = true;
  });
  if (!values.length && !ranges.length && !invalidField
      && entry.number !== undefined
      && entry.season !== undefined) {
    var nv = __strictInt(entry.number);
    if (nv >= 0) __pushUnique(values, nv);
  }
  [entry.episodeRange, entry.episode_range]
    .forEach(function (raw) {
      var er = __rangeFieldValue(raw, 'episode');
      if (er) ranges.push(er);
      else if (__rangeFieldInvalid(raw, 'episode')) {
        invalid = true;
      }
    });
  var title = String(entry.title || entry.name || '');
  var tr = __episodeRangeOf({ title: title });
  if (tr) ranges.push(tr);
  else {
    var tv = __episodeFromText(title);
    if (tv >= 0) __pushUnique(values, tv);
  }
  return { values: values, ranges: ranges,
    invalid: invalid, invalidField: invalidField };
}
function __rangeContradiction(label, ev) {
  for (var i = 0; i < ev.ranges.length; i++) {
    var r = ev.ranges[i];
    if (ev.values.length
        && (ev.values[0] < r.from || ev.values[0] > r.to)) {
      return label + ' evidence contradicts '
        + ev.values[0] + ' vs ' + r.from + '-' + r.to;
    }
    for (var j = i + 1; j < ev.ranges.length; j++) {
      var o = ev.ranges[j];
      if (r.to < o.from || o.to < r.from) {
        return label + ' evidence contradicts '
          + r.from + '-' + r.to + ' vs '
          + o.from + '-' + o.to;
      }
    }
  }
  return '';
}
// Contradiction between independently present evidence,
// or ''. S02E06 in the title with fields S02E05 rejects
// whichever episode was requested.
function __evidenceReason(c) {
  var se = __seasonEvidence(c);
  if (se.invalid) return 'season range evidence invalid';
  if (se.invalidField) return 'season field evidence invalid';
  if (se.values.length > 1) {
    return 'season evidence contradicts '
      + se.values.join(' vs ');
  }
  var ee = __episodeEvidence(c);
  if (ee.invalid) return 'episode range evidence invalid';
  if (ee.invalidField) return 'episode field evidence invalid';
  if (ee.values.length > 1) {
    return 'episode evidence contradicts '
      + ee.values.join(' vs ');
  }
  return __rangeContradiction('season', se)
    || __rangeContradiction('episode', ee);
}
// Exact playable-episode proof: single exact season
// (entry evidence or explicit parent season context)
// and single exact episode. A range/pack alone, a
// show-level result, or a missing season is not proof;
// season 0 is exact like any other season.
function __exactEpisodeOk(req, c, parentSeason) {
  if (!req || !c || __evidenceReason(c)) return false;
  var wantSeason = __strictInt(req.season);
  var wantEpisode = __strictInt(req.episode);
  if (wantSeason < 0 || wantEpisode < 0) return false;
  var se = __seasonEvidence(c);
  var ee = __episodeEvidence(c);
  // Ranges/packs are container evidence only: the wanted
  // number and any parent season must lie inside every
  // explicit range, and a range alone never proves the
  // exact episode (single exact values required below).
  var i;
  for (i = 0; i < se.ranges.length; i++) {
    if (wantSeason < se.ranges[i].from
        || wantSeason > se.ranges[i].to) return false;
  }
  for (i = 0; i < ee.ranges.length; i++) {
    if (wantEpisode < ee.ranges[i].from
        || wantEpisode > ee.ranges[i].to) return false;
  }
  var season;
  if (se.values.length === 1) {
    season = se.values[0];
  } else if (se.values.length > 1) {
    return false;
  } else if (parentSeason === undefined
      || parentSeason === null || parentSeason === -1) {
    return false;
  } else {
    season = __strictInt(parentSeason);
    if (season < 0) return false;
    for (i = 0; i < se.ranges.length; i++) {
      if (season < se.ranges[i].from
          || season > se.ranges[i].to) return false;
    }
  }
  if (season !== wantSeason) return false;
  // A supplied parent season must also agree with an
  // explicit child season; disagreement rejects.
  if (parentSeason !== undefined && parentSeason !== null
      && parentSeason !== -1
      && __strictInt(parentSeason) !== season) {
    return false;
  }
  return ee.values.length === 1
    && ee.values[0] === wantEpisode;
}
// Season/episode contradiction reason, or '' when the
// candidate carries no contradicting evidence. Only
// checked against the request when it names a season/
// episode; evidence contradictions always reject. A
// range matches every number inside it at search stage
// and none outside; season 0 specials never match a
// normal season. Anime absolute numbering ("Episode
// 145" for S5E3) simply does not equal the requested
// episode, so it rejects: never guess a mapping.
function __seasonEpisodeReason(req, c) {
  var contra = __evidenceReason(c);
  if (contra) return contra;
  if (req.season !== undefined && req.season !== null
      && req.season !== '') {
    var wantSeason = __strictInt(req.season);
    if (wantSeason < 0) return 'invalid season';
    var se = __seasonEvidence(c);
    if (se.values.length && se.values[0] !== wantSeason) {
      return 'season ' + se.values[0]
        + ' vs ' + wantSeason;
    }
    for (var i = 0; i < se.ranges.length; i++) {
      var sr = se.ranges[i];
      if (wantSeason < sr.from || wantSeason > sr.to) {
        return 'season ' + wantSeason + ' outside '
          + sr.from + '-' + sr.to;
      }
    }
  }
  if (req.episode !== undefined && req.episode !== null
      && req.episode !== '') {
    var wantEpisode = __strictInt(req.episode);
    if (wantEpisode < 0) return 'invalid episode';
    var ee = __episodeEvidence(c);
    if (ee.values.length
        && ee.values[0] !== wantEpisode) {
      return 'episode ' + ee.values[0]
        + ' vs ' + wantEpisode;
    }
    for (var j = 0; j < ee.ranges.length; j++) {
      var er = ee.ranges[j];
      if (wantEpisode < er.from || wantEpisode > er.to) {
        return 'episode ' + wantEpisode + ' outside '
          + er.from + '-' + er.to;
      }
    }
  }
  return '';
}
var __PART_WORD = { 2: 'two', 3: 'three', 4: 'four',
  5: 'five', 6: 'six', 7: 'seven', 8: 'eight',
  9: 'nine', 10: 'ten' };
function __titleReason(req, c) {
  var gClean = __cleanTitle(__norm(c.title || c.name || ''));
  var gPart = __partInfo(gClean);
  var reqParts = __reqTitles(req).map(function (w) {
    return __partInfo(__cleanTitle(__norm(w.raw)));
  });
  if (gPart.part >= 2 && !reqParts.some(function (p) {
    return p.part === gPart.part;
  })) {
    return 'sequel part '
      + (__PART_WORD[gPart.part] || gPart.part);
  }
  var missingPart = reqParts.filter(function (p) {
    return p.part >= 2 && p.part !== gPart.part;
  })[0];
  if (missingPart) {
    return 'part '
      + (__PART_WORD[missingPart.part] || missingPart.part)
      + ' missing';
  }
  var wantedYears = __wantedYears(req);
  var candYear = __candYearInfo(c).year;
  var leadReason = '';
  __reqTitles(req).forEach(function (w) {
    __candTitles(c).forEach(function (g) {
      if (leadReason) return;
      var wc = __cleanTitle(__norm(w.raw));
      var gc = __cleanTitle(__norm(g.raw));
      if (!wc || !gc) return;
      if (wc !== gc
          && __stripArticle(wc) !== __stripArticle(gc)) return;
      var verdict = __leadingVerdict(
        w.raw, g.raw, wantedYears, candYear);
      if (verdict === 'missing') {
        leadReason = 'leading title word missing';
      } else if (verdict === 'exact-year') {
        leadReason = 'leading junk needs exact year';
      }
    });
  });
  if (leadReason) return leadReason;
  var gTokens = __stripArticle(gClean).split(' ');
  var last = gTokens[gTokens.length - 1];
  if (gTokens.length > 1 && /^\d{1,2}$/.test(last)
      && parseInt(last, 10) >= 2) {
    var base = gTokens.slice(0, -1).join(' ');
    var hit = __reqTitles(req).some(function (w) {
      return __stripArticle(
        __cleanTitle(__norm(w.raw))) === base;
    });
    if (hit) return 'sequel ' + last;
  }
  return 'title no match';
}
// Recognized media type, or '' unknown. Missing or
// unrecognized type stays unknown, never fabricated
// from the request or defaulted to movie.
function __typeOf(v) {
  var ct = String(v || '').toLowerCase().trim();
  if (ct === 'movie' || ct === 'film') return 'movie';
  if (ct === 'series' || ct === 'tv' || ct === 'show'
      || ct === 'tvshow' || ct === 'tv show'
      || ct === 'tv-series' || ct === 'tv series') {
    return 'series';
  }
  return '';
}
// All recognized work types declared in same-meaning
// fields. An unknown value ('unknown', a format like
// 'hls') is unknown and must never hide a known type
// in another field: type:'unknown' + mediaType:'series'
// IS a series declaration.
function __knownTypes(c) {
  var out = [];
  if (!c || typeof c !== 'object') return out;
  [c.type, c.mediaType, c.media_type].forEach(
    function (v) {
      var t = __typeOf(v);
      if (t && out.indexOf(t) < 0) out.push(t);
    });
  return out;
}
function __typeContradicts(req, c) {
  var want = __typeOf(req && req.type);
  if (!want) return false;
  return __knownTypes(c).some(function (t) {
    return t !== want;
  });
}
var __GENERIC_LABEL = { server: 1, source: 1, link: 1,
  links: 1, stream: 1, streams: 1, play: 1, player: 1,
  video: 1, file: 1, quality: 1, audio: 1, subtitle: 1,
  subtitles: 1, default: 1, main: 1, backup: 1,
  fast: 1, slow: 1, vip: 1, premium: 1, standard: 1,
  original: 1, dubbed: 1, subbed: 1, season: 1,
  episode: 1, special: 1, specials: 1, part: 1,
  hls: 1, dash: 1, mp4: 1, mkv: 1, webm: 1,
  mirror: 1, host: 1, drive: 1, google: 1, cloud: 1 };
// A nested-entry label that names no work: quality /
// language / server / season words and numbers only
// ("720p Hindi", "Server 1", "Season 1"). Such labels
// are variant metadata, not a work title.
function __isGenericLabel(title) {
  var cleaned = __cleanTitle(__norm(title || ''));
  if (!cleaned) return true;
  return cleaned.split(' ').every(function (t) {
    return !t || __GENERIC_LABEL[t]
      || __isReleaseToken(t) || /^\d+$/.test(t)
      || /^s\d{1,2}(e\d{1,3})?$/.test(t)
      || /^e\d{1,3}$/.test(t)
      // Structural server-label shapes, not work titles:
      // Mirror1, Server2, Host3, *cloud (Vidcloud),
      // *drive. A plain different work title (Titanic)
      // matches none of these and still contradicts.
      || /^(mirror|server|host|source)\d+$/.test(t)
      || /^[a-z]+cloud$/.test(t)
      || /^[a-z]+drive$/.test(t);
  });
}
// Does a declared work title contradict the request?
// Trusted request aliases and acceptTitles (the
// selected candidate's own main title, chain-bound)
// count as the same work; a generic label names no
// work and never contradicts; anything else that does
// not match is a different work (Titanic inside Avatar
// metadata), however it arrived.
function __workTitleContradicts(req, title, acceptTitles,
    entryYear, explicit) {
  if (!title) return false;
  // Generic-label exemption applies only to an
  // unlabelled nested title. An explicit identity
  // field (workTitle/showTitle/seriesTitle and snake
  // forms) declares a work even when it looks like a
  // server label: workTitle 'Overdrive' is a different
  // work from Avatar, not a *drive label.
  if (!explicit && __isGenericLabel(title)) return false;
  if (__rejectPhrase(title, req)) return true;
  var wanted = __wantedYears(req);
  // Year evidence for roman/part forms: the entry's own
  // year, a year in the title, else the wanted year
  // (the chain already matched this candidate).
  var gy = entryYear || __year(title) || wanted[0] || 0;
  var hit = __reqTitles(req).some(function (w) {
    return __pairScore(w.raw, title, wanted, gy) > 0;
  });
  if (hit) return false;
  var cleaned = __stripArticle(
    __cleanTitle(__norm(title)));
  var accepted = (acceptTitles || []).some(
    function (t) {
      return t && __stripArticle(
        __cleanTitle(__norm(t))) === cleaned;
    });
  return !accepted;
}
// Explicit identity-title fields contradicting the
// request (and any chain-bound accepted title). Used
// at search, metadata, nested and stream stages so a
// declared work/show title cannot hide behind a
// matching main title, alias, ID or server label.
function __explicitTitleContradicts(req, entry,
    acceptTitles) {
  if (!req || !entry || typeof entry !== 'object') {
    return false;
  }
  var entryYear = __candYearInfo(entry).year;
  var fields = [entry.workTitle, entry.work_title,
    entry.showTitle, entry.show_title,
    entry.seriesTitle, entry.series_title];
  for (var i = 0; i < fields.length; i++) {
    if (fields[i] && __workTitleContradicts(
        req, fields[i], acceptTitles, entryYear, true)) {
      return true;
    }
  }
  return false;
}
// Structural server-label shape: generic label words,
// or one token ending in a host/cloud/drive/stream
// style suffix (FastHost, Vidcloud, DoodStream). A
// plain work title (Titanic) has no such shape.
function __isServerLabelShape(title) {
  if (__isGenericLabel(title)) return true;
  var cleaned = __cleanTitle(__norm(title || ''));
  if (!cleaned || cleaned.indexOf(' ') >= 0) return false;
  var suffixes = ['host', 'cloud', 'drive', 'stream',
    'server', 'mirror', 'share', 'upload'];
  for (var i = 0; i < suffixes.length; i++) {
    var s = suffixes[i];
    if (cleaned.length > s.length
        && cleaned.substring(cleaned.length - s.length)
          === s) return true;
  }
  return false;
}
// Field-meaning context: a nested title that the entry
// itself also declares in a server/source/label field
// is that entry's server label, not a work title
// ({title:'FastHost', server:'FastHost'}). A title that
// differs from the declared server (Titanic on Vidcloud)
// is still a declared work title and contradicts. The
// label is never treated as verified identity.
function __titleIsServerLabel(entry, title) {
  if (!entry || !title) return false;
  // Equality with a server/source field alone proves
  // nothing: {title:'Titanic', server:'Titanic'} is a
  // declared work title, not a label. The title must
  // also have a server-label shape (FastHost declared
  // as its own server, Vidcloud, Mirror 1). The label
  // is never treated as verified identity.
  if (!__isServerLabelShape(title)) return false;
  var want = __norm(title);
  if (!want) return false;
  return [entry.server, entry.source, entry.serverName,
    entry.server_name, entry.sourceName,
    entry.source_name, entry.label].some(function (v) {
      return v && __norm(v) === want;
    });
}
// Identity contradiction in a nested entry (directLink,
// linkList entry, episode entry, stream): conflicting
// same-meaning fields, known type vs request, declared
// TMDB/IMDb id vs request, show-title fields, and --
// for movies -- a work title that is not the requested
// work. For series the entry title is an episode title
// and is NOT compared with the show title; only
// explicit showTitle/seriesTitle fields are.
function __nestedIdentityContradicts(req, entry,
    acceptTitles) {
  if (!req || !entry || typeof entry !== 'object') {
    return false;
  }
  if (__identityEvidenceReason(entry, req)) return true;
  if (__typeContradicts(req, entry)) return true;
  var tmdb = entry.tmdbId || entry.tmdb_id || 0;
  if (tmdb && req.tmdbId
      && String(tmdb) !== String(req.tmdbId)) return true;
  var imdb = String(entry.imdbId || entry.imdb_id || '')
    .toLowerCase().trim();
  if (imdb && req.imdbId
      && imdb !== String(req.imdbId).toLowerCase().trim()) {
    return true;
  }
  var entryYear = __candYearInfo(entry).year;
  if (__explicitTitleContradicts(req, entry,
      acceptTitles)) return true;
  if (__typeOf(req.type) !== 'series') {
    // Stream-shaped entries (url/file) use `name` as the
    // source/server name in this schema (see stream
    // normalization), so only an explicit `title` is a
    // work-title declaration there. Nested link entries
    // (link/href) keep title-or-name as the declaration.
    var workTitle = entry.title
      || ((entry.url || entry.file) ? '' : entry.name)
      || '';
    if (!__titleIsServerLabel(entry, workTitle)
        && __workTitleContradicts(req, workTitle,
          acceptTitles, entryYear)) {
      return true;
    }
    var info = __candYearInfo(entry);
    var rel = __yearRelation(__wantedYears(req), info);
    if (rel.known && rel.diff > 2) return true;
  }
  return false;
}
// A declared season/episode field that is present but
// not a valid exact value or range (false, float,
// negative, junk text) is contradictory evidence, not
// unknown. Empty/null stays unknown.
function __declaredSeInvalid(entry) {
  if (!entry || typeof entry !== 'object') return false;
  // Same evidence the candidate/episode stages use:
  // one policy everywhere, no stage disagreement.
  return __seasonEvidence(entry).invalidField
    || __episodeEvidence(entry).invalidField;
}
// Final stream-entry gate on the RAW addon object,
// before normalization discards alternate fields:
// conflicting season/episode/type/id fields, declared
// season/episode vs request, title S/E markers, and
// work-title identity. Undeclared identity stays
// unknown and is accepted only as chain-bound (the
// host asked this exact title/episode); it is never
// described as verified. Episode titles are allowed.
function __streamEntryOk(req, s, variant) {
  if (!s || typeof s !== 'object') return false;
  if (!req) return true;
  if (__evidenceReason(s)) return false;
  if (__declaredSeInvalid(s)) return false;
  if (__nestedIdentityContradicts(req, s)) return false;
  if (variant && __nestedIdentityContradicts(
      req, variant)) return false;
  if (__typeOf(req.type) === 'series') {
    var wantSeason = __wantSeason(req);
    var wantEpisode = __wantEpisode(req);
    var se = __seasonEvidence(s);
    var ee = __episodeEvidence(s);
    if (se.values.length
        && se.values[0] !== wantSeason) return false;
    if (ee.values.length
        && ee.values[0] !== wantEpisode) return false;
    var i;
    for (i = 0; i < se.ranges.length; i++) {
      if (wantSeason < se.ranges[i].from
          || wantSeason > se.ranges[i].to) return false;
    }
    for (i = 0; i < ee.ranges.length; i++) {
      if (wantEpisode < ee.ranges[i].from
          || wantEpisode > ee.ranges[i].to) return false;
    }
  }
  return true;
}
// Candidate title strictly extends a requested title
// (or the reverse) with extra identity words: Avatar 2,
// Dexter: New Blood, Avatar: The Way of Water. Used so
// a copied/trusted ID cannot bypass an unmistakable
// sequel/spin-off title. A genuinely localized title
// shares no such prefix and is unaffected.
function __titleExtends(req, c) {
  var cand = __stripArticle(__cleanTitle(__norm(
    (c && (c.title || c.name)) || '')));
  if (!cand) return false;
  var ct = cand.split(' ');
  return __reqTitles(req).some(function (w) {
    var wt = __stripArticle(__cleanTitle(__norm(w.raw)))
      .split(' ').filter(function (t) { return t; });
    if (!wt.length || wt.length === ct.length) {
      return false;
    }
    var shorter = wt.length < ct.length ? wt : ct;
    var longer = wt.length < ct.length ? ct : wt;
    return shorter.every(function (t, i) {
      return t === longer[i];
    });
  });
}

// Strict non-negative integer: null, '', booleans,
// floats, NaN/Infinity and negatives are NOT zero.
// Explicit 0 (season 0 specials, episode 0) is valid.
function __strictInt(v) {
  if (typeof v === 'number') {
    return (isFinite(v) && Math.floor(v) === v
      && v >= 0) ? v : -1;
  }
  if (typeof v === 'string' && v.length) {
    for (var i = 0; i < v.length; i++) {
      var ch = v.charAt(i);
      if (ch < '0' || ch > '9') return -1;
    }
    return parseInt(v, 10);
  }
  return -1;
}
// Score of the candidate MAIN title only (no candidate
// aliases) against every requested/trusted title.
function __mainTitleScore(req, c, wanted, gy) {
  var main = (c && (c.title || c.name)) || '';
  var best = 0;
  __reqTitles(req).forEach(function (w) {
    var s = __pairScore(w.raw, main, wanted, gy);
    if (s > best) best = s;
  });
  return best;
}
// Clear contradictory main-title evidence: an explicit
// sequel number, Part Two+, or a spin-off extension of
// (or by) a requested title. A candidate-controlled
// alias or a copied ID must never launder this.
// A genuinely localized main title shares no such
// extension and is not a contradiction.
function __mainTitleContradiction(req, c, wanted, gy) {
  if (__mainTitleScore(req, c, wanted, gy) > 0) {
    return false;
  }
  if (__titleExtends(req, c)) return true;
  var gClean = __cleanTitle(__norm(
    (c && (c.title || c.name)) || ''));
  var gPart = __partInfo(gClean);
  if (gPart.part >= 2) {
    var reqHasPart = __reqTitles(req).some(function (w) {
      return __partInfo(__cleanTitle(__norm(w.raw))).part
        === gPart.part;
    });
    if (!reqHasPart) return true;
  }
  var tokens = __stripArticle(gClean).split(' ')
    .filter(function (t) { return t; });
  var last = tokens[tokens.length - 1];
  if (tokens.length > 1 && __strictInt(last) >= 2
      && String(__strictInt(last)) === last) {
    var base = tokens.slice(0, -1).join(' ');
    var hit = __reqTitles(req).some(function (w) {
      return __stripArticle(
        __cleanTitle(__norm(w.raw))) === base;
    });
    if (hit) return true;
  }
  return false;
}
// App-verified ID mapping (V3): provenance lives on
// the REQUEST, supplied by the app/caller from an
// independent mapping -- never in candidate JSON. A
// candidate-supplied idProvenance object, a bare
// boolean, a different script, or stray non-Latin
// punctuation proves nothing (the ID may be copied
// from the request). A mapping must name the exact
// TMDB/IMDb id AND bind to this candidate/meta by
// link, providerId, or main title; every binding
// field present must match.
function __verifiedIdMapping(req, c) {
  if (!req || !c || typeof c !== 'object') return false;
  var maps = req.verifiedIdMappings
    || req.trustedIdMappings;
  if (!Array.isArray(maps)) return false;
  var candTmdb = c.tmdbId || c.tmdb_id || 0;
  var candImdb = String(c.imdbId || c.imdb_id || '')
    .toLowerCase().trim();
  var reqImdb = String(req.imdbId || '')
    .toLowerCase().trim();
  function linkOfEntry(e) {
    return e && typeof e === 'object'
      ? String(e.link || e.url || e.href || '') : '';
  }
  return maps.some(function (m) {
    if (!m || typeof m !== 'object') return false;
    var idOk = !!((m.tmdbId && req.tmdbId && candTmdb
        && String(m.tmdbId) === String(req.tmdbId)
        && String(candTmdb) === String(req.tmdbId))
      || (m.imdbId && reqImdb && candImdb
        && String(m.imdbId).toLowerCase() === reqImdb
        && candImdb === reqImdb));
    if (!idOk) return false;
    var bound = false;
    // Conflicting alternate fields in the mapping or
    // candidate make the binding ambiguous: fail.
    var mLinks = [m.link, m.url, m.href].filter(
      function (v) { return !!v; }).map(String);
    if (mLinks.length > 1
        && mLinks.some(function (v) {
          return v !== mLinks[0]; })) return false;
    var mLink = linkOfEntry(m);
    if (mLink) {
      var cLinks = [c.link, c.url, c.href].filter(
        function (v) { return !!v; }).map(String);
      if (cLinks.some(function (v) {
        return v !== mLink; })) return false;
      // The mapping must bind THIS record itself. A
      // mapping bound to the selected search result
      // does not attach to unrelated metadata that
      // merely arrives later in the chain (V4).
      if (mLink !== linkOfEntry(c)) return false;
      bound = true;
    }
    // Provider IDs are meaningful only inside the
    // issuing provider's namespace (V4): a mapping
    // naming a provider binds only that provider's
    // records, and a providerId without its provider
    // namespace (legacy entry) binds nothing -- the
    // namespace is never invented.
    var mProviders = [m.provider, m.providerName,
      m.provider_name].filter(function (v) {
        return !!v; }).map(function (v) {
        return String(v).toLowerCase().trim(); });
    if (mProviders.length > 1
        && mProviders.some(function (v) {
          return v !== mProviders[0]; })) return false;
    var mProvider = mProviders[0] || '';
    if (mProvider) {
      var candProviders = [c.provider, c.providerName,
        c.provider_name].filter(function (v) {
          return !!v; }).map(function (v) {
          return String(v).toLowerCase().trim(); });
      if (!candProviders.length
          || candProviders.some(function (v) {
            return v !== mProvider; })) {
        return false;
      }
    }
    if (m.providerId !== undefined
        && m.providerId !== null && m.providerId !== '') {
      if (!mProvider) return false;
      if (c.providerId !== undefined
          && c.provider_id !== undefined
          && String(c.providerId)
            !== String(c.provider_id)) return false;
      var candPid = c.providerId !== undefined
        ? c.providerId
        : (c.provider_id !== undefined
          ? c.provider_id : c.id);
      if (String(m.providerId) !== String(candPid)) {
        return false;
      }
      bound = true;
    }
    if (m.title) {
      if (__norm(m.title)
          !== __norm(c.title || c.name || '')) {
        return false;
      }
      // A title alone is not independent proof; it
      // binds only together with its provider
      // namespace (app-verified: this provider's
      // record with this title is the requested work).
      // A title, even within a provider, is not a unique record.
    }
    return bound;
  });
}
// Stable JSON for variant identity: recursively
// sorted object keys encoded with JSON.stringify, so
// punctuation inside strings can never collide
// ({X:'a,y:b'} != {X:'a',Y:'b'}). Header NAMES are
// lowercased (case-insensitive, duplicates differing
// only by case both kept); header/subtitle VALUES and
// URLs keep exact case (Authorization is sensitive).
function __canonicalValue(v, headerNames) {
  if (v === undefined) return ['__undefined'];
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    return v.map(function (e) {
      return __canonicalValue(e, false);
    });
  }
  var entries = Object.keys(v).map(function (k) {
    return [headerNames ? k.toLowerCase() : k,
      __canonicalValue(v[k], false)];
  });
  entries.sort(function (a, b) {
    var ka = JSON.stringify(a), kb = JSON.stringify(b);
    return ka < kb ? -1 : (ka > kb ? 1 : 0);
  });
  return entries;
}
function __stableJson(v, headerNames) {
  if (v === null || v === undefined) return '';
  return JSON.stringify(__canonicalValue(v, headerNames));
}

// Identity evaluation. Year/type/TMDB/IMDb
// contradictions reject; a matching TMDB or IMDb id
// proves identity (localized title) once type/year do
// not contradict. Year missing is allowed (small
// penalty) except short/common titles; a 1-year
// difference is allowed at a lower score; a 2-year
// difference only for an exact title with no other
// candidate (pickCandidates enforces the second half).
// Alias/originalTitle exact matches count on both
// sides, under the same year/type guards. Year diff 1
// needs a strong title, diff 2 an exact title plus
// known type; competing years resolve in picking.
// opts.sole: candidate is the only one under
// consideration (scoreCandidate/explainCandidate
// treat a lone candidate as sole).
// Reject explicit internal contradictions. A 1–2 year difference remains
// permitted; release and range claims more than two years apart conflict.
function __identityEvidenceReason(c, req) {
  if (!c || typeof c !== 'object') return '';
  var types = [];
  [c.type, c.mediaType, c.media_type].forEach(
    function (v) {
      var t = __typeOf(v);
      if (t && types.indexOf(t) < 0) types.push(t);
    });
  if (types.length > 1) {
    return 'media type evidence contradicts';
  }
  if (c.tmdbId && c.tmdb_id
      && String(c.tmdbId) !== String(c.tmdb_id)) {
    return 'id evidence contradicts';
  }
  if (c.imdbId && c.imdb_id
      && String(c.imdbId).toLowerCase().trim()
        !== String(c.imdb_id).toLowerCase().trim()) {
    return 'id evidence contradicts';
  }
  // Series releaseDate can describe a season, not the show's first airing.
  // Without evidence these dates share a meaning, do not compare them here.
  if ((types[0] || __typeOf(req && req.type)) !== 'movie') return '';
  var years = [];
  [c.year, c.releaseDate, c.release_date,
   c.releaseYear, c.release_year].forEach(function (v) {
    var y = __year(v); if (y && years.indexOf(y) < 0) years.push(y);
  });
  for (var i = 0; i < years.length; i++) {
    for (var j = i + 1; j < years.length; j++) {
      if (Math.abs(years[i] - years[j]) > 2) return 'year evidence contradicts';
    }
  }
  var range = __yearRangeIn(c.title || c.name);
  if (range) {
    for (var k = 0; k < years.length; k++) {
      var d = years[k] < range.from ? range.from - years[k]
        : years[k] > range.to ? years[k] - range.to : 0;
      if (d > 2) return 'year evidence contradicts';
    }
  }
  return '';
}
function __evaluate(req, c, opts) {
  opts = opts || {};
  function out(score, reason, extra) {
    var r = { score: score, reason: reason,
              yearDiff: -1, effectiveYear: 0 };
    if (extra) {
      for (var k in extra) r[k] = extra[k];
    }
    return r;
  }
  var evidenceConflict = __identityEvidenceReason(c, req);
  if (evidenceConflict) return out(-1, evidenceConflict);
  if (__explicitTitleContradicts(req, c,
      [c.title || c.name || ''])) {
    return out(-1, 'explicit title contradicts');
  }
  var junk = __rejectPhrase(c.title || c.name || '', req);
  if (junk) return out(-1, junk);
  var knownTypes = __knownTypes(c);
  var wantType = __typeOf(req.type);
  var typeKnown = knownTypes.length > 0;
  if (__typeContradicts(req, c)) {
    var badType = [c.type, c.mediaType, c.media_type]
      .filter(function (v) {
        return __typeOf(v) && __typeOf(v) !== wantType;
      })[0];
    return out(-1, 'type '
      + String(badType).toLowerCase().trim()
      + ' vs ' + wantType);
  }
  var wanted = __wantedYears(req);
  var info = __candYearInfo(c);
  var rel = __yearRelation(wanted, info);
  // Provider numeric `id` is its own namespace, never a
  // TMDB id. Only explicitly named ID fields compare.
  var candTmdb = c.tmdbId || c.tmdb_id || 0;
  var candImdb = String(c.imdbId || c.imdb_id || '')
    .toLowerCase().trim();
  var reqImdb = String(req.imdbId || '')
    .toLowerCase().trim();
  if (candTmdb && req.tmdbId
      && String(candTmdb) !== String(req.tmdbId)) {
    return out(-1, 'id mismatch');
  }
  if (candImdb && reqImdb && candImdb !== reqImdb) {
    return out(-1, 'id mismatch');
  }
  var idMatches = !!((candTmdb && req.tmdbId
        && String(candTmdb) === String(req.tmdbId))
      || (candImdb && reqImdb && candImdb === reqImdb));
  var mainScore = __mainTitleScore(req, c, wanted,
    info.year);
  // Candidate alias / copied ID never launders a clear
  // sequel or spin-off main title (Avatar 2 with alias
  // Avatar, Dexter: New Blood for Dexter).
  if (__mainTitleContradiction(req, c, wanted,
      info.year)) {
    return idMatches
      ? out(-1, 'id match but title contradicts')
      : out(0, __titleReason(req, c));
  }
  // An ID proves identity only through an
  // app-verified mapping on the request binding this
  // candidate to the ID. A bare matching tmdbId /
  // imdbId field may be copied from the request, so
  // even with a matching main title it is NOT
  // verified identity and must not bypass the normal
  // year competition / ambiguity safeguards (V4):
  // such a candidate is scored on title/year/type
  // like any other. Script, punctuation, and
  // candidate-supplied provenance claims also prove
  // nothing (Titanic, or a Hindi-script title, with
  // Avatar's TMDB id). Genuine localized titles match
  // through trusted request aliases or verified
  // mappings.
  var idVerified = idMatches
    && __verifiedIdMapping(req, c);
  var idProven = idMatches
    && (mainScore > 0 || idVerified);
  var seReason = __seasonEpisodeReason(req, c);
  if (seReason) return out(-1, seReason);
  var best = 0;
  __reqTitles(req).forEach(function (w) {
    __candTitles(c).forEach(function (g) {
      var score = __pairScore(w.raw, g.raw, wanted, info.year);
      if (score && (!w.main || !g.main)) {
        score = Math.min(score, 98);
      }
      if (score > best) best = score;
    });
  });
  var run = __seriesRun(req, c, mainScore, info);
  if (run) rel = { known: true, exact: true, diff: 0, want: run.first };
  if (idVerified) {
    // Only independently verified ID evidence wins
    // outright (score 1000) and bypasses year
    // competition. It still never bypasses an
    // unmistakable sequel/spin-off title or a year
    // outside the controlled 1-2 tolerance. An
    // echoed ID with a matching main title falls
    // through to normal title/year scoring below.
    if (!best && __titleExtends(req, c)) {
      return out(-1, 'id match but title contradicts');
    }
    if (rel.known && rel.diff > 2) {
      return out(-1, 'year ' + info.year + ' vs ' + rel.want);
    }
    return out(1000, 'id match',
      { yearDiff: rel.known ? rel.diff : -1,
        effectiveYear: run ? run.first : info.year });
  }
  if (idMatches && !idProven && !best) {
    return out(-1, 'unverified id provenance');
  }
  if (!best) return out(0, __titleReason(req, c));
  if (mainScore === 0 && !idProven) {
    // Only a candidate-controlled alias matched while
    // the main title matches nothing requested or
    // trusted: that alias does not override the main
    // title, in any script. Trusted request aliases
    // match the main title itself and still work.
    return out(0,
      'candidate alias does not override main title');
  }
  var score = best;
  var reason = best >= 96 ? 'exact title' : 'title match';
  if (rel.known) {
    if (rel.exact) {
      score += 10;
      reason += run ? ' year in run ' + run.first + '-' + run.last : (info.range ? ' year in range' : ' year match');
    } else if (rel.diff === 1 && best >= 93) {
      // 1-year tolerance only on strong title evidence.
      score += 2;
      reason += ' year diff 1';
    } else if (rel.diff === 2 && best >= 96 && typeKnown) {
      // 2-year tolerance only on exact title plus a
      // known, non-contradicting type. Competing
      // same-name candidates are resolved in picking.
      score -= 5;
      reason += ' year diff 2 exact title';
    } else {
      return out(-1, rel.diff <= 2
          ? 'year diff ' + rel.diff
            + ' needs stronger evidence'
          : 'year ' + info.year + ' vs ' + rel.want,
        { yearDiff: rel.diff, effectiveYear: info.year });
    }
  } else if (wanted.length) {
    if (__isShortTitle(req) && !idVerified) {
      return out(0, 'short title needs year');
    }
    score -= 10;
    reason += ' year missing';
  } else if (__isShortTitle(req) && !opts.sole) {
    return out(0, 'short title needs year');
  }
  if (!typeKnown) score -= 5;
  return out(score, reason,
    { yearDiff: rel.known ? rel.diff : -1,
      effectiveYear: rel.exact && rel.want
        ? rel.want : info.year });
}
function __score(req, c) {
  return __evaluate(req, c, { sole: true }).score;
}
// { accepted, score, reason } for one candidate, for
// debugging/logging. A lone candidate is treated as
// the only candidate (see the year-diff-2 and
// short-title rules); pickWithReasons applies the
// full-list rules.
function __explainCandidate(req, c) {
  var r = __evaluate(req, c, { sole: true });
  return { accepted: r.score > 0, score: r.score,
           reason: r.reason };
}
// Meta identity: metadata must not contradict the
// requested title. Hard contradictions (type, year,
// TMDB/IMDb id) reject outright. A present meta title
// (or alias/originalTitle) must match the request
// (title, aliases or originalTitle) or the already-
// matched search candidate under __score's rules;
// unrelated and sequel titles reject. A matching TMDB
// id proves identity even when the provider localizes
// the title. No identity fields at all is not a
// contradiction: real modules often return a bare
// linkList for the exact link/request they were given,
// so absent identity is accepted; present-but-
// contradictory identity never is.
function __metaIdentityOk(req, best, m, viaChain) {
  if (!m || typeof m !== 'object') return !!viaChain;
  if (Array.isArray(m)) {
    return m.length > 0 && m.every(function (e) {
      return __metaIdentityOk(req, best, e, viaChain);
    });
  }
  if (__identityEvidenceReason(m, req)) return false;
  if (__explicitTitleContradicts(req, m,
      best && best !== req
        ? [best.title || best.name || ''] : [])) {
    return false;
  }
  if (__rejectPhrase(m.title || m.name || '', req)) return false;
  var metaTmdb = m.tmdbId || m.tmdb_id || 0;
  var metaImdb = m.imdbId || m.imdb_id || '';
  if (metaTmdb && req.tmdbId
      && String(metaTmdb) !== String(req.tmdbId)) return false;
  // Metadata must stay bound to the selected candidate:
  // a different declared TMDB id is another chain.
  if (metaTmdb && best && best !== req
      && (best.tmdbId || best.tmdb_id)
      && String(metaTmdb)
        !== String(best.tmdbId || best.tmdb_id)) {
    return false;
  }
  if (metaImdb && req.imdbId
      && String(metaImdb).toLowerCase()
        !== String(req.imdbId).toLowerCase()) return false;
  if (__typeContradicts(req, m)) return false;
  var metaInfo = __candYearInfo(m);
  var wanted = __wantedYears(req);
  var rel = __yearRelation(wanted, metaInfo);
  var metaRunCandidate = m;
  // Chain-bound metadata may omit type when the selected result explicitly
  // declares series; do not infer a type without that guarded chain.
  if (viaChain && best && __knownTypes(best).indexOf('series') >= 0
      && !__knownTypes(m).length) {
    metaRunCandidate = {};
    for (var mk in m) metaRunCandidate[mk] = m[mk];
    metaRunCandidate.type = 'series';
  }
  var metaRun = __seriesRun(req, metaRunCandidate,
    __mainTitleScore(req, m, wanted, metaInfo.year), metaInfo);
  if (metaRun) rel = { known: true, exact: true, diff: 0, want: metaRun.first };
  var bestYear = best && best !== req
    ? __candYearInfo(best).year : 0;
  if (rel.known && rel.diff > 2) return false;
  if (metaInfo.year && bestYear
      && Math.abs(metaInfo.year - bestYear) > 1
      && !wanted.length) return false;
  var titles = [m.title || m.name || ''];
  if (Array.isArray(m.aliases)) titles = titles.concat(m.aliases);
  if (m.originalTitle) titles.push(m.originalTitle);
  if (m.alternateTitle) titles.push(m.alternateTitle);
  var hasTitle = titles.some(function (t) {
    var cleaned = __cleanTitle(__norm(t || ''));
    return cleaned && !/^(season \d{1,2}|series \d{1,2}|seasons \d{1,2} \d{1,2}|s\d{1,2}( s\d{1,2})?|\d{1,2}(st|nd|rd|th) season|specials|season \d{1,2} specials)$/
      .test(cleaned);
  });
  if (!hasTitle) {
    // Bare metadata is not independent proof. It counts
    // only when bound to the selected candidate chain,
    // or when the request itself was the lookup key
    // (meta-only flow, best === req).
    return best === req || (!!viaChain && !!best);
  }
  // A copied ID or candidate alias cannot make a
  // sequel/spin-off meta title into the requested
  // work (Avatar 2 with alias Avatar rejects).
  if (__mainTitleContradiction(req, m, wanted,
      metaInfo.year)) {
    return false;
  }
  // A copied ID or untrusted meta alias cannot make
  // an unrelated main title (Titanic for Avatar, with
  // or without alias Avatar) into the requested work.
  // Identity comes from the meta MAIN title matching
  // the request/trusted alias or the selected
  // candidate main title, or an app-verified mapping
  // bound to this meta/candidate. Script alone and
  // candidate-supplied provenance prove nothing.
  var metaIdMatches = !!((metaTmdb && req.tmdbId
        && String(metaTmdb) === String(req.tmdbId))
      || (metaImdb && req.imdbId
        && String(metaImdb).toLowerCase()
          === String(req.imdbId).toLowerCase()));
  // The mapping must bind this metadata record
  // itself (its own link, or provider+providerId /
  // provider+providerId). A mapping bound only to the
  // selected search result does not make unrelated
  // metadata verified, and the viaChain flag alone
  // is not provenance (V4). Bare chain-bound meta
  // (no own title) is handled above.
  if (metaIdMatches && __verifiedIdMapping(req, m)) {
    return true;
  }
  var mScore = m;
  if (__score(req, mScore) > 0) return true;
  if (best && best !== req && (best.title || best.name)) {
    var asReq = { title: best.title || best.name,
      aliases: [], originalTitle: '',
      type: best.type || req.type,
      year: best.year || req.year, tmdbId: 0 };
    if (__score(asReq, mScore) > 0) return true;
    // Only the selected candidate MAIN title binds
    // meta; candidate aliases are untrusted.
    var candTitles = [best.title || best.name || ''];
    // Meta MAIN title only: meta aliases are untrusted
    // and cannot bind an unrelated main title.
    var metaMain = m.title || m.name || '';
    var metaClean = [__stripArticle(
      __cleanTitle(__norm(metaMain)))];
    var aliasHit = candTitles.some(function (t) {
      var c = __stripArticle(__cleanTitle(__norm(t || '')));
      if (!c || metaClean.indexOf(c) < 0) return false;
      // A meta title missing the real leading word of
      // the matched candidate ("Guy" for "Free Guy")
      // is not the same work, cleaned forms aside.
      return __stripArticle(
          __cleanTitle(__norm(metaMain))) === c
        && !__leadingVerdict(t, metaMain, wanted,
          metaInfo.year);
    });
    if (aliasHit) return true;
  }
  return false;
}
// Pick search candidates to resolve. No credible match
// or an ambiguous tie returns NOTHING rather than
// guessing. A matching TMDB/IMDb id wins outright.
// Same name + same year distinct entries (identical
// cleaned title, identical variant metadata, different
// links, no id to distinguish) are a remake ambiguity:
// reject. Entries distinguishable as variants of the
// same work (quality/language/server/headers/subtitles
// metadata, or a style-only title difference: article,
// release words, alias name) are all kept, no cap.
function __variantMeta(c) {
  var text = String(c.title || c.name || '').toLowerCase();
  var q = String(c.quality || '').toLowerCase().trim();
  if (!q) {
    var qm = /\b(2160p|1080p|720p|480p|4k|uhd|fhd|hd)\b/i.exec(text);
    q = qm ? qm[1].toLowerCase() : '';
  }
  if (q === 'uhd' || q === '2160p') q = '4k';
  if (q === 'fhd') q = '1080p';
  if (q === 'hd') q = '720p';
  var lang = String(c.language || c.lang || '').toLowerCase().trim();
  if (!lang) {
    var words = text.match(/\b(english|hindi|tamil|telugu|malayalam|bengali|kannada|marathi|punjabi|korean|japanese|urdu|spanish|french|german|chinese|arabic|russian|portuguese|italian|turkish)\b/g);
    lang = words ? words.join(' ') : '';
  }
  var audio = String(c.audio || c.audioLanguage || c.audio_language || '').toLowerCase().trim();
  if (!audio && /\bdual[ ._-]*audio\b/.test(text)) audio = 'dual audio';
  if (!audio && /\bmulti(?:ple)?[ ._-]*audio\b/.test(text)) audio = 'multi audio';
  return JSON.stringify([q,lang,audio,
    String(c.server || c.source || '').toLowerCase(),
    __stableJson(c.headers || {}, true),
    __stableJson(c.subtitles || [], false)]);
}
function __variantCertain(c) {
  var v = JSON.parse(__variantMeta(c));
  var qualityKnown = v[0] && !/^(auto|unknown|und|n\/?a)$/.test(v[0]);
  var langKnown = v[1] && !/^(original|unknown(?: audio)?|und|n\/?a)$/.test(v[1]);
  var audioKnown = v[2] && !/^(original|unknown(?: audio)?|und|n\/?a)$/.test(v[2]);
  return !!(qualityKnown && (langKnown || audioKnown));
}
function __pickInternal(req, list) {
  var entries = [];
  (list || []).forEach(function (c, i) {
    if (!c || typeof c !== 'object') return;
    entries.push({ c: c, i: i, reason: '', picked: false });
  });
  var sole = entries.length === 1;
  entries.forEach(function (entry) {
    var r = __evaluate(req, entry.c, { sole: sole });
    entry.score = r.score;
    entry.reason = r.reason;
    entry.yearDiff = r.yearDiff;
    entry.effectiveYear = r.effectiveYear;
  });
  var scored = entries.filter(function (e) {
    return e.score > 0;
  });
  function finish(picked) {
    var rejected = entries.filter(function (e) {
      return !e.picked;
    }).map(function (e) {
      return { title: e.c.title || e.c.name || '',
               reason: e.reason || 'not picked' };
    });
    // No candidate cap here: nothing is truncated.
    return { picked: picked, rejected: rejected,
             accepted: entries.filter(function (e) { return e.picked; }).map(function (e) { return { reason: e.reason }; }),
             truncated: 0 };
  }
  function ambiguous() {
    scored.forEach(function (e) {
      e.picked = false;
      e.reason = 'ambiguous tie';
    });
    return finish([]);
  }
  // Year-tolerance competition: an exact year beats
  // 1-2 year offsets; offsets on different years with
  // no exact candidate are a plausible-remake ambiguity
  // and pick nothing; a single offset year may stand.
  // A missing-year identical duplicate of a dated entry
  // is unknown, not a variant: the dated entry wins.
  var hasId = scored.some(function (e) {
    return e.score >= 1000;
  });
  if (!hasId && scored.length > 1) {
    var seenTmdb = {}, seenImdb = {}, tmdbCount = 0, imdbCount = 0;
    scored.forEach(function (e) {
      if (e.score < 80) return;
      var t = String(e.c.tmdbId || e.c.tmdb_id || '');
      var im = String(e.c.imdbId || e.c.imdb_id || '').toLowerCase();
      if (t && !seenTmdb[t]) { seenTmdb[t] = true; tmdbCount++; }
      if (im && !seenImdb[im]) { seenImdb[im] = true; imdbCount++; }
    });
    if (tmdbCount > 1 || imdbCount > 1) return ambiguous();
    var exact = scored.filter(function (e) {
      return e.yearDiff === 0;
    });
    var dated = scored.filter(function (e) {
      return e.yearDiff >= 1;
    });
    if (exact.length && dated.length) {
      scored = scored.filter(function (e) {
        if (e.yearDiff < 1) return true;
        var same = __variantCertain(e.c) && exact.some(function (x) {
          return __variantCertain(x.c) && __variantMeta(x.c) === __variantMeta(e.c);
        });
        if (same) e.reason = 'exact year preferred';
        return !same;
      });
    } else if (dated.length) {
      var years = [];
      dated.forEach(function (e) {
        if (years.indexOf(e.effectiveYear) < 0) {
          years.push(e.effectiveYear);
        }
      });
      if (years.length > 1) {
        scored.forEach(function (e) {
          e.picked = false;
          e.reason = 'ambiguous year tolerance';
        });
        return finish([]);
      }
    }
    var datedNow = scored.filter(function (e) {
      return e.yearDiff >= 0;
    });
    if (datedNow.length) {
      scored = scored.filter(function (e) {
        if (e.yearDiff >= 0) return true;
        var dup = __variantCertain(e.c) && datedNow.some(function (d) {
          return __variantCertain(d.c) && __identityTitle(req, d.c)
              === __identityTitle(req, e.c)
            && __variantMeta(d.c) === __variantMeta(e.c)
            && String(__linkOf(d.c))
              !== String(__linkOf(e.c));
        });
        if (dup) {
          e.reason = 'year missing, dated candidate preferred';
          return false;
        }
        return true;
      });
    }
  }
  if (!scored.length) return finish([]);
  scored.sort(function (a, b) {
    return b.score - a.score || a.i - b.i;
  });
  var top = scored[0];
  var out = [], seenLinks = {};
  function push(entry) {
    // Same URL with different language/quality/server/
    // headers/subtitles is a different playable variant
    // and stays. No cap on valid candidates.
    var key = JSON.stringify([String(__linkOf(entry.c)),
      __variantMeta(entry.c)]);
    if (seenLinks[key]) {
      entry.reason = 'duplicate variant';
      return;
    }
    seenLinks[key] = 1;
    entry.picked = true;
    out.push(entry.c);
  }
  if (top.score >= 1000) {
    scored.forEach(function (entry) {
      if (entry.score >= 1000) push(entry);
      else entry.reason = 'id-proven candidate preferred';
    });
    return finish(out);
  }
  var topYear = top.effectiveYear;
  var topClean = __norm(top.c.title || top.c.name || '');
  var topTmdb = top.c.tmdbId || top.c.tmdb_id || 0;
  var topImdb = String(top.c.imdbId || top.c.imdb_id || '')
    .toLowerCase();
  for (var i = 0; i < scored.length; i++) {
    var entry = scored[i];
    var year = entry.effectiveYear;
    if (year && topYear && year !== topYear
        && !__wantedYears(req).length) {
      return ambiguous();
    }
    if (entry !== top && entry.score >= 80) {
      var eTmdb = entry.c.tmdbId || entry.c.tmdb_id || 0;
      var eImdb = String(entry.c.imdbId
        || entry.c.imdb_id || '').toLowerCase();
      if ((topTmdb && eTmdb
            && String(topTmdb) !== String(eTmdb))
          || (topImdb && eImdb && topImdb !== eImdb)) {
        return ambiguous();
      }
      if (!__wantedYears(req).length
          && ((year && !topYear) || (!year && topYear))) {
        return ambiguous();
      }

    }
    if (entry.score < 80 && entry !== top) {
      entry.reason = 'score below 80';
      continue;
    }
    if (year && topYear && year !== topYear && !__wantedYears(req).length) {
      entry.reason = 'year ' + year + ' vs ' + topYear;
      continue;
    }
    push(entry);
  }
  scored.forEach(function (e) {
    if (!e.picked && e.score > 0
        && /^(exact title|title match)/.test(e.reason)) {
      e.reason = 'not picked';
    }
  });
  return finish(out);
}
function __pickCandidates(req, list) {
  return __pickInternal(req, list).picked;
}
function __pickWithReasons(req, list) {
  return __pickInternal(req, list);
}
// Missing season/episode stays unknown (-1). Never
// guess season 1, never default a special to season 1;
// season 0 passes through intact.
function __wantSeason(req) {
  if (!req) return -1;
  return __strictInt(req.season);
}
function __wantEpisode(req) {
  if (!req) return -1;
  return __strictInt(req.episode);
}
function __linkOf(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  return entry.link || entry.url || entry.href
    || entry.episodesLink || entry.id || entry;
}
module.exports = {
  pickCandidates: __pickCandidates,
  pickWithReasons: __pickWithReasons,
  explainCandidate: __explainCandidate,
  scoreCandidate: __score,
  metaIdentityOk: __metaIdentityOk,
  seasonOf: __seasonOf,
  seasonRangeOf: __seasonRangeOf,
  episodeOf: __episodeOf,
  episodeRangeOf: __episodeRangeOf,
  exactEpisodeOk: __exactEpisodeOk,
  evidenceReason: __evidenceReason,
  knownTypes: __knownTypes,
  workTitleContradicts: __workTitleContradicts,
  explicitTitleContradicts:
    __explicitTitleContradicts,
  nestedIdentityContradicts:
    __nestedIdentityContradicts,
  streamEntryOk: __streamEntryOk,
  linkOf: __linkOf,
  normTitle: __norm
};
