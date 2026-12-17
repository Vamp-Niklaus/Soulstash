function isSeriesItem(item) {
  const type = String(item?.media_type || '').toLowerCase();
  return type === 'series' || type === 'tv' || Boolean(item?.first_air_date && !item?.release_date && !item?.title);
}

/** Weave two popularity-sorted lists so each keeps the share it actually has. */
export function mixByRatio(items) {
  const movies = [];
  const series = [];
  for (const item of Array.isArray(items) ? items : []) {
    (isSeriesItem(item) ? series : movies).push(item);
  }
  const byPopularity = (a, b) => (Number(b?.popularity) || 0) - (Number(a?.popularity) || 0);
  movies.sort(byPopularity);
  series.sort(byPopularity);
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
