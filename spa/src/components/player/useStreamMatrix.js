// Live N-Dimensional Stream Matrix hook.
//
// Listens to captured network events from the native Android WebView (DevSnifferPlugin)
// for the currently loaded stream, classifies them cleanly using PROVIDER_MATRIX:
//   - Distinguishes master playlists (priority 1) vs video variants (2) vs DASH (3)
//   - Separates audio playlists and subtitle VTT/SRT tracks (never inflates server count!)
//   - Groups servers cleanly by known server ID / hostname so e.g. VidBolt shows 1-2 real servers
//     instead of 16 manifests / 7 servers.
//   - Provides buildNativeProxyUrl() so Android WebView fetches manifests + segments with
//     the required Referer / Origin headers and CORS enabled.

import { useEffect, useMemo, useRef, useState } from 'react';
import { DevSniffer, isNativeApk } from '../../utils/devMode.js';
import { matchServerForUrl, resolveProviderConfig } from './providerMatrix.js';

export const NATIVE_PROXY_HOST = '__soulstash_proxy__';

export function buildNativeProxyUrl(targetUrl, headers = {}) {
  const u = String(targetUrl || '');
  if (!u || !isNativeApk()) return u;
  if (u.includes(NATIVE_PROXY_HOST)) return u;
  const referer = headers?.referer || headers?.Referer || '';
  const origin = headers?.origin || headers?.Origin || '';
  if (!referer && !origin) return u;
  const params = new URLSearchParams();
  params.set('u', u);
  if (referer) params.set('r', referer);
  if (origin) params.set('o', origin);
  return `https://${NATIVE_PROXY_HOST}/?${params.toString()}`;
}

function cleanSubtitleLabel(url, index) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const langHint = parts.find((p) => /^(en|hi|es|fr|de|ja|ko|pt|ru|ar|it|tr|id|th|vi|zh)(-|$)/i.test(p));
    if (langHint) return langHint.toUpperCase();
    const file = parts[parts.length - 1] || '';
    if (file && file.length <= 28) return file;
  } catch (_) {}
  return `Subtitle ${index + 1}`;
}

function normalizeDedupePath(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch (_) {
    return String(url || '').split('?')[0];
  }
}

function scoreManifestUrl(url) {
  const lower = String(url || '').toLowerCase();
  if (lower.includes('/subs/') || lower.includes('/audio/') || lower.includes('thumbs')) return 0;
  if (lower.includes('master.m3u8') || lower.includes('master.txt') || lower.includes('/master')) return 100;
  if (lower.includes('playlist.m3u8') || lower.includes('index.m3u8')) return 85;
  if (lower.includes('.m3u8')) return 70;
  if (lower.includes('/v/main/video') || lower.includes('/vd/') || lower.includes('/vdb/')) return 60;
  if (lower.includes('.mpd')) return 40;
  return 20;
}

export function useStreamMatrix(source, { enabled = true } = {}) {
  const providerConfig = useMemo(() => resolveProviderConfig(source), [source]);
  const [manifests, setManifests] = useState([]);
  const [audios, setAudios] = useState([]);
  const [subtitles, setSubtitles] = useState([]);
  const [serverApis, setServerApis] = useState([]);
  const [servers, setServers] = useState([]);
  const [lastCaptureAt, setLastCaptureAt] = useState(0);
  const seenPathsRef = useRef(new Set());

  const sourceKey = typeof source === 'string' ? source : String(source?.url || '');

  // Reset captured state whenever the user switches stream URL/source
  useEffect(() => {
    seenPathsRef.current = new Set();
    setManifests([]);
    setAudios([]);
    setSubtitles([]);
    setServerApis([]);
    setServers([]);
    setLastCaptureAt(0);
  }, [sourceKey]);

  useEffect(() => {
    if (!enabled || !sourceKey || !isNativeApk()) return undefined;
    let cancelled = false;

    const ingest = (events) => {
      if (!Array.isArray(events) || !events.length) return;
      const newManifests = [];
      const newAudios = [];
      const newSubtitles = [];
      const newApis = [];

      for (const ev of events) {
        if (!ev || ev.kind !== 'network' || !ev.url) continue;
        const url = String(ev.url);
        if (url.includes(NATIVE_PROXY_HOST)) continue;
        // Skip internal Soulstash backend calls
        if (/soulstash-light-backend|soulstash-backend|tmdb-proxy|thumbs\.vtt|\/thumbs\//i.test(url)) continue;

        const dedupeKey = normalizeDedupePath(url);
        if (seenPathsRef.current.has(dedupeKey)) continue;

        const lower = url.toLowerCase();
        const isAudioTrack = lower.includes('/audio/') || /audio.*\.m3u8/i.test(url);
        const isSubtitle =
          !isAudioTrack && (
            ev.tag === 'subtitle' ||
            lower.includes('/subs/') ||
            providerConfig.subtitlePatterns.some((re) => re.test(url)) ||
            /\.vtt(\?|$)|\.srt(\?|$)|\.ass(\?|$)/i.test(url)
          );
        const isManifest =
          !isSubtitle && !isAudioTrack && (
            ev.tag === 'manifest' ||
            providerConfig.manifestPatterns.some((re) => re.test(url)) ||
            /\.m3u8(\?|$)|\.mpd(\?|$)|master\.txt/i.test(url)
          );
        const isApi =
          !isManifest && !isSubtitle && !isAudioTrack &&
          providerConfig.serverApiPatterns.some((re) => re.test(url));

        if (!isManifest && !isAudioTrack && !isSubtitle && !isApi) continue;

        seenPathsRef.current.add(dedupeKey);
        const headers = ev.headers || {};
        const resolvedHeaders = {
          referer: headers.referer || providerConfig.requiredHeaders?.referer || '',
          origin: headers.origin || providerConfig.requiredHeaders?.origin || ''
        };

        if (isAudioTrack) {
          newAudios.push({
            url,
            label: dedupeKey.split('/').slice(-2).join('/') || 'Audio',
            headers: resolvedHeaders,
            ts: ev.ts || Date.now()
          });
        } else if (isSubtitle) {
          newSubtitles.push({
            url,
            proxiedUrl: /\.vtt(\?|$)|\.srt(\?|$)/i.test(url) ? buildNativeProxyUrl(url, resolvedHeaders) : '',
            label: cleanSubtitleLabel(url, seenPathsRef.current.size),
            headers: resolvedHeaders,
            ts: ev.ts || Date.now()
          });
        } else if (isManifest) {
          const score = scoreManifestUrl(url);
          if (score <= 0) continue;
          const matchedServer = matchServerForUrl(providerConfig, url);
          newManifests.push({
            url,
            dedupeKey,
            score,
            serverId: matchedServer?.id || 'default',
            serverLabel: matchedServer?.label || providerConfig.label,
            protocol: /\.mpd/i.test(url) ? 'dash' : 'hls',
            headers: resolvedHeaders,
            proxiedUrl: /\.mpd/i.test(url) ? url : buildNativeProxyUrl(url, resolvedHeaders),
            ts: ev.ts || Date.now()
          });
        } else if (isApi) {
          newApis.push({ url, ts: ev.ts || Date.now() });
        }
      }

      if (!newManifests.length && !newAudios.length && !newSubtitles.length && !newApis.length) return;
      setLastCaptureAt(Date.now());

      if (newManifests.length) {
        setManifests((prev) => {
          const map = new Map(prev.map((m) => [m.dedupeKey || normalizeDedupePath(m.url), m]));
          for (const m of newManifests) {
            const existing = map.get(m.dedupeKey);
            if (!existing || m.score >= existing.score) map.set(m.dedupeKey, m);
          }
          return Array.from(map.values()).sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 12);
        });
        setServers((prev) => {
          const map = new Map(prev.map((s) => [s.id, { ...s }]));
          for (const m of newManifests) {
            const existing = map.get(m.serverId) || {
              id: m.serverId,
              label: m.serverLabel,
              protocol: m.protocol,
              manifestUrl: m.url,
              proxiedUrl: m.proxiedUrl,
              manifestScore: m.score,
              headers: m.headers,
              supports: { quality: true, audio: providerConfig.capabilities?.audio ?? false, subtitle: true },
              qualities: [],
              audios: [],
              subtitles: []
            };
            // Always prefer higher-scoring master/playlist manifest over variant sub-playlists!
            if (!existing.manifestUrl || m.score > (existing.manifestScore || 0)) {
              existing.manifestUrl = m.url;
              existing.proxiedUrl = m.proxiedUrl;
              existing.manifestScore = m.score;
              existing.protocol = m.protocol;
              existing.headers = m.headers;
            }
            map.set(m.serverId, existing);
          }
          return Array.from(map.values()).sort((a, b) => (b.manifestScore || 0) - (a.manifestScore || 0));
        });
      }
      if (newAudios.length) {
        setAudios((prev) => [...prev, ...newAudios].slice(-12));
      }
      if (newSubtitles.length) {
        setSubtitles((prev) => [...prev, ...newSubtitles].slice(-16));
      }
      if (newApis.length) {
        setServerApis((prev) => [...prev, ...newApis].slice(-10));
      }
    };

    DevSniffer.setEnabled({ enabled: true }).catch(() => {});

    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await DevSniffer.getLogs({ drain: false });
        if (!cancelled && res?.events) ingest(res.events);
      } catch (_) {}
    };

    poll();
    const timer = window.setInterval(poll, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, sourceKey, providerConfig]);

  return useMemo(() => ({
    providerConfig,
    manifests,
    audios,
    subtitles,
    serverApis,
    servers,
    lastCaptureAt
  }), [providerConfig, manifests, audios, subtitles, serverApis, servers, lastCaptureAt]);
}
