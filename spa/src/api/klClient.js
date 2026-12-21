import { KL_API_URL } from '../utils/constants.js';

class KlUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KlUnavailableError';
  }
}

let klDownUntil = 0;
let warmed = false;

export function warmKlBackend() {
  if (warmed || typeof fetch !== 'function') return;
  warmed = true;
  fetch(`${KL_API_URL}/health`, { method: 'HEAD', mode: 'no-cors' }).catch(() => {});
}

export async function klFetchJson(path, { signal, timeoutMs = 10000, method = 'GET', body, tripBreaker = true } = {}) {
  if (Date.now() < klDownUntil) {
    throw new KlUnavailableError('kl-fastapi is cooling down');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(`${KL_API_URL}${path}`, {
      method,
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
      headers: body ? { Accept: 'application/json', 'Content-Type': 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (response.status >= 500) {
      if (tripBreaker) klDownUntil = Date.now() + 30_000;
      throw new KlUnavailableError(`kl-fastapi ${response.status}`);
    }
    const json = await response.json().catch(() => ({}));
    if (!response.ok || json?.success === false) {
      const error = new Error(json?.message || json?.detail || `kl-fastapi ${response.status}`);
      error.status = response.status;
      throw error;
    }
    klDownUntil = 0;
    return json;
  } catch (error) {
    // A new keystroke aborts the previous search. That is not an outage, so it must
    // not silence the next catalog request. Only a timeout or a network failure does.
    const callerAborted = Boolean(signal?.aborted);
    if (tripBreaker && !callerAborted && (error?.name === 'AbortError' || error?.name === 'TypeError')) {
      klDownUntil = Date.now() + 30_000;
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
