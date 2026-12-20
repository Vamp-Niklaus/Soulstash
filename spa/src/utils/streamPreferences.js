import { apiFetch, getToken, getCurrentUsername } from '../api/client.js';
import { getCanonicalSourceKey, findPlayableSourceByKey } from './playerUtils.js';

const STREAM_PREFS_KEY = 'soulstash_stream_prefs';
const STREAM_PREFS_OWNER_KEY = 'soulstash_stream_prefs_owner';
const STREAM_PREFS_PENDING_KEY = 'soulstash_stream_prefs_pending';
const ANIME_ID_CACHE_KEY = 'soulstash_anime_id_cache_v2';

const MAX_ITEM_STREAMS = 500;
const MAX_SERIES_LAST = 300;
const MAX_ANIME_CACHE = 300;
const NEGATIVE_ANIME_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let activePrefsSyncPromise = null;
let lastPrefsSyncAt = 0;

function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function defaultPrefs() {
  return {
    movieCounts: {},
    seriesCounts: {},
    itemStreams: {},
    seriesLastStreams: {},
    updatedAt: 0
  };
}

function defaultPending() {
  return {
    movieDeltas: {},
    seriesDeltas: {},
    itemStreams: {},
    seriesLastStreams: {},
    animeIds: {}
  };
}

function trimMapByTimestamp(mapObj, limit) {
  if (!mapObj || typeof mapObj !== 'object') return {};
  const entries = Object.entries(mapObj).filter(([k, v]) => k && v && typeof v === 'object');
  if (entries.length <= limit) return Object.fromEntries(entries);
  entries.sort((a, b) => (Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0)));
  return Object.fromEntries(entries.slice(0, limit));
}

function readStreamPrefs() {
  const raw = readStorage(STREAM_PREFS_KEY, null);
  if (!raw || typeof raw !== 'object') return defaultPrefs();
  return {
    movieCounts: raw.movieCounts && typeof raw.movieCounts === 'object' ? raw.movieCounts : {},
    seriesCounts: raw.seriesCounts && typeof raw.seriesCounts === 'object' ? raw.seriesCounts : {},
    itemStreams: raw.itemStreams && typeof raw.itemStreams === 'object' ? raw.itemStreams : {},
    seriesLastStreams: raw.seriesLastStreams && typeof raw.seriesLastStreams === 'object' ? raw.seriesLastStreams : {},
    updatedAt: Number(raw.updatedAt) || 0
  };
}

function writeStreamPrefs(prefs) {
  writeStorage(STREAM_PREFS_KEY, {
    movieCounts: prefs.movieCounts || {},
    seriesCounts: prefs.seriesCounts || {},
    itemStreams: trimMapByTimestamp(prefs.itemStreams, MAX_ITEM_STREAMS),
    seriesLastStreams: trimMapByTimestamp(prefs.seriesLastStreams, MAX_SERIES_LAST),
    updatedAt: Number(prefs.updatedAt) || Date.now()
  });
}

function readPending() {
  const raw = readStorage(STREAM_PREFS_PENDING_KEY, null);
  if (!raw || typeof raw !== 'object') return defaultPending();
  return {
    movieDeltas: raw.movieDeltas && typeof raw.movieDeltas === 'object' ? raw.movieDeltas : {},
    seriesDeltas: raw.seriesDeltas && typeof raw.seriesDeltas === 'object' ? raw.seriesDeltas : {},
    itemStreams: raw.itemStreams && typeof raw.itemStreams === 'object' ? raw.itemStreams : {},
    seriesLastStreams: raw.seriesLastStreams && typeof raw.seriesLastStreams === 'object' ? raw.seriesLastStreams : {},
    animeIds: raw.animeIds && typeof raw.animeIds === 'object' ? raw.animeIds : {}
  };
}

function writePending(pending) {
  const hasContent =
    Object.keys(pending.movieDeltas || {}).length > 0 ||
    Object.keys(pending.seriesDeltas || {}).length > 0 ||
    Object.keys(pending.itemStreams || {}).length > 0 ||
    Object.keys(pending.seriesLastStreams || {}).length > 0 ||
    Object.keys(pending.animeIds || {}).length > 0;
  if (!hasContent) {
    try { localStorage.removeItem(STREAM_PREFS_PENDING_KEY); } catch {}
    return;
  }
  writeStorage(STREAM_PREFS_PENDING_KEY, pending);
}

// ---------------------------------------------------------------------------
// Content & Episode Key Helpers
// ---------------------------------------------------------------------------

export function cleanContentKey(request) {
  if (!request) return '';
  const raw = request.tmdbId || request.id || request.kartoonsSlug || request.kartoons_slug || request.slug || '';
  return String(raw).trim().toLowerCase().replace(/^kartoons-/, '');
}

export function getContentItemStreamKey(request) {
  if (!request || request.isTrailer) return '';
  const cid = cleanContentKey(request);
  if (!cid) return '';
  if (String(request.mediaType || '').toLowerCase() === 'series') {
    const s = Number(request.seasonNumber) || 1;
    const e = request.episodeNumber != null ? String(request.episodeNumber) : '1';
    return `series:${cid}:s${s}:e${e}`;
  }
  return `movie:${cid}`;
}

export function getSeriesPrefKey(request) {
  if (!request || request.isTrailer) return '';
  if (String(request.mediaType || '').toLowerCase() !== 'series') return '';
  return cleanContentKey(request);
}

// ---------------------------------------------------------------------------
// MAL / AniList ID Local & Cloud Cache
// ---------------------------------------------------------------------------

function normalizeAnimeTitle(raw = '') {
  return String(raw || '')
    .replace(/\s*S\d+E\d+.*$/i, '')
    .replace(/\s*Season\s*\d+.*$/i, '')
    .replace(/\s*Episode\s*\d+.*$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function buildAnimeCacheKeys(request) {
  if (!request) return [];
  const type = String(request.mediaType || '').toLowerCase() === 'movie' ? 'movie' : 'series';
  const keys = [];
  const tmdbRaw = String(request.tmdbId || '').trim();
  if (tmdbRaw && !tmdbRaw.startsWith('kartoons-') && /^\d+$/.test(tmdbRaw)) {
    keys.push(`tmdb:${type}:${tmdbRaw}`);
  }
  const kSlug = String(request.kartoonsSlug || request.kartoons_slug || '').trim().toLowerCase();
  if (kSlug) {
    keys.push(`kartoon:${type}:${kSlug}`);
  }
  const cleanName = normalizeAnimeTitle(request.seriesTitle || request.title || request.originalTitle || request.originalName || '');
  const year = Number(request.year) || '';
  if (cleanName) {
    keys.push(`title:${type}:${cleanName}:${year}`);
    if (year) keys.push(`title:${type}:${cleanName}:`);
  }
  return Array.from(new Set(keys));
}

export function getCachedAnimeIds(request) {
  if (!request) return null;
  if (request.anilistId) {
    return {
      anilistId: Number(request.anilistId),
      malId: Number(request.malId || request.anilistId),
      fromCache: true
    };
  }
  const cache = readStorage(ANIME_ID_CACHE_KEY, {});
  if (!cache || typeof cache !== 'object') return null;

  const keys = buildAnimeCacheKeys(request);
  for (const key of keys) {
    const entry = cache[key];
    if (!entry || typeof entry !== 'object') continue;
    const aid = Number(entry.anilistId || 0);
    if (aid > 0) {
      return {
        anilistId: aid,
        malId: Number(entry.malId || aid),
        fromCache: true
      };
    }
    if (entry.missedAt && Date.now() - Number(entry.missedAt) < NEGATIVE_ANIME_TTL_MS) {
      return { anilistId: 0, malId: 0, notFound: true, fromCache: true };
    }
  }
  return null;
}

export function saveCachedAnimeIds(request, match) {
  const keys = buildAnimeCacheKeys(request);
  if (!keys.length) return;
  const cache = readStorage(ANIME_ID_CACHE_KEY, {});
  const nextCache = cache && typeof cache === 'object' ? { ...cache } : {};
  const now = Date.now();

  if (match && Number(match.anilistId) > 0) {
    const entry = {
      anilistId: Number(match.anilistId),
      malId: Number(match.malId || match.anilistId),
      updatedAt: now
    };
    const syncKeys = keys.filter((k) => !k.endsWith(':'));
    const targets = syncKeys.length ? syncKeys : keys;
    for (const k of targets) {
      nextCache[k] = entry;
    }
    writeStorage(ANIME_ID_CACHE_KEY, trimMapByTimestamp(nextCache, MAX_ANIME_CACHE));

    // Sync valid anime/MAL mappings to cloud
    const primaryKey = targets[0];
    if (primaryKey) {
      const pending = readPending();
      pending.animeIds[primaryKey] = entry;
      writePending(pending);
      if (getToken()) {
        flushPendingStreamPreferences().catch(() => {});
      }
    }
  } else {
    // Negative sentinel cached locally for 7 days so live-action series don't hammer AniList every episode
    const primaryKey = keys[0];
    nextCache[primaryKey] = { anilistId: 0, malId: 0, missedAt: now, updatedAt: now };
    writeStorage(ANIME_ID_CACHE_KEY, trimMapByTimestamp(nextCache, MAX_ANIME_CACHE));
  }
}

// ---------------------------------------------------------------------------
// Stream Selection Memory & Movie / Series Rating Resolution
// ---------------------------------------------------------------------------

function sortedRankedKeys(countsObj = {}) {
  return Object.entries(countsObj)
    .filter(([key, val]) => key && Number(val) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([key]) => key);
}

export function resolvePreferredSource(request, playableSources = []) {
  if (!request || request.isTrailer) {
    return { source: null, candidates: [], waitingForKey: '', sourceOrigin: 'trailer', hasAnyPreference: false };
  }

  const prefs = readStreamPrefs();
  const isSeries = String(request.mediaType || '').toLowerCase() === 'series';
  const itemKey = getContentItemStreamKey(request);
  const seriesKey = getSeriesPrefKey(request);

  const rawCandidates = [];
  const seen = new Set();
  const addCandidate = (key, origin) => {
    const clean = String(key || '').trim().toLowerCase();
    // Never auto-select YouTube as default from remembered preferences
    if (!clean || clean === 'youtube' || clean.includes('youtu') || seen.has(clean)) return;
    seen.add(clean);
    rawCandidates.push({ key: clean, origin });
  };

  // Priority 1: Exact stream previously used for this specific movie or specific episode
  if (itemKey && prefs.itemStreams[itemKey]?.sourceKey) {
    addCandidate(prefs.itemStreams[itemKey].sourceKey, 'item');
  }

  if (isSeries) {
    // Priority 2 (Series fresh episode): Last used stream on this series
    if (seriesKey && prefs.seriesLastStreams[seriesKey]?.sourceKey) {
      addCandidate(prefs.seriesLastStreams[seriesKey].sourceKey, 'series-last');
    }
    // Priority 3 (Brand-new series): Most frequently used streams across all series
    for (const rankedKey of sortedRankedKeys(prefs.seriesCounts)) {
      addCandidate(rankedKey, 'series-top');
    }
  } else {
    // Priority 2 (Fresh movie): Most frequently used streams across all movies
    for (const rankedKey of sortedRankedKeys(prefs.movieCounts)) {
      addCandidate(rankedKey, 'movie-top');
    }
  }

  for (const candidate of rawCandidates) {
    const matched = findPlayableSourceByKey(playableSources, candidate.key);
    if (matched) {
      return {
        source: matched,
        preferredKey: candidate.key,
        sourceOrigin: candidate.origin,
        candidates: rawCandidates,
        waitingForKey: '',
        hasAnyPreference: true
      };
    }
  }

  return {
    source: null,
    preferredKey: '',
    sourceOrigin: '',
    candidates: rawCandidates,
    waitingForKey: rawCandidates[0]?.key || '',
    hasAnyPreference: rawCandidates.length > 0
  };
}

export function hasSavedSeriesLastStream(request) {
  const seriesKey = getSeriesPrefKey(request);
  if (!seriesKey) return false;
  const prefs = readStreamPrefs();
  return Boolean(prefs.seriesLastStreams?.[seriesKey]?.sourceKey);
}

/**
 * Sorts playable sources by the user's preference/usage frequency:
 * 1. Saved stream for this exact movie/episode
 * 2. Saved last-used stream for this series
 * 3. Most-used streams for movies or series overall
 * 4. Original order for ties
 */
export function sortSourcesByPreference(request, playableSources = []) {
  if (!Array.isArray(playableSources) || playableSources.length <= 1) {
    return playableSources || [];
  }
  const prefs = readStreamPrefs();
  const isSeries = String(request?.mediaType || '').toLowerCase() === 'series';
  const itemKey = getContentItemStreamKey(request);
  const seriesKey = getSeriesPrefKey(request);
  const itemSavedKey = itemKey ? String(prefs.itemStreams?.[itemKey]?.sourceKey || '').toLowerCase() : '';
  const seriesSavedKey = (isSeries && seriesKey) ? String(prefs.seriesLastStreams?.[seriesKey]?.sourceKey || '').toLowerCase() : '';
  const counts = isSeries ? (prefs.seriesCounts || {}) : (prefs.movieCounts || {});

  const scoreOf = (src) => {
    const canonical = getCanonicalSourceKey(src);
    const rawId = String(src?.id || '').trim().toLowerCase();
    const rawKey = String(src?.key || '').trim().toLowerCase();
    const matchesKey = (k) => k && (canonical === k || rawId === k || rawKey === k || (k.startsWith('kartoon-') && canonical === 'kartoon'));
    let score = 0;
    if (matchesKey(itemSavedKey)) score += 1_000_000;
    if (matchesKey(seriesSavedKey)) score += 500_000;
    const count = Number(counts[canonical] || counts[rawId] || counts[rawKey] || 0);
    if (count > 0) score += count * 1000;
    return score;
  };

  return [...playableSources]
    .map((src, idx) => ({ src, idx, score: scoreOf(src) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .map((entry) => entry.src);
}

export function recordStreamSelection(
  request,
  source,
  { incrementCount = true, updateSeriesLast = true } = {}
) {
  if (!request || request.isTrailer || !source) return;
  const canonicalKey = getCanonicalSourceKey(source);
  if (!canonicalKey) return;

  const isSeries = String(request.mediaType || '').toLowerCase() === 'series';
  const itemKey = getContentItemStreamKey(request);
  const seriesKey = getSeriesPrefKey(request);
  if (!itemKey) return;

  const now = Date.now();
  const prefs = readStreamPrefs();
  const pending = readPending();

  const itemEntry = { sourceKey: canonicalKey, updatedAt: now };
  prefs.itemStreams[itemKey] = itemEntry;
  pending.itemStreams[itemKey] = itemEntry;

  if (isSeries && seriesKey && (updateSeriesLast || !prefs.seriesLastStreams[seriesKey]?.sourceKey)) {
    const seriesEntry = { sourceKey: canonicalKey, updatedAt: now };
    prefs.seriesLastStreams[seriesKey] = seriesEntry;
    pending.seriesLastStreams[seriesKey] = seriesEntry;
  }

  if (incrementCount) {
    if (isSeries) {
      prefs.seriesCounts[canonicalKey] = (Number(prefs.seriesCounts[canonicalKey]) || 0) + 1;
      pending.seriesDeltas[canonicalKey] = (Number(pending.seriesDeltas[canonicalKey]) || 0) + 1;
    } else {
      prefs.movieCounts[canonicalKey] = (Number(prefs.movieCounts[canonicalKey]) || 0) + 1;
      pending.movieDeltas[canonicalKey] = (Number(pending.movieDeltas[canonicalKey]) || 0) + 1;
    }
  }

  prefs.updatedAt = now;
  const username = getCurrentUsername();
  if (username) {
    try { localStorage.setItem(STREAM_PREFS_OWNER_KEY, username); } catch {}
  }

  writeStreamPrefs(prefs);
  writePending(pending);

  if (getToken()) {
    flushPendingStreamPreferences().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Cloud Sync Helpers (/api/auth/stream-preferences)
// ---------------------------------------------------------------------------

function applyMergedCloudPrefs(serverPrefs) {
  if (!serverPrefs || typeof serverPrefs !== 'object') return;
  writeStreamPrefs(serverPrefs);
  if (serverPrefs.animeIds && typeof serverPrefs.animeIds === 'object') {
    const existingAnime = readStorage(ANIME_ID_CACHE_KEY, {});
    const mergedAnime = { ...(existingAnime && typeof existingAnime === 'object' ? existingAnime : {}) };
    for (const [k, v] of Object.entries(serverPrefs.animeIds)) {
      if (!v || Number(v.anilistId) <= 0) continue;
      const cur = mergedAnime[k];
      if (!cur || Number(v.updatedAt || 0) >= Number(cur.updatedAt || 0)) {
        mergedAnime[k] = v;
      }
    }
    writeStorage(ANIME_ID_CACHE_KEY, trimMapByTimestamp(mergedAnime, MAX_ANIME_CACHE));
  }
}

async function flushPendingStreamPreferences() {
  if (!getToken()) return null;
  const pending = readPending();
  const hasPending =
    Object.keys(pending.movieDeltas).length > 0 ||
    Object.keys(pending.seriesDeltas).length > 0 ||
    Object.keys(pending.itemStreams).length > 0 ||
    Object.keys(pending.seriesLastStreams).length > 0 ||
    Object.keys(pending.animeIds).length > 0;
  if (!hasPending) return null;

  const snapshotSent = JSON.stringify(pending);
  const res = await apiFetch('/api/auth/stream-preferences', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: snapshotSent
  });

  // Only clear pending items that didn't receive newer updates while in-flight
  const currentPending = readPending();
  if (JSON.stringify(currentPending) === snapshotSent) {
    writePending(defaultPending());
  } else {
    for (const [k, d] of Object.entries(pending.movieDeltas)) {
      const rem = (Number(currentPending.movieDeltas[k]) || 0) - (Number(d) || 0);
      if (rem > 0) currentPending.movieDeltas[k] = rem;
      else delete currentPending.movieDeltas[k];
    }
    for (const [k, d] of Object.entries(pending.seriesDeltas)) {
      const rem = (Number(currentPending.seriesDeltas[k]) || 0) - (Number(d) || 0);
      if (rem > 0) currentPending.seriesDeltas[k] = rem;
      else delete currentPending.seriesDeltas[k];
    }
    for (const [k, v] of Object.entries(pending.itemStreams)) {
      if (Number(currentPending.itemStreams[k]?.updatedAt || 0) <= Number(v?.updatedAt || 0)) {
        delete currentPending.itemStreams[k];
      }
    }
    for (const [k, v] of Object.entries(pending.seriesLastStreams)) {
      if (Number(currentPending.seriesLastStreams[k]?.updatedAt || 0) <= Number(v?.updatedAt || 0)) {
        delete currentPending.seriesLastStreams[k];
      }
    }
    for (const [k, v] of Object.entries(pending.animeIds)) {
      if (Number(currentPending.animeIds[k]?.updatedAt || 0) <= Number(v?.updatedAt || 0)) {
        delete currentPending.animeIds[k];
      }
    }
    writePending(currentPending);
  }

  if (res && typeof res === 'object') {
    applyMergedCloudPrefs(res);
  }
  return res;
}

export function clearLocalAccountStreamPreferences() {
  try {
    localStorage.removeItem(STREAM_PREFS_KEY);
    localStorage.removeItem(STREAM_PREFS_OWNER_KEY);
    localStorage.removeItem(STREAM_PREFS_PENDING_KEY);
  } catch {}
}

export async function syncAccountStreamPreferences(force = false) {
  if (!getToken()) return null;
  if (activePrefsSyncPromise) return activePrefsSyncPromise;
  const now = Date.now();
  if (!force && now - lastPrefsSyncAt < 4000) return null;

  activePrefsSyncPromise = (async () => {
    try {
      const username = getCurrentUsername();
      const prevOwner = localStorage.getItem(STREAM_PREFS_OWNER_KEY) || '';
      const localPrefs = readStreamPrefs();

      if (prevOwner && username && prevOwner.toLowerCase() !== username.toLowerCase()) {
        clearLocalAccountStreamPreferences();
      }
      if (username) {
        localStorage.setItem(STREAM_PREFS_OWNER_KEY, username);
      }

      // Migrate guest usage recorded before login into cloud
      const isFreshGuestLogin =
        !prevOwner &&
        (Object.keys(localPrefs.itemStreams).length > 0 ||
          Object.keys(localPrefs.movieCounts).length > 0 ||
          Object.keys(localPrefs.seriesCounts).length > 0);

      if (isFreshGuestLogin) {
        const animeCache = readStorage(ANIME_ID_CACHE_KEY, {});
        const validAnime = {};
        if (animeCache && typeof animeCache === 'object') {
          for (const [k, v] of Object.entries(animeCache)) {
            if (v && Number(v.anilistId) > 0) validAnime[k] = v;
          }
        }
        const merged = await apiFetch('/api/auth/stream-preferences', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            movieCounts: localPrefs.movieCounts,
            seriesCounts: localPrefs.seriesCounts,
            itemStreams: localPrefs.itemStreams,
            seriesLastStreams: localPrefs.seriesLastStreams,
            animeIds: validAnime
          })
        }).catch(() => null);
        if (merged) {
          applyMergedCloudPrefs(merged);
          writePending(defaultPending());
          lastPrefsSyncAt = Date.now();
          return merged;
        }
      }

      await flushPendingStreamPreferences().catch(() => null);
      const serverPrefs = await apiFetch('/api/auth/stream-preferences').catch(() => null);
      if (serverPrefs && typeof serverPrefs === 'object') {
        applyMergedCloudPrefs(serverPrefs);
      }
      lastPrefsSyncAt = Date.now();
      return serverPrefs;
    } finally {
      activePrefsSyncPromise = null;
    }
  })();

  return activePrefsSyncPromise;
}
