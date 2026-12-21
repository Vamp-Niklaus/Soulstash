import { apiFetch, getApiBaseUrl } from './client.js';
import { klFetchJson } from './klClient.js';

export const KARTOONS_LIVE_SEARCH_ALWAYS = true;

/**
 * Cloudflare Kartoons proxy when VITE_KARTOONS_PROXY_URL is set. Tokens stay on the worker.
 * If that host has no token yet, calls fall back to the backend proxy.
 */
export function kartoonsProxyBase() {
  const configured = String(import.meta.env.VITE_KARTOONS_PROXY_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `${getApiBaseUrl()}/api/kartoons/proxy`;
}

const kartoonsFailCache = new Map();
const kartoonsInflight = new Map();
const KARTOONS_FAIL_TTL_MS = 60 * 1000;
let directProxyBlockedUntil = 0;

function directProxyBlocked() {
  return directProxyBlockedUntil > Date.now();
}

function blockDirectProxy() {
  directProxyBlockedUntil = Date.now() + 5 * 60 * 1000;
}

function cachedKartoonsFailure(relative) {
  const cached = kartoonsFailCache.get(relative);
  if (!cached || cached.until <= Date.now()) {
    if (cached) kartoonsFailCache.delete(relative);
    return null;
  }
  return new Response(cached.body || '{"success":false}', {
    status: cached.status || 502,
    headers: { 'Content-Type': 'application/json' }
  });
}

function rememberKartoonsFailure(relative, status, body) {
  kartoonsFailCache.set(relative, {
    until: Date.now() + KARTOONS_FAIL_TTL_MS,
    status: status || 502,
    body: body || '{"success":false}'
  });
}

function kartoonsResponse(status, body, contentType) {
  return new Response(body || '', {
    status,
    headers: { 'Content-Type': contentType || 'application/json' }
  });
}

async function loadKartoons(relative, options = {}) {
  const { skipKl, ...fetchOptions } = options;
  const isLiveTokenPath = Boolean(skipKl) || String(relative).startsWith('stremio/');
  if (!isLiveTokenPath) {
    // Scraped catalog data in kl-fastapi works with ZERO Kartoons tokens.
    // Use generous timeout + 1 retry without tripping the circuit breaker so Anime/Cartoon
    // always load even when Kartoons login tokens on the CF worker / Go proxy have expired.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const json = await klFetchJson(`/api/kartoons/${relative}`, {
          signal: fetchOptions.signal,
          timeoutMs: 12000,
          tripBreaker: false
        });
        return { status: 200, body: JSON.stringify(json), contentType: 'application/json' };
      } catch (err) {
        if (fetchOptions.signal?.aborted) throw err;
        if (attempt === 0) await new Promise((r) => window.setTimeout(r, 400));
      }
    }
  }
  if (directProxyBlocked()) {
    return { status: 503, body: '{"success":false,"message":"Kartoons is unavailable"}', contentType: 'application/json' };
  }
  const configured = String(import.meta.env.VITE_KARTOONS_PROXY_URL || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const response = await fetch(`${configured}/${relative}`, { ...fetchOptions, mode: 'cors', credentials: 'omit' });
      const body = await response.text();
      if (response.status === 401 || response.status === 403 || response.status >= 500) {
        blockDirectProxy();
        return {
          status: response.status,
          body,
          contentType: response.headers.get('content-type') || 'application/json'
        };
      }
      return {
        status: response.status,
        body,
        contentType: response.headers.get('content-type') || 'application/json'
      };
    } catch {
      // Worker unreachable: use the backend proxy.
    }
  }
  if (directProxyBlocked()) {
    return { status: 503, body: '{"success":false,"message":"Kartoons is unavailable"}', contentType: 'application/json' };
  }
  // One backend only. A rejected Kartoons token is not a reason to fail over.
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/kartoons/proxy/${relative}`, {
      ...fetchOptions,
      mode: 'cors'
    });
    const body = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403 || response.status >= 500) {
      blockDirectProxy();
      if (isLiveTokenPath) rememberKartoonsFailure(relative, response.status, body);
    }
    return {
      status: response.status,
      body,
      contentType: response.headers.get('content-type') || 'application/json'
    };
  } catch (error) {
    if (isLiveTokenPath) rememberKartoonsFailure(relative, 502, '');
    throw error;
  }
}

export async function kartoonsFetchResponse(path, options = {}) {
  const relative = String(path || '').replace(/^\/+/, '');
  const isLiveTokenPath = Boolean(options.skipKl) || relative.startsWith('stremio/');
  const flightKey = relative + (options.skipKl ? '#live' : '');
  // Only cache proxy/token failures for live token-dependent calls; never block scraped kl-fastapi reads!
  if (isLiveTokenPath) {
    const cached = cachedKartoonsFailure(relative);
    if (cached) return cached;
  }

  let flight = kartoonsInflight.get(flightKey);
  if (!flight) {
    flight = loadKartoons(relative, options).finally(() => {
      if (kartoonsInflight.get(flightKey) === flight) kartoonsInflight.delete(flightKey);
    });
    kartoonsInflight.set(flightKey, flight);
  }
  const result = await flight;
  return kartoonsResponse(result.status, result.body, result.contentType);
}

// Cache for Stremio streams (5 min — m3u8 hashes rotate)
const _streamCache = {};
// Cache for the full movie catalog (6 h)
const _movieCatalogCache = { at: 0, data: null };
// Cache for episode IDs (stable — never expire)
const _episodeIdCache = {};

/**
 * Fetch direct streams from the Kartoons Stremio addon.
 * Returns an array of { url, label } objects — each is a dub/language variant.
 * These are direct .m3u8 HLS URLs with CORS open — no iframe needed.
 *
 * @param {'series'|'movie'} type
 * @param {string} id  — episode _id for series, movie _id for movies
 * @param {boolean} force — bypass 5-min cache
 */
export async function fetchKartoonsStremioStreams(type, id, force = false) {
  const cacheKey = `${type}|${id}`;
  if (!force) {
    const cached = _streamCache[cacheKey];
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.streams;
  }

  // 1. kl-fastapi holds the long-lived Stremio token and follows the worker hop.
  try {
    const klData = await klFetchJson(
      `/api/kartoons/resolve-stream?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`,
      { timeoutMs: 18000, tripBreaker: false }
    );
    if (Array.isArray(klData?.streams) && klData.streams.length > 0) {
      _streamCache[cacheKey] = { at: Date.now(), streams: klData.streams };
      return klData.streams;
    }
  } catch (error) {
    console.warn('[Soulstash Player] kl resolve-stream failed', error?.message || error);
  }

  // 2. Go resolver, then the worker. Retry once: upstream occasionally returns nothing.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Render's free tier can take ~30-50s to wake up, so allow far longer than apiFetch's 20s default.
      const backendData = await apiFetch(
        `/api/kartoons/resolve-stream?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`,
        { signal: AbortSignal.timeout(50000) }
      );
      if (backendData?.success && Array.isArray(backendData.streams) && backendData.streams.length > 0) {
        _streamCache[cacheKey] = { at: Date.now(), streams: backendData.streams };
        return backendData.streams;
      }
      console.warn('[Soulstash Player] Kartoon resolve-stream returned no streams', backendData);
    } catch (error) {
      console.warn('[Soulstash Player] Kartoon resolve-stream failed', error?.message || error);
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800));
  }

  // 2. Direct client fallback
  const res = await kartoonsFetchResponse(`stremio/stream/${type}/${encodeURIComponent(id)}.json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Kartoons Stremio ${res.status}`);
  const json = await res.json().catch(() => ({}));
  const streams = (json.streams || [])
    .filter((s) => s.url)
    .map((s, i) => ({
      url: s.url,
      label: String(s.title || `Server ${i + 1}`).replace(/\s*-\s*S\d+E\d+\s*$/i, '').trim() || `Server ${i + 1}`
    }));
  if (!streams.length) throw new Error('No streams available');
  _streamCache[cacheKey] = { at: Date.now(), streams };
  return streams;
}

/**
 * Resolve a movie _id from its slug using direct movie lookup or Stremio catalog.
 */
export async function resolveKartoonsMovieId(slug) {
  if (!slug) return null;
  if (/^[0-9a-f]{24}$/i.test(slug)) return slug;

  try {
    const json = await klFetchJson(`/api/kartoons/movies/${encodeURIComponent(slug)}`, { timeoutMs: 8000 });
    const id = json?.data?._id || json?.data?.kartoonsId;
    if (id) return id;
  } catch {
    // Scraped detail missed this slug. The live lookup below is the backup.
  }

  // 1. Fast direct movie detail lookup (returns exact _id and preserves related metadata)
  try {
    const res = await kartoonsFetchResponse(`movies/${encodeURIComponent(slug)}`, { cache: 'no-store', skipKl: true });
    if (res.ok) {
      const json = await res.json();
      if (json?.data?._id) return json.data._id;
    }
  } catch (_) {}

  // 2. Catalog fallback
  const hex = String((slug || '').split('-').pop() || '').toLowerCase();
  if (!hex) return null;
  if (!_movieCatalogCache.data || Date.now() - _movieCatalogCache.at > 6 * 3600 * 1000) {
    const res = await kartoonsFetchResponse('stremio/catalog/movie/kartoons_movies.json', { cache: 'no-store' });
    const json = await res.json().catch(() => ({}));
    _movieCatalogCache.data = json.metas || [];
    _movieCatalogCache.at = Date.now();
  }
  const hit = (_movieCatalogCache.data || []).find((m) =>
    String((m.id || '').split(':').pop() || '').toLowerCase().startsWith(hex)
  );
  return hit ? String(hit.id || '').split(':').pop() : null;
}

/**
 * Resolve a stable episode _id for a given slug / season / episode.
 * Falls back to the first available season if the requested one has no episodes.
 */
export async function resolveKartoonsEpisodeId(slug, season, episode) {
  const key = `${slug}|${season}|${episode}`;
  if (_episodeIdCache[key]) return _episodeIdCache[key];
  let eps = [];
  try {
    const json = await klFetchJson(
      `/api/kartoons/shows/${encodeURIComponent(slug)}/season/season-${Number(season) || 1}/all-episodes`,
      { timeoutMs: 8000 }
    );
    eps = Array.isArray(json?.data) ? json.data : [];
  } catch {
    eps = [];
  }
  if (!eps.length) eps = await fetchKartoonsEpisodes(slug, season);
  let ep = eps.find((e) => String(e.episodeNumber) === String(episode));
  if (!ep) {
    // Never substitute a different episode (that made every missing episode play episode 1).
    throw new Error(`Episode ${episode} of season ${season} not found on Kartoons`);
  }
  if (!ep?._id) throw new Error('Episode not found');
  _episodeIdCache[key] = ep._id;
  return ep._id;
}

async function kartFetch(path, { signal } = {}) {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), 15000);
  try {
    const response = await kartoonsFetchResponse(path, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
      mode: 'cors',
      credentials: 'omit'
    });
    if (!response.ok) {
      throw new Error(`Kartoons request failed (${response.status})`);
    }
    const payload = await response.json();
    if (payload?.success === false) {
      throw new Error(payload.message || 'Kartoons request failed');
    }
    return payload?.data ?? payload;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

export async function searchKartoonsShows(query, { signal } = {}) {
  const value = String(query || '').trim();
  if (value.length < 2) return { data: [], pagination: null };
  const params = new URLSearchParams({ page: '1', search: value });
  const payload = await kartFetch(`/shows?${params}`, { signal });
  return {
    data: Array.isArray(payload) ? payload : [],
    pagination: payload?.pagination || null
  };
}

export async function searchKartoonsAll(query, { signal } = {}) {
  const value = String(query || '').trim();
  if (value.length < 2) return { data: [], source: 'kl' };
  try {
    const json = await klFetchJson(`/api/kartoons/search?q=${encodeURIComponent(value)}&type=all&limit=20`, { signal, timeoutMs: 8000 });
    return { data: Array.isArray(json?.data) ? json.data : [], source: 'kl' };
  } catch {
    return { data: [], source: 'kl-error' };
  }
}

export async function searchKartoonsLive(query, { signal } = {}) {
  const value = String(query || '').trim();
  if (value.length < 2) return { data: [] };
  try {
    const json = await klFetchJson(
      `/api/kartoons/search?q=${encodeURIComponent(value)}&type=all&limit=20`,
      { signal, timeoutMs: 8000 }
    );
    return { data: Array.isArray(json?.data) ? json.data : [] };
  } catch {
    return { data: [] };
  }
}

export async function searchKartoonsMovies(query, { signal } = {}) {
  const value = String(query || '').trim();
  if (value.length < 2) return { data: [], pagination: null };
  const params = new URLSearchParams({ page: '1', search: value });
  const payload = await kartFetch(`/movies?${params}`, { signal });
  return {
    data: (Array.isArray(payload) ? payload : []).map((item) => ({
      ...item,
      type: 'movie',
      startYear: Number(item.startYear || item.releaseYear) || null
    })),
    pagination: payload?.pagination || null
  };
}

export async function fetchKartoonsMovieDetail(slug, { signal } = {}) {
  const value = String(slug || '').trim();
  if (!value) throw new Error('Kartoons movie not found');

  // Direct fetch from /movies/:slug (returns full movie details + related titles)
  try {
    const res = await kartoonsFetchResponse(`movies/${encodeURIComponent(value)}`, {
      headers: { Accept: 'application/json' },
      signal,
      mode: 'cors'
    });
    if (res.ok) {
      const payload = await res.json();
      const item = payload?.data || payload;
      if (item && (item.title || item._id)) {
        return {
          id: item._id || item.slug || '',
          slug: item.slug || '',
          title: item.title || 'Unknown title',
          category: item.category || '',
          image: item.image || '',
          coverImage: item.coverImage || item.image || '',
          startYear: Number(item.startYear || item.releaseYear) || null,
          rating: Number(item.rating) || 0,
          tags: Array.isArray(item.tags) ? item.tags : [],
          description: item.description || item.overview || '',
          related: Array.isArray(payload.related) ? payload.related : (Array.isArray(item.related) ? item.related : [])
        };
      }
    }
  } catch (_) {}

  const titleQuery = value
    .replace(/-[a-f0-9]{5,24}$/i, '')
    .replace(/-/g, ' ')
    .trim();
  if (titleQuery.length < 2) throw new Error('Kartoons movie not found');

  const { data } = await searchKartoonsMovies(titleQuery, { signal });
  const item = data.find((candidate) => candidate.slug === value);
  if (!item) throw new Error('Kartoons movie not found');

  return {
    id: item._id || item.slug || '',
    slug: item.slug || '',
    title: item.title || 'Unknown title',
    category: item.category || '',
    image: item.image || '',
    coverImage: item.coverImage || item.image || '',
    startYear: Number(item.startYear || item.releaseYear) || null,
    rating: Number(item.rating) || 0,
    tags: Array.isArray(item.tags) ? item.tags : [],
    description: item.description || item.overview || '',
    related: Array.isArray(item.related) ? item.related : []
  };
}

export function getKartoonsSearchQueries(query) {
  const value = String(query || '').trim();
  const normalized = normalizeKartoonsSearchTerm(value).replace(/\b(19\d{2}|20\d{2})\b/g, '').replace(/\s+/g, ' ').trim();
  if (!normalized) return value ? [value] : [];

  const titlePairs = [
    { key: 'haddi mera buddy', alternate: 'Hadi Mera Buddy' },
    { key: 'hadi mera buddy', alternate: 'Haddi Mera Buddy' },
    { key: 'grim adventures of billy and mandy', alternate: 'Billy and Mandy' },
    { key: 'billy and mandy', alternate: 'The Grim Adventures of Billy and Mandy' }
  ];
  const pair = titlePairs.find((item) => normalized === item.key);
  return pair ? [...new Set([value, pair.alternate])] : [value];
}

function normalizeKartoonsSearchTerm(value = '') {
  const normalized = String(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized;
}

export async function fetchKartoonsShowDetail(slug, { signal } = {}) {
  const data = await kartFetch(`/shows/${encodeURIComponent(slug)}`, { signal });
  return normalizeKartoonsShow(data);
}

export async function fetchKartoonsEpisodes(slug, seasonNumber, { signal } = {}) {
  const path = `/shows/${encodeURIComponent(slug)}/season/season-${Number(seasonNumber) || 1}/all-episodes`;
  const data = await kartFetch(path, { signal });
  return Array.isArray(data) ? data : [];
}

export function normalizeKartoonsShow(item = {}) {
  return {
    id: item._id || item.slug || '',
    slug: item.slug || '',
    title: item.title || 'Unknown title',
    category: item.category || '',
    image: item.image || '',
    coverImage: item.coverImage || item.image || '',
    startYear: Number(item.startYear || item.releaseYear) || null,
    endYear: Number(item.endYear) || null,
    rating: Number(item.rating) || 0,
    tags: Array.isArray(item.tags) ? item.tags : [],
    featured: item.featured === true,
    status: item.status || '',
    seasons: Array.isArray(item.seasons) ? item.seasons : [],
    description: item.description || '',
    episodeCount: Number(item.episodeCount) || 0,
    related: Array.isArray(item.related) ? item.related : []
  };
}
