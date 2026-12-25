function isSeriesItem(item) {
  const type = String(item?.media_type || '').toLowerCase();
  return type === 'series' || type === 'tv' || Boolean(item?.first_air_date && !item?.release_date && !item?.title);
}

function itemReleaseMs(item) {
  const raw = String(item?.release_date || item?.first_air_date || '').trim();
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/** Weave movie and series lists so each keeps the share it actually has. */
export function mixByRatio(items, { sortBy = 'popularity' } = {}) {
  const movies = [];
  const series = [];
  for (const item of Array.isArray(items) ? items : []) {
    (isSeriesItem(item) ? series : movies).push(item);
  }
  const byPopularity = (a, b) => (Number(b?.popularity) || 0) - (Number(a?.popularity) || 0);
  // Recency-first: group by 2-week release buckets (newest bucket first), break ties by popularity
  // so genuinely newly released titles sit at the top instead of older high-popularity titles.
  const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000;
  const byRecency = (a, b) => {
    const ba = Math.floor(itemReleaseMs(a) / TWO_WEEKS_MS);
    const bb = Math.floor(itemReleaseMs(b) / TWO_WEEKS_MS);
    if (bb !== ba) return bb - ba;
    return byPopularity(a, b);
  };
  const cmp = sortBy === 'recency' ? byRecency : byPopularity;
  movies.sort(cmp);
  series.sort(cmp);
  if (!movies.length) return series;
  if (!series.length) return movies;

  const out = [];
  let movieIndex = 0;
  let seriesIndex = 0;
  while (movieIndex < movies.length || seriesIndex < series.length) {
    if (movieIndex >= movies.length) {
      out.push(series[seriesIndex]);
      seriesIndex += 1;
      continue;
    }
    if (seriesIndex >= series.length) {
      out.push(movies[movieIndex]);
      movieIndex += 1;
      continue;
    }
    if (movieIndex * series.length <= seriesIndex * movies.length) {
      out.push(movies[movieIndex]);
      movieIndex += 1;
    } else {
      out.push(series[seriesIndex]);
      seriesIndex += 1;
    }
  }
  return out;
}
