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

const CONFIG_STORAGE_KEY = 'soulstash_content_filter_v1';
const CONFIG_REFRESH_MS = 30 * 60 * 1000;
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
  { id: '2804', name: 'passion' }
];

export const DEFAULT_TREE = {
  id: 'node_root',
  type: 'decision',
  field: 'adult_flag',
  operator: 'is_true',
  yesNode: { id: 'res_adult_flag_true', type: 'result', isAdult: true },
  noNode: {
    id: 'node_keywords',
    type: 'decision',
    field: 'adult_keywords',
    operator: 'is_true',
    yesNode: { id: 'res_keywords_true', type: 'result', isAdult: true },
    noNode: {
      id: 'node_age',
      type: 'decision',
      field: 'release_age_days',
      operator: '>=',
      value: 60,
      yesNode: {
        id: 'node_votes',
        type: 'decision',
        field: 'vote_count',
        operator: '<',
        value: 30,
        yesNode: { id: 'res_low_votes_old', type: 'result', isAdult: true },
        noNode: { id: 'res_good_votes', type: 'result', isAdult: false }
      },
      noNode: { id: 'res_new_release_safe', type: 'result', isAdult: false }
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
  if (!force && Date.now() - engine.loadedAt < CONFIG_REFRESH_MS) return Promise.resolve();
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
