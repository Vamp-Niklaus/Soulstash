// Live N-Dimensional Stream Matrix hook.
//
// Key upgrade in Beta.4 (from real VidBolt / VidRift / Vidly / Filmu / VIDOUT coredumps):
//   1) SYNTHESIZE .../v/main/master.m3u8 automatically whenever ANY /v/main/(video|audio|subs)/...
//      URL is captured! Verified HTTP 200 on api.vidbolt.cymru with Hindi/English/Tamil/Telugu/etc.
//      audio + 480p/720p/1080p video + subtitles!
//   2) Also capture direct .mp4 files (e.g. VidBolt Atlas on bcdnt.hakunaymatata.com) as playable servers.
//   3) Respect server priority (so working Alpha/Cymru/Rousav/Nexora/PWCloud beat flaky img.rousav.tech).
//   4) Deduplicate subtitles cleanly & give every server a friendly human label.

import { useEffect, useMemo, useRef, useState } from 'react';
import { DevSniffer, getCachedLocalProxyBaseUrl, isNativeApk, warmLocalProxyBaseUrl } from '../../utils/devMode.js';
import { matchServerForUrl, resolveProviderConfig } from './providerMatrix.js';

export const NATIVE_PROXY_HOST = '__soulstash_proxy__';

function isProxiedUrl(url) {
  return url.includes(NATIVE_PROXY_HOST) || /^https?:\/\/127\.0\.0\.1(?::\d+)?\//i.test(url);
}

/**
 * Rebind any cached/stale loopback proxy URL (e.g. http://127.0.0.1:36527/p?...)
 * onto the CURRENT running LocalStreamProxy ephemeral port so cached entries never
 * fail with net::ERR_CONNECTION_REFUSED after an app restart.
 */
export function rebindLocalProxyUrl(url) {
  const u = String(url || '');
  if (!u || !isNativeApk()) return u;
  const localBase = getCachedLocalProxyBaseUrl();
  if (!localBase) return u;
  if (/^https?:\/\/127\.0\.0\.1(?::\d+)?\/p\?/i.test(u)) {
    return u.replace(/^https?:\/\/127\.0\.0\.1(?::\d+)?/i, localBase);
  }
  if (u.includes(NATIVE_PROXY_HOST)) {
    const qIdx = u.indexOf('?');
    return qIdx >= 0 ? `${localBase}/p${u.slice(qIdx)}` : u;
  }
  return u;
}

/**
 * Canonical upstream media identity key (strips local proxy wrapper & volatile query tokens
 * like ?sign=&t= / ?Expires=) so if one server's MP4/HLS is rejected as the wrong movie
 * (e.g. 122m 2008 Twilight across VidBolt/Vidly/Filmu Atlas), all copies are rejected together.
 */
export function mediaIdentityKey(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  try {
    if (isProxiedUrl(u)) {
      const parsed = new URL(u);
      const inner = parsed.searchParams.get('u');
      if (inner) u = inner;
    }
    const up = new URL(u);
    return `${up.origin}${up.pathname}`.toLowerCase();
  } catch {
    return u.split('?')[0].toLowerCase();
  }
}

export function buildNoRefProxyUrl(targetUrl) {
  const u = String(targetUrl || '');
  if (!u || !isNativeApk()) return u;
  if (isProxiedUrl(u)) return rebindLocalProxyUrl(u);
  const params = new URLSearchParams();
  params.set('u', u);
  params.set('nr', '1');
  const localBase = getCachedLocalProxyBaseUrl();
  if (localBase) return `${localBase}/p?${params.toString()}`;
  return `https://${NATIVE_PROXY_HOST}/?${params.toString()}`;
}

export function buildNativeProxyUrl(targetUrl, headers = {}) {
  const u = String(targetUrl || '');
  if (!u || !isNativeApk()) return u;
  if (isProxiedUrl(u)) return rebindLocalProxyUrl(u);
  const referer = headers?.referer || headers?.Referer || '';
  const origin = headers?.origin || headers?.Origin || '';
  if (!referer && !origin) return u;
  const params = new URLSearchParams();
  params.set('u', u);
  if (referer) params.set('r', referer);
  if (origin) params.set('o', origin);
  const localBase = getCachedLocalProxyBaseUrl();
  if (localBase) return `${localBase}/p?${params.toString()}`;
  return `https://${NATIVE_PROXY_HOST}/?${params.toString()}`;
}

/**
 * Derive .../v/main/master.m3u8 from any captured variant/audio/subs sub-playlist URL.
 * STRICTLY requires an actual .m3u8 playlist URL on a non-img host so fMP4 init.mp4 segments
 * on img.vidbolt.cymru never create a bogus duplicate "Cymru (HLS)" server that 404s!
 */
export function synthesizeMasterManifestUrl(url) {
  const s = String(url || '');
  if (!/\.m3u8(\?|$)/i.test(s)) return null;
  if (/^https?:\/\/img\./i.test(s)) return null;
  const m = s.match(/^(https?:\/\/[^?]+?\/v\/main\/)(?:video|audio|subs)\//i);
  if (m) return `${m[1]}master.m3u8`;
  return null;
}

/** Parse #EXT-X-MEDIA:TYPE=AUDIO and #EXT-X-STREAM-INF lines from an #EXTM3U master playlist. */
export function parseHlsMasterMetadata(text) {
  const languages = [];
  const seenLangs = new Set();
  const qualities = [];
  const seenQuals = new Set();
  let hasSubtitles = false;

  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(t)) {
      const lang = (t.match(/LANGUAGE="([^"]+)"/i)?.[1] || '').toLowerCase();
      const name = t.match(/NAME="([^"]+)"/i)?.[1] || lang.toUpperCase() || 'Audio';
      const key = lang || name.toLowerCase();
      if (key && !seenLangs.has(key)) {
        seenLangs.add(key);
        languages.push({ code: lang || key, name });
      }
    } else if (t.startsWith('#EXT-X-MEDIA:') && /TYPE=SUBTITLES/i.test(t)) {
      hasSubtitles = true;
    } else if (t.startsWith('#EXT-X-STREAM-INF:')) {
      const res = t.match(/RESOLUTION=\d+x(\d+)/i)?.[1];
      if (res) {
        const h = Number(res);
        const label = h >= 2160 ? '4K' : `${h}p`;
        if (!seenQuals.has(label)) {
          seenQuals.add(label);
          qualities.push(label);
        }
      }
    }
  }
  qualities.sort((a, b) => (parseInt(b, 10) || 9999) - (parseInt(a, 10) || 9999));
  return { languages, qualities, hasSubtitles };
}

function cleanSubtitleLabel(url, index) {
  try {
    const u = new URL(url);
    const name = u.pathname.split('/').pop() || '';
    const suffixMatch = name.match(/_(eng|hin|spa|fre|ger|ita|por|rus|zho|ara|kor|jpn|tel|kan|mal|tam)\./i);
    if (suffixMatch) return suffixMatch[1].toUpperCase();
    const parts = u.pathname.split('/').filter(Boolean);
    const langHint = parts.find((p) => /^(en|hi|es|fr|de|ja|ko|pt|ru|ar|it|tr|id|th|vi|zh|ta|te|ml|kn)(-|$)/i.test(p));
    if (langHint) return langHint.toUpperCase();
    if (name && name.length <= 24) return name;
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
  if (lower.includes('master.m3u8') || lower.includes('master.txt') || lower.includes('/master')) return 120;
  if (lower.includes('playlist.m3u8') || lower.includes('index.m3u8')) return 85;
  if (lower.includes('.m3u8')) return 70;
  if (lower.includes('/v/main/video') || lower.includes('/vd/') || lower.includes('/vdb/')) return 60;
  if (lower.includes('.mp4')) return 55;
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

    const addManifestCandidate = (bucket, url, headers, ts) => {
      const lower = String(url || '').toLowerCase();
      // Hard reject fMP4 init segments and img.* segment CDNs so they never masquerade as manifests
      if (/init\.mp4|init-.*\.mp4|\/thumbs\//i.test(lower)) return;
      if (/^https?:\/\/img\./i.test(lower) && !/img1\.hscow\.com/i.test(lower)) return;
      const dedupeKey = normalizeDedupePath(url);
      const score = scoreManifestUrl(url);
      if (score <= 0) return;
      const matchedServer = matchServerForUrl(providerConfig, url);
      const proto = /\.mpd(\?|$)/i.test(url) ? 'dash' : /\.mp4(\?|$)/i.test(url) ? 'mp4' : 'hls';
      // Atlas MP4 (hakunaymatata.com) returns HTTP 429 if ANY Referer is sent!
      // Chromium <video> ignores referrerPolicy="no-referrer", so route MP4 through our native proxy with nr=1.
      const isNoRefMp4 = proto === 'mp4';
      bucket.push({
        url,
        dedupeKey,
        score,
        serverPriority: matchedServer?.priority ?? 60,
        serverId: matchedServer?.id || 'default',
        serverLabel: matchedServer?.label || providerConfig.label,
        protocol: proto,
        headers: isNoRefMp4 ? {} : headers,
        proxiedUrl: proto === 'hls' ? buildNativeProxyUrl(url, headers) : buildNoRefProxyUrl(url),
        ts
      });
    };

    const ingest = (events) => {
      if (!Array.isArray(events) || !events.length) return;
      const newManifests = [];
      const newAudios = [];
      const newSubtitles = [];
      const newApis = [];

      for (const ev of events) {
        if (!ev || ev.kind !== 'network' || !ev.url) continue;
        const url = String(ev.url);
        if (isProxiedUrl(url)) continue;
        if (/soulstash-light-backend|soulstash-backend|tmdb-proxy|graphql\.anilist\.co|thumbs\.vtt|\/thumbs\//i.test(url)) continue;

        const dedupeKey = normalizeDedupePath(url);
        if (seenPathsRef.current.has(dedupeKey)) continue;

        const lower = url.toLowerCase();
        const headers = ev.headers || {};
        const resolvedHeaders = {
          referer: headers.referer || providerConfig.requiredHeaders?.referer || '',
          origin: headers.origin || providerConfig.requiredHeaders?.origin || ''
        };

        // ALWAYS synthesize .../v/main/master.m3u8 if we see ANY sub-playlist (video/audio/subs)
        // This is what unlocks Hindi/English/Tamil/Telugu audio on VidBolt!
        const synthMaster = synthesizeMasterManifestUrl(url);
        if (synthMaster) {
          const synthKey = normalizeDedupePath(synthMaster);
          if (!seenPathsRef.current.has(synthKey)) {
            seenPathsRef.current.add(synthKey);
            addManifestCandidate(newManifests, synthMaster, resolvedHeaders, ev.ts || Date.now());
          }
        }

        const isAudioTrack = lower.includes('/audio/') || /audio.*\.m3u8/i.test(url);
        const isSubtitle =
          !isAudioTrack && (
            ev.tag === 'subtitle' ||
            lower.includes('/subs/') ||
            providerConfig.subtitlePatterns.some((re) => re.test(url)) ||
            /\.vtt(\?|$)|\.srt(\?|$)|\.ass(\?|$)/i.test(url)
          );
        const isDirectMp4 =
          !isSubtitle && !isAudioTrack &&
          /\.mp4(\?|$)/i.test(url) &&
          !/init-.*\.mp4|\/init\.mp4/i.test(url) &&
          ((providerConfig.mediaPatterns || []).some((re) => re.test(url)) || /hakunaymatata\.com/i.test(url));
        const isManifest =
          !isSubtitle && !isAudioTrack && !isDirectMp4 && (
            ev.tag === 'manifest' ||
            providerConfig.manifestPatterns.some((re) => re.test(url)) ||
            /\.m3u8(\?|$)|\.mpd(\?|$)|master\.txt/i.test(url)
          );
        const isApi =
          !isManifest && !isDirectMp4 && !isSubtitle && !isAudioTrack &&
          providerConfig.serverApiPatterns.some((re) => re.test(url));

        if (!isManifest && !isDirectMp4 && !isAudioTrack && !isSubtitle && !isApi) continue;

        seenPathsRef.current.add(dedupeKey);

        if (isAudioTrack) {
          newAudios.push({
            url,
            label: dedupeKey.split('/').slice(-2, -1)[0]?.toUpperCase() || 'Audio',
            headers: resolvedHeaders,
            ts: ev.ts || Date.now()
          });
        } else if (isSubtitle) {
          newSubtitles.push({
            url,
            proxiedUrl: /\.vtt(\?|$)/i.test(url) ? buildNativeProxyUrl(url, resolvedHeaders) : '',
            label: cleanSubtitleLabel(url, seenPathsRef.current.size),
            headers: resolvedHeaders,
            ts: ev.ts || Date.now()
          });
        } else if (isManifest || isDirectMp4) {
          addManifestCandidate(newManifests, url, resolvedHeaders, ev.ts || Date.now());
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
              priority: m.serverPriority,
              protocol: m.protocol,
              manifestUrl: m.url,
              proxiedUrl: m.proxiedUrl,
              manifestScore: m.score,
              headers: m.headers,
              supports: {
                quality: m.protocol === 'hls',
                audio: m.protocol === 'hls' && (providerConfig.capabilities?.audio ?? false),
                subtitle: true
              },
              qualities: [],
              audios: [],
              subtitles: []
            };
            // Always prefer higher-scoring master/playlist manifest (e.g. synthesized master.m3u8!)
            if (!existing.manifestUrl || m.score > (existing.manifestScore || 0)) {
              existing.manifestUrl = m.url;
              existing.proxiedUrl = m.proxiedUrl;
              existing.manifestScore = m.score;
              existing.protocol = m.protocol;
              existing.headers = m.headers;
            }
            existing.priority = Math.max(existing.priority || 0, m.serverPriority || 0);
            map.set(m.serverId, existing);
          }
          return Array.from(map.values()).sort((a, b) => {
            const pDiff = (b.priority || 0) - (a.priority || 0);
            if (pDiff !== 0) return pDiff;
            return (b.manifestScore || 0) - (a.manifestScore || 0);
          });
        });
      }
      if (newAudios.length) {
        setAudios((prev) => [...prev, ...newAudios].slice(-12));
      }
      if (newSubtitles.length) {
        setSubtitles((prev) => {
          const seen = new Set(prev.map((s) => s.label));
          const merged = [...prev];
          for (const s of newSubtitles) {
            if (!seen.has(s.label)) {
              seen.add(s.label);
              merged.push(s);
            }
          }
          return merged.slice(-16);
        });
      }
      if (newApis.length) {
        setServerApis((prev) => [...prev, ...newApis].slice(-10));
      }
    };

    DevSniffer.setEnabled({ enabled: true }).catch(() => {});
    warmLocalProxyBaseUrl().catch(() => {});
    const sessionStartTs = Date.now();
    // Wipe previous movie's captured network events so old .m3u8/.mp4 servers never leak into the new title.
    DevSniffer.clearLogs?.().catch(() => {});

    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await DevSniffer.getLogs({ drain: false });
        if (!cancelled && res?.events) {
          const fresh = res.events.filter((ev) => !ev?.ts || Number(ev.ts) >= sessionStartTs);
          if (fresh.length) ingest(fresh);
        }
      } catch (_) {}
    };

    poll();
    const timer = window.setInterval(poll, 1200);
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
