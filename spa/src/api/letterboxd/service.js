import { klFetchJson } from '../klClient.js';
import { LETTERBOXD_LIVE } from './env.js';
import { fetchLetterboxdHtml, buildLetterboxdFilmUrl, buildLetterboxdListUrl, buildLetterboxdSearchUrl } from './native.js';
import { parseFilmPageHtml, parseListPageHtml, parseSearchHtml } from './parsers.js';

export async function getCuratedCards({ page = 1, limit = 24, q = '', complete = !LETTERBOXD_LIVE } = {}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    q,
    complete: complete ? 'true' : 'false'
  });
  return klFetchJson(`/api/letterboxd/cards?${params}`, { timeoutMs: 20000, tripBreaker: false });
}

export async function getScrapedFilms(owner, listSlug, { page = 1, limit = 60, resolvedOnly = false } = {}) {
  const slug = owner && listSlug && owner !== listSlug ? `${owner}--${listSlug}` : (listSlug || owner);
  try {
    const params = new URLSearchParams({
      page: String(page),
      limit: String(limit),
      resolvedOnly: resolvedOnly ? 'true' : 'false'
    });
    return await klFetchJson(`/api/letterboxd/cards/${encodeURIComponent(slug)}/films?${params}`, { timeoutMs: 20000, tripBreaker: false });
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

export async function searchListsLive(q, { page = 1 } = {}) {
  const html = await fetchLetterboxdHtml(buildLetterboxdSearchUrl(q, page), { mode: 'search', hydrate: true, priority: 'user' });
  const parsed = parseSearchHtml(html);
  return { ...parsed, lists: parsed.lists.map((card) => ({ ...card, source: 'letterboxd-live' })) };
}

export async function openListLive(owner, listSlug, { page = 1 } = {}) {
  const html = await fetchLetterboxdHtml(buildLetterboxdListUrl(owner, listSlug, page), {
    mode: 'list',
    hydrate: false,
    priority: page > 1 ? 'background' : 'user'
  });
  return parseListPageHtml(html, buildLetterboxdListUrl(owner, listSlug, page));
}

export async function getListSnapshot(owner, listSlug) {
  return getScrapedFilms(owner, listSlug, { page: 1, limit: 200 });
}

export async function resolveFilmExact(slug) {
  const html = await fetchLetterboxdHtml(buildLetterboxdFilmUrl(slug), { mode: 'film', hydrate: false, priority: 'user' });
  return parseFilmPageHtml(html, slug);
}
