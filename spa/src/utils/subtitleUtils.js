// Shared subtitle utilities:
//   - Filters out fake thumbnail/sprite preview VTTs (e.g. thumbnails/sprite_0.webp#xywh=0,90,160,90)
//   - Infers real language name & format/type (SRT/VTT/ASS/CC/Forced) from label or URL
//   - Parses WebVTT, SRT, AND ASS/SSA dialogue cues cleanly
//   - Fetches multi-language online subtitles from api.thesubtitledb.org (open CORS, no API key)

const FAKE_SUB_URL_RE = /(?:^|[/._-])(?:thumbs?|thumbnails?|sprites?|storyboards?|trickplay|previews?|bif)(?:[/._-]|$)/i;
const FAKE_CUE_RE = /#xywh=\d+,\d+,\d+,\d+|\.(?:webp|jpe?g|png|gif)#xywh=/i;

const LANG_NAME_BY_CODE = {
  en: 'English', eng: 'English', english: 'English',
  hi: 'Hindi', hin: 'Hindi', hindi: 'Hindi',
  ja: 'Japanese', jpn: 'Japanese', jp: 'Japanese', japanese: 'Japanese',
  es: 'Spanish', spa: 'Spanish', spanish: 'Spanish',
  fr: 'French', fre: 'French', fra: 'French', french: 'French',
  de: 'German', ger: 'German', deu: 'German', german: 'German',
  it: 'Italian', ita: 'Italian', italian: 'Italian',
  pt: 'Portuguese', por: 'Portuguese', 'pt-br': 'Portuguese (BR)', portuguese: 'Portuguese',
  ru: 'Russian', rus: 'Russian', russian: 'Russian',
  ar: 'Arabic', ara: 'Arabic', arabic: 'Arabic',
  ko: 'Korean', kor: 'Korean', korean: 'Korean',
  zh: 'Chinese', chi: 'Chinese', zho: 'Chinese', chinese: 'Chinese',
  ta: 'Tamil', tam: 'Tamil', tamil: 'Tamil',
  te: 'Telugu', tel: 'Telugu', telugu: 'Telugu',
  ml: 'Malayalam', mal: 'Malayalam', malayalam: 'Malayalam',
  kn: 'Kannada', kan: 'Kannada', kannada: 'Kannada',
  bn: 'Bengali', ben: 'Bengali', bengali: 'Bengali',
  mr: 'Marathi', mar: 'Marathi', marathi: 'Marathi',
  pa: 'Punjabi', pan: 'Punjabi', punjabi: 'Punjabi',
  gu: 'Gujarati', guj: 'Gujarati', gujarati: 'Gujarati',
  ur: 'Urdu', urd: 'Urdu', urdu: 'Urdu',
  id: 'Indonesian', ind: 'Indonesian', indonesian: 'Indonesian',
  tr: 'Turkish', tur: 'Turkish', turkish: 'Turkish',
  vi: 'Vietnamese', vie: 'Vietnamese', vietnamese: 'Vietnamese',
  nl: 'Dutch', dut: 'Dutch', nld: 'Dutch', dutch: 'Dutch',
  pl: 'Polish', pol: 'Polish', polish: 'Polish',
  ro: 'Romanian', rum: 'Romanian', ron: 'Romanian', romanian: 'Romanian',
  sv: 'Swedish', swe: 'Swedish', swedish: 'Swedish',
  da: 'Danish', dan: 'Danish', danish: 'Danish',
  fi: 'Finnish', fin: 'Finnish', finnish: 'Finnish',
  no: 'Norwegian', nor: 'Norwegian', norwegian: 'Norwegian',
  cs: 'Czech', cze: 'Czech', ces: 'Czech', czech: 'Czech',
  el: 'Greek', gre: 'Greek', ell: 'Greek', greek: 'Greek',
  he: 'Hebrew', heb: 'Hebrew', hebrew: 'Hebrew',
  hu: 'Hungarian', hun: 'Hungarian', hungarian: 'Hungarian',
  hr: 'Croatian', hrv: 'Croatian', croatian: 'Croatian',
  sr: 'Serbian', srp: 'Serbian', serbian: 'Serbian',
  sl: 'Slovenian', slv: 'Slovenian', slovenian: 'Slovenian',
  bs: 'Bosnian', bos: 'Bosnian', bosnian: 'Bosnian',
  bg: 'Bulgarian', bul: 'Bulgarian', bulgarian: 'Bulgarian',
  uk: 'Ukrainian', ukr: 'Ukrainian', ukrainian: 'Ukrainian',
  th: 'Thai', tha: 'Thai', thai: 'Thai',
  fa: 'Persian', per: 'Persian', fas: 'Persian', persian: 'Persian',
  ms: 'Malay', may: 'Malay', msa: 'Malay', malay: 'Malay',
  tl: 'Filipino', fil: 'Filipino', tagalog: 'Filipino'
};

export function isFakeSubtitleUrl(url) {
  const s = String(url || '').trim();
  if (!s) return true;
  return FAKE_SUB_URL_RE.test(s) || FAKE_CUE_RE.test(s);
}

export function isFakeSubtitleCue(text) {
  return FAKE_CUE_RE.test(String(text || ''));
}

export function langNameFromCode(code) {
  const raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return '';
  if (LANG_NAME_BY_CODE[raw]) return LANG_NAME_BY_CODE[raw];
  const base = raw.split('-')[0];
  return LANG_NAME_BY_CODE[base] || '';
}

function isGenericLabel(lbl) {
  const s = String(lbl || '').trim().toLowerCase();
  return !s || /^(subtitle|subtitles|sub|default|unknown|und|track\s*\d*|server|main|auto|cc)$/i.test(s);
}

export function inferSubtitleFormat(url = '', explicitFormat = '') {
  const f = String(explicitFormat || '').trim().toUpperCase().replace(/^\./, '');
  if (f && /^(VTT|SRT|ASS|SSA|SUB)$/.test(f)) return f;
  const u = String(url || '').toLowerCase();
  if (u.includes('.vtt')) return 'VTT';
  if (u.includes('.srt')) return 'SRT';
  if (u.includes('.ass')) return 'ASS';
  if (u.includes('.ssa')) return 'SSA';
  return '';
}

/**
 * Infers a clean user-facing subtitle label like "English", "Hindi · SRT", "English · CC".
 */
export function inferSubtitleLabel(sub) {
  const rawUrl = String(sub?.url || '').trim();
  const rawLabel = String(sub?.label || sub?.name || sub?.language || '').trim();
  const rawLang = String(sub?.language || sub?.lang || sub?.srclang || '').trim();

  let langName = langNameFromCode(rawLang);
  if (!langName && !isGenericLabel(rawLabel)) {
    langName = langNameFromCode(rawLabel) || rawLabel;
  }

  // Fallback: detect language from URL query params or filename segments
  if (!langName && rawUrl) {
    try {
      const u = new URL(rawUrl);
      const qLang = u.searchParams.get('lang') || u.searchParams.get('language') || u.searchParams.get('srclang') || '';
      langName = langNameFromCode(qLang);
      if (!langName) {
        const tokens = decodeURIComponent(u.pathname).toLowerCase().split(/[/._\-\s]+/).filter(Boolean);
        for (const tok of tokens) {
          if (tok.length >= 2 && LANG_NAME_BY_CODE[tok]) {
            langName = LANG_NAME_BY_CODE[tok];
            break;
          }
        }
      }
    } catch {
      const tokens = rawUrl.toLowerCase().split(/[/._\-?=&\s]+/).filter(Boolean);
      for (const tok of tokens) {
        if (tok.length >= 2 && LANG_NAME_BY_CODE[tok]) {
          langName = LANG_NAME_BY_CODE[tok];
          break;
        }
      }
    }
  }

  const fmt = inferSubtitleFormat(rawUrl, sub?.format);
  const hay = `${rawLabel} ${rawUrl}`.toLowerCase();
  const base = langName || (isGenericLabel(rawLabel) ? 'Unknown' : rawLabel);
  const tags = [];
  if (sub?.hearingImpaired || /\b(sdh|cc|hi|hearing[\s_-]*impaired)\b/i.test(hay)) tags.push('CC');
  if (/\bforced\b/i.test(hay)) tags.push('Forced');
  if (fmt && fmt !== 'VTT') tags.push(fmt);

  const uniqueTags = tags.filter((t) => !new RegExp(`\\b${t}\\b`, 'i').test(base));
  return uniqueTags.length ? `${base} · ${uniqueTags.join(' ')}` : base;
}

function parseCueTime(str) {
  const m = String(str || '').trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/);
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const ms = Number(String(m[4] || '0').padEnd(3, '0').slice(0, 3));
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function parseAssTime(str) {
  const m = String(str || '').trim().match(/(\d+):(\d{2}):(\d{2})\.(\d{1,3})/);
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const cs = Number(String(m[4] || '0').padEnd(2, '0').slice(0, 2));
  return h * 3600 + min * 60 + sec + cs / 100;
}

/**
 * Parses WebVTT, SRT, and ASS/SSA text into [{ start, end, text }].
 * Automatically rejects thumbnail sprite/storyboard VTT files (#xywh=...).
 */
export function parseSubtitleCues(rawText) {
  const text = String(rawText || '').replace(/\uFEFF/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];

  // ASS / SSA format
  if (/^\[Script Info\]/im.test(text) || /^Dialogue:\s*/im.test(text)) {
    const cues = [];
    for (const line of text.split('\n')) {
      if (!/^Dialogue:\s*/i.test(line)) continue;
      const parts = line.replace(/^Dialogue:\s*/i, '').split(',');
      if (parts.length < 10) continue;
      const start = parseAssTime(parts[1]);
      const end = parseAssTime(parts[2]);
      if (start === null || end === null || end <= start) continue;
      const body = parts
        .slice(9)
        .join(',')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\N/gi, '\n')
        .replace(/\\h/gi, ' ')
        .trim();
      if (body && !isFakeSubtitleCue(body)) cues.push({ start, end, text: body });
    }
    return cues;
  }

  // WebVTT / SRT format
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  let fakeCount = 0;
  for (const blk of blocks) {
    const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) continue;
    const [rawStart, rawEnd] = lines[tIdx].split('-->');
    const start = parseCueTime(rawStart);
    const end = parseCueTime(rawEnd);
    if (start === null || end === null || end <= start) continue;
    const body = lines
      .slice(tIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]*\}/g, '')
      .trim();
    if (!body) continue;
    if (isFakeSubtitleCue(body)) {
      fakeCount += 1;
      continue;
    }
    cues.push({ start, end, text: body });
  }
  // If this file was mostly/all sprite coordinates, drop it entirely
  if (fakeCount > 0 && fakeCount >= cues.length) return [];
  return cues;
}

const PRIORITY_LANGS = ['en', 'hi', 'ja', 'es', 'fr', 'pt', 'ar', 'ko', 'de', 'it', 'id', 'ta', 'te', 'ml', 'bn', 'ru'];

function formatOnlineItem(it) {
  const url = String(it?.download_url || '').trim();
  if (!url) return null;
  const lang = String(it?.language || '').trim().toLowerCase();
  const fmt = String(it?.format || 'srt').trim().toUpperCase();
  const name = langNameFromCode(lang) || lang.toUpperCase() || 'Unknown';
  const tags = [];
  if (it?.hearing_impaired) tags.push('CC');
  if (fmt && fmt !== 'VTT') tags.push(fmt);
  return {
    url,
    proxiedUrl: url, // api.thesubtitledb.org sends Access-Control-Allow-Origin: *
    language: lang,
    format: fmt,
    hearingImpaired: Boolean(it?.hearing_impaired),
    label: tags.length ? `${name} · ${tags.join(' ')}` : name,
    isOnline: true
  };
}

/**
 * Fetches multi-language subtitles from api.thesubtitledb.org (open CORS, no key).
 * Pulls priority languages (English, Hindi, Japanese, ...) plus up to 1 best track per other available language.
 */
export async function fetchOnlineSubtitles(request) {
  const tmdbId = String(request?.tmdbId || '').trim();
  if (!tmdbId) return [];
  const isTv = request?.mediaType === 'tv' || Number(request?.seasonNumber || 0) > 0;
  const s = Number(request?.seasonNumber || 0) || 1;
  const e = Number(request?.episodeNumber || 0) || 1;
  const baseUrl = isTv
    ? `https://api.thesubtitledb.org/v1/by-tmdb/tv/${encodeURIComponent(tmdbId)}?season=${s}&episode=${e}`
    : `https://api.thesubtitledb.org/v1/by-tmdb/movie/${encodeURIComponent(tmdbId)}`;

  const fetchJson = async (url, timeoutMs = 8000) => {
    const ctrl = new AbortController();
    const t = window.setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    } finally {
      window.clearTimeout(t);
    }
  };

  const mainData = await fetchJson(`${baseUrl}${isTv ? '&' : '?'}limit=50`);
  if (!mainData) return [];

  const langCounts = mainData?.title?.subtitle_languages || {};
  const availableCodes = Object.keys(langCounts);
  const allItems = Array.isArray(mainData?.subtitles?.items) ? [...mainData.subtitles.items] : [];

  // Pull up to 2 best tracks for top priority languages not already represented in the first page
  const haveCodes = new Set(allItems.map((x) => String(x?.language || '').toLowerCase()));
  const extraCodes = availableCodes
    .filter((c) => !haveCodes.has(c.toLowerCase()))
    .sort((a, b) => {
      const ia = PRIORITY_LANGS.indexOf(a.toLowerCase());
      const ib = PRIORITY_LANGS.indexOf(b.toLowerCase());
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    })
    .slice(0, 12);

  if (extraCodes.length > 0) {
    const extras = await Promise.all(
      extraCodes.map((code) => fetchJson(`${baseUrl}${isTv ? '&' : '?'}lang=${encodeURIComponent(code)}&limit=2`, 6000))
    );
    for (const ex of extras) {
      if (Array.isArray(ex?.subtitles?.items)) {
        allItems.push(...ex.subtitles.items);
      }
    }
  }

  // Pick up to 2 tracks for English/Hindi/Japanese and 1 best track for every other language
  const picked = [];
  const countByLang = new Map();
  const seenUrls = new Set();

  // Prefer vtt/srt over ass/ssa, non-HI before HI
  allItems.sort((a, b) => {
    const fmtScore = (x) => (/vtt/i.test(x?.format) ? 3 : /srt/i.test(x?.format) ? 2 : 1);
    const hiScore = (x) => (x?.hearing_impaired ? 0 : 1);
    return (fmtScore(b) - fmtScore(a)) || (hiScore(b) - hiScore(a));
  });

  for (const it of allItems) {
    const url = String(it?.download_url || '').trim();
    const lang = String(it?.language || '').toLowerCase();
    if (!url || !lang || seenUrls.has(url)) continue;
    const cap = (lang === 'en' || lang === 'hi' || lang === 'ja') ? 2 : 1;
    const cur = countByLang.get(lang) || 0;
    if (cur >= cap) continue;
    seenUrls.add(url);
    countByLang.set(lang, cur + 1);
    const formatted = formatOnlineItem(it);
    if (formatted) picked.push(formatted);
  }

  // Sort English -> Hindi -> Japanese -> priority -> A-Z
  picked.sort((a, b) => {
    const ia = PRIORITY_LANGS.indexOf(a.language);
    const ib = PRIORITY_LANGS.indexOf(b.language);
    const ra = ia === -1 ? 99 : ia;
    const rb = ib === -1 ? 99 : ib;
    if (ra !== rb) return ra - rb;
    return a.label.localeCompare(b.label);
  });

  // Number duplicate labels cleanly: "English · SRT 1", "English · SRT 2"
  const totals = new Map();
  for (const p of picked) totals.set(p.label, (totals.get(p.label) || 0) + 1);
  const idxMap = new Map();
  return picked.map((p) => {
    if ((totals.get(p.label) || 0) <= 1) return p;
    const n = (idxMap.get(p.label) || 0) + 1;
    idxMap.set(p.label, n);
    return { ...p, label: `${p.label} ${n}` };
  });
}
