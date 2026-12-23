import { apiFetch, getToken } from '../client.js';
import { klFetchJson } from '../klClient.js';
import { tmdbTryGet } from '../tmdb.js';
import { LETTERBOXD_LIVE } from './env.js';
import { openListLive, getScrapedFilms } from './service.js';
import { cleanLetterboxdListTitle, isGenericLetterboxdTitle } from './parsers.js';
import { searchTmdb } from './tmdbMatch.js';

const DB_NAME = 'soulstash_lb_sync_v1';
const DB_VERSION = 1;
const STORE_NAME = 'snapshots';
const LS_FALLBACK_KEY = 'ss_lb_bg_sync_v1';
const EVENT_NAME = 'soulstash:lb-sync-updated';

const ANIME_COUNTRIES = new Set(['JP', 'CN', 'KR']);
const ANIME_LANGS = new Set(['ja', 'zh', 'ko']);

let dbPromise = null;
let running = false;
let pumpTimer = 0;
let initialized = false;
const memoryCache = new Map();

function syncKey(owner, listSlug) {
  return `${String(owner || '').toLowerCase()}/${String(listSlug || '').toLowerCase()}`;
}

function isLetterboxdImage(url) {
  return /letterboxd\.com|ltrbxd\.com/i.test(String(url || ''));
}

function computeIsAnime(meta) {
  if (!meta) return false;
  if (typeof meta.isAnime === 'boolean') return meta.isAnime;
  const lang = String(meta.originalLanguage || meta.original_language || '').toLowerCase();
  const genres = Array.isArray(meta.genreIds || meta.genre_ids) ? (meta.genreIds || meta.genre_ids) : [];
  const hasAnim = genres.some((g) => Number(g) === 16 || g === 'Animation' || g?.name === 'Animation');
  if (!hasAnim) return false;
  if (ANIME_LANGS.has(lang)) return true;
  const countries = Array.isArray(meta.originCountry || meta.origin_country) ? (meta.originCountry || meta.origin_country) : [];
  return countries.some((c) => ANIME_COUNTRIES.has(String(c || '').toUpperCase()));
}

function isVideoActivelyPlaying() {
  try {
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      if (!v.paused && !v.ended && v.readyState >= 2) return true;
    }
  } catch {
    // Ignore DOM access issues.
  }
  return false;
}

function waitIdle(ms = 320) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function emitUpdate(key, record) {
  if (key && record) memoryCache.set(key, record);
  try {
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: { key, record } }));
  } catch {
    // Ignore.
  }
}

export function onLetterboxdSyncUpdate(listener) {
  const handler = (event) => listener?.(event.detail);
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function readLsAll() {
  try {
    return JSON.parse(localStorage.getItem(LS_FALLBACK_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function writeLsRecord(record) {
  try {
    const all = readLsAll();
    all[record.key] = record;
    const keys = Object.keys(all).sort((a, b) => Number(all[b]?.updatedAt || 0) - Number(all[a]?.updatedAt || 0));
    keys.slice(8).forEach((k) => delete all[k]);
    localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota errors on fallback store.
  }
}

async function readRecord(key) {
  if (memoryCache.has(key)) return memoryCache.get(key);
  const db = await openDb();
  if (db) {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => {
          const val = req.result || null;
          if (val) memoryCache.set(key, val);
          resolve(val);
        };
        req.onerror = () => resolve(readLsAll()[key] || null);
      } catch {
        resolve(readLsAll()[key] || null);
      }
    });
  }
  const ls = readLsAll()[key] || null;
  if (ls) memoryCache.set(key, ls);
  return ls;
}

async function writeRecord(record) {
  const next = { ...record, updatedAt: Date.now() };
  memoryCache.set(next.key, next);
  const db = await openDb();
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(next);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  } else {
    writeLsRecord(next);
  }
  emitUpdate(next.key, next);
  return next;
}

async function listAllRecords() {
  const db = await openDb();
  if (db) {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          rows.forEach((r) => { if (r?.key) memoryCache.set(r.key, r); });
          resolve(rows);
        };
        req.onerror = () => resolve(Object.values(readLsAll()));
      } catch {
        resolve(Object.values(readLsAll()));
      }
    });
  }
  return Object.values(readLsAll());
}

export async function getLetterboxdSyncRecord(owner, listSlug) {
  if (!owner || !listSlug) return null;
  return readRecord(syncKey(owner, listSlug));
}

export function getCachedLetterboxdSyncRecord(owner, listSlug) {
  if (!owner || !listSlug) return null;
  return memoryCache.get(syncKey(owner, listSlug)) || null;
}

export async function getLetterboxdSyncedCollection(owner, listSlug) {
  const rec = await getLetterboxdSyncRecord(owner, listSlug);
  if (!rec || rec.status !== 'complete' || !Array.isArray(rec.movies) || !rec.movies.length) return null;
  return buildSoulstashCollectionFromRecord(rec);
}

export function buildSoulstashCollectionFromRecord(rec) {
  if (!rec) return null;
  const movies = Array.isArray(rec.movies) ? rec.movies : [];
  const safeName = cleanLetterboxdListTitle(rec.name, rec.listSlug) || rec.listSlug || 'Collection';
  return {
    _id: `lb-sync:${rec.key}`,
    name: safeName,
    description: rec.description || '',
    source: 'letterboxd',
    username: 'letterboxd',
    owner: rec.owner,
    listSlug: rec.listSlug,
    isPublic: true,
    isPublished: false,
    isSyncedLetterboxd: true,
    swapRecentOld: true,
    movieCount: movies.length,
    expectedCount: rec.expectedCount || movies.length,
    posters: (rec.posters || []).slice(0, 5),
    posterPairs: (rec.posterPairs || []).slice(0, 5),
    movies,
    syncedAt: rec.completedAt || rec.updatedAt || Date.now()
  };
}

function buildItemFromRawAndMatch(raw, match, position) {
  const lbPoster = isLetterboxdImage(raw.posterUrl) ? raw.posterUrl : '';
  const tmdbPoster = match?.posterPath && !isLetterboxdImage(match.posterPath) ? match.posterPath : '';
  const hasTmdb = Boolean(match?.tmdbId);
  const mediaType = hasTmdb ? (match.mediaType || 'Movie') : 'Movie';
  const fallbackRating = Number(raw.letterboxdRating) > 0 ? Number(raw.letterboxdRating) : 0;
  const voteAverage = hasTmdb && Number(match.voteAverage) > 0
    ? Number(match.voteAverage)
    : fallbackRating;
  const releaseDate = (hasTmdb && match.releaseDate)
    ? match.releaseDate
    : (raw.releaseYear ? `${raw.releaseYear}-01-01` : '');
  const isAnime = hasTmdb ? computeIsAnime(match) : false;
  const primaryPoster = lbPoster || tmdbPoster || raw.posterUrl || '';

  return {
    id: hasTmdb ? match.tmdbId : null,
    tmdbId: hasTmdb ? match.tmdbId : null,
    movieId: hasTmdb && mediaType === 'Movie' ? match.tmdbId : null,
    seriesId: hasTmdb && mediaType === 'Series' ? match.tmdbId : null,
    media_type: mediaType,
    title: raw.title || match?.title || raw.slug || 'Untitled',
    name: raw.title || match?.title || raw.slug || 'Untitled',
    release_date: releaseDate,
    year: raw.releaseYear || (releaseDate ? Number(String(releaseDate).slice(0, 4)) || null : null),
    vote_average: voteAverage,
    rating: voteAverage || undefined,
    letterboxdRating: fallbackRating || null,
    genre_ids: hasTmdb && Array.isArray(match.genreIds) ? match.genreIds : [],
    original_language: hasTmdb ? (match.originalLanguage || '') : '',
    isAnime,
    letterboxdSlug: raw.slug || raw.filmSlug || '',
    letterboxdPosition: position,
    letterboxdPoster: lbPoster,
    tmdbPoster,
    poster_path: primaryPoster,
    backdrop_path: hasTmdb ? (match.backdropPath || '') : '',
    matched: hasTmdb,
    confidence: match?.confidence || 'none',
    // Used as fallback order anchor (Letterboxd top item first when swapped).
    addedAt: new Date(Date.now() - position * 1000).toISOString()
  };
}

function extractTopPosters(rawFilms, movies) {
  const urls = [];
  for (const m of movies || []) {
    const p = m.letterboxdPoster || m.poster_path || m.tmdbPoster;
    if (p && !urls.includes(p)) urls.push(p);
    if (urls.length >= 5) return urls;
  }
  for (const f of rawFilms || []) {
    const p = f.posterUrl || f.poster_path || '';
    if (p && !urls.includes(p)) urls.push(p);
    if (urls.length >= 5) return urls;
  }
  return urls;
}

function extractTopPosterPairs(rawFilms, movies) {
  const pairs = [];
  const seen = new Set();
  for (let i = 0; i < Math.max((movies || []).length, (rawFilms || []).length); i++) {
    const m = movies?.[i];
    const f = rawFilms?.[i];
    const lb = m?.letterboxdPoster || (isLetterboxdImage(f?.posterUrl) ? f.posterUrl : '') || '';
    const tmdb = m?.tmdbPoster || (!isLetterboxdImage(m?.poster_path) ? m?.poster_path : '') || (!isLetterboxdImage(f?.poster_path) ? f?.poster_path : '') || '';
    const title = m?.title || f?.title || '';
    const key = `${lb}|${tmdb}|${title}`;
    if ((!lb && !tmdb && !title) || seen.has(key)) continue;
    seen.add(key);
    pairs.push({ lb, tmdb, title });
    if (pairs.length >= 5) return pairs;
  }
  return pairs;
}

export async function enqueueLetterboxdSync({ owner, listSlug, name = '', description = '', expectedCount = 0, posters = [], seedFilms = null }) {
  if (!owner || !listSlug) return null;
  const key = syncKey(owner, listSlug);
  const existing = await readRecord(key);
  const cleanedIncomingName = cleanLetterboxdListTitle(name, listSlug);
  const existingGoodName = existing && !isGenericLetterboxdTitle(existing.name) ? cleanLetterboxdListTitle(existing.name) : '';

  if (existing?.status === 'complete') {
    if (!existingGoodName && cleanedIncomingName) {
      await writeRecord({ ...existing, name: cleanedIncomingName });
    }
    schedulePump(200);
    return existing;
  }

  const baseRaw = existing?.rawFilms?.length
    ? existing.rawFilms
    : Array.isArray(seedFilms) && seedFilms.length
      ? seedFilms.map((f, idx) => ({
          slug: f.slug || f.filmSlug || f.letterboxdSlug || '',
          title: f.title || '',
          releaseYear: f.releaseYear || null,
          posterUrl: f.posterUrl || f.poster_path || '',
          letterboxdRating: f.letterboxdRating || null,
          position: f.position || idx + 1
        })).filter((f) => f.slug)
      : [];

  const mergedPosters = [...new Set([...(existing?.posters || []), ...(posters || []).filter(Boolean)])].slice(0, 5);

  const record = await writeRecord({
    key,
    owner,
    listSlug,
    name: existingGoodName || cleanedIncomingName || '',
    description: existing?.description || description || '',
    expectedCount: Math.max(Number(existing?.expectedCount || 0), Number(expectedCount || 0)),
    status: existing?.status === 'running' ? 'running' : 'pending',
    pagesComplete: Boolean(existing?.pagesComplete),
    nextPage: Number(existing?.nextPage || 1),
    totalPages: Number(existing?.totalPages || 1),
    rawFilms: baseRaw,
    nextMatchIndex: Number(existing?.nextMatchIndex || 0),
    movies: Array.isArray(existing?.movies) ? existing.movies : [],
    posters: mergedPosters,
    posterPairs: Array.isArray(existing?.posterPairs) ? existing.posterPairs : extractTopPosterPairs(baseRaw, existing?.movies),
    lastError: '',
    startedAt: existing?.startedAt || Date.now(),
    completedAt: null
  });

  schedulePump(800);
  return record;
}

export async function seedFavoriteLetterboxdSyncs(favoriteLists = []) {
  if (!Array.isArray(favoriteLists) || !favoriteLists.length) return;
  for (const list of favoriteLists) {
    if (list?.source !== 'letterboxd' || !list?.owner || !list?.listSlug) continue;
    const key = syncKey(list.owner, list.listSlug);
    const existing = await readRecord(key);
    if (!existing) {
      await enqueueLetterboxdSync({
        owner: list.owner,
        listSlug: list.listSlug,
        name: cleanLetterboxdListTitle(list.name, list.listSlug),
        expectedCount: Number(list.expectedCount || 0),
        posters: Array.isArray(list.posters) ? list.posters : (list.poster ? [list.poster] : [])
      });
    } else if (isGenericLetterboxdTitle(existing.name)) {
      const healed = cleanLetterboxdListTitle(list.name, list.listSlug);
      if (healed) {
        await writeRecord({ ...existing, name: healed });
      }
    }
  }
  schedulePump(1500);
}

async function fetchBackendLookupMap(slugs) {
  const out = {};
  for (let i = 0; i < slugs.length; i += 200) {
    const chunk = slugs.slice(i, i + 200);
    const res = await klFetchJson('/api/letterboxd/films/lookup', {
      method: 'POST',
      body: { slugs: chunk },
      timeoutMs: 10000
    }).catch(() => null);
    if (res?.films && typeof res.films === 'object') {
      Object.assign(out, res.films);
    }
    await waitIdle(120);
  }
  return out;
}

async function enrichTmdbDetails(tmdbId, mediaType) {
  if (!tmdbId) return null;
  const kind = mediaType === 'Series' ? 'tv' : 'movie';
  const data = await tmdbTryGet(`/3/${kind}/${tmdbId}`, { language: 'en-US' }).catch(() => null);
  if (!data) return null;
  const genreIds = Array.isArray(data.genres) ? data.genres.map((g) => g.id).filter(Boolean) : [];
  const originalLanguage = data.original_language || '';
  const originCountry = Array.isArray(data.origin_country)
    ? data.origin_country
    : Array.isArray(data.production_countries)
      ? data.production_countries.map((c) => c.iso_3166_1).filter(Boolean)
      : [];
  return {
    tmdbId: Number(tmdbId),
    mediaType: kind === 'tv' ? 'Series' : 'Movie',
    posterPath: data.poster_path || '',
    backdropPath: data.backdrop_path || '',
    title: data.title || data.name || '',
    releaseDate: data.release_date || data.first_air_date || '',
    voteAverage: Number(data.vote_average) || 0,
    genreIds,
    originalLanguage,
    originCountry,
    isAnime: genreIds.includes(16) && (ANIME_LANGS.has(originalLanguage) || originCountry.some((c) => ANIME_COUNTRIES.has(c))),
    confidence: 'exact'
  };
}

async function syncSingleRecord(initial) {
  let rec = await writeRecord({ ...initial, status: 'running', lastError: '' });

  // Phase 1: crawl every page of the Letterboxd list (live in native app, scraped API fallback on web).
  if (!rec.pagesComplete) {
    if (LETTERBOXD_LIVE) {
      let page = Math.max(1, Number(rec.nextPage || 1));
      let totalPages = Math.max(page, Number(rec.totalPages || 1));
      const seen = new Set((rec.rawFilms || []).map((f) => f.slug));
      let rawFilms = [...(rec.rawFilms || [])];

      while (page <= totalPages) {
        if (isVideoActivelyPlaying()) {
          await writeRecord({ ...rec, rawFilms, nextPage: page, totalPages, status: 'pending' });
          return 'paused-video';
        }
        let parsed;
        try {
          parsed = await openListLive(rec.owner, rec.listSlug, { page });
        } catch (err) {
          await writeRecord({
            ...rec,
            rawFilms,
            nextPage: page,
            totalPages,
            status: 'pending',
            lastError: err?.message || 'page-fetch-failed'
          });
          return 'retry';
        }

        const pageItems = parsed?.items || [];
        for (const item of pageItems) {
          const slug = item.filmSlug || item.slug;
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          rawFilms.push({
            slug,
            title: item.title || slug,
            releaseYear: item.releaseYear || null,
            posterUrl: item.posterUrl || '',
            letterboxdRating: item.letterboxdRating || null,
            position: rawFilms.length + 1
          });
        }

        if (parsed?.totalPages > totalPages) totalPages = parsed.totalPages;
        else if (pageItems.length >= 12 && page === totalPages && parsed?.totalPages === page) {
          // Guard against missing pagination element on partial pages.
          totalPages = page;
        }
        const realName = cleanLetterboxdListTitle(parsed?.title, rec.name || rec.listSlug) || rec.name || rec.listSlug;
        const realDesc = parsed?.description || rec.description;
        const realCount = parsed?.filmCount > rawFilms.length ? parsed.filmCount : (rec.expectedCount || rawFilms.length);
        const posters = rec.posters?.length >= 5 ? rec.posters : extractTopPosters(rawFilms, rec.movies);
        const posterPairs = extractTopPosterPairs(rawFilms, rec.movies);

        page += 1;
        rec = await writeRecord({
          ...rec,
          name: realName,
          description: realDesc,
          expectedCount: realCount,
          rawFilms,
          nextPage: page,
          totalPages,
          posters,
          posterPairs,
          pagesComplete: page > totalPages
        });

        await waitIdle(350);
      }
    } else {
      // On web (no native LbChallenge), pull from the backend scraped endpoint in pages.
      let page = Math.max(1, Number(rec.nextPage || 1));
      const seen = new Set((rec.rawFilms || []).map((f) => f.slug));
      let rawFilms = [...(rec.rawFilms || [])];
      let hasMore = true;

      while (hasMore) {
        if (isVideoActivelyPlaying()) {
          await writeRecord({ ...rec, rawFilms, nextPage: page, status: 'pending' });
          return 'paused-video';
        }
        const payload = await getScrapedFilms(rec.owner, rec.listSlug, { page, limit: 200, resolvedOnly: false }).catch(() => null);
        if (!payload) {
          await writeRecord({ ...rec, rawFilms, nextPage: page, status: 'pending', lastError: 'web-scrape-unavailable' });
          return 'retry';
        }
        const listMeta = payload.list || {};
        for (const f of payload.films || []) {
          const slug = f.slug || f.letterboxdSlug;
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          rawFilms.push({
            slug,
            title: f.title || slug,
            releaseYear: f.releaseYear || null,
            posterUrl: f.posterUrl || f.poster_path || '',
            tmdbId: f.tmdbId || null,
            mediaType: f.mediaType || 'Movie',
            letterboxdRating: f.letterboxdRating || null,
            position: rawFilms.length + 1
          });
        }
        hasMore = Boolean(payload.hasMore);
        page += 1;
        rec = await writeRecord({
          ...rec,
          name: rec.name || listMeta.name || '',
          description: rec.description || listMeta.description || '',
          expectedCount: Math.max(Number(rec.expectedCount || 0), Number(listMeta.expectedCount || rawFilms.length)),
          rawFilms,
          nextPage: page,
          posters: rec.posters?.length >= 5 ? rec.posters : extractTopPosters(rawFilms, rec.movies),
          pagesComplete: !hasMore
        });
        await waitIdle(250);
      }
    }
  }

  // Phase 2: resolve each film to TMDB ID + isAnime + rating + both image cards.
  const rawFilms = rec.rawFilms || [];
  let movies = Array.isArray(rec.movies) ? [...rec.movies] : [];
  let index = Math.max(0, Number(rec.nextMatchIndex || 0));

  if (index < rawFilms.length) {
    // Fast batch lookup from backend cache for all remaining slugs.
    const remainingSlugs = rawFilms.slice(index).map((f) => f.slug).filter(Boolean);
    const lookupMap = remainingSlugs.length ? await fetchBackendLookupMap(remainingSlugs) : {};

    let unsavedCount = 0;
    while (index < rawFilms.length) {
      if (isVideoActivelyPlaying()) {
        await writeRecord({
          ...rec,
          movies,
          nextMatchIndex: index,
          posters: extractTopPosters(rawFilms, movies),
          status: 'pending'
        });
        return 'paused-video';
      }

      const raw = rawFilms[index];
      const position = index + 1;
      let match = null;

      const known = lookupMap[raw.slug] || (raw.tmdbId ? { tmdbId: raw.tmdbId, tmdbType: raw.mediaType === 'Series' ? 'tv' : 'movie' } : null);
      if (known?.tmdbId) {
        const enriched = await enrichTmdbDetails(known.tmdbId, known.tmdbType === 'tv' ? 'Series' : 'Movie');
        match = enriched || {
          tmdbId: Number(known.tmdbId),
          mediaType: known.tmdbType === 'tv' ? 'Series' : 'Movie',
          posterPath: known.posterPath || '',
          confidence: 'exact'
        };
      } else {
        const searched = await searchTmdb(raw.title, raw.releaseYear).catch(() => null);
        // Ensure genreIds / originalLanguage / originCountry & isAnime are verified from full TMDB details!
        if (searched?.tmdbId && (!Array.isArray(searched.genreIds) || !searched.genreIds.length || !searched.originalLanguage)) {
          const enriched = await enrichTmdbDetails(searched.tmdbId, searched.mediaType || 'Movie');
          match = enriched ? { ...searched, ...enriched } : searched;
        } else {
          match = searched;
        }
      }

      const item = buildItemFromRawAndMatch(raw, match, position);
      movies[index] = item;
      index += 1;
      unsavedCount += 1;

      if (unsavedCount >= 4 || index >= rawFilms.length) {
        unsavedCount = 0;
        rec = await writeRecord({
          ...rec,
          movies,
          nextMatchIndex: index,
          posters: extractTopPosters(rawFilms, movies),
          posterPairs: extractTopPosterPairs(rawFilms, movies),
          status: index >= rawFilms.length ? 'complete' : 'running',
          completedAt: index >= rawFilms.length ? Date.now() : null
        });
      }

      await waitIdle(260);
    }
  } else {
    rec = await writeRecord({
      ...rec,
      movies,
      posters: extractTopPosters(rawFilms, movies),
      posterPairs: extractTopPosterPairs(rawFilms, movies),
      status: 'complete',
      completedAt: rec.completedAt || Date.now()
    });
  }

  return 'done';
}

async function pump() {
  if (running) return;
  if (isVideoActivelyPlaying()) {
    schedulePump(15_000);
    return;
  }
  running = true;
  try {
    const records = await listAllRecords();
    const pending = records
      .filter((r) => r && r.status !== 'complete' && r.owner && r.listSlug)
      .sort((a, b) => Number(a.startedAt || 0) - Number(b.startedAt || 0));

    if (!pending.length) return;

    const outcome = await syncSingleRecord(pending[0]);
    if (outcome === 'paused-video') {
      schedulePump(15_000);
    } else if (outcome === 'retry') {
      schedulePump(20_000);
    } else {
      schedulePump(1200);
    }
  } catch {
    schedulePump(20_000);
  } finally {
    running = false;
  }
}

export function schedulePump(delayMs = 1500) {
  if (pumpTimer) window.clearTimeout(pumpTimer);
  pumpTimer = window.setTimeout(() => {
    pumpTimer = 0;
    pump();
  }, Math.max(100, delayMs));
}

export function initLetterboxdBgSync() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const hydrateFromAccountFavorites = async () => {
    if (!getToken()) return;
    try {
      const res = await apiFetch('/api/user/favorite-lists');
      const lists = Array.isArray(res?.lists) ? res.lists : [];
      await seedFavoriteLetterboxdSyncs(lists);
    } catch {
      // Offline or unauthenticated; resume local queued jobs anyway.
    }
    schedulePump(1200);
  };

  hydrateFromAccountFavorites();
  window.addEventListener('soulstash:auth-changed', hydrateFromAccountFavorites);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') schedulePump(1500);
  });
}
