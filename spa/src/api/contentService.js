/**
 * contentService.js
 *
 * TMDB-backed content features that used to live in the Go backend's content handler:
 * home, trending, popular, upcoming, genres, discover (genre / Bollywood infinite scroll),
 * search, movie / series / person pages, credits, images, videos, similar titles and
 * TMDB collections. Data comes straight from TMDB through the TMDB proxy and the adult
 * filter runs here, so none of this needs the backend.
 *
 * Every function returns the same response shape the backend endpoint returned.
 */

import { tmdbGet, tmdbTryGet } from './tmdb.js';
import { isItemVisible } from '../utils/adultFilter.js';
import { mixByRatio } from '../utils/mixMedia.js';

const INDIAN_LANGUAGES = new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'gu', 'pa', 'ur']);
const ANIME_COUNTRIES = new Set(['JP', 'CN', 'KR']);
const HIDDEN_GENRE_IDS = new Set([10763, 10764, 10766, 10767]);

const TV_GENRE_FOR = {
  28: '10759', 12: '10759', 16: '16', 35: '35', 80: '80', 99: '99', 18: '18',
  10751: '10751', 14: '10765', 36: '10768', 9648: '9648', 878: '10765', 10752: '10768',
  37: '37', 10759: '10759', 10762: '10762', 10763: '10763', 10764: '10764', 10765: '10765',
  10766: '10766', 10767: '10767', 10768: '10768'
};

const MOVIE_GENRE_FOR = {
  28: '28', 12: '12', 16: '16', 35: '35', 80: '80', 99: '99', 18: '18',
  10751: '10751', 14: '14', 36: '36', 27: '27', 10402: '10402', 9648: '9648',
  10749: '10749', 878: '878', 10770: '10770', 53: '53', 10752: '10752', 37: '37',
  10759: '28|12', 10765: '878|14', 10768: '10752|36', 10762: '10751', 10764: '99'
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const str = (value) => (typeof value === 'string' ? value : '');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function positiveInt(raw, fallback) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  return value >= 1 ? value : fallback;
}

function requestedKind(query) {
  const kind = String(query?.get('kind') || '').trim().toLowerCase();
  if (kind === 'movie' || kind === 'series' || kind === 'all') return kind;
  return '';
}

export function contentError(message, status) {
  const error = new Error(message);
  error.status = status;
  error.payload = { error: message };
  return error;
}

function rethrowIfAborted(error, signal) {
  if (error?.name === 'AbortError' || signal?.aborted) throw error;
}

/** Query string values (first value per key), minus the keys Soulstash uses itself. */
function passthroughParams(query, omit = []) {
  const params = {};
  if (!query) return params;
  for (const [key, value] of query.entries()) {
    if (!(key in params) && !omit.includes(key)) params[key] = value;
  }
  return params;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function fourMonthWindow(window) {
  const now = new Date();
  const fmt = (monthsBack) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, now.getUTCDate())).toISOString().slice(0, 10);
  return [fmt((window + 1) * 4), fmt(window * 4)];
}

function filterResults(payload, adminMode) {
  if (!isObject(payload) || !Array.isArray(payload.results)) return;
  payload.results = payload.results.filter((item) => isObject(item) && isItemVisible(item, adminMode));
}

function discoverItems(data, mediaType, adminMode, bollywood = false) {
  const results = Array.isArray(data?.results) ? data.results : [];
  const items = [];
  for (const item of results) {
    if (!isObject(item) || !str(item.poster_path).trim()) continue;
    if (!isItemVisible(item, adminMode)) continue;
    item.media_type = mediaType;
    if (bollywood) item.is_bollywood_endpoint = true;
    items.push(item);
  }
  return items;
}

function isAnimeDiscoverItem(item) {
  const language = item?.original_language;
  if (language !== 'ja' && language !== 'zh' && language !== 'ko') return false;
  let hasAnimation = Array.isArray(item.genre_ids) && item.genre_ids.some((genre) => num(genre) === 16);
  if (!hasAnimation && Array.isArray(item.genres)) {
    hasAnimation = item.genres.some((genre) => genre === 'Animation' || genre?.name === 'Animation');
  }
  if (!hasAnimation) return false;
  if (Array.isArray(item.origin_country) && item.origin_country.some((country) => ANIME_COUNTRIES.has(country))) {
    return true;
  }
  return Array.isArray(item.production_countries) &&
    item.production_countries.some((country) => ANIME_COUNTRIES.has(str(country?.iso_3166_1)));
}

function withoutAnimeItems(items) {
  return items.filter((item) => !isAnimeDiscoverItem(item));
}

function uniqueItems(items) {
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    const key = `${item.media_type}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

function uniquePopularItems(items) {
  const seen = new Set();
  const unique = [];
  for (const item of items) {
    const key = `${item.media_type}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique.sort((a, b) => num(b.popularity) - num(a.popularity));
}

function uniqueBollywoodItems(items) {
  const seenId = new Set();
  const seenTitle = new Set();
  const unique = [];
  for (const item of items) {
    const idKey = `${item.media_type}:${item.id}`;
    const title = String(item.title || item.name || '').trim().toLowerCase();
    const year = String(item.release_date || item.first_air_date || '').slice(0, 4);
    const titleKey = title ? `${title}:${year}` : '';
    if (seenId.has(idKey) || (titleKey && seenTitle.has(titleKey))) continue;
    seenId.add(idKey);
    if (titleKey) seenTitle.add(titleKey);
    unique.push(item);
  }
  return unique.sort((a, b) => num(b.popularity) - num(a.popularity));
}

/** Fetches movie + TV pages in parallel and groups them by page. */
async function fetchMovieTvPages(pages, movie, tv, signal) {
  const responses = await Promise.all(
    pages.flatMap((page) => [
      movie.skip ? null : tmdbTryGet(movie.endpoint, { ...movie.params, page }, { signal }).then((data) => ({ page, type: 'movie', data })),
      tv.skip ? null : tmdbTryGet(tv.endpoint, { ...tv.params, page }, { signal }).then((data) => ({ page, type: 'tv', data }))
    ].filter(Boolean))
  );
  const moviePages = new Map();
  const tvPages = new Map();
  let maxPages = 1;
  let totalResults = 0;
  let success = false;
  for (const { page, type, data } of responses) {
    if (!data) continue;
    success = true;
    (type === 'movie' ? moviePages : tvPages).set(page, data);
    maxPages = Math.max(maxPages, Math.trunc(num(data.total_pages)));
    totalResults += Math.trunc(num(data.total_results));
  }
  return { moviePages, tvPages, maxPages, totalResults, success };
}

function itemsFromPages(moviePages, tvPages, pageList, adminMode, bollywood = false) {
  const collected = [];
  for (const page of pageList) {
    if (moviePages.has(page)) collected.push(...discoverItems(moviePages.get(page), 'Movie', adminMode, bollywood));
    if (tvPages.has(page)) collected.push(...discoverItems(tvPages.get(page), 'Series', adminMode, bollywood));
  }
  return collected;
}

function targetCountFor(query, page, limit) {
  const hasLimit = Boolean(query.get('limit'));
  let targetCount = limit;
  if (!hasLimit) targetCount = Math.max(limit, 36);
  if (page === 1 && targetCount < 14 && !hasLimit) targetCount = 14;
  return targetCount;
}

// ---------------------------------------------------------------------------
// Discover (genre shelves, genre pages, Bollywood)
// ---------------------------------------------------------------------------

export async function discoverTitles(query, { adminMode, signal }) {
  const genreVal = query.get('genre') || query.get('genreId') || '';
  if (genreVal.toLowerCase() === 'bollywood') return discoverBollywood(query, { adminMode, signal });

  const page = positiveInt(query.get('page'), 1);
  const clientTmdbPage = positiveInt(query.get('tmdb_page'), 0);
  const limit = Math.min(positiveInt(query.get('limit'), 20), 100);
  const targetCount = targetCountFor(query, page, limit);
  const search = (query.get('search') || '').trim();
  const year = (query.get('year') || '').trim();
  let sortBy = (query.get('sortBy') || '').toLowerCase() || 'popularity';
  if (sortBy !== 'release_date' && sortBy !== 'vote_average') sortBy = 'popularity';
  const sortOrder = (query.get('sortOrder') || '').toLowerCase() === 'asc' ? 'asc' : 'desc';

  const kind = requestedKind(query);
  const movie = { endpoint: '/3/discover/movie', params: { language: 'en-US', include_adult: String(adminMode !== 0) } };
  const tv = { endpoint: '/3/discover/tv', params: { ...movie.params } };
  if (kind === 'movie') tv.skip = true;
  if (kind === 'series') movie.skip = true;

  if (search) {
    movie.endpoint = '/3/search/movie';
    tv.endpoint = '/3/search/tv';
    movie.params.query = search;
    tv.params.query = search;
  } else {
    movie.params.sort_by = tv.params.sort_by = `${sortBy}.${sortOrder}`;
    if (adminMode !== 2) movie.params['vote_count.gte'] = tv.params['vote_count.gte'] = '5';
    if (genreVal) {
      const movieGenre = Object.prototype.hasOwnProperty.call(MOVIE_GENRE_FOR, genreVal)
        ? MOVIE_GENRE_FOR[genreVal]
        : (Object.prototype.hasOwnProperty.call(TV_GENRE_FOR, genreVal) ? '' : genreVal);
      const tvGenre = Object.prototype.hasOwnProperty.call(TV_GENRE_FOR, genreVal) ? TV_GENRE_FOR[genreVal] : '';
      if (movieGenre) movie.params.with_genres = movieGenre;
      if (tvGenre) tv.params.with_genres = tvGenre;
      if (movieGenre === '') movie.skip = true;
      if (tvGenre === '') tv.skip = true;
    }
    if (year) {
      movie.params.primary_release_year = year;
      tv.params.first_air_date_year = year;
    }
  }

  const keepAnime = genreVal === '16';
  const tidy = (list) => {
    const unique = uniqueItems(keepAnime ? list : withoutAnimeItems(list));
    if (kind === 'movie' || kind === 'series') {
      return unique.sort((a, b) => num(b.popularity) - num(a.popularity));
    }
    return mixByRatio(unique);
  };

  let items = [];
  let tmdbMaxPages = 1;
  let tmdbTotalResults = 0;
  let lastTmdbPage = 0;
  let hasSuccess = false;

  if (search || clientTmdbPage === 0) {
    const targetPages = search ? [page] : [3 * page - 2, 3 * page - 1, 3 * page];
    const batch = await fetchMovieTvPages(targetPages, movie, tv, signal);
    hasSuccess = batch.success;
    tmdbMaxPages = batch.maxPages;
    tmdbTotalResults = batch.totalResults;
    items = itemsFromPages(batch.moviePages, batch.tvPages, targetPages, adminMode);
    lastTmdbPage = targetPages[targetPages.length - 1];
  } else {
    const initialBatchSize = adminMode === 2 ? 10 : 2;
    const firstBatch = Array.from({ length: initialBatchSize }, (_, i) => clientTmdbPage + i);
    const first = await fetchMovieTvPages(firstBatch, movie, tv, signal);
    hasSuccess = first.success;
    tmdbMaxPages = first.maxPages;
    tmdbTotalResults = first.totalResults;
    lastTmdbPage = firstBatch[firstBatch.length - 1];
    let pagesFetched = firstBatch.length;
    items = tidy(itemsFromPages(first.moviePages, first.tvPages, firstBatch, adminMode));

    while (items.length < 36 && lastTmdbPage < tmdbMaxPages) {
      let maxPages = items.length < 18 ? 10 : 5;
      if (adminMode === 2) maxPages = items.length < 18 ? tmdbMaxPages : 20;
      if (pagesFetched >= maxPages) break;

      let batchSize = adminMode === 2 ? 10 : 2;
      if (pagesFetched + batchSize > maxPages) batchSize = maxPages - pagesFetched;
      const nextBatch = Array.from({ length: batchSize }, (_, i) => lastTmdbPage + 1 + i);
      if (!nextBatch.length) break;

      const next = await fetchMovieTvPages(nextBatch, movie, tv, signal);
      if (next.success) hasSuccess = true;
      tmdbMaxPages = Math.max(tmdbMaxPages, next.maxPages);
      tmdbTotalResults += next.totalResults;
      pagesFetched += nextBatch.length;
      lastTmdbPage = nextBatch[nextBatch.length - 1];

      const newItems = itemsFromPages(next.moviePages, next.tvPages, nextBatch, adminMode);
      if (!newItems.length && next.totalResults === 0 && lastTmdbPage >= tmdbMaxPages) break;
      if (newItems.length) items = tidy([...items, ...newItems]);
    }
  }

  if (!hasSuccess) throw contentError('Failed to fetch from TMDB', 500);

  items = tidy(items).slice(0, targetCount);

  const pages = search ? Math.max(tmdbMaxPages, 500) : Math.min(Math.max(Math.floor((tmdbMaxPages + 2) / 3), 1), 500);
  const total = Math.max(tmdbTotalResults, pages * limit);

  return {
    movies: items,
    results: items,
    pagination: {
      page,
      limit: items.length,
      total,
      pages,
      next_tmdb_page: lastTmdbPage + 1,
      has_more: lastTmdbPage < tmdbMaxPages
    }
  };
}

async function discoverBollywood(query, { adminMode, signal }) {
  const kind = requestedKind(query);
  const page = positiveInt(query.get('page'), 1);
  const clientTmdbPage = positiveInt(query.get('tmdb_page'), 0);
  const limit = Math.min(positiveInt(query.get('limit'), 20), 100);
  const targetCount = targetCountFor(query, page, limit);

  const fetchBatch = async (pages, useDateWindow, window) => {
    const commonBase = {
      language: 'en-US',
      include_adult: String(adminMode !== 0),
      with_original_language: 'hi|ta|te|ml|kn|bn|mr|pa|gu|ur',
      sort_by: 'popularity.desc'
    };
    // Movies: omit restrictive with_origin_country='IN' so Indian/regional films missing origin_country appear.
    const movie = { endpoint: '/3/discover/movie', params: { ...commonBase }, skip: kind === 'series' };
    // TV premieres: match first_air_date inside window.
    const tv = { endpoint: '/3/discover/tv', params: { ...commonBase, with_origin_country: 'IN' }, skip: kind === 'movie' };
    if (useDateWindow) {
      const [start, end] = fourMonthWindow(window);
      const today = todayUtc();
      const capEnd = end > today ? today : end;
      movie.params['primary_release_date.gte'] = start;
      movie.params['primary_release_date.lte'] = capEnd;
      tv.params['first_air_date.gte'] = start;
      tv.params['first_air_date.lte'] = capEnd;
    }

    const baseResult = await fetchMovieTvPages(pages, movie, tv, signal);
    if (!useDateWindow) return baseResult;

    // Extra parallel batches inside the SAME 4-month window:
    // 1) Returning Indian series with a new season/episode (air_date), excluding daily soaps/reality/news/talk
    // 2) South Indian movies (ta|te|ml|kn) so regional releases are never drowned out by Hindi/TV volume
    // 3) Newest-by-date Indian movies & TV so brand-new releases always surface on top (never buried by older hype)
    const [start, end] = fourMonthWindow(window);
    const today = todayUtc();
    const capEnd = end > today ? today : end;
    const extras = await Promise.all([
      kind === 'movie' ? null : tmdbTryGet('/3/discover/tv', {
        language: 'en-US',
        include_adult: String(adminMode !== 0),
        with_original_language: 'hi|ta|te|ml|kn|bn|mr|pa|gu|ur',
        without_genres: '10763,10764,10766,10767',
        sort_by: 'popularity.desc',
        'air_date.gte': start,
        'air_date.lte': capEnd,
        page: 1
      }, { signal }).then((data) => ({ type: 'tv', data })),
      kind === 'series' ? null : tmdbTryGet('/3/discover/movie', {
        language: 'en-US',
        include_adult: String(adminMode !== 0),
        with_original_language: 'ta|te|ml|kn',
        sort_by: 'popularity.desc',
        'primary_release_date.gte': start,
        'primary_release_date.lte': capEnd,
        page: 1
      }, { signal }).then((data) => ({ type: 'movie', data })),
      kind === 'series' ? null : tmdbTryGet('/3/discover/movie', {
        language: 'en-US',
        include_adult: String(adminMode !== 0),
        with_original_language: 'ta|te|ml|kn',
        sort_by: 'popularity.desc',
        'primary_release_date.gte': start,
        'primary_release_date.lte': capEnd,
        page: 2
      }, { signal }).then((data) => ({ type: 'movie', data })),
      kind === 'series' ? null : tmdbTryGet('/3/discover/movie', {
        language: 'en-US',
        include_adult: String(adminMode !== 0),
        with_original_language: 'hi|ta|te|ml|kn|bn|mr|pa|gu|ur',
        sort_by: 'primary_release_date.desc',
        'vote_count.gte': '1',
        'primary_release_date.gte': start,
        'primary_release_date.lte': capEnd,
        page: 1
      }, { signal }).then((data) => ({ type: 'movie', data }))
    ].filter(Boolean));

    for (const { type, data } of extras) {
      if (!data?.results?.length) continue;
      baseResult.success = true;
      const targetMap = type === 'movie' ? baseResult.moviePages : baseResult.tvPages;
      const existing = targetMap.get(1);
      if (existing?.results) {
        existing.results = [...existing.results, ...data.results];
      } else {
        targetMap.set(1, data);
      }
    }
    return baseResult;
  };
  const tidy = (list) => {
    const today = todayUtc();
    const releasedOnly = list.filter((it) => {
      const d = str(it?.release_date || it?.first_air_date).trim();
      return !d || d <= today;
    });
    const unique = withoutAnimeItems(uniqueBollywoodItems(releasedOnly));
    if (kind === 'all') return mixByRatio(unique, { sortBy: 'recency' });
    const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
    return unique.sort((a, b) => {
      const da = Date.parse(str(a?.release_date || a?.first_air_date)) || 0;
      const db = Date.parse(str(b?.release_date || b?.first_air_date)) || 0;
      const ba = Math.floor(da / TWO_WEEKS_MS);
      const bb = Math.floor(db / TWO_WEEKS_MS);
      if (bb !== ba) return bb - ba;
      return num(b.popularity) - num(a.popularity);
    });
  };

  let items = [];
  let lastTmdbPage = 0;
  let tmdbMaxPages = 500;
  let historyEnd = false;
  let nextWindow = 0;

  if (adminMode === 2) {
    let currentPage = clientTmdbPage || (page - 1) * 10 + 1;
    let pagesFetched = 0;
    while (items.length < 36 && currentPage <= tmdbMaxPages) {
      if (items.length >= 18 && pagesFetched >= 20) break;
      const batch = Array.from({ length: 10 }, (_, i) => currentPage + i);
      const result = await fetchBatch(batch, false, 0);
      tmdbMaxPages = result.maxPages;
      currentPage += 10;
      pagesFetched += 10;
      lastTmdbPage = batch[batch.length - 1];
      const newItems = itemsFromPages(result.moviePages, result.tvPages, batch, adminMode, true);
      if (newItems.length) items = tidy([...items, ...newItems]);
    }
  } else {
    const requestedWindow = query.has('window') ? positiveInt(query.get('window'), 0) : Math.max(0, page - 1);
    let scanned = requestedWindow;
    let emptyRun = 0;
    const windowPages = [1, 2, 3, 4];
    while (items.length < targetCount && scanned < 60 && emptyRun < 6) {
      const batch = await fetchBatch(windowPages, true, scanned);
      tmdbMaxPages = Math.max(tmdbMaxPages, batch.maxPages || 0);
      scanned += 1;
      const found = tidy(itemsFromPages(batch.moviePages, batch.tvPages, windowPages, adminMode, true));
      if (!found.length) {
        emptyRun += 1;
        continue;
      }
      emptyRun = 0;
      items = tidy([...items, ...found]);
    }
    lastTmdbPage = scanned;
    nextWindow = scanned;
    historyEnd = scanned >= 60 || emptyRun >= 6;
  }

  items = items.slice(0, targetCount);
  const pages = historyEnd ? page : Math.max(500, page + 20);
  return {
    movies: items,
    results: items,
    pagination: {
      page,
      limit: items.length,
      total: pages * limit,
      pages,
      next_tmdb_page: lastTmdbPage + 1,
      next_window: nextWindow,
      history_end: historyEnd,
      has_more: adminMode === 2 ? items.length > 0 && lastTmdbPage < tmdbMaxPages : !historyEnd
    }
  };
}

// ---------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------

export async function getTrending(query, { adminMode, signal }) {
  const kind = requestedKind(query);
  if (adminMode === 2 && !kind) {
    const adultQuery = new URLSearchParams(query);
    if (!adultQuery.get('sort_by')) adultQuery.set('sort_by', 'popularity.desc');
    return discoverTitles(adultQuery, { adminMode, signal });
  }

  const page = positiveInt(query.get('page'), 1);
  const timeWindow = query.get('time_window') || 'day';
  const params = passthroughParams(query, ['limit', 'page', 'time_window', 'kind']);
  const pageNumbers = [2 * page - 1, 2 * page];
  const types = kind === 'movie' ? ['movie'] : kind === 'series' ? ['tv'] : kind === 'all' ? ['movie', 'tv'] : ['all'];

  const responses = await Promise.all(
    types.flatMap((type) => pageNumbers.map((p) =>
      tmdbTryGet(`/3/trending/${type}/${timeWindow}`, { ...params, page: p }, { signal })
        .then((data) => ({ type, data }))
    ))
  );

  let maxPages = 500;
  let totalResults = 1000;
  const movies = [];
  const series = [];
  for (const entry of responses) {
    const data = entry?.data;
    if (!data) continue;
    const totalPages = Math.trunc(num(data.total_pages));
    if (totalPages > 0 && (totalPages < maxPages || maxPages === 500)) maxPages = totalPages;
    const total = Math.trunc(num(data.total_results));
    if (total > 0) totalResults = total;
    const mediaType = entry.type === 'tv' ? 'Series' : entry.type === 'movie' ? 'Movie' : '';
    for (const item of Array.isArray(data.results) ? data.results : []) {
      if (!isObject(item)) continue;
      if (mediaType) item.media_type = mediaType;
      else if (item.media_type === 'tv') item.media_type = 'Series';
      else if (item.media_type === 'movie') item.media_type = 'Movie';
      (String(item.media_type).toLowerCase() === 'series' ? series : movies).push(item);
    }
  }

  let combined = kind === 'all' ? mixByRatio([...movies, ...series]) : [...movies, ...series];
  if (!combined.length && timeWindow === 'day' && pageNumbers[0] > 10) {
    const weekData = await tmdbTryGet('/3/trending/all/week', { page: Math.max(1, page - 10) }, { signal });
    if (Array.isArray(weekData?.results)) combined = weekData.results;
  }

  const payload = { results: combined };
  filterResults(payload, adminMode);
  if (kind === 'all') payload.results = mixByRatio(payload.results);
  return {
    page,
    results: payload.results,
    movies: payload.results,
    total_pages: Math.max(maxPages, 500),
    total_results: totalResults
  };
}

export async function getPopular(query, { adminMode, signal }) {
  const kind = requestedKind(query);
  const mediaType = kind === 'series' ? 'tv' : kind === 'movie' ? 'movie' : (query.get('type') || '').trim().toLowerCase();
  if (mediaType === 'tv' || mediaType === 'series') {
    let data;
    try {
      data = await tmdbGet('/3/tv/popular', passthroughParams(query, ['type', 'limit']), { signal });
    } catch (error) {
      rethrowIfAborted(error, signal);
      throw contentError('Failed to fetch popular content', 502);
    }
    filterResults(data, adminMode);
    return data;
  }

  const page = positiveInt(query.get('page'), 1);
  const limit = Math.min(positiveInt(query.get('limit'), 20), 100);
  const targetCount = targetCountFor(query, page, limit);
  const today = todayUtc();
  const common = { language: 'en-US', include_adult: String(adminMode !== 0), sort_by: 'popularity.desc' };
  const targetPages = [3 * page - 2, 3 * page - 1, 3 * page];

  const responses = await Promise.all(
    targetPages.flatMap((p) => [
      kind === 'series' ? null : tmdbTryGet('/3/discover/movie', { ...common, 'primary_release_date.lte': today, page: p }, { signal })
        .then((data) => ({ page: p, type: 'movie', data })),
      kind === 'movie' ? null : tmdbTryGet('/3/discover/tv', { ...common, 'first_air_date.lte': today, page: p }, { signal })
        .then((data) => ({ page: p, type: 'tv', data }))
    ].filter(Boolean))
  );

  const moviePageData = new Map();
  const seriesPageData = new Map();
  let moviePages = 1;
  let seriesPages = 1;
  let movieTotal = 0;
  let seriesTotal = 0;
  let hasSuccess = false;
  for (const { page: p, type, data } of responses) {
    if (!data) continue;
    hasSuccess = true;
    if (type === 'movie') {
      moviePageData.set(p, data);
      moviePages = Math.max(moviePages, Math.trunc(num(data.total_pages)));
      movieTotal += Math.trunc(num(data.total_results));
    } else {
      seriesPageData.set(p, data);
      seriesPages = Math.max(seriesPages, Math.trunc(num(data.total_pages)));
      seriesTotal += Math.trunc(num(data.total_results));
    }
  }
  if (!hasSuccess) throw contentError('Failed to fetch popular content', 502);

  let items = [];
  for (const p of targetPages) {
    const pageItems = [];
    if (moviePageData.has(p)) pageItems.push(...discoverItems(moviePageData.get(p), 'Movie', adminMode));
    if (seriesPageData.has(p)) pageItems.push(...discoverItems(seriesPageData.get(p), 'Series', adminMode));
    const pageItemsUnique = withoutAnimeItems(pageItems);
    items = kind === 'all' || !kind
      ? mixByRatio(uniqueItems([...items, ...pageItemsUnique]))
      : uniquePopularItems([...items, ...pageItemsUnique]);
  }
  items = items.slice(0, targetCount);

  const safeTotalPages = Math.min(Math.max(Math.floor((Math.max(moviePages, seriesPages) + 2) / 3), 1), 500);
  const totalResults = Math.max(movieTotal + seriesTotal, safeTotalPages * limit);

  return {
    movies: items,
    results: items,
    page,
    total_pages: safeTotalPages,
    total_results: totalResults,
    pagination: { page, limit: items.length, total: totalResults, pages: safeTotalPages }
  };
}

function discoverUpcomingItems(data, adminMode) {
  const results = Array.isArray(data?.results) ? data.results : [];
  const items = [];
  for (const item of results) {
    if (!isObject(item) || !str(item.poster_path).trim()) continue;
    const adult = item.adult === true;
    if (adminMode === 0 && adult) continue;
    if (adminMode === 2 && !adult) continue;
    item.media_type = 'Movie';
    items.push(item);
  }
  return items;
}

/** Upcoming films by popularity. No hand-picked title list. */
export async function getUpcoming(query, { adminMode, signal }) {
  const page = positiveInt(query.get('page'), 1);
  const today = todayUtc();
  const targetCount = 20;
  let currentTmdbPage = positiveInt(query.get('tmdb_page'), (page - 1) * 3 + 1);

  const items = [];
  const seen = new Set();
  let totalPages = 1;
  let totalResults = 0;
  let hasMore = true;

  for (let attempts = 0; items.length < targetCount && attempts < 3; attempts++) {
    if (currentTmdbPage > totalPages && attempts > 0) {
      hasMore = false;
      break;
    }
    const data = await tmdbTryGet('/3/discover/movie', {
      language: 'en-US',
      page: currentTmdbPage,
      include_adult: String(adminMode === 2),
      sort_by: 'popularity.desc',
      'primary_release_date.gte': today
    }, { signal });
    currentTmdbPage += 1;
    if (!data) {
      hasMore = false;
      break;
    }
    const reported = Math.trunc(num(data.total_pages));
    if (reported > 0) totalPages = reported;
    totalResults = Math.max(totalResults, Math.trunc(num(data.total_results)));
    for (const item of discoverUpcomingItems(data, adminMode)) {
      const id = String(item.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push(item);
      if (items.length >= targetCount) break;
    }
    if (currentTmdbPage > totalPages) hasMore = false;
  }

  return {
    movies: items,
    results: items,
    page,
    total_pages: totalPages,
    total_results: totalResults,
    pagination: {
      page,
      limit: items.length,
      total: totalResults,
      pages: totalPages,
      next_tmdb_page: currentTmdbPage,
      has_more: hasMore && currentTmdbPage <= totalPages
    }
  };
}

export async function getGenres({ signal }) {
  const [movieData, tvData] = await Promise.all([
    tmdbTryGet('/3/genre/movie/list', {}, { signal }),
    tmdbTryGet('/3/genre/tv/list', {}, { signal })
  ]);
  const combined = [{ id: 'bollywood', name: 'Bollywood' }];
  const seen = new Set();
  for (const data of [movieData, tvData]) {
    for (const genre of Array.isArray(data?.genres) ? data.genres : []) {
      const id = num(genre?.id);
      if (HIDDEN_GENRE_IDS.has(id) || seen.has(id)) continue;
      seen.add(id);
      combined.push(genre);
    }
  }
  return { genres: combined };
}

export async function getHome({ adminMode, signal }) {
  if (adminMode === 2) {
    let trending = [];
    let popularMovies = [];
    let popularSeries = [];
    let currentPage = 1;
    let tmdbMaxPages = 500;
    let pagesFetched = 0;

    while (trending.length < 36 && currentPage <= tmdbMaxPages) {
      if (trending.length >= 18 && pagesFetched >= 20) break;
      const batch = Array.from({ length: 10 }, (_, i) => currentPage + i);
      currentPage += 10;
      pagesFetched += 10;
      const responses = await Promise.all(
        batch.flatMap((page) => ['movie', 'tv'].map((type) =>
          tmdbTryGet(`/3/discover/${type}`, { page, include_adult: 'true', sort_by: 'popularity.desc' }, { signal })
            .then((data) => ({ type, data }))
        ))
      );
      for (const { type, data } of responses) {
        if (!data) continue;
        const totalPages = Math.trunc(num(data.total_pages));
        if (totalPages > 0 && totalPages < tmdbMaxPages) tmdbMaxPages = totalPages;
        for (const item of discoverItems(data, type, adminMode)) {
          (type === 'movie' ? popularMovies : popularSeries).push(item);
          trending.push(item);
        }
      }
      trending = uniquePopularItems(trending);
      popularMovies = uniquePopularItems(popularMovies);
      popularSeries = uniquePopularItems(popularSeries);
    }

    trending = trending.slice(0, 36);
    return {
      trending: { results: trending },
      popular: { results: trending },
      popularMovies: { results: popularMovies.slice(0, 36) },
      popularSeries: { results: popularSeries.slice(0, 36) }
    };
  }

  const [trending1, trending2, popularMovies, popularSeries] = await Promise.all([
    tmdbTryGet('/3/trending/all/day', { page: 1 }, { signal }),
    tmdbTryGet('/3/trending/all/day', { page: 2 }, { signal }),
    tmdbTryGet('/3/movie/popular', {}, { signal }),
    tmdbTryGet('/3/tv/popular', {}, { signal })
  ]);

  const trending = trending1 || { results: [] };
  trending.results = [
    ...(Array.isArray(trending1?.results) ? trending1.results : []),
    ...(Array.isArray(trending2?.results) ? trending2.results : [])
  ];
  filterResults(trending, adminMode);
  filterResults(popularMovies, adminMode);
  filterResults(popularSeries, adminMode);

  return { trending, popularMovies, popularSeries };
}

// ---------------------------------------------------------------------------
// Detail pages
// ---------------------------------------------------------------------------

function emptiedRelatedResults(related) {
  return { ...related, results: [], total_pages: 0, total_results: 0 };
}

function filterDetailRelatedContent(detail, isMovie, { adminMode }) {
  if (!isItemVisible(detail, adminMode)) {
    if (isMovie && 'belongs_to_collection' in detail) detail.belongs_to_collection = null;
    for (const key of ['similar', 'recommendations']) {
      if (isObject(detail[key])) detail[key] = emptiedRelatedResults(detail[key]);
    }
    return;
  }
  for (const key of ['similar', 'recommendations']) {
    if (isObject(detail[key])) filterResults(detail[key], adminMode);
  }
}

export async function getMovieDetail(id, ctx) {
  let data;
  try {
    data = await tmdbGet(`/3/movie/${id}`, { append_to_response: 'videos,images,release_dates', include_image_language: 'en,null' }, { signal: ctx.signal });
  } catch (error) {
    rethrowIfAborted(error, ctx.signal);
    throw contentError('Movie not found', 404);
  }
  const certification = movieCertification(data);
  if (certification) data.age_rating = certification;
  delete data.release_dates;
  await filterDetailRelatedContent(data, true, ctx);
  return data;
}

/** Age certificate from TMDB release dates, e.g. "R" or "UA". Empty when TMDB has none. */
function movieCertification(detail) {
  const groups = Array.isArray(detail?.release_dates?.results) ? detail.release_dates.results : [];
  const forCountry = (country) => {
    const group = groups.find((entry) => entry?.iso_3166_1 === country);
    const dates = Array.isArray(group?.release_dates) ? group.release_dates : [];
    const rated = dates.find((entry) => str(entry?.certification).trim());
    return rated ? str(rated.certification).trim() : '';
  };
  return forCountry('US') || forCountry('IN') || forCountry('GB');
}

export async function getSeriesDetail(id, ctx) {
  let data;
  try {
    data = await tmdbGet(`/3/tv/${id}`, { append_to_response: 'videos,external_ids,images', include_image_language: 'en,null' }, { signal: ctx.signal });
  } catch (error) {
    rethrowIfAborted(error, ctx.signal);
    throw contentError('Series not found', 404);
  }
  await filterDetailRelatedContent(data, false, ctx);
  return data;
}

/** Plain TMDB pass-through (credits, images, videos) with the request's query params. */
export async function getTmdbPassthrough(endpoint, query, extraParams, { signal }) {
  try {
    return await tmdbGet(endpoint, { ...passthroughParams(query), ...extraParams }, { signal });
  } catch (error) {
    rethrowIfAborted(error, signal);
    throw contentError('Content not found', 404);
  }
}

export function getVideos(endpoint, query, ctx) {
  return getTmdbPassthrough(endpoint, query, { language: 'en-US', include_video_language: 'en,null' }, ctx);
}

export function getImages(endpoint, query, ctx) {
  return getTmdbPassthrough(endpoint, query, { include_image_language: 'en,null' }, ctx);
}

function joinedTrimmed(list, field) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => str(entry?.[field]).trim())
    .filter(Boolean);
}

function episodeTotal(list) {
  return (Array.isArray(list) ? list : []).reduce((sum, entry) => sum + Math.trunc(num(entry?.episode_count)), 0);
}

/** Ranks the aggregated series cast and crew by billing order, episode count and popularity. */
function scoreSeriesCredits(data) {
  if (Array.isArray(data.cast) && data.cast.length) {
    const ranked = data.cast.filter(isObject).map((member) => {
      const characters = joinedTrimmed(member.roles, 'character');
      if (characters.length) member.character = characters.join(' / ');
      let episodes = Math.trunc(num(member.total_episode_count));
      if (episodes <= 0) episodes = episodeTotal(member.roles);
      if (episodes <= 0) episodes = 1;
      member.total_episode_count = episodes;
      let order = 999;
      if ('order' in member) {
        order = Math.trunc(num(member.order));
        if (order < 0) order = 999;
      }
      const popularity = num(member.popularity);
      const score = 1000 / (order + 1) + episodes * 15 + popularity * 2;
      return { member, score, episodes, order, popularity };
    });
    ranked.sort((a, b) => {
      if (Math.abs(a.score - b.score) > 0.01) return b.score - a.score;
      if (a.episodes !== b.episodes) return b.episodes - a.episodes;
      if (a.popularity !== b.popularity) return b.popularity - a.popularity;
      return a.order - b.order;
    });
    data.cast = ranked.map(({ member, score }, index) => {
      member.ranking = index + 1;
      member.score = Math.round(score * 10) / 10;
      return member;
    });
  }

  if (Array.isArray(data.crew) && data.crew.length) {
    const ranked = data.crew.filter(isObject).map((member) => {
      const jobs = joinedTrimmed(member.jobs, 'job');
      if (jobs.length) member.job = jobs.join(', ');
      let episodes = Math.trunc(num(member.total_episode_count));
      if (episodes <= 0) episodes = episodeTotal(member.jobs);
      if (episodes <= 0) episodes = 1;
      member.total_episode_count = episodes;
      const popularity = num(member.popularity);
      return { member, score: episodes * 15 + popularity * 2, episodes, popularity };
    });
    ranked.sort((a, b) => {
      if (Math.abs(a.score - b.score) > 0.01) return b.score - a.score;
      if (a.episodes !== b.episodes) return b.episodes - a.episodes;
      return b.popularity - a.popularity;
    });
    data.crew = ranked.map(({ member, score }, index) => {
      member.ranking = index + 1;
      member.score = Math.round(score * 10) / 10;
      return member;
    });
  }
}

export async function getSeriesCredits(id, query, ctx) {
  const data = await tmdbTryGet(`/3/tv/${id}/aggregate_credits`, passthroughParams(query), { signal: ctx.signal });
  if (!data || (data.cast == null && data.crew == null)) {
    return getTmdbPassthrough(`/3/tv/${id}/credits`, query, {}, ctx);
  }
  scoreSeriesCredits(data);
  return data;
}

/** TMDB season only; Kartoons episodes are merged in by useSeasonDetails. */
export async function getSeriesSeason(id, seasonNumber, { signal }) {
  const data = await tmdbTryGet(`/3/tv/${id}/season/${seasonNumber}`, {}, { signal });
  if (data) return data;
  return { season_number: seasonNumber, name: `Season ${seasonNumber}`, episodes: [], tmdb_missing: true };
}

export async function getSimilar(id, mediaType, query, { adminMode, signal }) {
  const page = positiveInt(query.get('page'), 1);
  const empty = { page, results: [], total_pages: 0, total_results: 0, has_more: false, hasMore: false };
  const base = mediaType === 'tv' ? `/3/tv/${id}` : `/3/movie/${id}`;
  const targetPages = [3 * page - 2, 3 * page - 1, 3 * page];

  const [parent, ...pages] = await Promise.all([
    tmdbTryGet(base, { language: 'en-US' }, { signal }),
    ...targetPages.map((p) => tmdbTryGet(`${base}/similar`, { page: p, language: 'en-US' }, { signal }))
  ]);

  if (parent && !isItemVisible(parent, adminMode)) {
    return empty;
  }

  let tmdbTotalPages = 0;
  let tmdbTotalResults = 0;
  const filtered = [];
  const seen = new Set();
  let fetched = 0;
  for (const data of pages) {
    if (!data) continue;
    fetched++;
    tmdbTotalPages = Math.max(tmdbTotalPages, Math.trunc(num(data.total_pages)));
    tmdbTotalResults = Math.max(tmdbTotalResults, Math.trunc(num(data.total_results)));
    for (const item of Array.isArray(data.results) ? data.results : []) {
      if (!isObject(item) || num(item.id) === 0 || !isItemVisible(item, adminMode)) continue;
      const itemId = String(item.id);
      if (itemId === String(id) || seen.has(itemId)) continue;
      seen.add(itemId);
      filtered.push(item);
    }
  }
  if (!fetched) return empty;

  let totalPages = Math.max(1, Math.floor((tmdbTotalPages + 2) / 3));
  const lastFetchedTmdbPage = targetPages[targetPages.length - 1];
  let hasMore = tmdbTotalPages > lastFetchedTmdbPage;
  if (!hasMore) totalPages = page;

  return { page, results: filtered, total_pages: totalPages, total_results: tmdbTotalResults, has_more: hasMore, hasMore };
}

export async function getTmdbCollection(id, query, { adminMode, signal }) {
  let data;
  try {
    data = await tmdbGet(`/3/collection/${id}`, passthroughParams(query), { signal });
  } catch (error) {
    rethrowIfAborted(error, signal);
    return { id, name: '', parts: [] };
  }
  if (Array.isArray(data.parts)) {
    data.parts = data.parts.filter((part) => isObject(part) && isItemVisible(part, adminMode));
  }
  if (!data.backdrop_path && Array.isArray(data.parts)) {
    const withArt = data.parts.find((part) => part.backdrop_path) || data.parts.find((part) => part.poster_path);
    if (withArt) data.backdrop_path = withArt.backdrop_path || withArt.poster_path;
  }
  return data;
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

function filterPersonCredits(payload, adminMode) {
  if (!isObject(payload)) return;
  for (const key of ['cast', 'crew']) {
    if (!Array.isArray(payload[key])) continue;
    payload[key] = payload[key].filter((item) => {
      if (!isObject(item)) return false;
      if (item.media_type !== 'movie' && item.media_type !== 'tv') return false;
      if (!isItemVisible(item, adminMode)) return false;
      if (num(item.vote_count) <= 0 && !str(item.imdb_id).trim()) return false;
      return Boolean((str(item.release_date) || str(item.first_air_date)).trim());
    });
  }
}

export async function getPersonDetail(id, { adminMode, signal }) {
  let data;
  try {
    data = await tmdbGet(`/3/person/${id}`, { append_to_response: 'combined_credits,images' }, { signal });
  } catch (error) {
    rethrowIfAborted(error, signal);
    throw contentError('Person not found', 404);
  }
  filterPersonCredits(data.combined_credits, adminMode);
  return data;
}

export async function getPersonCredits(id, query, { adminMode, signal }) {
  let data;
  try {
    data = await tmdbGet(`/3/person/${id}/combined_credits`, passthroughParams(query), { signal });
  } catch (error) {
    rethrowIfAborted(error, signal);
    throw contentError('Person credits not found', 404);
  }
  filterPersonCredits(data, adminMode);
  return data;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function yearFromDate(dateStr) {
  if (dateStr.length < 4) return null;
  let year = 0;
  for (const ch of dateStr.slice(0, 4)) {
    if (ch >= '0' && ch <= '9') year = year * 10 + Number(ch);
  }
  return year > 1800 ? year : null;
}

function normalizeMediaItem(item, mediaType) {
  const isMovie = mediaType === 'movie';
  const releaseDate = str(isMovie ? item.release_date : item.first_air_date);
  const voteAvg = item.vote_average ?? null;
  return {
    id: item.id,
    type: mediaType,
    media_type: isMovie ? 'Movie' : 'Series',
    title: str(item.title) || str(item.name),
    originalTitle: str(item.original_title) || str(item.original_name),
    poster_path: item.poster_path ?? null,
    backdrop_path: item.backdrop_path ?? null,
    release_date: releaseDate,
    release_year: yearFromDate(releaseDate),
    originalLanguage: item.original_language ?? null,
    originCountry: item.origin_country ?? null,
    genre_ids: item.genre_ids ?? null,
    voteCount: item.vote_count ?? null,
    voteAverage: voteAvg,
    vote_average: voteAvg,
    popularity: item.popularity ?? null
  };
}

function computeSearchScore(item, query, yearQuery) {
  let score = 0;
  const q = query.toLowerCase();
  const title = item.title.toLowerCase();
  const original = item.originalTitle.toLowerCase();

  if (q) {
    if (title === q || original === q) {
      score += 200;
    } else if (title.includes(q) || original.includes(q)) {
      score += 100;
    } else if ([...title.split(/\s+/), ...original.split(/\s+/)].some((word) => word && word.includes(q))) {
      score += 40;
    }
  }

  if (!item.title) score -= 50;
  if (!str(item.poster_path)) score -= 30;
  if (yearQuery > 0 && yearFromDate(item.release_date) === yearQuery) score += 70;
  if (searchItemIsIndian(item)) score += 45;
  score += Math.min(num(item.voteCount) / 200, 20);
  score += num(item.voteAverage);
  return score;
}

function searchItemIsIndian(item) {
  return INDIAN_LANGUAGES.has(str(item.originalLanguage)) ||
    (Array.isArray(item.originCountry) && item.originCountry.includes('IN'));
}

function shapeSearchPeople(people, adminMode) {
  const results = people.map((person) => {
    const knownFor = (Array.isArray(person.known_for) ? person.known_for : [])
      .filter((item) => isObject(item) && isItemVisible(item, adminMode));
    const isIndian = knownFor.some((item) => searchItemIsIndian(item));
    const name = str(person.name);
    const poster = str(person.profile_path) || null;
    return {
      id: person.id,
      media_type: 'Person',
      title: name,
      name,
      gender: person.gender,
      adult: person.adult === true,
      poster_path: poster,
      profile_path: poster,
      known_for_department: str(person.known_for_department) || 'Cast & Crew',
      known_for: knownFor,
      _isIndian: isIndian,
      _popularity: num(person.popularity)
    };
  });
  results.sort((a, b) => {
    if (a._isIndian !== b._isIndian) return a._isIndian ? -1 : 1;
    const aPhoto = a.profile_path != null;
    const bPhoto = b.profile_path != null;
    if (aPhoto !== bPhoto) return aPhoto ? -1 : 1;
    return b._popularity - a._popularity;
  });
  return results.map(({ _isIndian, _popularity, ...person }) => person);
}

export async function searchContent(query, { adminMode, signal }) {
  const q = (query.get('q') || query.get('query') || '').trim();
  let searchType = (query.get('type') || '').trim().toLowerCase();
  const limit = Math.min(positiveInt(query.get('limit'), 20), 100);
  const page = positiveInt(query.get('page'), 1);
  const isNumericId = /^\d{1,10}$/.test(q);
  if (!isNumericId && [...q].length < 2) return { query: q, results: [], page, hasMore: false };
  if (searchType === 'person') searchType = 'cast';

  const yearMatch = !isNumericId ? q.match(/\b(19\d{2}|20\d{2})\b/) : null;
  const yearQuery = yearMatch ? Number(yearMatch[0]) : 0;
  const alteredQuery = yearMatch ? q.replace(yearMatch[0], '').trim() : q;
  const baseQuery = (yearQuery > 0 && [...alteredQuery].length >= 2) ? alteredQuery : q;

  const startPage = (page - 1) * 2 + 1;
  const tmdbPages = [startPage, startPage + 1];
  const requests = [];
  const wantsContent = searchType === '' || searchType === 'content' || searchType === 'all';
  if (wantsContent && !isNumericId) {
    for (const p of tmdbPages) {
      requests.push({ mediaType: 'movie', query: q, page: p }, { mediaType: 'tv', query: q, page: p });
    }
    if (page === 1) {
      // Extra client-side Indian-region batches so Indian movies/series rank reliably on top
      for (const p of [1, 2, 3]) {
        requests.push(
          { mediaType: 'movie', query: baseQuery, page: p, region: 'IN' },
          { mediaType: 'tv', query: baseQuery, page: p, region: 'IN' }
        );
      }
      if (yearQuery > 0 && [...alteredQuery].length >= 2) {
        requests.push(
          { mediaType: 'movie', query: alteredQuery, page: 1, year: yearQuery },
          { mediaType: 'tv', query: alteredQuery, page: 1, year: yearQuery }
        );
      }
    }
  }
  if (searchType === 'cast' || searchType === 'all') {
    for (const p of tmdbPages) requests.push({ mediaType: 'person', query: q, page: p });
  }

  // If the user typed a pure number, also look up TMDB Movie & TV directly by ID (non-adult only unless admin)
  const directIdPromise = (wantsContent && isNumericId && page === 1)
    ? Promise.all([
        tmdbTryGet(`/3/movie/${q}`, { language: 'en-US' }, { signal }).then((d) => (d?.id ? { ...d, media_type: 'movie' } : null)),
        tmdbTryGet(`/3/tv/${q}`, { language: 'en-US' }, { signal }).then((d) => (d?.id ? { ...d, media_type: 'tv' } : null))
      ])
    : Promise.resolve([]);

  const [responses, directIdItems] = await Promise.all([
    Promise.all(requests.map((request) =>
      tmdbTryGet(`/3/search/${request.mediaType}`, {
        query: request.query,
        include_adult: String(adminMode !== 0 || request.mediaType === 'person'),
        language: 'en-US',
        page: request.page,
        year: request.year,
        region: request.region
      }, { signal }).then((data) => ({ mediaType: request.mediaType, data: data || {} }))
    )),
    directIdPromise
  ]);

  let maxPages = 1;
  const media = [];
  const people = [];
  for (const d of directIdItems) {
    if (d && (adminMode !== 0 || d.adult !== true)) {
      media.push({ ...d, _directIdMatch: true });
    }
  }
  for (const { mediaType, data } of responses) {
    maxPages = Math.max(maxPages, Math.trunc(num(data.total_pages)));
    for (const item of Array.isArray(data.results) ? data.results : []) {
      if (!isObject(item) || item.id == null) continue;
      if (mediaType === 'person') {
        people.push(item);
      } else {
        item.media_type = mediaType;
        media.push(item);
      }
    }
  }

  let finalResults = [];
  const personResults = shapeSearchPeople(people, adminMode);
  if (searchType === 'cast') {
    finalResults = personResults.slice(0, limit);
  } else if (wantsContent) {
    const scoreQuery = yearQuery > 0 && [...alteredQuery].length >= 2 ? alteredQuery : q;
    const lowerScoreQuery = scoreQuery.toLowerCase();
    const seen = new Set();
    const scored = [];
    for (const raw of media) {
      if (!isItemVisible(raw, adminMode)) continue;
      const dedupeKey = `${raw.media_type}:${raw.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const item = normalizeMediaItem(raw, raw.media_type);
      const rawScore = raw._directIdMatch
        ? 1000 + num(item.voteAverage) + num(item.popularity) / 100
        : computeSearchScore(item, scoreQuery, yearQuery);
      if (!raw._directIdMatch &&
        !item.title.toLowerCase().startsWith(lowerScoreQuery) &&
        !item.originalTitle.toLowerCase().startsWith(lowerScoreQuery) &&
        rawScore <= 25) continue;
      item.batch = page;
      item.score = rawScore - (page - 1) * 1000;
      item.isIndian = searchItemIsIndian(item);
      scored.push(item);
    }
    scored.sort((a, b) => b.score - a.score);
    const primaryLimit = searchType === 'all' ? Math.max(0, limit - Math.min(4, personResults.length)) : limit;
    finalResults = scored.slice(0, primaryLimit);
    if (searchType === 'all') {
      for (let i = 0; i < Math.min(4, personResults.length) && finalResults.length < limit; i++) {
        finalResults.push(personResults[i]);
      }
    }
  }

  return { query: q, results: finalResults, page, hasMore: !isNumericId && tmdbPages[1] < maxPages };
}
