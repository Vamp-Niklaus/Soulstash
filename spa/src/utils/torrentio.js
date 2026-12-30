// Torrentio Stremio-protocol fallback fetcher, parser, health flag evaluator, and scorer.
// Note: Raw P2P infoHash torrents cannot play directly inside browser/WebView <video>.
// Magnet URIs include all announced trackers so external torrent players (Stremio/TorrServe/LibreTorrent/VLC) connect fast.

export const TORRENTIO_BASE_URL = 'https://torrentio.strem.fun/language=hindi,telugu,tamil,japanese';

const cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

export function buildTorrentioStreamUrl({ imdbId, mediaType = 'movie', season = 1, episode = 1 }) {
  const id = String(imdbId || '').trim();
  if (!/^tt\d{5,12}$/i.test(id)) return '';
  if (mediaType === 'series' || mediaType === 'tv') {
    const s = Math.max(1, Number(season) || 1);
    const e = Math.max(1, Number(episode) || 1);
    return `${TORRENTIO_BASE_URL}/stream/series/${id}:${s}:${e}.json`;
  }
  return `${TORRENTIO_BASE_URL}/stream/movie/${id}.json`;
}

export function minSeedersForSizeGB(sizeGB) {
  const g = Number(sizeGB || 0);
  if (g <= 0) return 5;
  if (g < 1.5) return 5;
  if (g <= 4) return 10;
  if (g <= 10) return 20;
  if (g <= 15) return 30;
  return 40;
}

function parseSizeGB(text) {
  const m = String(text || '').match(/💾\s*([\d.]+)\s*(TB|GB|MB|KB)/i)
    || String(text || '').match(/\b([\d.]+)\s*(TB|GB|MB)\b/i);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  const unit = m[2].toUpperCase();
  if (unit === 'TB') return val * 1024;
  if (unit === 'MB') return val / 1024;
  if (unit === 'KB') return val / (1024 * 1024);
  return val;
}

function parseSeeders(text) {
  const m = String(text || '').match(/👤\s*(\d+)/);
  return m ? Number(m[1]) || 0 : 0;
}

function parseTracker(text) {
  const m = String(text || '').match(/⚙️\s*([^\n]+)/);
  return m ? m[1].trim() : '';
}

function parseResolution(name, title, filename) {
  const hay = `${name || ''} ${title || ''} ${filename || ''}`.toLowerCase();
  const isCam = /\b(cam|hdcam|hqcam|telesync|hdts|ts|tc|telecine|s-print|pre[\s.-]?dvd)\b/i.test(hay);
  if (isCam) return { label: /telesync|hdts/i.test(hay) ? 'TS' : 'CAM', score: 0, isCam: true };
  if (/\b(2160p|4k|uhd)\b/i.test(hay)) return { label: '4K', score: 2160, isCam: false };
  if (/\b1440p\b/i.test(hay)) return { label: '1440p', score: 1440, isCam: false };
  if (/\b1080p\b/i.test(hay)) return { label: '1080p', score: 1080, isCam: false };
  if (/\b720p\b/i.test(hay)) return { label: '720p', score: 720, isCam: false };
  if (/\b(480p|576p|dvdrip)\b/i.test(hay)) return { label: '480p', score: 480, isCam: false };
  return { label: 'WEB', score: 600, isCam: false };
}

function parseLanguages(title, filename) {
  // ONLY inspect the release name / filename (line 1 of title + behaviorHints.filename).
  // NEVER read Torrentio's flag emoji line — those flags mix subtitle languages with audio!
  const firstLine = String(title || '').split('\n')[0] || '';
  const nameOnly = `${filename || ''}\n${firstLine}`.toLowerCase();
  const langs = new Set();
  if (/\b(hindi|hin|hi)\b/i.test(nameOnly)) langs.add('hi');
  if (/\b(tamil|tam)\b/i.test(nameOnly)) langs.add('ta');
  if (/\b(telugu|tel)\b/i.test(nameOnly)) langs.add('te');
  if (/\b(malayalam|mal)\b/i.test(nameOnly)) langs.add('ml');
  if (/\b(kannada|kan)\b/i.test(nameOnly)) langs.add('kn');
  if (/\b(bengali|ben|bangla)\b/i.test(nameOnly)) langs.add('bn');
  if (/\b(punjabi|pun)\b/i.test(nameOnly)) langs.add('pa');
  if (/\b(marathi|mar)\b/i.test(nameOnly)) langs.add('mr');
  if (/\b(japanese|jap|jpn)\b/i.test(nameOnly)) langs.add('ja');
  if (/\b(english|eng)\b/i.test(nameOnly)) langs.add('en');
  const isMulti = /\b(multi[\s.-]?audio|dual[\s.-]?audio|\bmulti\b|\bdual\b)\b/i.test(nameOnly);
  if (isMulti) langs.add('multi');
  return Array.from(langs);
}

const DEFAULT_PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://explodie.org:6969/announce'
];

export function buildMagnetUri(infoHash, displayName = '', sources = []) {
  const ih = String(infoHash || '').trim().toLowerCase();
  if (!ih) return '';
  const params = [`xt=urn:btih:${encodeURIComponent(ih)}`];
  if (displayName) params.push(`dn=${encodeURIComponent(displayName)}`);
  const seen = new Set();
  const pushTracker = (tr) => {
    const clean = String(tr || '').trim();
    if (!clean || seen.has(clean) || seen.size >= 12) return;
    seen.add(clean);
    params.push(`tr=${encodeURIComponent(clean)}`);
  };
  for (const src of (Array.isArray(sources) ? sources : [])) {
    const s = String(src || '');
    if (!s.startsWith('tracker:')) continue;
    pushTracker(s.slice('tracker:'.length));
  }
  // Torrentio often omits sources[]; append public UDP trackers so libtorrent finds peers immediately on cellular
  if (seen.size < 4) {
    for (const tr of DEFAULT_PUBLIC_TRACKERS) pushTracker(tr);
  }
  return `magnet:?${params.join('&')}`;
}

function parseCodecProfile(title, filename) {
  const hay = `${title || ''} ${filename || ''}`.toLowerCase();
  const isAvi = /\.avi\b/i.test(hay);
  const isMp4 = /\.mp4\b/i.test(hay) || /\bmp4\b/i.test(hay);
  const isWebm = /\.webm\b/i.test(hay);
  const isMkv = /\.mkv\b/i.test(hay);
  const isXvidOrDivx = /\b(xvid|divx)\b/i.test(hay);
  const isH264 = /\b(x264|h\.?264|avc)\b/i.test(hay);
  const isHevc = /\b(x265|h\.?265|hevc|10bit)\b/i.test(hay);
  const isAac = /\baac\b/i.test(hay);
  const isUnsupportedAudio = /\b(dts|dts-hd|truehd|atmos|ac-?3|eac-?3|ddp?5\.1|dd\+5\.1|dd5\.1)\b/i.test(hay);

  let codecPts = 0;
  if (isAvi) codecPts -= 1200;
  else if (isMp4) codecPts += 700;
  else if (isWebm) codecPts += 500;
  else if (isMkv) codecPts -= 200;
  if (isXvidOrDivx) codecPts -= 1200;
  else if (isH264) codecPts += 400;
  else if (isHevc) codecPts -= 150;
  if (isAac) codecPts += 350;
  if (isUnsupportedAudio && !isAac) codecPts -= 450;

  const isWebViewCompatible = Boolean((isMp4 || isWebm) && !isAvi && !isXvidOrDivx && !isUnsupportedAudio);
  const container = isAvi ? 'AVI' : (isMp4 ? 'MP4' : (isWebm ? 'WEBM' : (isMkv ? 'MKV' : '')));
  return {
    container,
    isMp4,
    isH264,
    isAac,
    isUnsupportedAudio,
    isWebViewCompatible,
    codecPts
  };
}

export function scoreTorrentioStream(raw, { preferredLang = '', originalLang = '' } = {}) {
  if (!raw?.infoHash) return null;
  const name = String(raw.name || '');
  const title = String(raw.title || '');
  const filename = String(raw.behaviorHints?.filename || '');
  const firstLine = (filename || title.split('\n')[0] || raw.infoHash).trim();
  const seeders = parseSeeders(title);
  const sizeGB = parseSizeGB(title);
  const tracker = parseTracker(title);
  const res = parseResolution(name, title, filename);
  const languages = parseLanguages(title, filename);
  const codec = parseCodecProfile(title, filename);
  const minSeedersRequired = minSeedersForSizeGB(sizeGB);

  const pref = String(preferredLang || '').toLowerCase();
  const orig = String(originalLang || '').toLowerCase();
  const hayAll = `${title}\n${filename}`.toLowerCase();
  const hasExplicitLangMatch = Boolean(pref && languages.includes(pref));
  const hasAudioDesc = /\b(ad|audio[\s.-]?desc(?:ription)?)\b/i.test(hayAll) && /\b(vf2|vff|vfq|truefrench|french|multi)\b/i.test(hayAll);
  const hasNonPrefForeignTag = /\b(vf2|vff|vfq|truefrench|french|dublado|pt[\s.-]?br|italian|italiano|latino|castellano|german|deutsch|russian|polish|ukrainian|spanish)\b/i.test(hayAll)
    && !['fr', 'it', 'pt', 'es', 'de', 'ru', 'pl', 'uk'].includes(pref || orig);
  const hasPrefMatch = Boolean(hasExplicitLangMatch || (pref && languages.includes('multi') && !hasNonPrefForeignTag && !hasAudioDesc && ['hi', 'ta', 'te', 'ml', 'kn', 'en', 'ja'].includes(pref)));
  const hasExplicitHindi = languages.includes('hi');
  const hasAmbiguousMulti = languages.includes('multi') && !hasNonPrefForeignTag && !hasAudioDesc;
  const hasHindiOrMulti = hasExplicitHindi || hasAmbiguousMulti;
  const hasSouthIndian = languages.includes('te') || languages.includes('ta') || languages.includes('ml') || languages.includes('kn');
  const hasJapanese = languages.includes('ja');
  const hasEnglish = languages.includes('en') || (languages.length === 0 && (!orig || orig === 'en'));

  let langTierScore = 1000;
  if (hasExplicitLangMatch) langTierScore = 12500;
  else if (hasPrefMatch) langTierScore = 11500;
  else if (hasExplicitHindi) langTierScore = 10500;
  else if (hasAmbiguousMulti) langTierScore = 9500;
  else if (hasSouthIndian) langTierScore = 8000;
  else if (hasJapanese) langTierScore = 6000;
  else if (hasEnglish) langTierScore = 2000;
  if (hasAudioDesc) langTierScore -= 3000;
  if (hasNonPrefForeignTag && !hasExplicitLangMatch && !hasHindiOrMulti && !hasSouthIndian) langTierScore -= 1500;

  let resPts = 120;
  if (res.isCam) resPts = -2500;
  else if (res.score >= 2160) resPts = 600;
  else if (res.score >= 1440) resPts = 500;
  else if (res.score >= 1080) resPts = 450;
  else if (res.score >= 720) resPts = 300;
  else if (res.score >= 600) resPts = 200;

  const hasMinSeeders = seeders >= minSeedersRequired;
  const seederPts = seeders === 0
    ? -4000
    : Math.min(800, seeders * 20) + (hasMinSeeders ? 500 : -600);

  // Continuous size efficiency factor (no hard cliff: sweet spot 0.8–5 GB, gently penalizes giant 20–40 GB remuxes)
  let sizePts = 0;
  if (sizeGB > 0) {
    if (sizeGB >= 0.8 && sizeGB <= 5) sizePts = 200;
    else if (sizeGB < 0.8) sizePts = Math.round((sizeGB / 0.8) * 150);
    else if (sizeGB <= 10) sizePts = Math.round(200 - (sizeGB - 5) * 35);
    else sizePts = Math.round(-Math.min(2000, (sizeGB - 6) * 45));
  }

  const isReasonableSize = sizeGB === 0 || (sizeGB >= 0.15 && sizeGB <= 15);
  const hasGoodQuality = !res.isCam && (res.score >= 720 || (res.score >= 600 && isReasonableSize && hasMinSeeders));
  const hasPreferredLang = hasPrefMatch || hasHindiOrMulti || hasSouthIndian || hasJapanese || hasEnglish;
  const passedAllFlags = Boolean(hasMinSeeders && hasGoodQuality && isReasonableSize && hasPreferredLang);

  const score = Math.round(langTierScore + resPts + seederPts + sizePts + codec.codecPts);
  const fileIdx = Number.isInteger(raw.fileIdx) ? raw.fileIdx : -1;
  const uniqueId = `torrent:${String(raw.infoHash).toLowerCase()}:${fileIdx >= 0 ? fileIdx : 0}`;
  const explicitLangs = languages.map((l) => (l === 'multi' ? 'MULTI' : l.toUpperCase())).join('/');
  // Keep explicit release-name audio tags clean (no confusing '?' suffix); flag emojis are never read.
  const shortLangs = explicitLangs || 'Unlisted';
  const isHindi = languages.includes('hi');
  const sizeText = sizeGB > 0 ? (sizeGB >= 1 ? `${sizeGB.toFixed(sizeGB >= 10 ? 0 : 1)}GB` : `${Math.round(sizeGB * 1024)}MB`) : '';

  return {
    id: uniqueId,
    infoHash: String(raw.infoHash).toLowerCase(),
    fileIdx,
    title: firstLine,
    resolution: res.label,
    resScore: res.score,
    isHindi,
    container: codec.container,
    isMp4: codec.isMp4,
    isH264: codec.isH264,
    isAac: codec.isAac,
    isWebViewCompatible: codec.isWebViewCompatible,
    langsVerified: false,
    seeders,
    minSeedersRequired,
    sizeGB: Number(sizeGB.toFixed(2)),
    sizeText,
    tracker,
    languages,
    shortLangs,
    magnetUrl: buildMagnetUri(raw.infoHash, firstLine, raw.sources),
    score,
    flags: {
      hasMinSeeders,
      hasGoodQuality,
      isReasonableSize,
      hasPreferredLang,
      isWebViewCompatible: codec.isWebViewCompatible,
      passedAllFlags
    }
  };
}

export async function fetchTorrentioStreams({
  imdbId,
  mediaType = 'movie',
  season = 1,
  episode = 1,
  preferredLang = '',
  originalLang = '',
  limit = 50,
  timeoutMs = 10000
} = {}) {
  const url = buildTorrentioStreamUrl({ imdbId, mediaType, season, episode });
  if (!url) return [];
  const cacheKey = `${url}|${preferredLang}|${originalLang}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return [];
    const data = await res.json();
    const streams = Array.isArray(data?.streams) ? data.streams : [];
    const seen = new Set();
    const scored = [];
    for (const s of streams) {
      const item = scoreTorrentioStream(s, { preferredLang, originalLang });
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      scored.push(item);
    }
    // Strictly keep ONLY torrents meeting minSeedersForSizeGB(sizeGB).
    // Low-peer torrents are excluded completely and ONLY used as a last resort when zero healthy torrents exist.
    const healthy = scored.filter((s) => Boolean(s.flags?.hasMinSeeders));
    const isLastResort = healthy.length === 0;
    const peerPool = isLastResort
      ? scored
          .filter((s) => s.seeders > 0)
          .map((s) => ({ ...s, isLastResort: true }))
      : healthy.map((s) => ({ ...s, isLastResort: false }));

    // Enforce 720p minimum quality floor (exclude CAM, TS, 480p, untagged <720p) when >=720p torrents exist.
    const hdPool = peerPool.filter((s) => s.resScore >= 720);
    const pool = hdPool.length > 0 ? hdPool : peerPool;

    // Split into explicit Hindi vs Non-Hindi, each sorted strictly by quality (4K -> 1440p -> 1080p -> 720p), then peers desc.
    const byQualityThenPeers = (a, b) => (b.resScore - a.resScore) || (b.seeders - a.seeders) || (b.score - a.score);
    const hindiList = pool.filter((s) => s.isHindi).sort(byQualityThenPeers);
    const nonHindiList = pool.filter((s) => !s.isHindi).sort(byQualityThenPeers);

    const halfLimit = Math.max(10, Math.floor(limit / 2));
    const result = [
      ...hindiList.slice(0, halfLimit),
      ...nonHindiList.slice(0, Math.max(0, limit - Math.min(hindiList.length, halfLimit)))
    ];
    // Fill any remaining slots from leftover Hindi items if Non-Hindi was small
    if (result.length < limit && hindiList.length > halfLimit) {
      for (const s of hindiList.slice(halfLimit)) {
        if (result.length >= limit) break;
        result.push(s);
      }
    }
    try {
      console.info('[TorrentFilter]', {
        url,
        total: scored.length,
        healthy: healthy.length,
        hdCount: hdPool.length,
        hindiCount: hindiList.length,
        nonHindiCount: nonHindiList.length,
        returned: result.length,
        lastResort: isLastResort
      });
    } catch {}
    cache.set(cacheKey, { at: Date.now(), items: result });
    return result;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
