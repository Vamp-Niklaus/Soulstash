import { klFetchJson } from '../klClient.js';
import { tmdbTryGet } from '../tmdb.js';
import { resolveFilmExact } from './service.js';

const CACHE_KEY = 'ss_lb_tmdb_v1';
const memory = new Map();
let writeQueue = [];
let writeTimer = 0;

function normalizeTitle(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|a|an)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function readCache(slug) {
  if (memory.has(slug)) return memory.get(slug);
  try {
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    if (stored[slug]) {
      memory.set(slug, stored[slug]);
      return stored[slug];
    }
  } catch {
    return null;
  }
  return null;
}

function writeCache(slug, match) {
  memory.set(slug, match);
  try {
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    const keys = Object.keys(stored);
    if (keys.length > 5000) delete stored[keys[0]];
    stored[slug] = match;
    localStorage.setItem(CACHE_KEY, JSON.stringify(stored));
  } catch {
    // Cache is optional.
  }
}

function queueWrite(item) {
  writeQueue.push(item);
  if (writeTimer) return;
  writeTimer = window.setTimeout(async () => {
    const items = writeQueue.splice(0, 100);
    writeTimer = 0;
    try {
      await klFetchJson('/api/letterboxd/films/map-batch', { method: 'POST', body: { items }, timeoutMs: 8000 });
    } catch {
      // The next match can try again.
    }
    if (writeQueue.length) queueWrite(writeQueue.shift());
  }, 2000);
}

function scoreTitle(left, right) {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) return 0.7;
  const a = new Set(left.split(' '));
  const b = new Set(right.split(' '));
  const overlap = [...a].filter((word) => b.has(word)).length;
  return overlap / Math.max(a.size, b.size, 1);
}

export async function searchTmdb(title, releaseYear) {
  const attempts = [
    ['/3/search/movie', { query: title, year: releaseYear || undefined, include_adult: false, language: 'en-US', page: 1 }, 'movie'],
    ['/3/search/movie', { query: title, include_adult: false, language: 'en-US', page: 1 }, 'movie'],
    ['/3/search/tv', { query: title, first_air_date_year: releaseYear || undefined, include_adult: false, language: 'en-US', page: 1 }, 'tv']
  ];
  const wanted = normalizeTitle(title);
  for (const [endpoint, params, kind] of attempts) {
    const payload = await tmdbTryGet(endpoint, params).catch(() => null);
    const results = payload?.results || [];
    if (!results.length) continue;
    let best = null;
    for (const candidate of results) {
      const names = [candidate.title, candidate.original_title, candidate.name, candidate.original_name].map(normalizeTitle);
      const titleScore = Math.max(...names.map((name) => scoreTitle(wanted, name)));
      const year = Number(String(candidate.release_date || candidate.first_air_date || '').slice(0, 4)) || null;
      const yearScore = !releaseYear || !year ? 0.6 : (year === releaseYear ? 1 : Math.abs(year - releaseYear) === 1 ? 0.6 : 0);
      const score = titleScore + yearScore * 0.2;
      if (!best || score > best.score) best = { candidate, titleScore, yearScore, score, kind };
    }
    if (!best) continue;
    const confidence = best.titleScore === 1 && best.yearScore >= 0.6 ? 'high' : best.titleScore >= 0.7 && best.yearScore >= 0.6 ? 'medium' : 'low';
    const c = best.candidate;
    const genreIds = Array.isArray(c.genre_ids) ? c.genre_ids : [];
    const originalLanguage = c.original_language || '';
    const originCountry = Array.isArray(c.origin_country) ? c.origin_country : [];
    return {
      tmdbId: c.id,
      mediaType: best.kind === 'tv' ? 'Series' : 'Movie',
      posterPath: c.poster_path || '',
      backdropPath: c.backdrop_path || '',
      title: c.title || c.name || title,
      releaseDate: c.release_date || c.first_air_date || (releaseYear ? `${releaseYear}-01-01` : ''),
      voteAverage: Number(c.vote_average) || 0,
      genreIds,
      originalLanguage,
      originCountry,
      isAnime: genreIds.includes(16) && (originalLanguage === 'ja' || originalLanguage === 'zh' || originalLanguage === 'ko' || originCountry.some((code) => code === 'JP' || code === 'CN' || code === 'KR')),
      confidence
    };
  }
  return { tmdbId: null, mediaType: 'Movie', posterPath: '', backdropPath: '', releaseDate: releaseYear ? `${releaseYear}-01-01` : '', voteAverage: 0, genreIds: [], originalLanguage: '', originCountry: [], isAnime: false, confidence: 'none' };
}

async function withPoster(match) {
  if (!match?.tmdbId || match.posterPath) return match;
  const kind = match.mediaType === 'Series' ? 'tv' : 'movie';
  const data = await tmdbTryGet(`/3/${kind}/${match.tmdbId}`, { language: 'en-US' }).catch(() => null);
  return data?.poster_path ? { ...match, posterPath: data.poster_path } : match;
}

function publishMatch(slug, match, onMatch) {
  if (match?.posterPath) {
    onMatch(slug, match);
    return;
  }
  onMatch(slug, match);
  if (!match?.tmdbId) return;
  withPoster(match).then((filled) => {
    if (!filled?.posterPath || filled.posterPath === match.posterPath) return;
    writeCache(slug, filled);
    onMatch(slug, filled);
  });
}

export async function matchLetterboxdFilms(films, onMatch, signal) {
  const pending = [];
  const snapshot = new Map();
  for (const film of films) {
    const cached = readCache(film.slug);
    if (cached?.tmdbId && cached.posterPath) {
      onMatch(film.slug, cached);
      continue;
    }
    if (cached?.tmdbId) publishMatch(film.slug, cached, onMatch);
    pending.push(film);
  }
  if (pending.length) {
    const lookup = await klFetchJson('/api/letterboxd/films/lookup', {
      method: 'POST',
      body: { slugs: pending.map((film) => film.slug).slice(0, 200) },
      signal,
      timeoutMs: 8000
    }).catch(() => ({ films: {} }));
    for (const film of pending) {
      const known = lookup?.films?.[film.slug];
      if (!known?.tmdbId) continue;
      const match = {
        tmdbId: known.tmdbId,
        mediaType: known.tmdbType === 'tv' ? 'Series' : 'Movie',
        posterPath: known.posterPath || '',
        confidence: known.source === 'client-search' ? 'high' : 'exact'
      };
      writeCache(film.slug, match);
      snapshot.set(film.slug, match);
      publishMatch(film.slug, match, onMatch);
    }
  }
  const unmatched = pending.filter((film) => !snapshot.has(film.slug) && !(readCache(film.slug)?.posterPath));
  const ordered = [...unmatched.filter((film) => film.position <= 30), ...unmatched.filter((film) => film.position > 30)];
  let cursor = 0;
  async function worker() {
    while (cursor < ordered.length) {
      if (signal?.aborted) return;
      const film = ordered[cursor++];
      const match = await searchTmdb(film.title, film.releaseYear);
      writeCache(film.slug, match);
      publishMatch(film.slug, match, onMatch);
      if (match.confidence === 'high' || match.confidence === 'medium') {
        queueWrite({
          slug: film.slug,
          tmdbId: match.tmdbId,
          tmdbType: match.mediaType === 'Series' ? 'tv' : 'movie',
          title: film.title,
          releaseYear: film.releaseYear || null,
          source: 'client-search'
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, ordered.length) }, () => worker()));
}

export async function resolveExactAndSave(slug) {
  const exact = await resolveFilmExact(slug);
  if (!exact?.tmdbId) return null;
  const match = {
    tmdbId: exact.tmdbId,
    mediaType: exact.tmdbType === 'tv' ? 'Series' : 'Movie',
    posterPath: '',
    confidence: 'exact'
  };
  writeCache(slug, match);
  queueWrite({
    slug,
    tmdbId: exact.tmdbId,
    tmdbType: exact.tmdbType || 'movie',
    title: exact.title,
    releaseYear: exact.releaseYear || null,
    source: 'film-page'
  });
  return match;
}
