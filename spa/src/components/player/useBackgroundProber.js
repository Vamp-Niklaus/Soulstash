// Dual-Engine Background Stream Extractor & N-Dimensional Matrix Builder (Beta.9).
//
// Model per (source, server):
//   source | server | languages: [{ code, name, quality, url, proxiedUrl, protocol }] | qualities: []
//
// Key Beta.9 fixes from Home Alone screenshots & coredump:
//   - NEVER creates fake servers named "English", "Hindi", "Portuguese (BR)", "Spanish (LatAm)", "Tamil"!
//     Those are grouped as audio variants under their real server (e.g. VidBolt · Atlas).
//   - Normalizes "हिन्दी" / "hin" / "hi" -> { code: 'hi', name: 'Hindi' }.
//   - Ranks servers by Precision Matrix reliability score (localStorage ok/fail win-rate).
//   - Emits full crawler endpoint logs (res.logs) straight into the local coredump file.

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
import { getServerReliability, isLanguageLabel, normalizeLanguage, recordServerOutcome } from './precisionMatrix.js';

const CACHE_TTL_MS = 30 * 60 * 1000; // 30m TTL so signed stream tokens (t=...) don't go stale
const PROBE_START_DELAY_MS = 2200; // avoid colliding with the visible iframe's initial Cloudflare/resolve burst

function cacheKeyForRequest(request) {
  if (!request) return '';
  const id = request.tmdbId || request.kartoonsSlug || '';
  if (!id) return '';
  const type = request.mediaType || (request.seasonNumber ? 'tv' : 'movie');
  const s = Number(request.seasonNumber || 0) || 0;
  const e = Number(request.episodeNumber || 0) || 0;
  return `ss_extract_v3:${type}:${id}:${s}:${e}`;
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
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), entries: entries.slice(0, 24) }));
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

function qualityScore(q) {
  const s = String(q || '').toUpperCase();
  if (s.includes('4K') || s.includes('2160')) return 2160;
  const m = s.match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
}

export function useBackgroundProber({ request, sources = [], activeUrl = '', enabled = true, onProbeEvent = null }) {
  const cKey = useMemo(() => cacheKeyForRequest(request), [request]);
  const [probedEntries, setProbedEntries] = useState(() => readCache(cKey));
  const [probeStatus, setProbeStatus] = useState({ active: false, currentLabel: '', done: 0, total: 0 });
  const doneProvidersRef = useRef(new Set());
  const onProbeEventRef = useRef(onProbeEvent);
  onProbeEventRef.current = onProbeEvent;

  useEffect(() => {
    const cached = readCache(cKey);
    setProbedEntries(cached);
    doneProvidersRef.current = new Set(cached.map((e) => e.providerId));
    setProbeStatus({ active: false, currentLabel: '', done: 0, total: 0 });
  }, [cKey]);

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
          if (!prevItem) {
            map.set(k, item);
          } else {
            // Merge language variants & qualities cleanly under the same (provider, server)
            const langMap = new Map((prevItem.languages || []).map((l) => [`${l.code}:${l.quality || ''}`, l]));
            for (const l of (item.languages || [])) {
              langMap.set(`${l.code}:${l.quality || ''}`, l);
            }
            const qualSet = new Set([...(prevItem.qualities || []), ...(item.qualities || [])].filter(Boolean));
            map.set(k, {
              ...prevItem,
              ...item,
              languages: Array.from(langMap.values()),
              qualities: Array.from(qualSet).sort((a, b) => qualityScore(b) - qualityScore(a))
            });
          }
        }
        const next = Array.from(map.values()).sort((a, b) => {
          const rDiff = getServerReliability(b.providerId, b.serverLabel) - getServerReliability(a.providerId, a.serverLabel);
          if (Math.abs(rDiff) > 0.05) return rDiff;
          return qualityScore(b.qualities?.[0]) - qualityScore(a.qualities?.[0]);
        });
        writeCache(cKey, next);
        return next;
      });
    };

    const run = async () => {
      await warmLocalProxyBaseUrl().catch(() => {});
      if (cancelled) return;

      // Engine 1: VIDOUT direct GitHub API (~0.3s)
      if (!doneProvidersRef.current.has('vidout')) {
        doneProvidersRef.current.add('vidout');
        extractVidoutDirect(request).then(async (items) => {
          if (cancelled || !items.length) return;
          onProbeEventRef.current?.({ type: 'extract_direct_hit', provider: 'vidout', count: items.length });
          const enriched = await Promise.all(items.map(async (it) => {
            const meta = await fetchManifestMeta(it.proxiedUrl);
            const langs = (meta.languages || []).map((l) => ({
              ...normalizeLanguage(l.code, l.name),
              quality: meta.qualities?.[0] || 'HLS',
              url: it.manifestUrl,
              proxiedUrl: it.proxiedUrl,
              protocol: 'hls'
            }));
            return { ...it, ...meta, languages: langs, probedAt: Date.now() };
          }));
          mergeEntries(enriched);
        }).catch(() => {});
      }

      // Engine 2: HeadlessExtractor (ACTIVE provider first, then remaining sources)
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
            timeoutMs: cfg.id === 'vidbolt' ? 15000 : 9500
          });
          if (cancelled) break;
          const streams = Array.isArray(res?.streams) ? res.streams : [];
          const logs = Array.isArray(res?.logs) ? res.logs : [];
          // Record extractor failures (403, 429, timeout) into Precision Matrix so it isn't blind!
          if (streams.length === 0) {
            const logStr = logs.join(' ');
            const failTag = /http=429/i.test(logStr)
              ? 'rate-429'
              : /http=403/i.test(logStr)
                ? 'blocked-403'
                : res?.note === 'timeout'
                  ? 'timeout'
                  : 'no-stream';
            recordServerOutcome(cfg.id, '_extractor', false, failTag);
          } else {
            recordServerOutcome(cfg.id, '_extractor', true);
          }
          onProbeEventRef.current?.({
            type: 'extract_done',
            provider: cfg.id,
            count: streams.length,
            note: res?.note || '',
            ms: res?.elapsedMs || 0,
            logs: logs.slice(0, 16)
          });

          if (streams.length) {
            // Group streams by REAL server name (never by language name!)
            const grouped = new Map();
            for (const st of streams) {
              const rawUrl = String(st.url || '');
              const proto = st.protocol || (/\.mpd/i.test(rawUrl) ? 'dash' : /\.mp4/i.test(rawUrl) ? 'mp4' : 'hls');
              if (proto === 'dash') continue;
              const isNoRef = Boolean(st.noReferer) || (proto === 'mp4' && /hakunaymatata/i.test(rawUrl));
              const headers = isNoRef ? {} : {
                referer: st.referer || cfg.requiredHeaders?.referer || '',
                origin: st.origin || cfg.requiredHeaders?.origin || ''
              };
              const proxiedUrl = proto === 'mp4'
                ? buildNoRefProxyUrl(rawUrl)
                : buildNativeProxyUrl(rawUrl, headers);

              const matched = matchServerForUrl(cfg, rawUrl);
              const candidateSrv = String(st.serverLabel || '').trim();
              const rawLabel = (candidateSrv && !isLanguageLabel(candidateSrv))
                ? niceCapitalize(candidateSrv)
                : (matched?.label || friendlyServerLabel(rawUrl));
              const srvLabel = /rozgarlelo|modiplay/i.test(rawLabel) ? 'SilverWave' : rawLabel;
              const srvId = `${cfg.id}-${srvLabel.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}`;

              const langCandidate = st.language || (isLanguageLabel(candidateSrv) ? candidateSrv : '');
              const normLang = langCandidate ? normalizeLanguage(langCandidate, langCandidate) : null;
              const qualStr = st.quality ? String(st.quality).trim() : (proto === 'mp4' ? 'MP4' : '');

              let entry = grouped.get(srvId);
              if (!entry) {
                entry = {
                  sourceUrl: source.url,
                  sourceLabel: source.label || cfg.label,
                  providerId: cfg.id,
                  serverId: srvId,
                  serverLabel: srvLabel,
                  protocol: proto,
                  manifestUrl: rawUrl,
                  proxiedUrl,
                  headers,
                  languages: [],
                  qualities: [],
                  hasSubtitles: false,
                  probedAt: Date.now()
                };
                grouped.set(srvId, entry);
              }
              if (qualStr && !entry.qualities.includes(qualStr)) entry.qualities.push(qualStr);
              if (normLang) {
                const lKey = `${normLang.code}:${qualStr}`;
                if (!entry.languages.some((x) => `${x.code}:${x.quality || ''}` === lKey)) {
                  entry.languages.push({
                    ...normLang,
                    quality: qualStr || proto.toUpperCase(),
                    url: rawUrl,
                    proxiedUrl,
                    protocol: proto
                  });
                }
              }
            }

            // Enrich HLS servers with #EXTM3U metadata
            const enrichedList = await Promise.all(Array.from(grouped.values()).map(async (entry) => {
              if (entry.protocol === 'hls') {
                const meta = await fetchManifestMeta(entry.proxiedUrl);
                if (meta.qualities?.length) {
                  entry.qualities = Array.from(new Set([...meta.qualities, ...entry.qualities]))
                    .sort((a, b) => qualityScore(b) - qualityScore(a));
                }
                if (meta.languages?.length) {
                  const bestQ = entry.qualities?.[0] || 'HLS';
                  for (const l of meta.languages) {
                    const nl = normalizeLanguage(l.code, l.name);
                    if (!entry.languages.some((x) => x.code === nl.code && x.quality === bestQ)) {
                      entry.languages.push({
                        ...nl,
                        quality: bestQ,
                        url: entry.manifestUrl,
                        proxiedUrl: entry.proxiedUrl,
                        protocol: 'hls'
                      });
                    }
                  }
                }
                entry.hasSubtitles = Boolean(meta.hasSubtitles);
              } else {
                entry.qualities.sort((a, b) => qualityScore(b) - qualityScore(a));
              }
              return entry;
            }));
            mergeEntries(enrichedList);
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

  // Flatten all unique (langCode, quality, serverLabel) options across all probed sources.
  // Sorted: Hindi first -> English second -> alphabetical, and highest quality first within each language!
  const probedLanguages = useMemo(() => {
    const map = new Map();
    for (const entry of probedEntries) {
      for (const lang of (entry.languages || [])) {
        const nl = normalizeLanguage(lang.code, lang.name);
        const qual = lang.quality || entry.qualities?.[0] || entry.protocol?.toUpperCase() || '';
        const key = `${nl.code}:${qual}:${entry.serverLabel}`;
        if (!map.has(key)) {
          map.set(key, {
            code: nl.code,
            name: nl.name,
            quality: qual,
            bestEntry: entry,
            playUrl: lang.proxiedUrl || entry.proxiedUrl || entry.manifestUrl
          });
        }
      }
    }
    const list = Array.from(map.values());
    list.sort((a, b) => {
      const rank = (x) => (x.code === 'hi' ? 0 : x.code === 'en' ? 1 : 2);
      const rDiff = rank(a) - rank(b);
      if (rDiff !== 0) return rDiff;
      const nDiff = a.name.localeCompare(b.name);
      if (nDiff !== 0) return nDiff;
      return qualityScore(b.quality) - qualityScore(a.quality);
    });
    return list;
  }, [probedEntries]);

  return {
    probedEntries,
    probedLanguages,
    probeStatus,
    probeIframeUrl: ''
  };
}
