// Automated Background Source / Server / Language Prober (Beta APK).
//
// Silently probes fallback embed sources one at a time via a single hidden 0x0 muted <iframe>
// inside the Android WebView (so Cloudflare TLS checks pass naturally with zero interference).
// For every source whose manifest is captured, it fetches the #EXTM3U text through our native
// __soulstash_proxy__, parses exact audio languages (Hindi/English/Tamil/Telugu/...) and
// resolutions (480p/720p/1080p), caches the result for 6h per title, and exposes one merged
// global Language + Server list so the Unified UI can switch (source, server, audioTrack) in 1 tap.

import { useEffect, useMemo, useRef, useState } from 'react';
import { DevSniffer, isNativeApk, warmLocalProxyBaseUrl } from '../../utils/devMode.js';
import { matchServerForUrl, resolveProviderConfig } from './providerMatrix.js';
import {
  NATIVE_PROXY_HOST,
  buildNativeProxyUrl,
  buildNoRefProxyUrl,
  parseHlsMasterMetadata,
  synthesizeMasterManifestUrl
} from './useStreamMatrix.js';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_START_DELAY_MS = 1200;
const PROBE_TIMEOUT_MS = 8000;
const MAX_PROBE_SOURCES = 8;

function cacheKeyForRequest(request) {
  if (!request) return '';
  const id = request.tmdbId || request.kartoonsSlug || '';
  if (!id) return '';
  const type = request.mediaType || (request.seasonNumber ? 'tv' : 'movie');
  const s = Number(request.seasonNumber || 0) || 0;
  const e = Number(request.episodeNumber || 0) || 0;
  return `ss_probe_v1:${type}:${id}:${s}:${e}`;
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
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), entries: entries.slice(0, 12) }));
  } catch { /* ignore quota */ }
}

function normalizePath(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return String(url || '').split('?')[0];
  }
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

export function useBackgroundProber({ request, sources = [], activeUrl = '', enabled = true, onProbeEvent = null }) {
  const cKey = useMemo(() => cacheKeyForRequest(request), [request]);
  const [probedEntries, setProbedEntries] = useState(() => readCache(cKey));
  const [probeIframeUrl, setProbeIframeUrl] = useState('');
  const [probeStatus, setProbeStatus] = useState({ active: false, currentLabel: '', done: 0, total: 0 });
  const baselinePathsRef = useRef(new Set());
  const probedSourceUrlsRef = useRef(new Set());
  const onProbeEventRef = useRef(onProbeEvent);
  onProbeEventRef.current = onProbeEvent;

  // Reload cache when title/episode changes
  useEffect(() => {
    const cached = readCache(cKey);
    setProbedEntries(cached);
    probedSourceUrlsRef.current = new Set(cached.map((e) => e.sourceUrl));
    setProbeIframeUrl('');
    setProbeStatus({ active: false, currentLabel: '', done: 0, total: 0 });
  }, [cKey]);

  // Build ordered queue of high-value HLS providers to silently probe in background
  const probeQueue = useMemo(() => {
    if (!enabled || !isNativeApk() || !activeUrl || !Array.isArray(sources) || !sources.length) return [];
    const seenProviders = new Set();
    const activeCfg = resolveProviderConfig(activeUrl);
    if (activeCfg?.id) seenProviders.add(activeCfg.id);

    const candidates = [];
    for (const src of sources) {
      if (!src?.url || src.url === activeUrl) continue;
      if (/youtube|youtu\.be|kartoons|\.m3u8|\.mp4/i.test(src.url)) continue;
      const cfg = resolveProviderConfig(src);
      if (cfg.captcha || cfg.priority < 55 || cfg.id === 'generic') continue;
      if (seenProviders.has(cfg.id)) continue;
      if (probedSourceUrlsRef.current.has(src.url)) continue;
      seenProviders.add(cfg.id);
      candidates.push({ source: src, cfg });
    }
    candidates.sort((a, b) => (b.cfg.priority || 0) - (a.cfg.priority || 0));
    return candidates.slice(0, MAX_PROBE_SOURCES);
  }, [enabled, activeUrl, sources, cKey]);

  useEffect(() => {
    if (!enabled || !isNativeApk() || !probeQueue.length) {
      setProbeIframeUrl('');
      setProbeStatus((s) => (s.active ? { ...s, active: false, currentLabel: '' } : s));
      return undefined;
    }

    let cancelled = false;
    let pollTimer = 0;
    let timeoutTimer = 0;
    let startTimer = 0;

    const runQueue = async () => {
      await warmLocalProxyBaseUrl().catch(() => {});
      let done = 0;
      const total = probeQueue.length;

      for (const item of probeQueue) {
        if (cancelled) break;
        const { source, cfg } = item;
        probedSourceUrlsRef.current.add(source.url);
        onProbeEventRef.current?.({ type: 'probe_start', provider: cfg.id, label: cfg.label });

        // Snapshot existing DevSniffer paths so we only attribute newly appearing manifests to this probe
        try {
          const snap = await DevSniffer.getLogs({ drain: false });
          baselinePathsRef.current = new Set(
            (snap?.events || []).map((ev) => normalizePath(ev?.url || '')).filter(Boolean)
          );
        } catch {
          baselinePathsRef.current = new Set();
        }

        if (cancelled) break;
        setProbeStatus({ active: true, currentLabel: cfg.label, done, total });
        // Force muted autoplay inside the hidden iframe so the embed resolves its manifest immediately
        let probeUrl = source.url;
        try {
          const u = new URL(source.url);
          u.searchParams.set('muted', '1');
          u.searchParams.set('autoplay', '1');
          u.searchParams.set('autoPlay', 'true');
          probeUrl = u.toString();
        } catch {}
        setProbeIframeUrl(probeUrl);

        const found = await new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            window.clearInterval(pollTimer);
            window.clearTimeout(timeoutTimer);
            resolve(val);
          };

          timeoutTimer = window.setTimeout(() => finish(null), PROBE_TIMEOUT_MS);

          pollTimer = window.setInterval(async () => {
            if (cancelled) { finish(null); return; }
            try {
              const res = await DevSniffer.getLogs({ drain: false });
              const events = res?.events || [];
              for (const ev of events) {
                if (!ev || ev.kind !== 'network' || !ev.url) continue;
                const u = String(ev.url);
                if (u.includes(NATIVE_PROXY_HOST) || u.startsWith('http://127.0.0.1:')) continue;
                const p = normalizePath(u);
                if (baselinePathsRef.current.has(p)) continue;
                if (/init\.mp4|init-.*\.mp4|\/thumbs\/|thumbs\.vtt/i.test(u)) continue;
                if (/^https?:\/\/img\./i.test(u) && !/img1\.hscow\.com/i.test(u)) continue;

                // Attribute manifest strictly to the currently probed provider (by referer host OR manifest pattern)
                const refLower = String(ev.headers?.referer || '').toLowerCase();
                const matchesRef = cfg.embedHosts.some((h) => refLower.includes(h.toLowerCase()));
                const matchesPattern = (cfg.manifestPatterns || []).some((re) => re.test(u)) || (cfg.mediaPatterns || []).some((re) => re.test(u));
                if (!matchesRef && !matchesPattern) continue;

                const synth = synthesizeMasterManifestUrl(u);
                const isDirectMp4 = /\.mp4(\?|$)/i.test(u) && !/init\.mp4|init-.*\.mp4/i.test(u) && /hakunaymatata\.com/i.test(u);
                const candidateUrl = synth || (isDirectMp4 ? u : ((/\.m3u8(\?|$)|master\.txt/i.test(u) && !/\/subs\/|\/audio\//i.test(u)) ? u : ''));
                if (!candidateUrl) continue;

                const matchedSrv = matchServerForUrl(cfg, candidateUrl);
                const ref = ev.headers?.referer || cfg.requiredHeaders?.referer || '';
                const orig = ev.headers?.origin || cfg.requiredHeaders?.origin || '';
                const headers = isDirectMp4 ? {} : { referer: ref, origin: orig };
                const proto = isDirectMp4 ? 'mp4' : 'hls';
                const proxiedUrl = isDirectMp4
                  ? buildNoRefProxyUrl(candidateUrl)
                  : buildNativeProxyUrl(candidateUrl, headers);
                finish({
                  sourceUrl: source.url,
                  sourceLabel: source.label || cfg.label,
                  providerId: cfg.id,
                  serverId: matchedSrv?.id || `srv-${cfg.id}`,
                  serverLabel: matchedSrv?.label || cfg.label,
                  protocol: proto,
                  manifestUrl: candidateUrl,
                  proxiedUrl,
                  headers
                });
                return;
              }
            } catch {}
          }, 800);
        });

        // Immediately tear down hidden iframe before moving on
        setProbeIframeUrl('');
        done += 1;

        if (found && !cancelled) {
          onProbeEventRef.current?.({ type: 'probe_hit', provider: cfg.id, server: found.serverLabel, protocol: found.protocol });
          const meta = found.protocol === 'mp4'
            ? { languages: [], qualities: ['MP4'], hasSubtitles: false }
            : await fetchManifestMeta(found.proxiedUrl);
          if (!cancelled) {
            const entry = { ...found, ...meta, probedAt: Date.now() };
            setProbedEntries((prev) => {
              const filtered = prev.filter((x) => x.sourceUrl !== entry.sourceUrl || x.serverId !== entry.serverId);
              const next = [...filtered, entry];
              writeCache(cKey, next);
              return next;
            });
          }
        } else if (!cancelled) {
          onProbeEventRef.current?.({ type: 'probe_timeout', provider: cfg.id });
        }
      }

      if (!cancelled) {
        setProbeIframeUrl('');
        setProbeStatus({ active: false, currentLabel: '', done: total, total });
      }
    };

    startTimer = window.setTimeout(() => {
      if (!cancelled) runQueue();
    }, PROBE_START_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      window.clearInterval(pollTimer);
      window.clearTimeout(timeoutTimer);
      setProbeIframeUrl('');
    };
  }, [enabled, probeQueue, cKey]);

  // Aggregate unique languages across all probed sources (Hindi first, English second)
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
    probeIframeUrl
  };
}
