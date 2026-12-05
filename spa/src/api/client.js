/**
 * client.js
 * 
 * This file is the "Waiter" for our application.
 * Any time a React component needs data from the backend (the kitchen),
 * it uses the functions in this file instead of standard fetch().
 * 
 * Note: Caching is now handled globally by @tanstack/react-query.
 */

import { resolveLocalContentRoute } from './contentRoutes.js';

// ---------------------------------------------------------------------------
// 1. Where is the backend?
// ---------------------------------------------------------------------------

export const BACKEND_URLS = (() => {
  // In dev, /api is same-origin and Vite proxies it, so localhost is not blocked by CORS.
  if (import.meta.env.DEV) return [''];
  // Comma-separated list; later entries are failover backends.
  const configured = String(import.meta.env.VITE_API_BASE_URL || '')
    .split(',')
    .map((url) => url.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (configured.length) {
    return configured;
  }
  return [
    'https://soulstash-light-backend.onrender.com',
    'https://soulstash-backend1.onrender.com',
    'https://soulstash-backend.onrender.com',
  ];
})();

let activeBackendIndex = (() => {
  try {
    const saved = sessionStorage.getItem('soulstash_active_backend_idx');
    const idx = Number(saved);
    if (Number.isInteger(idx) && idx >= 0 && idx < BACKEND_URLS.length) return idx;
  } catch {}
  return 0;
})();

export let API_BASE_URL = BACKEND_URLS[activeBackendIndex];

export function getApiBaseUrl() {
  return BACKEND_URLS[activeBackendIndex] || BACKEND_URLS[0];
}

function rotateBackend(failedIndex) {
  if (BACKEND_URLS.length <= 1) return false;
  const nextIndex = (failedIndex + 1) % BACKEND_URLS.length;
  activeBackendIndex = nextIndex;
  API_BASE_URL = BACKEND_URLS[nextIndex];
  try { sessionStorage.setItem('soulstash_active_backend_idx', String(nextIndex)); } catch {}
  console.warn(`[Soulstash API] Backend #${failedIndex + 1} unavailable, failing over to ${API_BASE_URL}`);
  return true;
}

function isFailoverStatus(status) {
  return status === 502 || status === 503 || status === 504 || status === 521 || status === 522 || status === 524;
}

/** Helper to attach the base URL to our API requests */
function buildApiUrl(path, baseUrl = getApiBaseUrl()) {
  if (typeof path === 'string' && (path.startsWith('/api/') || path.startsWith('/image/'))) {
    return `${baseUrl}${path}`;
  }
  return path;
}

const inflightGets = new Map();

function getDedupeKey(path, options) {
  const method = String(options?.method || 'GET').toUpperCase();
  if (method !== 'GET' || options?.body || options?.signal) return '';
  if (typeof path !== 'string') return '';
  const headers = options?.headers || {};
  const auth = headers.Authorization || headers.authorization || '';
  return `${auth} ${path}`;
}

function snapshotResponse(response) {
  return response.arrayBuffer().then((buf) => ({
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
    buf
  }));
}

function responseFromSnapshot(snap) {
  return new Response(snap.buf.slice(0), {
    status: snap.status,
    statusText: snap.statusText,
    headers: snap.headers
  });
}

/**
 * Fetches an API path with automatic failover to the backup backend if the active
 * backend is unreachable, times out, or returns 502/503/504.
 * Identical GETs that start together share one response.
 */
export async function fetchWithFailover(path, options = {}) {
  const key = getDedupeKey(path, options);
  if (key) {
    const existing = inflightGets.get(key);
    if (existing) {
      return existing.then(responseFromSnapshot);
    }
    const flight = fetchWithFailoverOnce(path, options).then(snapshotResponse);
    inflightGets.set(key, flight);
    flight.finally(() => {
      if (inflightGets.get(key) === flight) inflightGets.delete(key);
    });
    return flight.then(responseFromSnapshot);
  }
  return fetchWithFailoverOnce(path, options);
}

async function fetchWithFailoverOnce(path, options = {}) {
  const isRelativeApi = typeof path === 'string' && (path.startsWith('/api/') || path.startsWith('/image/'));
  const kartoonsPath = typeof path === 'string' && path.includes('/api/kartoons/');
  const startIdx = activeBackendIndex;
  // A Kartoons 401/502 means the catalog token was rejected. The backend itself is up,
  // so walking the other hosts only multiplies the failure and can pin later calls on a dead host.
  const maxAttempts = isRelativeApi && !kartoonsPath ? BACKEND_URLS.length : 1;

  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const idx = (startIdx + attempt) % BACKEND_URLS.length;
    const url = buildApiUrl(path, BACKEND_URLS[idx]);
    const signal = options.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined);

    try {
      const response = await fetch(url, { ...options, signal });
      if (isFailoverStatus(response.status) && attempt + 1 < maxAttempts) {
        rotateBackend(idx);
        continue;
      }
      if (idx !== activeBackendIndex) {
        activeBackendIndex = idx;
        API_BASE_URL = BACKEND_URLS[idx];
        try { sessionStorage.setItem('soulstash_active_backend_idx', String(idx)); } catch {}
      }
      return response;
    } catch (err) {
      lastErr = err;
      // Do not failover if the caller explicitly aborted the request
      if (options.signal?.aborted) throw err;
      if (attempt + 1 < maxAttempts) {
        rotateBackend(idx);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('All backends unavailable');
}

// ---------------------------------------------------------------------------
// 2. Authentication (Managing the VIP Pass)
// ---------------------------------------------------------------------------

export function getToken() {
  return localStorage.getItem('userToken');
}

export function getCurrentUsername() {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    return user.username || '';
  } catch {
    return '';
  }
}

export function emitAuthChange() {
  window.dispatchEvent(new CustomEvent('soulstash:auth-changed'));
}

export function clearClientDataCaches() {
  window.__soulstash_collections_fetched_this_session = false;
  if (window.queryClient) {
    window.queryClient.clear();
  }
  import('../utils/ratingsCache.js').then(({ ratingsTableCache: rc }) => {
    rc.data = null;
    rc.promise = null;
    rc.expiresAt = 0;
  });
  import('../utils/trendingCache.js').then(({ homeTrendingCache: hc }) => {
    hc.data = null;
    hc.promise = null;
    hc.expiresAt = 0;
  });
}

export function saveAuthSession(token, user) {
  clearClientDataCaches();
  localStorage.setItem('userToken', token);
  localStorage.setItem('user', JSON.stringify(user));
  emitAuthChange();
}

export function clearAuthSession(clearWatch = true) {
  clearClientDataCaches();
  localStorage.removeItem('userToken');
  localStorage.removeItem('user');
  if (clearWatch) {
    import('../utils/watchProgress.js')
      .then(({ clearLocalAccountWatchData }) => clearLocalAccountWatchData?.())
      .catch(() => {});
    import('../utils/streamPreferences.js')
      .then(({ clearLocalAccountStreamPreferences }) => clearLocalAccountStreamPreferences?.())
      .catch(() => {});
  }
  emitAuthChange();
}

// ---------------------------------------------------------------------------
// 3. Error Handling
// ---------------------------------------------------------------------------

/**
 * Clears an invalid session while keeping it for ordinary permission errors.
 */
async function handleApiError(response) {
  const payload = await response.json().catch(() => ({}));
  const message = String(payload.error || '').toLowerCase();
  const authenticationFailure = response.status === 401 || (
    response.status === 403 &&
    /invalid or expired token|invalid token|token expired|access token required/.test(message)
  );

  if (authenticationFailure) {
    clearAuthSession(false);
    if (!['/login', '/register'].includes(window.location.pathname)) {
      window.dispatchEvent(new CustomEvent('soulstash:unauthorized'));
    }
  }
  const error = new Error(payload.error || `Request failed with status ${response.status}`);
  error.status = response.status;
  error.payload = payload;
  throw error;
}

// ---------------------------------------------------------------------------
// 4. The Fetchers (Taking the orders to the kitchen)
// ---------------------------------------------------------------------------

/**
 * Standard fetch that automatically adds the base URL and the Auth Token.
 * TMDB content routes (see contentRoutes.js) are answered in the browser from TMDB
 * through the TMDB proxy; everything else goes to the backend.
 */
export async function apiFetch(path, options = {}) {
  const localRoute = resolveLocalContentRoute(path, options);
  if (localRoute) {
    return normalizeApiPayload(await localRoute());
  }

  const token = getToken();
  
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetchWithFailover(path, { ...options, headers });
  
  if (!response.ok) {
    await handleApiError(response);
  }

  return normalizeApiPayload(await response.json());
}

function normalizeApiPayload(data) {
  // Automatic compatibility normalization between Go backend and SPA:
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // If response has results array (like /api/movies, /api/trending, /api/popular, /api/search), provide .movies alias
    if (Array.isArray(data.results) && !Array.isArray(data.movies)) {
      data.movies = data.results;
    }
    // If /api/home returned nested results objects
    if (data.trending && typeof data.trending === 'object' && Array.isArray(data.trending.results)) {
      data.trending = data.trending.results;
    }
    if (data.popularMovies && typeof data.popularMovies === 'object' && Array.isArray(data.popularMovies.results)) {
      if (!data.popular) {
        data.popular = data.popularMovies.results;
      }
    }
  }

  return data;
}

/**
 * Similar to apiFetch, but for streaming continuous data (like server-sent events).
 */
export async function streamApiFetch(path, options = {}) {
  const localRoute = resolveLocalContentRoute(path, options);
  if (localRoute) {
    options.onEvent?.(await localRoute());
    return;
  }

  const token = getToken();
  
  const headers = {
    ...(options.headers || {})
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const { signal, onEvent, method, body, cache } = options;
  if (body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  
  const response = await fetchWithFailover(path, { signal, headers, method, body, cache: cache || 'no-store' });

  if (!response.ok) {
    await handleApiError(response);
  }

  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) {
          try {
            onEvent?.(JSON.parse(line));
          } catch (e) {
            console.warn('Failed to parse streaming line:', line, e);
          }
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      try {
        onEvent?.(JSON.parse(buffer.trim()));
      } catch (e) {
        console.warn('Failed to parse streaming line:', buffer, e);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
