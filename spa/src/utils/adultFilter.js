/**
 * adultFilter.js
 *
 * Client-side adult content decision engine (same rules as the backend's adult_tree.go).
 * The admin-edited tree and keywords come from GET /api/content-filter and are cached in
 * localStorage; until they arrive the built-in defaults are used.
 *
 * adminMode: 0 = hide adult (everyone), 1 = show all, 2 = adult only (admins only).
 */

import { fetchWithFailover } from '../api/client.js';

const CONFIG_STORAGE_KEY = 'soulstash_content_filter_v2';
const CONFIG_REFRESH_MS = 30 * 60 * 1000;
// Backends without /api/content-filter return 404; don't re-ask on every filtered item.
const CONFIG_RETRY_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_KEYWORDS = [
  { id: '190370', name: 'erotic movie' },
  { id: '207767', name: 'erotica' },
  { id: '256466', name: 'erotic romance' },
  { id: '302868', name: 'softcore' },
  { id: '281741', name: 'sensual' },
  { id: '738', name: 'sexuality' },
  { id: '155477', name: 'softcore porn' },
  { id: '170827', name: 'adult movie' },
  { id: '14794', name: 'nudity' },
  { id: '3182', name: 'sex' },
  { id: '1326', name: 'infidelity' },
  { id: '286925', name: 'taboo' },
  { id: '11034', name: 'fetish' },
  { id: '2804', name: 'passion' },
  { id: '', name: 'Porn' }
];

// Fallback copy of tmdb.admin_setting_monolith "adult_criteria" (updated 2026-11-21).
export const DEFAULT_TREE = {
  id: 'node_root',
  type: 'decision',
  field: 'adult_flag',
  operator: 'is_true',
  yesNode: { id: 'res_adult_flag_true', type: 'result', isAdult: true },
  noNode: {
    id: 'node_keywords',
    type: 'decision',
    field: 'is_indian',
    operator: 'is_true',
    yesNode: {
      id: 'node_6xnynfy',
      type: 'decision',
      field: 'vote_count',
      operator: '<=',
      value: 0,
      yesNode: { id: 'node_xder63l', type: 'result', isAdult: true },
      noNode: { id: 'node_7xn5nkk', type: 'result' }
    },
    noNode: {
      id: 'node_age',
      type: 'decision',
      field: 'release_age_days',
      operator: '<=',
      value: 7000,
      yesNode: {
        id: 'node_votes',
        type: 'decision',
        field: 'vote_count',
        operator: '<=',
        value: 4,
        yesNode: { id: 'res_low_votes_old', type: 'result', isAdult: true },
        noNode: {
          id: 'node_66jcts9',
          type: 'decision',
          field: 'vote_count',
          operator: '<',
          value: 50,
          yesNode: {
            id: 'node_p0f2dnl',
            type: 'decision',
            field: 'adult_keywords',
            operator: 'is_true',
            yesNode: { id: 'node_eo1xlr2', type: 'result', isAdult: true },
            noNode: {
              id: 'node_0j53vzo',
              type: 'decision',
              field: 'has_imdb',
              operator: 'is_false',
              yesNode: { id: 'node_avqd5qz', type: 'result', isAdult: true },
              noNode: { id: 'node_tsgogpf', type: 'result' }
            }
          },
          noNode: { id: 'node_5bpv7mt', type: 'result' }
        }
      },
      noNode: {
        id: 'node_c6r26el',
        type: 'decision',
        field: 'vote_count',
        operator: '<',
        value: 20,
        yesNode: { id: 'node_qxg4a9h', type: 'result', isAdult: true },
        noNode: { id: 'node_75l9jf9', type: 'result' }
      }
    }
  }
};

const BASE_KEYWORD_TERMS = ['erotic', 'erotica', 'porn', 'porno', 'pornography', 'softcore', 'hentai', 'nsfw', 'xxx'];
const INDIAN_FILTER_LANGUAGES = new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa']);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordRegex(keywords) {
  const seen = new Set();
  const terms = [];
  for (const term of BASE_KEYWORD_TERMS) {
    if (!seen.has(term)) {
      seen.add(term);
      terms.push(escapeRegex(term));
    }
  }
  for (const keyword of keywords || []) {
    const trimmed = String(keyword?.name || '').trim().toLowerCase();
    if (trimmed.length >= 3 && !seen.has(trimmed)) {
      seen.add(trimmed);
      terms.push(escapeRegex(trimmed));
    }
  }
  return new RegExp(`\\b(${terms.join('|')})\\b`, 'i');
}

function readStoredConfig() {
  try {
    const stored = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || 'null');
    if (stored && typeof stored === 'object') return stored;
  } catch {}
  return null;
}

const storedConfig = readStoredConfig();

const engine = {
  tree: storedConfig?.tree || DEFAULT_TREE,
  keywordRegex: buildKeywordRegex(
    Array.isArray(storedConfig?.keywords) && storedConfig.keywords.length ? storedConfig.keywords : DEFAULT_KEYWORDS
  ),
  loadedAt: Number(storedConfig?.savedAt) || 0,
  attemptedAt: 0,
  loading: null
};

function applyConfig(config) {
  if (!config || typeof config !== 'object') return;
  if (config.tree && typeof config.tree === 'object') engine.tree = config.tree;
  if (Array.isArray(config.keywords) && config.keywords.length) {
    engine.keywordRegex = buildKeywordRegex(config.keywords);
  }
  engine.loadedAt = Date.now();
  try {
    localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({ tree: config.tree || null, keywords: config.keywords || null, savedAt: engine.loadedAt })
    );
  } catch {}
}

/** Refreshes the admin-configured tree and keywords from the backend (non-blocking). */
export function refreshAdultFilterConfig(force = false) {
  if (engine.loading) return engine.loading;
  const now = Date.now();
  if (!force && (now - engine.loadedAt < CONFIG_REFRESH_MS || now - engine.attemptedAt < CONFIG_RETRY_MS)) {
    return Promise.resolve();
  }
  engine.attemptedAt = now;
  engine.loading = fetchWithFailover('/api/content-filter', { signal: AbortSignal.timeout(20000) })
    .then((response) => (response.ok ? response.json() : null))
    .then(applyConfig)
    .catch(() => {})
    .finally(() => {
      engine.loading = null;
    });
  return engine.loading;
}

function numberValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function stringValue(value) {
  return typeof value === 'string' ? value : '';
}

function itemTitle(item) {
  return stringValue(item?.title) || stringValue(item?.name);
}

function genresMatch(item, regex) {
  if (!Array.isArray(item?.genres)) return false;
  return item.genres.some((genre) => {
    const name = typeof genre === 'string' ? genre : stringValue(genre?.name);
    return regex.test(name);
  });
}

export function hasAdultKeywords(item) {
  const regex = engine.keywordRegex;
  return regex.test(itemTitle(item)) || regex.test(stringValue(item?.overview)) || genresMatch(item, regex);
}

function compareNumeric(a, b, operator) {
  switch (operator) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '==': return a === b;
    default: return false;
  }
}

function releaseAgeDays(item) {
  const dateStr = stringValue(item?.release_date) || stringValue(item?.first_air_date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const released = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(released)) return null;
  return Math.max(0, Math.floor((Date.now() - released) / DAY_MS));
}

function evaluateCondition(node, item) {
  const isTrue = node.operator === 'is_true';
  switch (node.field) {
    case 'adult_flag': {
      const flagged = item?.adult === true || item?._isAdultDiscover === true;
      return isTrue ? flagged : !flagged;
    }
    case 'adult_keywords': {
      const matched = hasAdultKeywords(item);
      return isTrue ? matched : !matched;
    }
    case 'has_imdb': {
      const has = stringValue(item?.imdb_id).trim() !== '';
      return isTrue ? has : !has;
    }
    case 'is_indian': {
      const indian = INDIAN_FILTER_LANGUAGES.has(stringValue(item?.original_language)) ||
        (Array.isArray(item?.origin_country) && item.origin_country.includes('IN'));
      return isTrue ? indian : !indian;
    }
    case 'is_bollywood_endpoint': {
      const bollywood = item?.is_bollywood_endpoint === true || item?.is_bollywood_feed === true;
      return isTrue ? bollywood : !bollywood;
    }
    case 'vote_count':
      return compareNumeric(numberValue(item?.vote_count), numberValue(node.value), node.operator);
    case 'release_age_days': {
      const days = releaseAgeDays(item);
      return days == null ? false : compareNumeric(days, numberValue(node.value), node.operator);
    }
    default:
      return false;
  }
}

export function isAdultContent(item) {
  refreshAdultFilterConfig();
  let node = engine.tree;
  while (node) {
    if (node.type === 'result') return node.isAdult === true;
    node = evaluateCondition(node, item) ? node.yesNode : node.noNode;
  }
  return false;
}

/** Whether a TMDB movie/series item should be shown for the given admin mode. */
export function isItemVisible(item, adminMode) {
  if (adminMode === 1) return true;
  if (adminMode === 2) {
    if (item?._isAdultDiscover === true || item?.adult === true) return true;
    return hasAdultKeywords(item);
  }
  return !isAdultContent(item);
}

/**
 * A saved TMDB collection is judged on the client. The export has no vote count,
 * so a missing count is not treated as zero. The adult flag and the live keyword
 * list still remove a collection, and the decision tree runs on the same text.
 */
export function isStoredCollectionVisible(entry, adminMode = getAdminMode()) {
  if (adminMode === 1) return true;
  const col = entry?.collection && typeof entry.collection === 'object' ? entry.collection : (entry || {});
  const movies = Array.isArray(col.movies) ? col.movies : (Array.isArray(entry?.movies) ? entry.movies : []);
  const name = col.name || entry?.name || entry?.title || '';
  const overview = [col.description, col.overview, entry?.overview, entry?.description, ...movies.map((movie) => movie?.title || movie?.name || '')]
    .filter(Boolean)
    .join(' ');
  const counts = movies.map((movie) => Number(movie?.vote_count)).filter((count) => Number.isFinite(count) && count > 0);
  const release = movies.map((movie) => movie?.release_date).find((date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date));
  const adult = col.adult === true || entry?.adult === true || movies.some((movie) => movie?.adult === true);
  const item = {
    title: name,
    name,
    overview,
    adult,
    release_date: release || '2001-01-01',
    vote_count: counts.length ? Math.min(...counts) : 1000,
    imdb_id: 'tt0000001'
  };
  const marked = adult || hasAdultKeywords(item) || isAdultContent(item);
  if (adminMode === 2) return marked;
  return !marked;
}

/** The current user's admin mode, derived the same way the backend did it. */
export function getAdminMode() {
  try {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    if (!user || user.admin !== true) return 0;
    let mode = Number(user.adminMode) || 0;
    if (mode === 0 && user.showAdult) mode = 1;
    return mode >= 0 && mode <= 2 ? mode : 0;
  } catch {
    return 0;
  }
}
