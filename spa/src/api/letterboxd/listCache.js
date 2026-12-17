const STORAGE_KEY = 'ss_lb_list_cache_v1';
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LISTS = 12;

function cacheId(owner, listSlug) {
  return `${owner}/${listSlug}`;
}

export function readLetterboxdListCache(owner, listSlug) {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const entry = all[cacheId(owner, listSlug)];
    if (!entry?.films?.length) return null;
    if (Date.now() - Number(entry.at || 0) > TTL_MS) return null;
    return entry;
  } catch {
    return null;
  }
}

export function writeLetterboxdListCache(owner, listSlug, patch) {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const id = cacheId(owner, listSlug);
    all[id] = {
      ...(all[id] || {}),
      ...patch,
      films: (patch.films || all[id]?.films || []).slice(0, 2000),
      at: Date.now()
    };
    const ids = Object.keys(all).sort((left, right) => Number(all[right]?.at || 0) - Number(all[left]?.at || 0));
    ids.slice(MAX_LISTS).forEach((stale) => delete all[stale]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // A full cache should not block the list.
  }
}
