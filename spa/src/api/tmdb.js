/**
 * tmdb.js
 *
 * Direct TMDB access through the Soulstash TMDB proxy (tmdb-proxy/), which adds the
 * TMDB credentials. Responses are cached in memory and identical in-flight requests
 * are shared, so pages that ask for the same TMDB data only hit the network once.
 */

export const TMDB_PROXY_URL = String(
  import.meta.env.VITE_TMDB_PROXY_URL || (import.meta.env.DEV ? '/tmdb' : '')
).replace(/\/+$/, '');

if (!TMDB_PROXY_URL) {
  console.error('[Soulstash TMDB] VITE_TMDB_PROXY_URL is not set; TMDB content cannot load.');
}

const MAX_CACHE_ENTRIES = 800;
const REQUEST_TIMEOUT_MS = 15000;

const responseCache = new Map();
const inflightRequests = new Map();

function cacheTtlMs(endpoint) {
  if (endpoint.startsWith('/3/search/')) return 5 * 60 * 1000;
  return 15 * 60 * 1000;
}

function buildTmdbUrl(endpoint, params) {
  const search = new URLSearchParams();
  Object.keys(params || {})
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .forEach((key) => search.append(key, String(params[key])));
  const query = search.toString();
  return `${TMDB_PROXY_URL}${endpoint}${query ? `?${query}` : ''}`;
}

function rememberResponse(url, data, endpoint) {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [key, entry] of responseCache) {
      if (entry.expiresAt <= now) responseCache.delete(key);
    }
    while (responseCache.size >= MAX_CACHE_ENTRIES) {
      responseCache.delete(responseCache.keys().next().value);
    }
  }
  responseCache.set(url, { data, expiresAt: Date.now() + cacheTtlMs(endpoint) });
}

export class TmdbError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'TmdbError';
    this.status = status;
  }
}

function isRetryable(error) {
  if (error?.name === 'AbortError') return false;
  if (error instanceof TmdbError) return error.status === 429 || error.status >= 500;
  return true;
}

async function requestJson(url) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) {
        throw new TmdbError(
          response.status === 404 ? 'TMDB resource not found (404)' : `TMDB API error with status ${response.status}`,
          response.status
        );
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt === 0 && isRetryable(error)) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

/**
 * GET a TMDB endpoint such as "/3/movie/550". Every call returns its own copy of the
 * data, so callers may mutate the result freely without touching the cache.
 */
export async function tmdbGet(endpoint, params = {}, { signal } = {}) {
  const url = buildTmdbUrl(endpoint, params);
  const cached = responseCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return structuredClone(cached.data);
  }

  let request = inflightRequests.get(url);
  if (!request) {
    request = requestJson(url)
      .then((data) => {
        rememberResponse(url, data, endpoint);
        return data;
      })
      .finally(() => inflightRequests.delete(url));
    inflightRequests.set(url, request);
  }

  const data = await abortable(request, signal);
  return structuredClone(data);
}

/** Like tmdbGet, but resolves to null instead of throwing (except when aborted). */
export async function tmdbTryGet(endpoint, params = {}, options = {}) {
  try {
    return await tmdbGet(endpoint, params, options);
  } catch (error) {
    if (error?.name === 'AbortError' || options.signal?.aborted) throw error;
    return null;
  }
}
