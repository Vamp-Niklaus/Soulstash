// Single place that knows about TMDB-sourced and Letterboxd-sourced collections.
// User collections, Letterboxd lists, and TMDB collections share the same shape and the same UI.

export const TMDB_PUBLISHER = 'tmdb';
export const TMDB_PUBLISHER_LABEL = 'TMDB';

export const LETTERBOXD_PUBLISHER = 'letterboxd';
export const LETTERBOXD_PUBLISHER_LABEL = 'Letterboxd';

/** True for a published-collection entry, a collection object, or a route username that comes from TMDB. */
export function isTmdbSource(input) {
  if (!input) return false;
  if (typeof input === 'string') return input.toLowerCase() === TMDB_PUBLISHER;
  return input.source === 'tmdb' || String(input.username || '').toLowerCase() === TMDB_PUBLISHER;
}

/** True for a published-collection entry, a collection object, or a route username that comes from Letterboxd. */
export function isLetterboxdSource(input) {
  if (!input) return false;
  if (typeof input === 'string') return input.toLowerCase() === LETTERBOXD_PUBLISHER;
  return input.source === 'letterboxd' || String(input.username || '').toLowerCase() === LETTERBOXD_PUBLISHER;
}

/** Display name: title case when the whole name is one case, otherwise just the first letter. */
export function formatListName(value) {
  const clean = String(value || '')
    .replace(/\s+collection$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Collection';
  const letters = clean.replace(/[^A-Za-z]+/g, '');
  const uniform = Boolean(letters) && (letters === letters.toLowerCase() || letters === letters.toUpperCase());
  if (!uniform) return clean.charAt(0).toUpperCase() + clean.slice(1);
  return clean.toLowerCase().replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

/** Link to a collection's detail page, for user, Letterboxd, and TMDB collections. */
export function collectionDetailPath(entry) {
  const rawName = entry?.name || entry?.collection?.name || 'Collection';
  const cleanName = rawName.replace(/\s+collection$/i, '').trim() || rawName;
  const name = encodeURIComponent(cleanName);
  if (isTmdbSource(entry)) {
    const tmdbId = entry.tmdbId || entry.id || entry.collection?.tmdbId || entry.collection?.id;
    return `/user/${TMDB_PUBLISHER}/collection/${name}?id=${tmdbId}`;
  }
  if (isLetterboxdSource(entry)) {
    const owner = entry.owner || entry.collection?.owner;
    const listSlug = entry.listSlug || entry.collection?.listSlug;
    if (owner && listSlug) {
      return `/letterboxd/${encodeURIComponent(owner)}/${encodeURIComponent(listSlug)}`;
    }
    return `/user/${LETTERBOXD_PUBLISHER}/collection/${name}`;
  }
  return `/user/${encodeURIComponent(entry.username)}/collection/${name}`;
}

/** Stable id for saving a list, across TMDB, Letterboxd, and Soulstash users. */
export function favoriteListKey(entry) {
  if (!entry) return '';
  if (isLetterboxdSource(entry)) {
    const owner = entry.owner || entry.collection?.owner || '';
    const slug = entry.listSlug || entry.collection?.listSlug || '';
    return owner && slug ? `lb:${owner}:${slug}` : '';
  }
  if (isTmdbSource(entry)) {
    const id = entry.tmdbId || entry.collection?.tmdbId || entry.id || '';
    return id ? `tmdb:${id}` : '';
  }
  const username = entry.username || '';
  const name = entry.name || entry.collection?.name || '';
  return username && name ? `user:${username}:${name}` : '';
}

/** Profile link target, or null when the publisher has no profile (TMDB / Letterboxd). */
export function publisherProfilePath(entry) {
  if (isTmdbSource(entry) || isLetterboxdSource(entry)) return null;
  return `/user/${encodeURIComponent(entry.username)}`;
}
