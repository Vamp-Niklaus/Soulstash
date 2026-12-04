/**
 * contentRoutes.js
 *
 * Maps the TMDB content endpoints the app has always called (/api/home, /api/movies/:id,
 * /api/search, ...) to the client-side implementations in contentService.js, so apiFetch
 * answers them from TMDB directly instead of going through the backend.
 */

import { getAdminMode } from '../utils/adultFilter.js';
import {
  discoverTitles,
  getGenres,
  getHome,
  getImages,
  getMovieDetail,
  getPersonCredits,
  getPersonDetail,
  getPopular,
  getSeriesCredits,
  getSeriesDetail,
  getSeriesSeason,
  getSimilar,
  getTmdbCollection,
  getTmdbPassthrough,
  getTrending,
  getUpcoming,
  getVideos,
  searchContent
} from './contentService.js';

const ROUTES = [
  [/^\/api\/home$/, (m, q, ctx) => getHome(ctx)],
  [/^\/api\/genres$/, (m, q, ctx) => getGenres(ctx)],
  [/^\/api\/movies$/, (m, q, ctx) => discoverTitles(q, ctx)],
  [/^\/api\/trending$/, (m, q, ctx) => getTrending(q, ctx)],
  [/^\/api\/popular$/, (m, q, ctx) => getPopular(q, ctx)],
  [/^\/api\/upcoming$/, (m, q, ctx) => getUpcoming(q, ctx)],
  [/^\/api\/search$/, (m, q, ctx) => searchContent(q, ctx)],

  [/^\/api\/movies?\/(\d+)$/, (m, q, ctx) => getMovieDetail(m[1], ctx)],
  [/^\/api\/movies?\/(\d+)\/images$/, (m, q, ctx) => getImages(`/3/movie/${m[1]}/images`, q, ctx)],
  [/^\/api\/movies?\/(\d+)\/credits$/, (m, q, ctx) => getTmdbPassthrough(`/3/movie/${m[1]}/credits`, q, {}, ctx)],
  [/^\/api\/movies?\/(\d+)\/videos$/, (m, q, ctx) => getVideos(`/3/movie/${m[1]}/videos`, q, ctx)],
  [/^\/api\/movies\/(\d+)\/similar$/, (m, q, ctx) => getSimilar(m[1], 'movie', q, ctx)],

  [/^\/api\/series\/(\d+)$/, (m, q, ctx) => getSeriesDetail(m[1], ctx)],
  [/^\/api\/(?:series|tv)\/(\d+)\/images$/, (m, q, ctx) => getImages(`/3/tv/${m[1]}/images`, q, ctx)],
  [/^\/api\/series\/(\d+)\/credits$/, (m, q, ctx) => getSeriesCredits(m[1], q, ctx)],
  [/^\/api\/(?:series|tv)\/(\d+)\/videos$/, (m, q, ctx) => getVideos(`/3/tv/${m[1]}/videos`, q, ctx)],
  [/^\/api\/series\/(\d+)\/similar$/, (m, q, ctx) => getSimilar(m[1], 'tv', q, ctx)],
  [/^\/api\/series\/(\d+)\/season\/(\d+)$/, (m, q, ctx) => getSeriesSeason(m[1], Number(m[2]), ctx)],
  [/^\/api\/series\/(\d+)\/season\/(\d+)\/videos$/, (m, q, ctx) => getVideos(`/3/tv/${m[1]}/season/${m[2]}/videos`, q, ctx)],
  [/^\/api\/series\/(\d+)\/season\/(\d+)\/episode\/(\d+)\/videos$/, (m, q, ctx) =>
    getVideos(`/3/tv/${m[1]}/season/${m[2]}/episode/${m[3]}/videos`, q, ctx)],

  [/^\/api\/tmdb-collection\/(\d+)$/, (m, q, ctx) => getTmdbCollection(m[1], q, ctx)],

  [/^\/api\/(?:person|people)\/(\d+)$/, (m, q, ctx) => getPersonDetail(m[1], ctx)],
  [/^\/api\/(?:person|people)\/(\d+)\/credits$/, (m, q, ctx) => getPersonCredits(m[1], q, ctx)],
  [/^\/api\/(?:person|people)\/(\d+)\/images$/, (m, q, ctx) => getTmdbPassthrough(`/3/person/${m[1]}/images`, q, {}, ctx)]
];

/**
 * Returns a function producing the response for a client-side content route, or null
 * when the request has to go to the backend.
 */
export function resolveLocalContentRoute(path, options = {}) {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return null;
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET') return null;

  const url = new URL(path, 'http://soulstash.local');
  const pathname = url.pathname.replace(/\/+$/, '');
  // User search reads the user database, so it stays on the backend.
  if (pathname === '/api/search' && (url.searchParams.get('type') || '').trim().toLowerCase() === 'users') {
    return null;
  }
  for (const [pattern, handler] of ROUTES) {
    const match = pattern.exec(pathname);
    if (!match) continue;
    const ctx = { adminMode: getAdminMode(), signal: options.signal };
    return () => handler(match, url.searchParams, ctx);
  }
  return null;
}
