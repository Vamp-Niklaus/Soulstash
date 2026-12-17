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

function pickPosterSrc(img, wrap) {
  const srcset = (img?.getAttribute('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0] || '';
  const candidates = [srcset, img?.getAttribute('data-src'), img?.getAttribute('src'), wrap?.getAttribute('data-poster-url')];
  return candidates.map((value) => String(value || '').trim()).find((value) => value && !value.includes('empty-poster')) || '';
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
    card.querySelectorAll('[data-item-slug], [data-film-slug]').forEach((film) => {
      if (posterTasks.length >= 3) return;
      const slug = filmSlugFrom(film);
      let key = '';
      try {
        key = JSON.parse(film.getAttribute('data-resolvable-poster-path') || '{}').cacheBustingKey || '';
      } catch {
        key = '';
      }
      if (slug && key) posterTasks.push({ slug, key });
    });
    results.push({
      slug: `${owner}--${listSlug}`,
      listSlug,
      owner,
      name: (card.querySelector('h2, h3, .list-title')?.textContent || link.textContent || listSlug).trim(),
      url,
      expectedCount: count ? Number(count[1]) : 0,
      description: (card.querySelector('.body-text, .list-description')?.textContent || '').trim(),
      previewImages: [...card.querySelectorAll('img')].map((img) => pickPosterSrc(img, img.parentElement)).filter(Boolean).slice(0, 5),
      posterTasks,
      source: 'letterboxd-live'
    });
  });
  return {
    lists: results,
    hasMore: Boolean(doc.querySelector('a.next, a[rel="next"]'))
  };
}

export function parseListPageHtml(html, pageUrl = '') {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = (doc.querySelector('h1.title-1, h1')?.textContent || doc.title || '').replace(/\s*•\s*Letterboxd.*$/i, '').trim();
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
    items.push({
      filmSlug,
      filmUrl: buildLetterboxdFilmUrl(filmSlug),
      title: yearMatch ? rawName.replace(/\s*\(\d{4}\)\s*$/, '').trim() : rawName.trim(),
      releaseYear,
      position: index + 1,
      posterUrl: pickPosterSrc(li.querySelector('img'), poster)
    });
  });
  let totalPages = 1;
  doc.querySelectorAll('.paginate-pages a, .paginate-pages span').forEach((node) => {
    const value = Number((node.textContent || '').trim());
    if (value > totalPages) totalPages = value;
  });
  return { title, description, owner, items, totalPages };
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
