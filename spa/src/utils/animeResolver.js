// Battle-tested TMDB -> AniList / MAL Per-Season & Split-Cour Resolver.
// - No ARM dependency (100% AniList GraphQL + TMDB proxy metadata).
// - Caches the full TV SEQUEL chain (7-day TTL) per TMDB ID so switching episodes/seasons
//   (e.g. Spy x Family S1E12 -> S1E14 -> S2E1, JJK S1E25 -> S2E1) takes 0ms with zero extra calls.
// - Bridges through MOVIE / SPECIAL / OVA nodes without counting them as TV seasons.
// - Keeps malId strictly null when AniList reports idMal: null (never substitutes anilistId).

const TMDB_PROXY = import.meta.env.VITE_TMDB_PROXY_URL
  ? `${import.meta.env.VITE_TMDB_PROXY_URL.replace(/\/+$/, '')}/3`
  : 'https://soulstash-tmdb-proxy.soulstash-onrender.workers.dev/3';
const ANILIST_URL = 'https://graphql.anilist.co';
const CHAIN_CACHE_KEY = 'ss_anime_chain_v1';
const CHAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 24 * 60 * 60 * 1000;

const SEARCH_Q = `
  query ($search: String, $formatIn: [MediaFormat]) {
    Page(page: 1, perPage: 10) {
      media(search: $search, type: ANIME, format_in: $formatIn, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
        id idMal format episodes seasonYear
        startDate { year month day }
        title { romaji english native }
      }
    }
  }
`;

const SEARCH_YEAR_Q = `
  query ($search: String, $formatIn: [MediaFormat], $seasonYear: Int) {
    Page(page: 1, perPage: 10) {
      media(search: $search, seasonYear: $seasonYear, type: ANIME, format_in: $formatIn, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
        id idMal format episodes seasonYear
        startDate { year month day }
        title { romaji english native }
      }
    }
  }
`;

const BY_ID_Q = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id idMal format episodes seasonYear
      startDate { year month day }
      title { romaji english native }
      relations {
        edges {
          relationType(version: 2)
          node {
            id idMal type format episodes seasonYear
            startDate { year month day }
            title { romaji english native }
          }
        }
      }
    }
  }
`;

export function cleanAnimeTitle(s) {
  return String(s || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*S\d+E\d+.*$/i, '')
    .replace(/\s*Season\s*\d+.*$/i, '')
    .replace(/\s*Episode\s*\d+.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normMatchTitle(s) {
  return String(s || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\b(\d+(st|nd|rd|th)\s+season|season\s*\d+)\b/gi, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function readChainCache() {
  try {
    const raw = localStorage.getItem(CHAIN_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeChainCache(cache) {
  try {
    localStorage.setItem(CHAIN_CACHE_KEY, JSON.stringify(cache));
  } catch { /* ignore quota errors */ }
}

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function anilistQuery(query, variables) {
  const r = await fetch(ANILIST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query, variables })
  });
  if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
  const j = await r.json();
  if (j.errors?.length) throw new Error(j.errors[0].message);
  return j.data;
}

function pickBest(list, terms, year) {
  const tNorms = terms.map(normMatchTitle).filter(Boolean);
  if (!tNorms.length) return null;
  const exact = (m) => tNorms.some((t) =>
    normMatchTitle(m.title?.english) === t
    || normMatchTitle(m.title?.romaji) === t
    || normMatchTitle(m.title?.native) === t
  );
  if (year) {
    const y0 = list.find((m) => m.startDate?.year === year && exact(m));
    if (y0) return y0;
    const y1 = list.find((m) => m.startDate?.year && Math.abs(m.startDate.year - year) <= 1 && exact(m));
    if (y1) return y1;
  }
  return list.find(exact) || null;
}

function pickFromChain(chain, targetSeason, targetEp, seasonYear) {
  if (!Array.isArray(chain) || !chain.length) return null;
  const byIndex = chain[targetSeason - 1] || null;
  const byYearMatches = seasonYear ? chain.filter((c) => c.year === seasonYear) : [];
  const byYear = byYearMatches[0]
    || (seasonYear ? chain.find((c) => c.year && Math.abs(c.year - seasonYear) <= 1) : null);

  // Trust exact season year when TMDb has a real season air date; otherwise use sequel index (e.g. JJK S2)
  let picked = byYear || byIndex || chain[0] || null;
  let resolvedEpisode = targetEp;

  // Split-cour / continuous episode offset (e.g. Spy x Family S1E14 -> Cour 2 E2, JJK S1E25 -> S2E1)
  if (picked && picked.episodes && targetEp > picked.episodes) {
    const startIdx = chain.indexOf(picked);
    let remaining = targetEp;
    for (let i = startIdx; i < chain.length; i++) {
      const entry = chain[i];
      if (!entry.episodes || remaining <= entry.episodes) {
        picked = entry;
        resolvedEpisode = remaining;
        break;
      }
      remaining -= entry.episodes;
    }
  }

  return picked
    ? {
        anilistId: Number(picked.id),
        malId: picked.idMal ? Number(picked.idMal) : null,
        resolvedEpisode: Math.max(1, Number(resolvedEpisode) || 1),
        title: picked.title || '',
        year: picked.year || null
      }
    : null;
}

async function fetchFullSequelChain(rootId, minTargetSeason = 1) {
  const chain = [];
  const visited = new Set();
  let curId = Number(rootId);
  const maxHops = Math.max(minTargetSeason + 6, 16);

  for (let hops = 0; hops < maxHops && curId && !visited.has(curId); hops++) {
    visited.add(curId);
    const data = await anilistQuery(BY_ID_Q, { id: curId });
    const m = data?.Media;
    if (!m) break;

    if (['TV', 'TV_SHORT', 'ONA'].includes(m.format)) {
      chain.push({
        id: m.id,
        idMal: m.idMal || null,
        title: m.title?.english || m.title?.romaji || '',
        year: m.startDate?.year || m.seasonYear || null,
        format: m.format,
        episodes: m.episodes || null
      });
    }

    const edges = (m.relations?.edges || []).filter(
      (e) => e.relationType === 'SEQUEL' && e.node?.type === 'ANIME'
    );
    const tvNext = edges.find((e) => ['TV', 'TV_SHORT', 'ONA'].includes(e.node.format) && !visited.has(e.node.id));
    const bridgeNext = edges.find((e) => ['MOVIE', 'SPECIAL', 'OVA'].includes(e.node.format) && !visited.has(e.node.id));
    curId = (tvNext || bridgeNext)?.node?.id || null;
  }

  return chain;
}

function getCacheKey(request) {
  const isMovie = String(request?.mediaType || '').toLowerCase() === 'movie';
  const type = isMovie ? 'movie' : 'series';
  const tmdbRaw = String(request?.tmdbId || '').trim();
  if (tmdbRaw && /^\d+$/.test(tmdbRaw)) return `tmdb:${type}:${tmdbRaw}`;
  const clean = normMatchTitle(request?.seriesTitle || request?.title || '');
  return clean ? `title:${type}:${clean}:${Number(request?.year) || ''}` : '';
}

/**
 * Resolves { anilistId, malId, resolvedEpisode } for any movie/TV anime request.
 * Returns null for non-anime titles (strict exact-match guard).
 */
export async function resolveAnimeEntry(request) {
  if (!request) return null;
  const isMovie = String(request.mediaType || '').toLowerCase() === 'movie';
  const season = Math.max(1, Number(request.seasonNumber) || 1);
  const episode = Math.max(1, Number(request.episodeNumber) || 1);
  const key = getCacheKey(request);

  if (request.anilistId) {
    return {
      anilistId: Number(request.anilistId),
      malId: request.malId ? Number(request.malId) : null,
      resolvedEpisode: episode
    };
  }

  const cache = readChainCache();
  const cached = key ? cache[key] : null;
  const now = Date.now();

  if (cached && cached.missedAt && (now - cached.missedAt) < MISS_TTL_MS) {
    return null;
  }

  // Fast 0ms path: full chain cached locally!
  if (cached && Array.isArray(cached.chain) && cached.chain.length > 0 && (now - Number(cached.savedAt || 0)) < CHAIN_TTL_MS) {
    if (isMovie) {
      const m = cached.chain[0];
      return { anilistId: Number(m.id), malId: m.idMal ? Number(m.idMal) : null, resolvedEpisode: 1 };
    }
    const seasonYear = cached.seasonYears?.[season] ?? null;
    if (season <= cached.chain.length) {
      return pickFromChain(cached.chain, season, episode, seasonYear);
    }
  }

  const rawTitle = String(request.seriesTitle || request.title || '');
  const rawOrig = String(request.originalTitle || request.originalName || '');
  const cleanTitle = cleanAnimeTitle(rawTitle);
  const cleanOrig = cleanAnimeTitle(rawOrig);
  const baseYear = Number(request.year) || null;
  const tmdbRaw = String(request.tmdbId || '').trim();
  const hasNumericTmdb = /^\d+$/.test(tmdbRaw);

  // Determine exact season air year (keep null if TMDb lacks /season/{n}, so byIndex wins for JJK S2!)
  let seasonYear = isMovie ? baseYear : null;
  let tmdbTitle = cleanTitle;
  let tmdbOrig = cleanOrig;
  let tmdbBaseYear = baseYear;

  if (hasNumericTmdb) {
    try {
      const [showRes, seasonRes] = await Promise.allSettled([
        (!tmdbTitle || !tmdbBaseYear) ? getJson(`${TMDB_PROXY}/${isMovie ? 'movie' : 'tv'}/${tmdbRaw}?language=en-US`) : Promise.resolve(null),
        !isMovie ? getJson(`${TMDB_PROXY}/tv/${tmdbRaw}/season/${season}?language=en-US`) : Promise.resolve(null)
      ]);
      if (showRes.status === 'fulfilled' && showRes.value) {
        const d = showRes.value;
        if (!tmdbTitle) tmdbTitle = cleanAnimeTitle(d.name || d.title);
        if (!tmdbOrig) tmdbOrig = cleanAnimeTitle(d.original_name || d.original_title);
        if (!tmdbBaseYear) tmdbBaseYear = Number(String(d.first_air_date || d.release_date || '').slice(0, 4)) || null;
      }
      if (!isMovie && seasonRes.status === 'fulfilled' && seasonRes.value?.air_date) {
        seasonYear = Number(String(seasonRes.value.air_date).slice(0, 4)) || null;
      }
    } catch { /* ignore TMDB lookup errors */ }
  }

  if (!tmdbTitle && !tmdbOrig) return null;

  const formatIn = isMovie ? ['MOVIE'] : ['TV', 'TV_SHORT', 'ONA', 'OVA', 'SPECIAL'];
  let rootMatch = null;
  const terms = [tmdbTitle, tmdbOrig].filter(Boolean);

  for (const term of terms) {
    if (rootMatch) break;
    if (tmdbBaseYear) {
      try {
        const dy = await anilistQuery(SEARCH_YEAR_Q, { search: term, formatIn, seasonYear: tmdbBaseYear });
        rootMatch = pickBest(dy?.Page?.media || [], terms, tmdbBaseYear);
      } catch { /* try plain search */ }
    }
    if (!rootMatch) {
      try {
        const d = await anilistQuery(SEARCH_Q, { search: term, formatIn });
        rootMatch = pickBest(d?.Page?.media || [], terms, tmdbBaseYear);
      } catch { /* continue */ }
    }
  }

  if (!rootMatch?.id) {
    if (key) {
      cache[key] = { missedAt: now };
      writeChainCache(cache);
    }
    return null;
  }

  if (isMovie) {
    const chain = [{
      id: rootMatch.id,
      idMal: rootMatch.idMal || null,
      title: rootMatch.title?.english || rootMatch.title?.romaji || '',
      year: rootMatch.startDate?.year || rootMatch.seasonYear || null,
      format: rootMatch.format,
      episodes: 1
    }];
    if (key) {
      cache[key] = { chain, savedAt: now };
      writeChainCache(cache);
    }
    return { anilistId: Number(rootMatch.id), malId: rootMatch.idMal ? Number(rootMatch.idMal) : null, resolvedEpisode: 1 };
  }

  const chain = await fetchFullSequelChain(rootMatch.id, season);
  if (!chain.length) return null;

  if (key) {
    const prevYears = (cached && typeof cached.seasonYears === 'object') ? cached.seasonYears : {};
    cache[key] = {
      chain,
      seasonYears: { ...prevYears, ...(seasonYear ? { [season]: seasonYear } : {}) },
      savedAt: now
    };
    writeChainCache(cache);
  }

  return pickFromChain(chain, season, episode, seasonYear);
}
