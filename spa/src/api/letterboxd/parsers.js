import { buildLetterboxdFilmUrl } from './native.js';

function ownerFromListUrl(url = '') {
  try {
    const parts = new URL(url, 'https://letterboxd.com').pathname.split('/').filter(Boolean);
    if (parts.length >= 3 && parts[1] === 'list') return parts[0];
  } catch {
    return '';
  }
  return '';
}

function filmSlugFrom(node) {
  const direct = node?.getAttribute?.('data-item-slug') || node?.getAttribute?.('data-film-slug') || '';
  if (direct) return direct;
  const href = node?.getAttribute?.('data-item-link')
    || node?.getAttribute?.('data-target-link')
    || node?.querySelector?.('a[href*="/film/"]')?.getAttribute('href')
    || '';
  return href.match(/\/film\/([^/]+)/)?.[1] || '';
}

function enlargeLetterboxdPoster(url) {
  return String(url || '').replace(/-0-\d+-0-\d+-crop/i, '-0-600-0-900-crop');
}

function posterFromFilmId(filmId, slug, cacheKey) {
  const id = String(filmId || '').replace(/\D/g, '');
  if (!id || !slug) return '';
  const split = id.split('').join('/');
  const version = cacheKey ? `?v=${encodeURIComponent(cacheKey)}` : '';
  return `https://a.ltrbxd.com/resized/film-poster/${split}/${id}-${slug}-0-600-0-900-crop.jpg${version}`;
}

function posterUrlForItem(li, poster, filmSlug) {
  const direct = pickPosterSrc(li?.querySelector?.('img'), poster);
  if (direct) return direct;
  let filmId = '';
  let cacheKey = '';
  const raw = poster?.getAttribute?.('data-resolvable-poster-path') || poster?.getAttribute?.('data-postered-identifier') || '';
  try {
    const data = JSON.parse(raw || '{}');
    filmId = data?.postered?.uid || data?.uid || '';
    cacheKey = data?.cacheBustingKey || '';
  } catch {
    filmId = '';
  }
  return posterFromFilmId(filmId, filmSlug, cacheKey);
}

function pickPosterSrc(img, wrap) {
  let best = '';
  let bestWidth = -1;
  String(img?.getAttribute('srcset') || '').split(',').forEach((part) => {
    const bits = part.trim().split(/\s+/);
    const url = bits[0] || '';
    const width = Number(String(bits[1] || '').replace(/[^\d]/g, '')) || 0;
    if (url && !url.includes('empty-poster') && width >= bestWidth) {
      best = url;
      bestWidth = width;
    }
  });
  const candidates = [best, img?.getAttribute('data-src'), img?.getAttribute('src'), wrap?.getAttribute('data-poster-url')];
  const chosen = candidates.map((value) => String(value || '').trim()).find((value) => value && !value.includes('empty-poster') && !value.startsWith('data:')) || '';
  return enlargeLetterboxdPoster(chosen);
}

export function parseSearchHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const results = [];
  const seen = new Set();
  const nodes = doc.querySelectorAll('section.list-set, article.list-summary, li.list-summary, ul.results > li, .search-result');
  const anchors = nodes.length ? nodes : doc.querySelectorAll('#content a[href*="/list/"], main a[href*="/list/"]');
  anchors.forEach((node) => {
    const link = node.matches?.('a') ? node : node.querySelector('a[href*="/list/"]');
    if (!link || link.closest('header, nav, footer')) return;
    let parsed;
    try {
      parsed = new URL(link.getAttribute('href') || '', 'https://letterboxd.com');
    } catch {
      return;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 3 || parts[1] !== 'list') return;
    const owner = parts[0];
    const listSlug = parts[2];
    const url = `https://letterboxd.com/${owner}/list/${listSlug}/`;
    if (seen.has(url)) return;
    seen.add(url);
    const card = node.matches?.('a') ? node.closest('li, article, section, div') || node : node;
    const countText = (card.textContent || '').replace(/,/g, '');
    const count = countText.match(/(\d+)\s*films?/i);
    const posterTasks = [];
    const builtPosters = [];
    card.querySelectorAll('[data-item-slug], [data-film-slug], .film-poster').forEach((film) => {
      if (builtPosters.length >= 4 && posterTasks.length >= 3) return;
      const slug = filmSlugFrom(film);
      const built = posterUrlForItem(film, film, slug);
      if (built && builtPosters.length < 4) builtPosters.push(built);
      let key = '';
      try {
        key = JSON.parse(film.getAttribute('data-resolvable-poster-path') || '{}').cacheBustingKey || '';
      } catch {
        key = '';
      }
      if (slug && key && posterTasks.length < 3) posterTasks.push({ slug, key });
    });
    results.push({
      slug: `${owner}--${listSlug}`,
      listSlug,
      owner,
      name: (card.querySelector('h2, h3, .list-title')?.textContent || link.textContent || listSlug).trim(),
      url,
      expectedCount: count ? Number(count[1]) : 0,
      description: (card.querySelector('.body-text, .list-description')?.textContent || '').trim(),
      previewImages: [...new Set([
        ...builtPosters,
        ...[...card.querySelectorAll('img')].map((img) => pickPosterSrc(img, img.parentElement)).filter(Boolean)
      ])].slice(0, 5),
      posterTasks,
      source: 'letterboxd-live'
    });
  });
  return {
    lists: results,
    hasMore: Boolean(doc.querySelector('a.next, a[rel="next"]'))
  };
}

const GENERIC_LB_TITLES = [
  /^letterboxd$/i,
  /^letterboxd\s*[—–\-•|]\s*your life in film$/i,
  /^your life in film$/i,
  /^letterboxd\s+list$/i
];

export function isGenericLetterboxdTitle(value) {
  const s = String(value || '').replace(/\s+/g, ' ').trim();
  if (!s) return true;
  return GENERIC_LB_TITLES.some((re) => re.test(s));
}

export function cleanLetterboxdListTitle(value, fallback = '') {
  const clean = (raw) => String(raw || '')
    .replace(/\s*[•|—–\-]\s*Letterboxd(?:\s*[—–\-]\s*Your life in film)?$/i, '')
    .replace(/\s*,\s*a list of films by .*$/i, '')
    .replace(/^Letterboxd\s*[—–\-•|]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const primary = clean(value);
  if (!isGenericLetterboxdTitle(primary)) return primary;
  const fb = clean(fallback);
  if (!isGenericLetterboxdTitle(fb)) return fb;
  return '';
}

export function parseListPageHtml(html, pageUrl = '') {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const titleCandidates = [
    doc.querySelector('h1.title-1.prettify')?.textContent,
    doc.querySelector('.list-title-intro h1')?.textContent,
    doc.querySelector('#list-header h1')?.textContent,
    doc.querySelector('h1[itemprop="name"]')?.textContent,
    doc.querySelector('main h1')?.textContent,
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content'),
    doc.title
  ];
  let title = '';
  for (const cand of titleCandidates) {
    const cleaned = cleanLetterboxdListTitle(cand);
    if (cleaned) {
      title = cleaned;
      break;
    }
  }
  const description = (doc.querySelector('.list-description .body-text, .body-text.-prose')?.textContent || '').trim();
  const owner = (doc.querySelector('a.owner .displayname, [itemprop="name"]')?.textContent || '').trim() || ownerFromListUrl(pageUrl);
  const items = [];
  const seen = new Set();
  doc.querySelectorAll('ul.poster-list > li, ul.film-list > li, div.poster-grid li').forEach((li, index) => {
    const poster = li.querySelector('[data-item-slug], [data-film-slug], [data-target-link], .film-poster') || li;
    const filmSlug = filmSlugFrom(poster);
    if (!filmSlug || seen.has(filmSlug)) return;
    seen.add(filmSlug);
    const rawName = poster.getAttribute('data-item-full-display-name')
      || poster.getAttribute('data-item-name')
      || poster.getAttribute('data-film-name')
      || li.querySelector('img')?.getAttribute('alt')
      || filmSlug;
    const yearAttr = poster.getAttribute('data-film-release-year');
    const yearMatch = rawName.match(/\((\d{4})\)\s*$/);
    const releaseYear = /^\d{4}$/.test(yearAttr || '') ? Number(yearAttr) : (yearMatch ? Number(yearMatch[1]) : null);
    const rawRating = Number(li.getAttribute('data-average-rating') || poster.getAttribute('data-average-rating') || li.querySelector('.rating')?.getAttribute('data-rating') || 0);
    items.push({
      filmSlug,
      filmUrl: buildLetterboxdFilmUrl(filmSlug),
      title: yearMatch ? rawName.replace(/\s*\(\d{4}\)\s*$/, '').trim() : rawName.trim(),
      releaseYear,
      letterboxdRating: Number.isFinite(rawRating) && rawRating > 0 ? rawRating : null,
      position: index + 1,
      posterUrl: posterUrlForItem(li, poster, filmSlug)
    });
  });
  const currentPage = Number(String(pageUrl).match(/\/page\/(\d+)/)?.[1]) || 1;
  let totalPages = currentPage;
  doc.querySelectorAll('.paginate-pages a, .paginate-pages span, .pagination a').forEach((node) => {
    const value = Number((node.textContent || '').trim());
    if (value > totalPages) totalPages = value;
    const hrefPage = Number((node.getAttribute('href') || '').match(/\/page\/(\d+)/)?.[1]);
    if (hrefPage > totalPages) totalPages = hrefPage;
  });
  if (doc.querySelector('a.next, a[rel="next"]') && totalPages <= currentPage) totalPages = currentPage + 1;
  const countNode = doc.querySelector('.js-list-film-count, .list-number-of-films');
  const described = doc.querySelector('meta[name="description"]')?.getAttribute('content') || '';
  const describedCount = Number((described.replace(/,/g, '').match(/a list of (\d+) films/i) || [])[1]) || 0;
  const nodeCount = Number(String(countNode?.textContent || '').replace(/[^\d]/g, '')) || 0;
  const parsedCount = describedCount || nodeCount;
  const filmCount = totalPages <= 1
    ? items.length
    : (parsedCount > items.length ? parsedCount : 0);
  return { title, description, owner, items, totalPages, filmCount };
}

export function parseFilmPageHtml(html, filmSlug = '') {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body;
  let tmdbId = Number(body?.getAttribute('data-tmdb-id') || 0) || null;
  let tmdbType = body?.getAttribute('data-tmdb-type') === 'tv' ? 'tv' : 'movie';
  if (!tmdbId) {
    const href = doc.querySelector('a[href*="themoviedb.org/movie/"], a[href*="themoviedb.org/tv/"]')?.getAttribute('href') || '';
    const match = href.match(/themoviedb\.org\/(movie|tv)\/(\d+)/) || html.match(/themoviedb\.org\/(movie|tv)\/(\d+)/);
    if (match) {
      tmdbType = match[1] === 'tv' ? 'tv' : 'movie';
      tmdbId = Number(match[2]);
    }
  }
  const title = (doc.querySelector('h1.headline-1 .name, h1.headline-1')?.textContent || filmSlug).trim();
  const yearText = (doc.querySelector('.releaseyear a')?.textContent || '').trim();
  return {
    slug: filmSlug,
    tmdbId,
    tmdbType,
    title,
    releaseYear: /^\d{4}$/.test(yearText) ? Number(yearText) : null
  };
}
