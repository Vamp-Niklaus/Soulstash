/**
 * kartoonsMerge.js
 *
 * Merges Kartoons shows into TMDB series pages (same rules the backend used):
 *
 * Series match: normalized titles must be equal, ignoring repeated letters (Hadi = Haddi).
 * Text in parentheses counts as an alternate title ("Pakdam Pakdai (Rat-A-Tat)" matches
 * "Pakdam Pakdai" and "Rat-A-Tat"). Years are compared only when both sides have one, and
 * may differ by 1.
 *
 * Series detail: the title comes from Kartoons when matched. Seasons are the union of TMDB
 * and Kartoons seasons; a season that exists only on Kartoons is added.
 *
 * Season episodes: the source with more episodes that season is the priority, ties go to
 * TMDB. Same number and same title become one entry (fields from the priority source,
 * empty ones filled from the other). Same number, different title stay separate entries.
 *
 * Looking up a title uses kl-fastapi's scraped catalog search only. That call never
 * reaches the live Kartoons API. Year, title, and the TMDB poster file decide the match.
 */

import { klFetchJson } from './klClient.js';
import { getKartoonsSearchQueries } from './kartoons.js';

function kString(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : String(value);
}

function kNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    return value.trim() && Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function kYear(value) {
  const match = /^\d{4}/.exec(kString(value));
  return match ? Number(match[0]) : 0;
}

function isEmpty(value) {
  return value == null || kString(value) === '';
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = kString(value);
    if (text) return text;
  }
  return '';
}

function objects(list) {
  return Array.isArray(list) ? list.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)) : [];
}

function itemsOf(payload, ...keys) {
  if (Array.isArray(payload)) return objects(payload);
  if (!payload || typeof payload !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(payload[key])) return objects(payload[key]);
  }
  return [];
}

/** Lowercases, folds punctuation and "&", and drops articles. */
function normalizeTitle(value) {
  return kString(value)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** Strips episode and season suffixes from a series title. */
function cleanTitle(value) {
  return kString(value)
    .replace(/\s*S\d+E\d+.*$/i, '')
    .replace(/\s*Season\s*\d+.*$/i, '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** Collapses repeated letters so "haddi" and "hadi" compare equal. */
function looseTitle(value) {
  let out = '';
  let previous = '';
  for (const ch of value) {
    if (ch === previous && ch >= 'a' && ch <= 'z') continue;
    out += ch;
    previous = ch;
  }
  return out;
}

function titleVariants(title) {
  const variants = [normalizeTitle(title)];
  const match = /\(([^)]*)\)/.exec(title);
  if (match) {
    variants.push(normalizeTitle(match[1]));
    variants.push(normalizeTitle(title.replace(/\(([^)]*)\)/g, '')));
  }
  return variants;
}

function tmdbImagePath(value) {
  const marker = 'image.tmdb.org/t/p/';
  const index = value.indexOf(marker);
  if (index < 0) return value;
  const rest = value.slice(index + marker.length);
  const slash = rest.indexOf('/');
  return slash >= 0 ? rest.slice(slash) : value;
}

function posterFile(value) {
  const clean = kString(value).split(/[?#]/, 1)[0];
  const file = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase();
  return file.includes('.') ? file : '';
}

function sameLooseTitle(left, right) {
  const a = normalizeTitle(left);
  const b = normalizeTitle(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 6 && b.length >= 6 && looseTitle(a) === looseTitle(b);
}

function catalogCardMatches(card, names, year, poster) {
  const cardYear = kYear(firstNonEmpty(card.startYear, card.releaseYear));
  if (year && cardYear && Math.abs(year - cardYear) > 1) return false;
  const cardTitles = titleVariants(kString(card.title));
  const titleHit = names.some((name) => cardTitles.some((title) => sameLooseTitle(name, title)));
  const cardPoster = posterFile(card.image) || posterFile(card.coverImage);
  const posterHit = Boolean(poster && cardPoster && poster === cardPoster);
  if (poster && cardPoster && poster !== cardPoster) return titleHit;
  return titleHit || posterHit;
}

async function searchScraped(query, type, year = 0) {
  const value = kString(query).trim();
  if (value.length < 2) return [];
  const yearParam = year ? `&year=${encodeURIComponent(String(year))}` : '';
  try {
    const json = await klFetchJson(
      `/api/kartoons/search?q=${encodeURIComponent(value)}&type=${type}&limit=20${yearParam}`,
      { timeoutMs: 8000 }
    );
    return Array.isArray(json?.data) ? json.data : [];
  } catch {
    return [];
  }
}

async function klData(path) {
  try {
    const json = await klFetchJson(`/api/kartoons/${path}`, { timeoutMs: 8000 });
    return json?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * Searches the scraped Kartoons catalog for a TMDB movie or series.
 * kind is "movie" or "series". Returns the matching catalog card, or null.
 */
export async function findScrapedKartoon(detail, kind) {
  const movie = kind === 'movie';
  const names = (movie
    ? [detail?.title, detail?.original_title]
    : [detail?.name, detail?.title, detail?.original_name]
  ).map((name) => kString(name).trim()).filter(Boolean);
  if (!names.length) return null;
  const year = movie ? kYear(detail?.release_date) : kYear(detail?.first_air_date);
  const poster = posterFile(detail?.poster_path);
  const type = movie ? 'movie' : 'show';
  const queries = [...new Set(names.flatMap((name) => getKartoonsSearchQueries(cleanTitle(name))))];
  const seen = new Set();
  for (const query of queries) {
    const cards = await searchScraped(query, type, year);
    for (const card of cards) {
      const slug = kString(card.slug);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      if (catalogCardMatches(card, names, year, poster)) return card;
    }
  }
  return null;
}

/** Searches the scraped catalog by each title and returns the first show that matches, or null. */
export async function findKartoonsShow(names, year, posterPath = '') {
  return findScrapedKartoon({
    name: names?.[0],
    original_name: names?.[1],
    title: names?.[2],
    first_air_date: year ? String(year) : '',
    poster_path: posterPath
  }, 'series');
}

async function showSeasons(slug) {
  const doc = await klData(`shows/${encodeURIComponent(slug)}`);
  return itemsOf(doc?.seasons);
}

async function seasonEpisodes(slug, seasonNumber) {
  const rows = await klData(`shows/${encodeURIComponent(slug)}/season/season-${seasonNumber}/all-episodes`);
  return itemsOf(rows, 'data', 'episodes');
}

/** Looks up the scraped Kartoons show and its seasons for a TMDB series detail. */
export async function getKartoonsSeriesExtras(detail) {
  const show = detail?.kartoons_slug
    ? { slug: detail.kartoons_slug, _id: detail.kartoons_id || '', title: '' }
    : await findScrapedKartoon(detail, 'series');
  if (!show) return null;
  const seasons = await showSeasons(kString(show.slug));
  return { show, seasons };
}

/** Returns a copy of the TMDB series detail with the Kartoons title and seasons applied. */
export function mergeKartoonsIntoSeries(detail, extras) {
  if (!detail || !extras?.show) return detail;
  const { show } = extras;
  const slug = kString(show.slug);
  const merged = { ...detail, kartoons_slug: slug, kartoons_id: kString(show._id) };
  const title = kString(show.title).trim();
  if (title) merged.name = title;

  if (!extras.seasons?.length) return merged;

  const seasons = objects(detail.seasons).map((season) => ({ ...season }));
  const indexByNumber = new Map(seasons.map((season, index) => [Math.trunc(kNumber(season.season_number)), index]));

  for (const kSeason of extras.seasons) {
    const number = Math.trunc(kNumber(kSeason.seasonNumber));
    if (number < 0) continue;
    const episodeCount = Math.trunc(kNumber(kSeason.episodeCount));
    if (indexByNumber.has(number)) {
      const existing = seasons[indexByNumber.get(number)];
      if (episodeCount > Math.trunc(kNumber(existing.episode_count))) existing.episode_count = episodeCount;
      continue;
    }
    seasons.push({
      id: `kartoons-${slug}-s${number}`,
      season_number: number,
      name: `Season ${number}`,
      overview: '',
      air_date: null,
      poster_path: tmdbImagePath(firstNonEmpty(kSeason.image, show.image)),
      episode_count: episodeCount,
      source: 'kartoon'
    });
    indexByNumber.set(number, seasons.length - 1);
  }

  seasons.sort((a, b) => kNumber(a.season_number) - kNumber(b.season_number));
  merged.seasons = seasons;
  merged.number_of_seasons = seasons.length;
  return merged;
}

/** Kartoons episodes for one season of a series, or null when the series is not on Kartoons. */
export async function getKartoonsSeason({ names, year, seasonNumber, posterPath, slug }) {
  const show = kString(slug) ? { slug } : await findKartoonsShow(names, year, posterPath);
  if (!show) return null;
  const resolved = kString(show.slug);
  const episodes = await seasonEpisodes(resolved, seasonNumber);
  return episodes.length ? { slug: resolved, episodes } : null;
}

function buildTmdbEpisode(episode, seasonNumber, number) {
  return {
    ...episode,
    tmdb_episode_id: episode.id,
    id: `S${seasonNumber}E${number}-tmdb`,
    episode_number: number,
    season_number: seasonNumber,
    source: 'tmdb',
    has_kartoons: false
  };
}

function buildKartoonEpisode(episode, slug, seasonNumber, number) {
  const title = kString(episode.title);
  return {
    id: `S${seasonNumber}E${number}-kartoon`,
    episode_number: number,
    season_number: seasonNumber,
    name: title || `Episode ${number}`,
    overview: kString(episode.description),
    still_path: firstNonEmpty(episode.thumbnail, episode.image),
    air_date: kString(episode.airDate),
    runtime: null,
    vote_average: kNumber(episode.rating),
    source: 'kartoon',
    has_kartoons: true,
    kartoons_episode_id: kString(episode._id),
    kartoons_slug: slug,
    kartoons_title: title
  };
}

function buildMergedEpisode(tmdbEpisode, kartoonEpisode, tmdbPriority, slug, seasonNumber, number) {
  const entry = buildTmdbEpisode(tmdbEpisode, seasonNumber, number);
  const kEntry = buildKartoonEpisode(kartoonEpisode, slug, seasonNumber, number);
  for (const field of ['name', 'overview', 'still_path', 'air_date', 'runtime', 'vote_average']) {
    if (tmdbPriority) {
      if (isEmpty(entry[field])) entry[field] = kEntry[field];
    } else if (!isEmpty(kEntry[field])) {
      entry[field] = kEntry[field];
    }
  }
  const priority = tmdbPriority ? 'tmdb' : 'kartoon';
  return {
    ...entry,
    id: `S${seasonNumber}E${number}-${priority}`,
    source: 'merged',
    priority_source: priority,
    has_kartoons: true,
    kartoons_episode_id: kEntry.kartoons_episode_id,
    kartoons_slug: slug,
    kartoons_title: kEntry.kartoons_title
  };
}

function unionEpisodes(tmdbEpisodes, kartoonEpisodes, slug, seasonNumber) {
  const tmdbByNumber = new Map();
  for (const episode of tmdbEpisodes) {
    const number = Math.trunc(kNumber(episode.episode_number));
    if (number > 0 && !tmdbByNumber.has(number)) tmdbByNumber.set(number, episode);
  }
  const kartoonByNumber = new Map();
  const unnumbered = [];
  for (const episode of kartoonEpisodes) {
    const number = Math.trunc(kNumber(episode.episodeNumber));
    if (number <= 0) unnumbered.push(episode);
    else if (!kartoonByNumber.has(number)) kartoonByNumber.set(number, episode);
  }

  const tmdbPriority = tmdbEpisodes.length >= kartoonEpisodes.length;
  const numbers = [...new Set([...tmdbByNumber.keys(), ...kartoonByNumber.keys()])].sort((a, b) => a - b);
  const out = [];
  for (const number of numbers) {
    const tmdbEpisode = tmdbByNumber.get(number);
    const kartoonEpisode = kartoonByNumber.get(number);
    if (tmdbEpisode && kartoonEpisode) {
      const tmdbTitle = normalizeTitle(tmdbEpisode.name);
      if (tmdbTitle && tmdbTitle === normalizeTitle(kartoonEpisode.title)) {
        out.push(buildMergedEpisode(tmdbEpisode, kartoonEpisode, tmdbPriority, slug, seasonNumber, number));
      } else if (tmdbPriority) {
        out.push(buildTmdbEpisode(tmdbEpisode, seasonNumber, number), buildKartoonEpisode(kartoonEpisode, slug, seasonNumber, number));
      } else {
        out.push(buildKartoonEpisode(kartoonEpisode, slug, seasonNumber, number), buildTmdbEpisode(tmdbEpisode, seasonNumber, number));
      }
    } else if (tmdbEpisode) {
      out.push(buildTmdbEpisode(tmdbEpisode, seasonNumber, number));
    } else {
      out.push(buildKartoonEpisode(kartoonEpisode, slug, seasonNumber, number));
    }
  }

  unnumbered.forEach((episode, index) => {
    out.push({
      ...buildKartoonEpisode(episode, slug, seasonNumber, 0),
      id: `S${seasonNumber}-kartoon-x${index + 1}`,
      episode_number: null
    });
  });
  return out;
}

/** Returns the TMDB season with Kartoons episodes merged in. */
export function mergeKartoonsSeason(tmdbSeason, kartoonsSeason, seasonNumber) {
  if (!tmdbSeason || !kartoonsSeason?.episodes?.length) return tmdbSeason;
  const number = Math.trunc(kNumber(seasonNumber));
  return {
    ...tmdbSeason,
    episodes: unionEpisodes(objects(tmdbSeason.episodes), kartoonsSeason.episodes, kartoonsSeason.slug, number)
  };
}
