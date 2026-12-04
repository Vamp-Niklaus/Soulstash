/**
 * Soulstash TMDB proxy — Node version (no dependencies).
 *
 * Same contract as worker.js, for local development or a Node host such as Render:
 *   GET /3/<tmdb path>?<params>  ->  TMDB, with the server's credentials attached.
 *
 * Env: TMDB_BEARER_TOKEN (or TMDB_API_KEY), TMDB_PROXY_PORT / PORT (default 8787),
 *      ALLOWED_ORIGINS (comma-separated, default "*").
 * The repository root .env is loaded automatically when present.
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// PORT is only honoured from the real environment (e.g. Render); the root .env's PORT belongs to the Go backend.
const hostPort = process.env.PORT;
const here = path.dirname(fileURLToPath(import.meta.url));
for (const envFile of [path.join(here, '.env'), path.join(here, '..', '.env')]) {
  try { process.loadEnvFile(envFile); } catch {}
}

const UPSTREAM = 'https://api.tmdb.org';
const PORT = Number(process.env.TMDB_PROXY_PORT || hostPort || 8787);
const BEARER = process.env.TMDB_BEARER_TOKEN || '';
const API_KEY = process.env.TMDB_API_KEY || '';
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '*').split(',').map((o) => o.trim()).filter(Boolean);
const BROWSER_MAX_AGE = 300;
const MAX_CACHE_ENTRIES = 3000;

const cache = new Map();
const inflight = new Map();

function ttlMs(pathname) {
  if (pathname.startsWith('/3/search/')) return 5 * 60 * 1000;
  if (pathname.startsWith('/3/trending/') || pathname.startsWith('/3/discover/')) return 10 * 60 * 1000;
  return 15 * 60 * 1000;
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (ALLOWED_ORIGINS.includes('*')) headers['Access-Control-Allow-Origin'] = '*';
  else if (origin && ALLOWED_ORIGINS.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function upstreamUrlFor(url) {
  const target = new URL(url.pathname, UPSTREAM);
  const params = [...url.searchParams.entries()]
    .filter(([key, value]) => key !== 'api_key' && value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of params) target.searchParams.append(key, value);
  return target;
}

function remember(key, entry) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
    while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }
  cache.set(key, entry);
}

async function fetchUpstream(target, pathname) {
  const key = target.toString();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { ...cached, hit: true };
  if (inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    const fetchUrl = new URL(target);
    const headers = { Accept: 'application/json' };
    if (BEARER) headers.Authorization = `Bearer ${BEARER}`;
    else fetchUrl.searchParams.set('api_key', API_KEY);

    const response = await fetch(fetchUrl, { headers, signal: AbortSignal.timeout(15000) });
    const entry = {
      status: response.status,
      contentType: response.headers.get('content-type') || 'application/json',
      body: Buffer.from(await response.arrayBuffer()),
      expiresAt: Date.now() + ttlMs(pathname)
    };
    if (response.ok) remember(key, entry);
    return { ...entry, hit: false };
  })().finally(() => inflight.delete(key));

  inflight.set(key, task);
  return task;
}

function sendJson(res, status, body, headers) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const cors = corsHeaders(req.headers.origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (url.pathname === '/' || url.pathname === '/health') {
    sendJson(res, 200, { status: 'ok', service: 'soulstash-tmdb-proxy', cacheEntries: cache.size }, cors);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' }, cors);
    return;
  }
  if (!url.pathname.startsWith('/3/') || url.pathname.includes('..')) {
    sendJson(res, 404, { error: 'Not found' }, cors);
    return;
  }
  if (!BEARER && !API_KEY) {
    sendJson(res, 500, { error: 'TMDB credentials are not configured' }, cors);
    return;
  }

  try {
    const result = await fetchUpstream(upstreamUrlFor(url), url.pathname);
    res.writeHead(result.status, {
      'Content-Type': result.contentType,
      'Cache-Control': result.status === 200 ? `public, max-age=${BROWSER_MAX_AGE}` : 'no-store',
      'X-Proxy-Cache': result.hit ? 'HIT' : 'MISS',
      ...cors
    });
    res.end(req.method === 'HEAD' ? undefined : result.body);
  } catch (error) {
    sendJson(res, 502, { error: 'TMDB is unreachable' }, cors);
  }
});

server.keepAliveTimeout = 65000;
server.listen(PORT, () => {
  console.log(`[tmdb-proxy] listening on http://localhost:${PORT}`);
  if (!BEARER && !API_KEY) console.warn('[tmdb-proxy] TMDB_BEARER_TOKEN / TMDB_API_KEY is not set');
});
