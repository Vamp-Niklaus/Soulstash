/**
 * Soulstash TMDB proxy — Cloudflare Worker.
 *
 * GET /3/<tmdb path>?<params> is forwarded to TMDB with the credentials held in the
 * worker secrets, so the SPA can call TMDB directly without ever seeing the key.
 *
 *   npx wrangler secret put TMDB_BEARER_TOKEN      (or TMDB_API_KEY)
 *   npx wrangler deploy
 *
 * Vars (wrangler.toml):
 *   ALLOWED_ORIGINS  comma-separated origins allowed by CORS, "*" for any.
 *
 * Edge caching through the Cache API only takes effect when the worker is served
 * from a custom domain/route; on *.workers.dev every request goes to TMDB.
 */

const UPSTREAM = 'https://api.tmdb.org';
const BROWSER_MAX_AGE = 300;

function edgeTtlSeconds(pathname) {
  if (pathname.startsWith('/3/search/')) return 300;
  if (pathname.startsWith('/3/trending/') || pathname.startsWith('/3/discover/')) return 600;
  return 900;
}

function corsHeaders(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map((o) => o.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (allowed.includes('*')) {
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}

/** Builds the upstream URL without credentials; params are sorted so equal requests share a cache entry. */
function upstreamUrlFor(url) {
  const target = new URL(url.pathname, UPSTREAM);
  const params = [...url.searchParams.entries()]
    .filter(([key, value]) => key !== 'api_key' && value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of params) target.searchParams.append(key, value);
  return target;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return jsonResponse({ status: 'ok', service: 'soulstash-tmdb-proxy' }, 200, cors);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ error: 'Method not allowed' }, 405, cors);
    }
    if (!url.pathname.startsWith('/3/') || url.pathname.includes('..')) {
      return jsonResponse({ error: 'Not found' }, 404, cors);
    }
    if (!env.TMDB_BEARER_TOKEN && !env.TMDB_API_KEY) {
      return jsonResponse({ error: 'TMDB credentials are not configured' }, 500, cors);
    }

    const target = upstreamUrlFor(url);
    const cacheKey = new Request(target.toString(), { method: 'GET' });
    // caches.default throws on *.workers.dev. Skip it and call TMDB directly.
    let cache = null;
    try { cache = caches.default; } catch { cache = null; }

    let upstream = null;
    if (cache) {
      try { upstream = await cache.match(cacheKey); } catch { cache = null; }
    }
    const cacheStatus = upstream ? 'HIT' : (cache ? 'MISS' : 'BYPASS');

    if (!upstream) {
      const headers = { Accept: 'application/json' };
      const fetchUrl = new URL(target);
      if (env.TMDB_BEARER_TOKEN) {
        headers.Authorization = `Bearer ${env.TMDB_BEARER_TOKEN}`;
      } else {
        fetchUrl.searchParams.set('api_key', env.TMDB_API_KEY);
      }

      let response;
      try {
        response = await fetch(fetchUrl.toString(), { headers });
      } catch (error) {
        return jsonResponse({ error: 'TMDB is unreachable' }, 502, cors);
      }

      const body = await response.arrayBuffer();
      upstream = new Response(body, {
        status: response.status,
        headers: {
          'Content-Type': response.headers.get('Content-Type') || 'application/json',
          'Cache-Control': `public, max-age=${edgeTtlSeconds(url.pathname)}`
        }
      });
      if (response.ok && cache) {
        try { ctx.waitUntil(cache.put(cacheKey, upstream.clone())); } catch { /* no edge cache on this host */ }
      }
    }

    const out = new Response(upstream.body, upstream);
    out.headers.set('Cache-Control', upstream.ok ? `public, max-age=${BROWSER_MAX_AGE}` : 'no-store');
    out.headers.set('X-Proxy-Cache', cacheStatus);
    for (const [key, value] of Object.entries(cors)) out.headers.set(key, value);
    return out;
  }
};
