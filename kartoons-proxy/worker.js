/**
 * Soulstash Kartoons proxy.
 *
 * GET /shows|movies|stremio/...  is forwarded to Kartoons with the bearer token
 * (and the Stremio token on /stremio). The browser never sees either token.
 *
 * Tokens live in KV. The Go backend writes them with:
 *   POST /internal/tokens
 *   X-Sync-Secret: the SYNC_SECRET worker secret
 *   {"access_token","refresh_token","stremio_token"}
 * A cron refreshes the access token when it has under 3 days left and stores the new pair.
 */

const HOSTS = ['https://api.kartoons.me', 'https://api.kartoons.to'];
const REFRESH_URL = 'https://api.kartoons.to/api/auth/refresh';
const REFRESH_MARGIN_MS = 3 * 24 * 60 * 60 * 1000;
const KV_KEY = 'tokens';

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...extra }
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Sync-Secret',
    'Access-Control-Max-Age': '86400'
  };
}

function tokenExpiryMs(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return 0;
  try {
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return Number(json.exp || 0) * 1000;
  } catch {
    return 0;
  }
}

async function readTokens(env) {
  if (!env.KARTOONS) return { access: '', refresh: '', stremio: '' };
  try {
    const raw = await env.KARTOONS.get(KV_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      access: String(parsed.access || ''),
      refresh: String(parsed.refresh || ''),
      stremio: String(parsed.stremio || '')
    };
  } catch {
    return { access: '', refresh: '', stremio: '' };
  }
}

async function writeTokens(env, tokens) {
  if (!env.KARTOONS) return;
  await env.KARTOONS.put(KV_KEY, JSON.stringify({ ...tokens, updatedAt: Date.now() }));
}

async function refreshTokens(env, tokens) {
  if (!tokens.refresh) return tokens;
  const exp = tokenExpiryMs(tokens.access);
  if (exp && exp - Date.now() > REFRESH_MARGIN_MS) return tokens;

  const response = await fetch(REFRESH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${tokens.refresh}`
    },
    body: JSON.stringify({ refresh_token: tokens.refresh })
  });
  if (!response.ok) return tokens;
  const payload = await response.json().catch(() => ({}));
  const access = payload?.data?.access_token || payload?.access_token || '';
  const refresh = payload?.data?.refresh_token || payload?.refresh_token || tokens.refresh;
  if (!access) return tokens;
  const next = { access, refresh, stremio: tokens.stremio };
  await writeTokens(env, next);
  return next;
}

async function proxy(request, env) {
  const url = new URL(request.url);
  const rest = url.pathname.replace(/^\/+/, '');
  const first = rest.split('/')[0];
  if (!rest || rest.includes('..') || !['shows', 'movies', 'stremio'].includes(first)) {
    return json({ success: false, message: 'Path not allowed' }, 403, corsHeaders());
  }

  let tokens = await readTokens(env);
  if (first !== 'stremio') tokens = await refreshTokens(env, tokens);

  const params = new URLSearchParams(url.search);
  params.delete('token');
  if (first === 'stremio' && tokens.stremio) params.set('token', tokens.stremio);
  const query = params.toString();

  let lastStatus = 502;
  let lastBody = '{"success":false,"message":"Kartoons is unreachable"}';
  let lastType = 'application/json';
  for (const host of HOSTS) {
    const headers = { Accept: 'application/json' };
    if (first !== 'stremio' && tokens.access) headers.Authorization = `Bearer ${tokens.access}`;
    try {
      const response = await fetch(`${host}/api/${rest}${query ? `?${query}` : ''}`, { headers });
      const body = await response.text();
      if (response.status !== 404 && response.status < 500) {
        const out = new Response(body, {
          status: response.status,
          headers: {
            'Content-Type': response.headers.get('Content-Type') || 'application/json',
            'Cache-Control': response.ok ? 'public, max-age=60' : 'no-store',
            ...corsHeaders()
          }
        });
        return out;
      }
      lastStatus = response.status;
      lastBody = body;
      lastType = response.headers.get('Content-Type') || 'application/json';
    } catch {
      lastStatus = 502;
    }
  }
  return new Response(lastBody, {
    status: lastStatus,
    headers: { 'Content-Type': lastType, 'Cache-Control': 'no-store', ...corsHeaders() }
  });
}

async function saveTokens(request, env) {
  if (!env.SYNC_SECRET || request.headers.get('X-Sync-Secret') !== env.SYNC_SECRET) {
    return json({ error: 'Forbidden' }, 403, corsHeaders());
  }
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'Invalid body' }, 400, corsHeaders());
  const current = await readTokens(env);
  const next = {
    access: body.access_token != null ? String(body.access_token) : current.access,
    refresh: body.refresh_token != null ? String(body.refresh_token) : current.refresh,
    stremio: body.stremio_token != null ? String(body.stremio_token) : current.stremio
  };
  await writeTokens(env, next);
  return json({ ok: true }, 200, corsHeaders());
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ status: 'ok', service: 'soulstash-kartoons-proxy' }, 200, corsHeaders());
    }
    if (url.pathname === '/internal/tokens' && request.method === 'POST') return saveTokens(request, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'Method not allowed' }, 405, corsHeaders());
    }
    return proxy(request, env);
  },

  async scheduled(_event, env) {
    const tokens = await readTokens(env);
    await refreshTokens(env, { ...tokens, access: '' });
  }
};
