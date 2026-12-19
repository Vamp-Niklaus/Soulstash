// Dual-Engine Background Stream Extractor & Language Prober (Beta.8).
//
// Engine 1 (Direct API, ~0.3s, zero WebView):
//   - VIDOUT: fetches orion / bigbang / hls / kisskh directly from raw.githubusercontent.com/Watchout2025/api
//
// Engine 2 (Native Headless Top-Level WebView Extractor — Cloudstream / Aniyomi pattern):
//   - Runs the ACTIVE provider FIRST (so VidBolt immediately discovers ALL 4 servers:
//     Orion/Cymru, Atlas MP4, Comet, Quantum without manual clicking!), then crawls all
//     remaining high-value sources (VidRift, Vidly, Filmu, VidNest, vidfast, Cineverse, etc.).
//   - Because each provider loads as a TOP-LEVEL WebView document, Cloudflare passes naturally
//     and Same-Origin Policy never blocks calling /api/resolve or /api/source!
//
// Every discovered HLS manifest is parsed via LocalStreamProxy to extract exact audio languages
// (Hindi, English, Tamil, Telugu, ...) and resolutions (4K, 1080p, 720p, 480p), cached for 6h.

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  cancelProviderExtraction,
  extractProviderStreams,
  isNativeApk,
  warmLocalProxyBaseUrl
} from '../../utils/devMode.js';
import { friendlyServerLabel, matchServerForUrl, resolveProviderConfig } from './providerMatrix.js';
import {
  buildNativeProxyUrl,
  buildNoRefProxyUrl,
  parseHlsMasterMetadata
} from './useStreamMatrix.js';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_START_DELAY_MS = 1000;

function cacheKeyForRequest(request) {
  if (!request) return '';
  const id = request.tmdbId || request.kartoonsSlug || '';
  if (!id) return '';
  const type = request.mediaType || (request.seasonNumber ? 'tv' : 'movie');
  const s = Number(request.seasonNumber || 0) || 0;
  const e = Number(request.episodeNumber || 0) || 0;
  return `ss_extract_v2:${type}:${id}:${s}:${e}`;
}

function readCache(key) {
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.entries)) return [];
    if (Date.now() - (parsed.ts || 0) > CACHE_TTL_MS) return [];
    return parsed.entries;
  } catch {
    return [];
  }
}

function writeCache(key, entries) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), entries: entries.slice(0, 32) }));
  } catch { /* ignore quota */ }
}

async function fetchManifestMeta(proxiedUrl) {
  if (!proxiedUrl) return { languages: [], qualities: [], hasSubtitles: false };
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 3500);
  try {
    const r = await fetch(proxiedUrl, { signal: ctrl.signal });
    if (!r.ok) return { languages: [], qualities: [], hasSubtitles: false };
    const text = await r.text();
    if (!text || !text.trim().startsWith('#EXTM3U')) {
      return { languages: [], qualities: [], hasSubtitles: false };
    }
    return parseHlsMasterMetadata(text);
  } catch {
    return { languages: [], qualities: [], hasSubtitles: false };
  } finally {
    window.clearTimeout(timer);
  }
}

/** Engine 1: VIDOUT direct GitHub API (zero Cloudflare, returns 4 servers in ~0.3s!) */
async function extractVidoutDirect(request) {
  const tmdbId = request?.tmdbId;
  if (!tmdbId) return [];
  const isTv = request?.mediaType === 'tv' || Number(request?.seasonNumber || 0) > 0;
  const s = Number(request?.seasonNumber || 0) || 1;
  const e = Number(request?.episodeNumber || 0) || 1;
  const suffix = isTv ? `tv/${tmdbId}/${s}/${e}` : `movie/${tmdbId}`;
  const endpoints = [
    ['hls', 'Alpha'],
    ['bigbang', 'Maple'],
    ['kisskh', 'Gamma'],
    ['orion', 'Mirror']
  ];
  const base = 'https://raw.githubusercontent.com/Watchout2025/api/refs/heads/main';
  const results = [];
  await Promise.all(endpoints.map(async ([ep, niceLabel]) => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 4500);
    try {
      const r = await fetch(`${base}/${ep}/${suffix}`, { signal: ctrl.signal });
      if (!r.ok) return;
      const text = (await r.text()).trim();
      if (!text.startsWith('http') || !/\.m3u8|master\.txt/i.test(text)) return;
      const headers = { referer: 'https://vidout.pages.dev/', origin: 'https://vidout.pages.dev' };
      results.push({
        sourceUrl: `https://vidout.pages.dev/${suffix}`,
        sourceLabel: 'VIDOUT',
        providerId: 'vidout',
        serverId: `vidout-${ep}`,
        serverLabel: niceLabel,
        protocol: 'hls',
        manifestUrl: text,
        proxiedUrl: buildNativeProxyUrl(text, headers),
        headers,
        isDirectApi: true
      });
    } catch { /* ignore */ } finally {
      window.clearTimeout(timer);
    }
  }));
  return results;
}

function niceCapitalize(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function useBackgroundProber({ request, sources = [], activeUrl = '', enabled = true, onProbeEvent = null }) {
  const cKey = useMemo(() => cacheKeyForRequest(request), [request]);
  const [probedEntries, setProbedEntries] = useState(() => readCache(cKey));
  const [probeStatus, setProbeStatus] = useState({ active: false, currentLabel: '', done: 0, total: 0 });
  const doneProvidersRef = useRef(new Set());
  const onProbeEventRef = useRef(onProbeEvent);
  onProbeEventRef.current = onProbeEvent;

  // Reset per title/episode
  useEffect(() => {
    const cached = readCache(cKey);
    setProbedEntries(cached);
    doneProvidersRef.current = new Set(cached.map((e) => e.providerId));
    setProbeStatus({ active: false, currentLabel: '', done: 0, total: 0 });
  }, [cKey]);

  // Build ordered queue: ACTIVE provider FIRST (to unlock all its internal servers!),
  // then remaining unique high-value sources.
  const queueSignature = useMemo(() => {
    if (!enabled || !isNativeApk() || !activeUrl || !Array.isArray(sources) || !sources.length) return '';
    return `${cKey}|${activeUrl}|${sources.length}`;
  }, [enabled, activeUrl, sources.length, cKey]);

  useEffect(() => {
    if (!queueSignature || !enabled || !isNativeApk()) return undefined;
    let cancelled = false;
    let startTimer = 0;

    const mergeEntries = (newItems) => {
      if (!newItems.length || cancelled) return;
      setProbedEntries((prev) => {
        const map = new Map(prev.map((x) => [`${x.providerId}:${x.serverId}`, x]));
        for (const item of newItems) {
          const k = `${item.providerId}:${item.serverId}`;
          const prevItem = map.get(k);
          if (!prevItem || (item.languages?.length || 0) >= (prevItem.languages?.length || 0)) {
            map.set(k, item);
          }
        }
        const next = Array.from(map.values());
        writeCache(cKey, next);
        return next;
      });
    };

    const run = async () => {
      await warmLocalProxyBaseUrl().catch(() => {});
      if (cancelled) return;

      // 1) Engine 1: VIDOUT direct GitHub API (~0.3s, runs immediately in parallel!)
      if (!doneProvidersRef.current.has('vidout')) {
        doneProvidersRef.current.add('vidout');
        extractVidoutDirect(request).then(async (items) => {
          if (cancelled || !items.length) return;
          onProbeEventRef.current?.({ type: 'extract_direct_hit', provider: 'vidout', count: items.length });
          const enriched = await Promise.all(items.map(async (it) => {
            const meta = await fetchManifestMeta(it.proxiedUrl);
            return { ...it, ...meta, probedAt: Date.now() };
          }));
          mergeEntries(enriched);
        }).catch(() => {});
      }

      // 2) Build native headless WebView extraction queue — ACTIVE provider FIRST!
      const seen = new Set();
      const ordered = [];
      const activeCfg = resolveProviderConfig(activeUrl);
      if (activeCfg && !activeCfg.captcha && activeCfg.id !== 'generic' && activeCfg.id !== 'kartoons' && activeCfg.id !== 'vidout') {
        seen.add(activeCfg.id);
        ordered.push({ source: { url: activeUrl, label: activeCfg.label }, cfg: activeCfg });
      }
      for (const src of sources) {
        if (!src?.url || /youtube|youtu\.be|kartoons|\.m3u8|\.mp4/i.test(src.url)) continue;
        const cfg = resolveProviderConfig(src);
        if (cfg.captcha || cfg.priority < 55 || cfg.id === 'generic' || cfg.id === 'vidout') continue;
        if (seen.has(cfg.id) || doneProvidersRef.current.has(cfg.id)) continue;
        seen.add(cfg.id);
        ordered.push({ source: src, cfg });
      }

      ordered.sort((a, b) => {
        if (a.cfg.id === activeCfg?.id) return -1;
        if (b.cfg.id === activeCfg?.id) return 1;
        return (b.cfg.priority || 0) - (a.cfg.priority || 0);
      });

      const batch = ordered.slice(0, 6);
      const total = batch.length;
      let done = 0;

      for (const item of batch) {
        if (cancelled) break;
        const { source, cfg } = item;
        doneProvidersRef.current.add(cfg.id);
        setProbeStatus({ active: true, currentLabel: cfg.label, done, total });
        onProbeEventRef.current?.({ type: 'extract_start', provider: cfg.id });

        try {
          const isTv = request?.mediaType === 'tv' || Number(request?.seasonNumber || 0) > 0;
          const res = await extractProviderStreams({
            provider: cfg.id,
            url: source.url,
            mediaType: isTv ? 'tv' : 'movie',
            tmdbId: request?.tmdbId || '',
            season: Number(request?.seasonNumber || 0) || 0,
            episode: Number(request?.episodeNumber || 0) || 0,
            timeoutMs: cfg.id === 'vidbolt' ? 12000 : 9000
          });
          if (cancelled) break;
          const streams = Array.isArray(res?.streams) ? res.streams : [];
          onProbeEventRef.current?.({
            type: 'extract_done',
            provider: cfg.id,
            count: streams.length,
            note: res?.note || '',
            ms: res?.elapsedMs || 0
          });

          if (streams.length) {
            const mapped = await Promise.all(streams.map(async (st) => {
              const rawUrl = String(st.url || '');
              const proto = st.protocol || (/\.mpd/i.test(rawUrl) ? 'dash' : /\.mp4/i.test(rawUrl) ? 'mp4' : 'hls');
              if (proto === 'dash') return null; // skip DASH inside HLS player for now
              const isNoRef = Boolean(st.noReferer) || (proto === 'mp4' && /hakunaymatata/i.test(rawUrl));
              const headers = isNoRef ? {} : {
                referer: st.referer || cfg.requiredHeaders?.referer || '',
                origin: st.origin || cfg.requiredHeaders?.origin || ''
              };
              const proxiedUrl = proto === 'mp4'
                ? buildNoRefProxyUrl(rawUrl)
                : buildNativeProxyUrl(rawUrl, headers);
              const matched = matchServerForUrl(cfg, rawUrl);
              const srvLabel = st.serverLabel
                ? niceCapitalize(st.serverLabel)
                : (matched?.label || friendlyServerLabel(rawUrl));
              const srvId = `${cfg.id}-${srvLabel.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}`;
              const meta = proto === 'hls'
                ? await fetchManifestMeta(proxiedUrl)
                : {
                    languages: st.language ? [{ code: String(st.language).toLowerCase(), name: niceCapitalize(st.language) }] : [],
                    qualities: [st.quality || 'MP4'],
                    hasSubtitles: false
                  };
              return {
                sourceUrl: source.url,
                sourceLabel: source.label || cfg.label,
                providerId: cfg.id,
                serverId: srvId,
                serverLabel: srvLabel,
                protocol: proto,
                manifestUrl: rawUrl,
                proxiedUrl,
                headers,
                ...meta,
                probedAt: Date.now()
              };
            }));
            mergeEntries(mapped.filter(Boolean));
          }
        } catch (err) {
          onProbeEventRef.current?.({ type: 'extract_err', provider: cfg.id, err: String(err?.message || err) });
        }
        done += 1;
      }

      if (!cancelled) {
        setProbeStatus({ active: false, currentLabel: '', done: total, total });
      }
    };

    startTimer = window.setTimeout(() => {
      if (!cancelled) run();
    }, PROBE_START_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      cancelProviderExtraction();
    };
  }, [queueSignature, cKey, enabled]);

  // Aggregate unique languages across all discovered sources (Hindi first, English second)
  const probedLanguages = useMemo(() => {
    const map = new Map();
    for (const entry of probedEntries) {
      for (const lang of (entry.languages || [])) {
        const key = (lang.code || lang.name || '').toLowerCase();
        if (!key) continue;
        if (!map.has(key)) {
          map.set(key, { code: lang.code, name: lang.name, bestEntry: entry });
        }
      }
    }
    const list = Array.from(map.values());
    list.sort((a, b) => {
      const rank = (x) => (/\b(hi|hin|hindi)\b/.test(`${x.code} ${x.name}`.toLowerCase()) ? 0 : /\b(en|eng|english)\b/.test(`${x.code} ${x.name}`.toLowerCase()) ? 1 : 2);
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
    return list;
  }, [probedEntries]);

  return {
    probedEntries,
    probedLanguages,
    probeStatus,
    probeIframeUrl: '' // No longer needs a hacky visible/hidden DOM iframe!
  };
}
