import { registerPlugin } from '@capacitor/core';
import { LETTERBOXD_LIVE } from './env.js';

const LbChallenge = registerPlugin('LbChallenge');
const SESSION_KEY = 'ss_lb_session';
const CHALLENGE_MARKERS = ['Just a moment', 'cf-turnstile', 'challenge-platform', 'Verify you are human'];

let queue = Promise.resolve();
const httpSlots = [];

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || '') || {};
  } catch {
    return {};
  }
}

function saveSession(patch) {
  const next = { ...loadSession(), ...patch };
  localStorage.setItem(SESSION_KEY, JSON.stringify(next));
  return next;
}

function looksChallenged(status, body, cfMitigated) {
  if (cfMitigated) return true;
  if (status && status !== 200) return true;
  const text = String(body || '');
  return CHALLENGE_MARKERS.some((marker) => text.includes(marker));
}

function runExclusive(task, priority) {
  const run = queue.then(task, task);
  queue = run.then(() => {}, () => {});
  if (priority === 'background') {
    queue = queue.then(() => {});
  }
  return run;
}

async function withHttpSlot(task) {
  while (httpSlots.length >= 4) {
    await Promise.race(httpSlots);
  }
  const job = Promise.resolve().then(task);
  httpSlots.push(job);
  try {
    return await job;
  } finally {
    const index = httpSlots.indexOf(job);
    if (index >= 0) httpSlots.splice(index, 1);
  }
}

export function buildLetterboxdSearchUrl(query, page = 1) {
  const q = encodeURIComponent(String(query || '').trim());
  return page > 1
    ? `https://letterboxd.com/search/lists/${q}/page/${page}/`
    : `https://letterboxd.com/search/lists/${q}/`;
}

export function buildLetterboxdListUrl(owner, listSlug, page = 1) {
  const base = `https://letterboxd.com/${encodeURIComponent(owner)}/list/${encodeURIComponent(listSlug)}/`;
  return page > 1 ? `${base}page/${page}/` : base;
}

export function buildLetterboxdFilmUrl(slug) {
  return `https://letterboxd.com/film/${encodeURIComponent(slug)}/`;
}

export async function cancelLetterboxdFetch() {
  if (!LETTERBOXD_LIVE) return;
  try {
    await LbChallenge.cancel();
  } catch {
    // The native plugin is absent on the website.
  }
}

export async function fetchLetterboxdHtml(url, { mode = 'search', hydrate, revealChallenge = true, priority = 'user' } = {}) {
  if (!LETTERBOXD_LIVE) throw new Error('Letterboxd live parsing is only available in the Android app');
  const session = loadSession();
  const useWebView = Date.now() < Number(session.preferWebViewUntil || 0);
  if (!useWebView) {
    try {
      const http = await withHttpSlot(() => LbChallenge.httpGet({ url }));
      if (!looksChallenged(http?.status, http?.body, http?.cfMitigated)) {
        saveSession({ httpChallenged: 0, lastOkAt: Date.now() });
        return String(http.body || '');
      }
      const challenged = Number(session.httpChallenged || 0) + 1;
      saveSession({
        httpChallenged: challenged,
        preferWebViewUntil: challenged >= 2 ? Date.now() + 30 * 60_000 : session.preferWebViewUntil || 0
      });
    } catch {
      // Fall through to the hidden WebView.
    }
  }
  const page = await runExclusive(
    () => LbChallenge.fetchPage({
      url,
      mode,
      hydrate: hydrate ?? mode === 'search',
      revealChallenge
    }),
    priority
  );
  saveSession({ lastOkAt: Date.now(), httpChallenged: 0 });
  return String(page?.html || '');
}

export function letterboxdSession() {
  return loadSession();
}
