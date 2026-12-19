// Live N-Dimensional Stream Matrix hook.
//
// Listens to captured network events from the native Android WebView (DevSnifferPlugin)
// for the currently loaded stream, classifies them using PROVIDER_MATRIX, and constructs
// a live matrix:
//   provider -> servers[] -> { id, label, protocol, manifestUrl, headers, subtitles[], qualities[], audios[] }
//
// On web/desktop (where cross-origin iframe sniffing isn't available), it still returns
// the static provider knowledge from PROVIDER_MATRIX so the Factory works identically everywhere.

import { useEffect, useMemo, useRef, useState } from 'react';
import { DevSniffer, isNativeApk } from '../../utils/devMode.js';
import { matchServerForUrl, resolveProviderConfig } from './providerMatrix.js';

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

export function useStreamMatrix(source, { enabled = true } = {}) {
  const providerConfig = useMemo(() => resolveProviderConfig(source), [source]);
  const [manifests, setManifests] = useState([]);
  const [subtitles, setSubtitles] = useState([]);
  const [serverApis, setServerApis] = useState([]);
  const [servers, setServers] = useState([]);
  const [lastCaptureAt, setLastCaptureAt] = useState(0);
  const seenUrlsRef = useRef(new Set());

  const sourceKey = typeof source === 'string' ? source : String(source?.url || '');

  // Reset captured state whenever the user switches stream URL/source
  useEffect(() => {
    seenUrlsRef.current = new Set();
    setManifests([]);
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
      const newSubtitles = [];
      const newApis = [];

      for (const ev of events) {
        if (!ev || ev.kind !== 'network' || !ev.url) continue;
        const url = String(ev.url);
        if (seenUrlsRef.current.has(url)) continue;

        const isManifest =
          ev.tag === 'manifest' ||
          providerConfig.manifestPatterns.some((re) => re.test(url)) ||
          /\.m3u8|\.mpd/i.test(url);
        const isSubtitle =
          ev.tag === 'subtitle' ||
          providerConfig.subtitlePatterns.some((re) => re.test(url)) ||
          /\.vtt|\.srt|\.ass/i.test(url);
        const isApi =
          providerConfig.serverApiPatterns.some((re) => re.test(url));

        if (!isManifest && !isSubtitle && !isApi) continue;
        // Skip internal Soulstash backend calls
        if (/soulstash-light-backend|soulstash-backend|tmdb-proxy/i.test(url)) continue;

        seenUrlsRef.current.add(url);
        const headers = ev.headers || {};

        if (isManifest && !/\/thumbs\/|thumbs\.vtt/i.test(url)) {
          const matchedServer = matchServerForUrl(providerConfig, url);
          newManifests.push({
            url,
            serverId: matchedServer?.id || 'default',
            serverLabel: matchedServer?.label || providerConfig.label,
            protocol: /\.mpd/i.test(url) ? 'dash' : 'hls',
            headers: {
              referer: headers.referer || providerConfig.requiredHeaders?.referer || '',
              origin: headers.origin || providerConfig.requiredHeaders?.origin || ''
            },
            ts: ev.ts || Date.now()
          });
        } else if (isSubtitle && !/thumbs\.vtt/i.test(url)) {
          newSubtitles.push({
            url,
            label: cleanSubtitleLabel(url, seenUrlsRef.current.size),
            ts: ev.ts || Date.now()
          });
        } else if (isApi) {
          newApis.push({ url, ts: ev.ts || Date.now() });
        }
      }

      if (!newManifests.length && !newSubtitles.length && !newApis.length) return;
      setLastCaptureAt(Date.now());
      if (newManifests.length) {
        setManifests((prev) => [...prev, ...newManifests].slice(-20));
        setServers((prev) => {
          const map = new Map(prev.map((s) => [s.id, { ...s }]));
          for (const m of newManifests) {
            const existing = map.get(m.serverId) || {
              id: m.serverId,
              label: m.serverLabel,
              protocol: m.protocol,
              manifestUrl: m.url,
              headers: m.headers,
              supports: { quality: true, audio: providerConfig.capabilities?.audio ?? false, subtitle: true },
              qualities: [],
              audios: [],
              subtitles: []
            };
            // Prefer master/playlist manifests over individual video/audio chunk playlists
            if (!existing.manifestUrl || /master|\.m3u8|\.mpd/i.test(m.url)) {
              existing.manifestUrl = m.url;
            }
            existing.protocol = m.protocol;
            existing.headers = m.headers;
            map.set(m.serverId, existing);
          }
          return Array.from(map.values());
        });
      }
      if (newSubtitles.length) {
        setSubtitles((prev) => [...prev, ...newSubtitles].slice(-20));
      }
      if (newApis.length) {
        setServerApis((prev) => [...prev, ...newApis].slice(-20));
      }
    };

    // Enable passive capture without draining if DevSniffer is used by admin dump button:
    // we poll with drain=false and dedupe via seenUrlsRef so admin dumps stay intact!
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
    subtitles,
    serverApis,
    servers,
    lastCaptureAt
  }), [providerConfig, manifests, subtitles, serverApis, servers, lastCaptureAt]);
}
