// Priority Parallel Multi-Source Stream Extractor & N-Dimensional Matrix Builder.
//
// Core rules:
//   1. Runs ALL available sources automatically in parallel (no waiting for user clicks).
//      - Anime priority tier 0 (equal): Gogo + VidBolt (including AniList/MAL variants)
//      - Non-anime priority tier 0 (equal): VidBolt + VidSrc PM
//      - Currently active source is boosted right behind tier 0 (or to the front on tap).
//   2. Uses up to 3 native Android WebView extractor slots (slot 0 dedicated to VidBolt Strategy A
//      while VidBolt is active, slots 1..2 for parallel non-VidBolt workers) PLUS direct JS fetch
//      for VIDOUT so servers, streams, and audio options populate as fast as possible.
//   3. Automatic retry: if a source fails to return any streams, retries up to MAX_FAILS (5) times
//      with short backoff before marking failed (manual Retry resets counter to 0).
//   4. Precision Matrix is HONEST: only marks ok=true when real streams actually resolved.
//   5. Tokens are never cached; metadata cache lasts 24h (signed URL freshness checked per entry).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  parseHlsMasterMetadata,
  rebindLocalProxyUrl
} from './useStreamMatrix.js';
import { getServerReliability, isLanguageLabel, normalizeLanguage, recordServerOutcome } from './precisionMatrix.js';
import { inferSubtitleLabel, isFakeSubtitleUrl } from '../../utils/subtitleUtils.js';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h metadata cache (never caches __vbTok)
const MAX_FAILS = 5;
const WORKER_SLOTS = [0, 1, 2];

function cacheKeyForRequest(request) {
  if (!request) return '';
  const id = request.tmdbId || request.kartoonsSlug || '';
  if (!id) return '';
  const type = request.mediaType || (request.seasonNumber ? 'tv' : 'movie');
  const s = Number(request.seasonNumber || 0) || 0;
  const e = Number(request.episodeNumber || 0) || 0;
  return `ss_extract_v7:${type}:${id}:${s}:${e}`;
}

function rebindEntryProxyUrls(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const manifestUrl = entry.manifestUrl || '';
  const headers = entry.headers || {};
  const isMp4 = entry.protocol === 'mp4' || /\.mp4(\?|$)/i.test(manifestUrl);
  const proxiedUrl = entry.proxiedUrl
    ? rebindLocalProxyUrl(entry.proxiedUrl)
    : (manifestUrl ? (isMp4 ? buildNoRefProxyUrl(manifestUrl) : buildNativeProxyUrl(manifestUrl, headers)) : '');
  const languages = Array.isArray(entry.languages)
    ? entry.languages.map((l) => {
      if (!l || typeof l !== 'object') return l;
      const lu = l.url || manifestUrl;
      const lMp4 = l.protocol === 'mp4' || /\.mp4(\?|$)/i.test(lu);
      const lp = l.proxiedUrl
        ? rebindLocalProxyUrl(l.proxiedUrl)
        : (lu ? (lMp4 ? buildNoRefProxyUrl(lu) : buildNativeProxyUrl(lu, headers)) : proxiedUrl);
      return { ...l, proxiedUrl: lp };
    })
    : [];
  return { ...entry, proxiedUrl, languages };
}

function readCache(key) {
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.entries)) return [];
    if (Date.now() - (parsed.ts || 0) > CACHE_TTL_MS) return [];
    return parsed.entries.map(rebindEntryProxyUrls);
  } catch {
    return [];
  }
}

function writeCache(key, entries) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), entries: entries.slice(0, 64) }));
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
    ['kisskh', 'Gamma']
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
      // Only treat real HLS manifests as direct streams (Watchout2025/hls now often returns hdplay4u.tv URLs
      // which fall through cleanly to the iframe extractor).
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

function isSkippableSource(src) {
  const u = String(src?.url || '').trim();
  if (!u || !u.startsWith('http')) return true;
  if (/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(u)) return true;
  if (/\.(m3u8|mp4)(\?|$)/i.test(u)) return true;
  const cfg = resolveProviderConfig(src);
  if (!cfg || cfg.captcha || cfg.id === 'generic' || cfg.id === 'kartoons') return true;
  return false;
}

function priorityTier(job, isAnime, activeUrl) {
  if (activeUrl && job.url === activeUrl) return 0;
  if (isAnime) {
    if (job.providerId === 'gogo' || job.providerId === 'vidbolt') return 0;
  } else {
    if (job.providerId === 'vidbolt' || job.providerId === 'hdplay4u' || job.providerId === 'vidsrc_pm' || job.providerId === 'vidrift' || job.providerId === 'cineverse' || job.providerId === 'vidout') return 0;
  }
  return 1;
}

function aggregateProviderState(prevMap, pid) {
  const entries = Object.values(prevMap).filter((v) => v && v.providerId === pid && v.isJob);
  if (!entries.length) return null;
  const totalCount = entries.reduce((sum, x) => sum + (Number(x.count) || 0), 0);
  if (entries.some((x) => x.state === 'loading')) {
    const active = entries.find((x) => x.state === 'loading');
    return { ...active, count: totalCount, isJob: false };
  }
  if (entries.some((x) => x.state === 'retrying')) {
    const ret = entries.find((x) => x.state === 'retrying');
    return { ...ret, count: totalCount, isJob: false };
  }
  if (entries.some((x) => x.state === 'done' && x.count > 0)) {
    const ok = entries.find((x) => x.state === 'done' && x.count > 0);
    return { ...ok, state: 'done', count: totalCount, isJob: false };
  }
  if (entries.some((x) => x.state === 'done')) {
    return { ...entries[0], state: 'done', count: totalCount, isJob: false };
  }
  if (entries.every((x) => x.state === 'failed')) {
    return { ...entries[0], state: 'failed', count: 0, isJob: false };
  }
  return { ...entries[0], state: 'idle', count: totalCount, isJob: false };
}

export function useBackgroundProber({ request, sources = [], activeUrl = '', isAnime = false, enabled = true, onProbeEvent = null }) {
  const cKey = useMemo(() => cacheKeyForRequest(request), [request]);
  const [probedEntries, setProbedEntries] = useState(() => readCache(cKey));
  // Ensure cached entries created on an earlier app launch rebind to the CURRENT ephemeral loopback port.
  useEffect(() => {
    if (!isNativeApk()) return undefined;
    let alive = true;
    warmLocalProxyBaseUrl().then((base) => {
      if (!alive || !base) return;
      setProbedEntries((prev) => {
        if (!prev?.length) return prev;
        let changed = false;
        const next = prev.map((e) => {
          const rebound = rebindEntryProxyUrls(e);
          if (rebound.proxiedUrl !== e.proxiedUrl) changed = true;
          return rebound;
        });
        return changed ? next : prev;
      });
    }).catch(() => {});
    return () => { alive = false; };
  }, [cKey]);
  const [probedSubtitles, setProbedSubtitles] = useState([]);
  const [probedThumbs, setProbedThumbs] = useState([]);
  const [sourceStates, setSourceStates] = useState({});
  const [probeStatus, setProbeStatus] = useState({ active: false, currentLabel: '', providerId: '', done: 0, total: 0 });

  const sessionRef = useRef(0);
  const busySlotsRef = useRef(new Map()); // slot -> jobKey
  const inFlightJobsRef = useRef(new Set()); // jobKey
  const doneJobsRef = useRef(new Set()); // jobKey
  const failCountsRef = useRef(new Map()); // jobKey -> count
  const retryTimersRef = useRef(new Map()); // jobKey -> timerId
  const retryAfterRef = useRef(new Map()); // jobKey -> epoch ms
  const jobsMapRef = useRef(new Map()); // jobKey -> job object
  const directVidoutStartedRef = useRef(false);
  const directVidoutDoneRef = useRef(false);
  const activeVidboltUrlRef = useRef('');

  const requestRef = useRef(request);
  const sourcesRef = useRef(sources);
  const activeUrlRef = useRef(activeUrl);
  const isAnimeRef = useRef(isAnime);
  const onProbeEventRef = useRef(onProbeEvent);
  const cKeyRef = useRef(cKey);
  requestRef.current = request;
  sourcesRef.current = sources;
  activeUrlRef.current = activeUrl;
  isAnimeRef.current = isAnime;
  onProbeEventRef.current = onProbeEvent;
  cKeyRef.current = cKey;

  const setJobState = useCallback((job, patch) => {
    if (!job?.url || !job?.providerId) return;
    setSourceStates((prev) => {
      const next = { ...prev };
      next[job.url] = {
        state: 'idle',
        providerId: job.providerId,
        isJob: true,
        count: 0,
        attempts: failCountsRef.current.get(job.key) || 0,
        maxAttempts: MAX_FAILS,
        note: '',
        error: '',
        ms: 0,
        dfsClicks: 0,
        ...(prev[job.url] || {}),
        ...patch,
        updatedAt: Date.now()
      };
      const agg = aggregateProviderState(next, job.providerId);
      if (agg) next[job.providerId] = agg;
      return next;
    });
  }, []);

  const updateProbeSummary = useCallback(() => {
    const total = jobsMapRef.current.size;
    const done = doneJobsRef.current.size;
    const running = inFlightJobsRef.current.size;
    const firstActiveKey = Array.from(inFlightJobsRef.current)[0];
    const firstJob = firstActiveKey ? jobsMapRef.current.get(firstActiveKey) : null;
    setProbeStatus({
      active: running > 0,
      currentLabel: firstJob?.label || '',
      providerId: firstJob?.providerId || '',
      done,
      total: Math.max(total, 1)
    });
  }, []);

  const mergeEntries = useCallback((newItems, expectedSession) => {
    if (!newItems?.length || sessionRef.current !== expectedSession) return;
    const targetCacheKey = cKeyRef.current;
    setProbedEntries((prev) => {
      if (sessionRef.current !== expectedSession) return prev;
      const map = new Map(prev.map((x) => [`${x.providerId}:${x.serverId}`, x]));
      for (const item of newItems) {
        const k = `${item.providerId}:${item.serverId}`;
        const prevItem = map.get(k);
        if (!prevItem) {
          map.set(k, item);
        } else {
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
      writeCache(targetCacheKey, next);
      return next;
    });
  }, []);

  const mergeSubtitles = useCallback((rawSubs, pid, expectedSession) => {
    if (!rawSubs?.length || sessionRef.current !== expectedSession) return;
    setProbedSubtitles((prev) => {
      const byUrl = new Map(prev.map((s) => [s.url, s]));
      let added = false;
      for (const sub of rawSubs) {
        const u = String(sub?.url || '').trim();
        if (!u || !u.startsWith('http') || byUrl.has(u) || isFakeSubtitleUrl(u)) continue;
        const headers = sub.referer ? { referer: sub.referer, origin: sub.origin || '' } : {};
        byUrl.set(u, {
          url: u,
          label: inferSubtitleLabel(sub),
          proxiedUrl: buildNativeProxyUrl(u, headers),
          providerId: pid
        });
        added = true;
      }
      if (!added) return prev;
      const counts = new Map();
      const all = Array.from(byUrl.values());
      for (const s of all) {
        const key = s.label.toLowerCase();
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const seenIdx = new Map();
      return all.map((s) => {
        const key = s.label.toLowerCase();
        if (counts.get(key) <= 1) return { ...s, displayLabel: s.label };
        const idx = (seenIdx.get(key) || 0) + 1;
        seenIdx.set(key, idx);
        return { ...s, displayLabel: `${s.label} ${idx}` };
      });
    });
  }, []);

  const pumpRef = useRef(() => {});

  const runJobOnSlot = useCallback((slot, job, expectedSession) => {
    const pid = job.providerId;
    const cfg = job.cfg;
    const timeoutMs = pid === 'vidbolt' ? 32000 : 14000;
    let settled = false;

    busySlotsRef.current.set(slot, job.key);
    inFlightJobsRef.current.add(job.key);
    if (pid === 'vidbolt') activeVidboltUrlRef.current = job.url;
    setJobState(job, {
      state: 'loading',
      note: failCountsRef.current.get(job.key) ? `retry-${(failCountsRef.current.get(job.key) || 0) + 1}` : 'loading',
      error: '',
      attempts: (failCountsRef.current.get(job.key) || 0) + 1,
      maxAttempts: MAX_FAILS
    });
    updateProbeSummary();

    const finishJob = (ok, patch = {}, failTag = '') => {
      window.clearTimeout(watchdogTimer);
      if (settled) return;
      settled = true;
      if (busySlotsRef.current.get(slot) === job.key) busySlotsRef.current.delete(slot);
      inFlightJobsRef.current.delete(job.key);
      if (sessionRef.current !== expectedSession) return;

      if (ok) {
        failCountsRef.current.delete(job.key);
        retryAfterRef.current.delete(job.key);
        doneJobsRef.current.add(job.key);
        setJobState(job, { state: 'done', ...patch, error: '', attempts: patch.attempts || 1 });
        updateProbeSummary();
        pumpRef.current();
        return;
      }

      const nextFails = (failCountsRef.current.get(job.key) || 0) + 1;
      failCountsRef.current.set(job.key, nextFails);
      if (nextFails < MAX_FAILS) {
        const delayMs = Math.min(1000 * nextFails, 4500);
        retryAfterRef.current.set(job.key, Date.now() + delayMs);
        setJobState(job, {
          state: 'retrying',
          ...patch,
          error: failTag || patch.error || 'retry',
          attempts: nextFails,
          maxAttempts: MAX_FAILS
        });
        const oldT = retryTimersRef.current.get(job.key);
        if (oldT) window.clearTimeout(oldT);
        const t = window.setTimeout(() => {
          retryTimersRef.current.delete(job.key);
          if (sessionRef.current === expectedSession) pumpRef.current();
        }, delayMs + 50);
        retryTimersRef.current.set(job.key, t);
      } else {
        retryAfterRef.current.delete(job.key);
        doneJobsRef.current.add(job.key);
        setJobState(job, {
          state: 'failed',
          ...patch,
          error: failTag || patch.error || 'no-stream',
          attempts: nextFails,
          maxAttempts: MAX_FAILS
        });
        onProbeEventRef.current?.({
          type: 'extract_err',
          provider: pid,
          url: job.url,
          err: failTag || patch.failStage || 'no_media_request',
          failStage: patch.failStage || failTag || 'no_media_request',
          finalFailure: true,
          attempts: nextFails,
          timeoutMs: patch.timeoutMs || timeoutMs,
          firstMediaMs: patch.firstMediaMs ?? -1,
          networkType: patch.networkType || '',
          webviewVersion: patch.webviewVersion || '',
          networkEvents: patch.networkEvents || [],
          timeline: patch.timeline || [],
          logs: patch.logs || [],
          detail: patch.detail || ''
        });
      }
      updateProbeSummary();
      pumpRef.current();
    };

    const watchdogTimer = window.setTimeout(() => {
      if (settled || sessionRef.current !== expectedSession) return;
      onProbeEventRef.current?.({ type: 'extract_err', provider: pid, url: job.url, err: 'watchdog', slot });
      cancelProviderExtraction('watchdog', slot);
      finishJob(false, { count: 0, note: 'watchdog' }, 'watchdog');
    }, timeoutMs + 3500);

    (async () => {
      try {
        await warmLocalProxyBaseUrl().catch(() => {});
        if (settled || sessionRef.current !== expectedSession) return;

        const curReq = requestRef.current;
        const isTv = curReq?.mediaType === 'tv' || Number(curReq?.seasonNumber || 0) > 0;
        onProbeEventRef.current?.({ type: 'extract_start', provider: pid, url: job.url, slot });

        const res = await extractProviderStreams({
          provider: pid,
          url: job.url,
          mediaType: isTv ? 'tv' : 'movie',
          tmdbId: curReq?.tmdbId || '',
          season: Number(curReq?.seasonNumber || 0) || 0,
          episode: Number(curReq?.episodeNumber || 0) || 0,
          timeoutMs,
          slot
        });
        if (settled || sessionRef.current !== expectedSession) return;

        const streams = Array.isArray(res?.streams) ? res.streams : [];
        const rawSubs = Array.isArray(res?.subtitles) ? res.subtitles : [];
        if (rawSubs.length > 0) mergeSubtitles(rawSubs, pid, expectedSession);
        const rawThumbs = Array.isArray(res?.thumbs) ? res.thumbs : [];
        if (rawThumbs.length > 0) {
          setProbedThumbs((prev) => {
            const seen = new Set(prev.map((t) => t.url));
            const added = [];
            for (const th of rawThumbs) {
              const tu = String(th?.url || '').trim();
              if (!tu || !tu.startsWith('http') || seen.has(tu)) continue;
              seen.add(tu);
              const headers = th.referer ? { referer: th.referer, origin: th.origin || '' } : {};
              added.push({ url: tu, proxiedUrl: buildNativeProxyUrl(tu, headers), providerId: pid });
            }
            return added.length ? [...prev, ...added].slice(0, 8) : prev;
          });
        }

        const logs = Array.isArray(res?.logs) ? res.logs : [];
        const networkEvents = Array.isArray(res?.networkEvents) ? res.networkEvents : [];
        const timeline = Array.isArray(res?.timeline) ? res.timeline : [];
        const failStage = String(res?.failStage || '');
        const serverOutcomes = Array.isArray(res?.serverOutcomes) ? res.serverOutcomes : [];
        const note = String(res?.note || '');
        const dfsClicks = Number(res?.dfsClicks || 0) || 0;
        const ms = Number(res?.elapsedMs || 0) || 0;
        const diagPatch = {
          failStage,
          networkEvents: networkEvents.slice(0, 40),
          timeline: timeline.slice(0, 40),
          logs: logs.slice(0, 40),
          timeoutMs: Number(res?.timeoutMs || timeoutMs) || timeoutMs,
          firstMediaMs: Number(res?.firstMediaMs ?? -1),
          networkType: String(res?.networkType || ''),
          webviewVersion: String(res?.webviewVersion || ''),
          detail: [
            failStage ? `stage=${failStage}` : '',
            res?.mainFrameError ? `err=${res.mainFrameError}` : '',
            res?.lastHttpStatus ? `http=${res.lastHttpStatus}` : '',
            `clicks=${dfsClicks}`,
            `ms=${ms}`
          ].filter(Boolean).join(' ')
        };

        for (const so of serverOutcomes) {
          if (!so?.serverId) continue;
          recordServerOutcome(pid, so.serverId, so.status || 'error', so.lastError || '', cKeyRef.current);
        }

        onProbeEventRef.current?.({
          type: 'extract_done',
          provider: pid,
          url: job.url,
          slot,
          count: streams.length,
          note,
          dfsClicks,
          ms,
          serverOutcomes,
          logs: logs.slice(0, 60)
        });

        const hasRealStreams = streams.length > 0 && note !== 'vb_fail' && note !== 'init_failed';
        if (!hasRealStreams) {
          const logStr = logs.join(' ');
          const failTag = failStage
            || (/http=404/i.test(logStr)
              ? 'manifest_http_404'
              : /http=429/i.test(logStr)
                ? 'manifest_http_429'
                : /http=403/i.test(logStr)
                  ? 'manifest_http_403'
                  : note === 'vb_fail'
                    ? 'vb_fail'
                    : note === 'timeout'
                      ? 'extraction_timeout'
                      : 'no_media_request');
          finishJob(false, { count: 0, note, ms, dfsClicks, ...diagPatch }, failTag);
          return;
        }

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
          const gogoCat = pid === 'gogo'
            ? (/category=dub/i.test(job.url) ? '-dub' : (/category=sub/i.test(job.url) ? '-sub' : ''))
            : '';
          const srvId = `${pid}-${srvLabel.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}${gogoCat}`;

          const langCandidate = st.language || (isLanguageLabel(candidateSrv) ? candidateSrv : '');
          const normLang = langCandidate ? normalizeLanguage(langCandidate, langCandidate) : null;
          const qualStr = st.quality ? String(st.quality).trim() : (proto === 'mp4' ? 'MP4' : '');

          let entry = grouped.get(srvId);
          if (!entry) {
            entry = {
              sourceUrl: job.url,
              sourceLabel: job.label || cfg.label,
              providerId: pid,
              serverId: srvId,
              serverLabel: srvLabel,
              protocol: proto,
              manifestUrl: rawUrl,
              proxiedUrl,
              headers,
              languages: [],
              qualities: [],
              hasSubtitles: false,
              freshUntil: Number(st.freshUntil || 0) || 0,
              probedAt: Date.now()
            };
            grouped.set(srvId, entry);
          }
          if (st.freshUntil && (!entry.freshUntil || Number(st.freshUntil) < entry.freshUntil)) {
            entry.freshUntil = Number(st.freshUntil);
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

        if (settled || sessionRef.current !== expectedSession) return;
        if (!serverOutcomes.length) {
          for (const entry of enrichedList) {
            recordServerOutcome(pid, entry.serverLabel, 'ok', '', cKeyRef.current);
          }
        }
        mergeEntries(enrichedList, expectedSession);
        finishJob(true, { count: enrichedList.length, note: note || 'ok', ms, dfsClicks });
      } catch (err) {
        if (!settled && sessionRef.current === expectedSession) {
          onProbeEventRef.current?.({ type: 'extract_err', provider: pid, url: job.url, err: String(err?.message || err) });
          finishJob(false, { count: 0, note: 'error' }, String(err?.message || err));
        }
      }
    })();
  }, [mergeEntries, mergeSubtitles, setJobState, updateProbeSummary]);

  const pumpQueue = useCallback(() => {
    if (!enabled || !isNativeApk()) return;
    const now = Date.now();
    const expectedSession = sessionRef.current;

    const allJobs = Array.from(jobsMapRef.current.values());
    const pending = allJobs.filter((j) => {
      if (doneJobsRef.current.has(j.key) || inFlightJobsRef.current.has(j.key)) return false;
      // Direct JS vidout runs separately first; only fall back to WebView if direct finished empty
      if (j.providerId === 'vidout' && !directVidoutDoneRef.current) return false;
      const ra = retryAfterRef.current.get(j.key) || 0;
      return ra <= now;
    });
    if (!pending.length) return;

    pending.sort((a, b) => {
      const ta = priorityTier(a, isAnimeRef.current, activeUrlRef.current);
      const tb = priorityTier(b, isAnimeRef.current, activeUrlRef.current);
      if (ta !== tb) return ta - tb;
      const fa = failCountsRef.current.get(a.key) || 0;
      const fb = failCountsRef.current.get(b.key) || 0;
      if (fa !== fb) return fa - fb; // fresh attempts before retries within the same tier
      return a.order - b.order;
    });

    const hasPendingVidbolt = pending.some((j) => j.providerId === 'vidbolt');

    for (const slot of WORKER_SLOTS) {
      if (busySlotsRef.current.has(slot)) continue;
      let pickIdx = -1;
      if (slot === 0) {
        // Reserve slot 0 for VidBolt (Strategy A bridge WebView) whenever a VidBolt job is pending
        pickIdx = pending.findIndex((j) => j.providerId === 'vidbolt');
        if (pickIdx < 0 && !hasPendingVidbolt) {
          pickIdx = pending.findIndex((j) => j.providerId !== 'vidbolt');
        }
      } else {
        // Worker slots 1 & 2 handle all non-VidBolt providers in parallel
        pickIdx = pending.findIndex((j) => j.providerId !== 'vidbolt');
      }
      if (pickIdx < 0) continue;
      const job = pending.splice(pickIdx, 1)[0];
      runJobOnSlot(slot, job, expectedSession);
    }
  }, [enabled, runJobOnSlot]);

  pumpRef.current = pumpQueue;

  // Reset queue & native slots when the media item (cKey) changes or on unmount
  useEffect(() => {
    const session = ++sessionRef.current;
    busySlotsRef.current.clear();
    inFlightJobsRef.current.clear();
    failCountsRef.current.clear();
    retryAfterRef.current.clear();
    jobsMapRef.current.clear();
    directVidoutStartedRef.current = false;
    directVidoutDoneRef.current = false;
    activeVidboltUrlRef.current = '';
    for (const t of retryTimersRef.current.values()) window.clearTimeout(t);
    retryTimersRef.current.clear();

    const cached = readCache(cKey);
    setProbedEntries(cached);
    setProbedSubtitles([]);
    setProbedThumbs([]);

    const now = Date.now();
    const byUrl = new Map();
    for (const e of cached) {
      if (!e?.sourceUrl) continue;
      if (!byUrl.has(e.sourceUrl)) byUrl.set(e.sourceUrl, []);
      byUrl.get(e.sourceUrl).push(e);
    }
    const freshDone = new Set();
    const initStates = {};
    for (const [sUrl, list] of byUrl.entries()) {
      const pid = list[0]?.providerId;
      const isSignedFresh = list.every((x) => {
        const fu = Number(x.freshUntil || 0);
        return fu > 0 ? fu > now : (now - Number(x.probedAt || 0)) < 20 * 60 * 1000;
      });
      const isComplete = list.length >= 2 || list.some((x) => (x.languages?.length || 0) >= 2);
      if (pid && isSignedFresh && isComplete) {
        freshDone.add(`${pid}|${sUrl}`);
      }
      initStates[sUrl] = {
        state: 'done',
        providerId: pid,
        isJob: true,
        count: list.length,
        attempts: 1,
        maxAttempts: MAX_FAILS,
        note: 'cached',
        error: '',
        ms: 0,
        dfsClicks: 0,
        updatedAt: now
      };
    }
    doneJobsRef.current = freshDone;
    setSourceStates(initStates);
    setProbeStatus({ active: false, currentLabel: '', providerId: '', done: 0, total: 1 });

    // Listen to live progressive Strategy A streams for VidBolt
    const onProgressiveLive = (e) => {
      const ev = e?.detail;
      if (!ev || ev.kind !== 'vb_srv_streams' || !Array.isArray(ev.streams) || !ev.streams.length) return;
      if (sessionRef.current !== session) return;
      const vbUrl = activeVidboltUrlRef.current || activeUrlRef.current;
      if (ev.sourceUrl && vbUrl && ev.sourceUrl !== vbUrl) return;
      if (ev.sourceUrl && !vbUrl) return;
      const sname = niceCapitalize(ev.serverName || ev.serverId || 'Server');
      const srvId = `vidbolt-${sname.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}`;
      const matchedSource = (sourcesRef.current || []).find((s) => s?.url === vbUrl);
      const langs = [];
      const quals = [];
      let firstProto = 'hls';
      let firstRaw = '';
      let firstProxied = '';
      let firstHeaders = {};
      for (const st of ev.streams) {
        const rawUrl = String(st?.url || '');
        if (!rawUrl) continue;
        const proto = st.protocol || (/\.mp4/i.test(rawUrl) ? 'mp4' : 'hls');
        if (proto === 'dash') continue;
        const isNoRef = Boolean(st.noReferer) || (proto === 'mp4' && /hakunaymatata/i.test(rawUrl));
        const headers = isNoRef ? {} : { referer: st.referer || '', origin: st.origin || '' };
        const proxiedUrl = proto === 'mp4' ? buildNoRefProxyUrl(rawUrl) : buildNativeProxyUrl(rawUrl, headers);
        if (!firstRaw) { firstRaw = rawUrl; firstProxied = proxiedUrl; firstProto = proto; firstHeaders = headers; }
        const q = st.quality ? String(st.quality).trim() : (proto === 'mp4' ? 'MP4' : '');
        if (q && !quals.includes(q)) quals.push(q);
        if (st.language) {
          const nl = normalizeLanguage(st.language, st.language);
          if (!langs.some((x) => `${x.code}:${x.quality || ''}` === `${nl.code}:${q}`)) {
            langs.push({ ...nl, quality: q || proto.toUpperCase(), url: rawUrl, proxiedUrl, protocol: proto });
          }
        }
      }
      if (!firstRaw) return;
      mergeEntries([{
        sourceUrl: vbUrl,
        sourceLabel: matchedSource?.label || 'VidBolt',
        providerId: 'vidbolt',
        serverId: srvId,
        serverLabel: sname,
        protocol: firstProto,
        manifestUrl: firstRaw,
        proxiedUrl: firstProxied,
        headers: firstHeaders,
        languages: langs,
        qualities: quals.sort((a, b) => qualityScore(b) - qualityScore(a)),
        hasSubtitles: false,
        freshUntil: Number(ev.freshUntil || 0) || 0,
        probedAt: Date.now()
      }], session);
    };
    window.addEventListener('soulstash:extractor-live', onProgressiveLive);

    return () => {
      window.removeEventListener('soulstash:extractor-live', onProgressiveLive);
      for (const t of retryTimersRef.current.values()) window.clearTimeout(t);
      retryTimersRef.current.clear();
      cancelProviderExtraction('session_cleanup', -1);
    };
  }, [cKey, mergeEntries]);

  // Register every source automatically and launch parallel extraction immediately (no waiting for clicks!)
  useEffect(() => {
    if (!enabled || !isNativeApk() || !sources.length) return;
    const expectedSession = sessionRef.current;

    let added = false;
    sources.forEach((src, idx) => {
      if (isSkippableSource(src)) return;
      const cfg = resolveProviderConfig(src);
      const pid = cfg.id;
      const url = String(src.url).trim();
      const key = `${pid}|${url}`;
      if (!jobsMapRef.current.has(key)) {
        jobsMapRef.current.set(key, {
          key,
          providerId: pid,
          cfg,
          url,
          label: src.label || cfg.label,
          order: idx
        });
        added = true;
      }
    });

    // Fire VIDOUT direct JS API in parallel (0 WebView slots needed)
    const vidoutJob = Array.from(jobsMapRef.current.values()).find((j) => j.providerId === 'vidout');
    if (vidoutJob && !directVidoutStartedRef.current && !doneJobsRef.current.has(vidoutJob.key)) {
      directVidoutStartedRef.current = true;
      setJobState(vidoutJob, { state: 'loading', note: 'direct' });
      (async () => {
        try {
          await warmLocalProxyBaseUrl().catch(() => {});
          const items = await extractVidoutDirect(requestRef.current);
          if (sessionRef.current !== expectedSession) return;
          if (items.length) {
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
            if (sessionRef.current !== expectedSession) return;
            mergeEntries(enriched, expectedSession);
            doneJobsRef.current.add(vidoutJob.key);
            directVidoutDoneRef.current = true;
            setJobState(vidoutJob, { state: 'done', count: enriched.length, note: 'direct_ok', error: '', attempts: 1 });
            updateProbeSummary();
            return;
          }
        } catch { /* fall through to WebView slot */ }
        if (sessionRef.current !== expectedSession) return;
        directVidoutDoneRef.current = true;
        setJobState(vidoutJob, { state: 'idle', note: 'fallback_wv' });
        pumpRef.current();
      })();
    }

    if (added) updateProbeSummary();
    pumpQueue();
  }, [enabled, sources, activeUrl, isAnime, mergeEntries, pumpQueue, setJobState, updateProbeSummary]);

  const retrySource = useCallback((target) => {
    const targetUrl = typeof target === 'object' ? String(target?.url || '') : '';
    const pid = typeof target === 'string'
      ? target
      : (target ? resolveProviderConfig(target).id : resolveProviderConfig(activeUrlRef.current).id);
    const matching = Array.from(jobsMapRef.current.values()).filter((j) =>
      targetUrl ? j.url === targetUrl : j.providerId === pid
    );
    for (const job of matching) {
      failCountsRef.current.delete(job.key);
      retryAfterRef.current.delete(job.key);
      doneJobsRef.current.delete(job.key);
      const t = retryTimersRef.current.get(job.key);
      if (t) {
        window.clearTimeout(t);
        retryTimersRef.current.delete(job.key);
      }
      job.order = -1; // jump to front of next available slot
      setJobState(job, { state: 'idle', error: '', note: '', attempts: 0 });
    }
    pumpRef.current();
  }, [setJobState]);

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
    probedSubtitles,
    probedThumbs,
    probeStatus,
    sourceStates,
    retrySource,
    probeIframeUrl: ''
  };
}
