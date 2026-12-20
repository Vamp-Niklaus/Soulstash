// Per-Source Stream Extractor State Machine & N-Dimensional Matrix Builder (Beta.13).
//
// Core rules:
//   1. ONE source at a time: only the currently selected source runs (idle -> loading -> done | failed).
//      NO auto-advancing through other sources. "Others" displays cached results only.
//   2. Tapping another source starts extraction for that source; failed sources expose Retry.
//   3. Precision Matrix is HONEST: only marks ok=true when real streams actually resolved.
//      404 / 403 / 429 / vb_fail / timeout-with-0-streams are all recorded as fail.
//   4. Tokens are never cached; server list/metadata cache lasts 30m so signed URLs stay fresh.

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
  parseHlsMasterMetadata
} from './useStreamMatrix.js';
import { getServerReliability, isLanguageLabel, normalizeLanguage, recordServerOutcome } from './precisionMatrix.js';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h metadata cache (never caches __vbTok)
const PROBE_START_DELAY_MS = 250;

function cacheKeyForRequest(request) {
  if (!request) return '';
  const id = request.tmdbId || request.kartoonsSlug || '';
  if (!id) return '';
  const type = request.mediaType || (request.seasonNumber ? 'tv' : 'movie');
  const s = Number(request.seasonNumber || 0) || 0;
  const e = Number(request.episodeNumber || 0) || 0;
  return `ss_extract_v6:${type}:${id}:${s}:${e}`;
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
  const [probedSubtitles, setProbedSubtitles] = useState([]);
  const [sourceStates, setSourceStates] = useState({});
  const [probeStatus, setProbeStatus] = useState({ active: false, currentLabel: '', providerId: '', done: 0, total: 1 });
  const [retryNonce, setRetryNonce] = useState(0);

  const inFlightRef = useRef(new Set());
  const doneProvidersRef = useRef(new Set());
  const runSeqRef = useRef(0);
  const requestRef = useRef(request);
  const sourcesRef = useRef(sources);
  const activeCfgRef = useRef(null);
  const onProbeEventRef = useRef(onProbeEvent);
  requestRef.current = request;
  sourcesRef.current = sources;
  onProbeEventRef.current = onProbeEvent;

  useEffect(() => {
    const cached = readCache(cKey);
    setProbedEntries(cached);
    setProbedSubtitles([]);
    inFlightRef.current.clear();
    const now = Date.now();
    const byProv = new Map();
    for (const e of cached) {
      if (!e?.providerId) continue;
      if (!byProv.has(e.providerId)) byProv.set(e.providerId, []);
      byProv.get(e.providerId).push(e);
    }
    const freshDone = new Set();
    const initStates = {};
    for (const [pid, list] of byProv.entries()) {
      const isSignedFresh = list.every((x) => {
        const fu = Number(x.freshUntil || 0);
        return fu > 0 ? fu > now : (now - Number(x.probedAt || 0)) < 20 * 60 * 1000;
      });
      const isComplete = list.length >= 2 || list.some((x) => (x.languages?.length || 0) >= 2);
      if (isSignedFresh && isComplete) freshDone.add(pid);
      initStates[pid] = { state: 'done', count: list.length, note: 'cached', error: '', ms: 0, dfsClicks: 0, updatedAt: now };
    }
    doneProvidersRef.current = freshDone;
    setSourceStates(initStates);
    setProbeStatus({ active: false, currentLabel: '', providerId: '', done: 0, total: 1 });
  }, [cKey]);

  const setOneState = useCallback((providerId, patch) => {
    if (!providerId) return;
    setSourceStates((prev) => ({
      ...prev,
      [providerId]: {
        state: 'idle',
        count: 0,
        note: '',
        error: '',
        ms: 0,
        dfsClicks: 0,
        ...(prev[providerId] || {}),
        ...patch,
        updatedAt: Date.now()
      }
    }));
  }, []);

  const retrySource = useCallback((target) => {
    const pid = typeof target === 'string'
      ? target
      : (target ? resolveProviderConfig(target).id : resolveProviderConfig(activeUrl).id);
    if (!pid) return;
    inFlightRef.current.delete(`${cKey}|${pid}`);
    doneProvidersRef.current.delete(pid);
    setOneState(pid, { state: 'idle', error: '', note: '' });
    setRetryNonce((n) => n + 1);
  }, [activeUrl, cKey, setOneState]);

  const activeCfg = useMemo(() => (activeUrl ? resolveProviderConfig(activeUrl) : null), [activeUrl]);
  activeCfgRef.current = activeCfg;
  const activeRunKey = useMemo(() => {
    if (!enabled || !isNativeApk() || !activeUrl || !activeCfg) return '';
    return `${cKey}|${activeCfg.id}|${activeUrl}|r${retryNonce}`;
  }, [enabled, cKey, activeCfg, activeUrl, retryNonce]);

  useEffect(() => {
    const cfg = activeCfgRef.current;
    if (!activeRunKey || !enabled || !isNativeApk() || !cfg) return undefined;
    if (cfg.captcha || cfg.id === 'generic' || cfg.id === 'kartoons') return undefined;

    const pid = cfg.id;
    const flightKey = `${cKey}|${pid}`;
    if (inFlightRef.current.has(flightKey) || doneProvidersRef.current.has(pid)) return undefined;

    let cancelled = false;
    let settled = false;
    let startTimer = 0;
    let watchdogTimer = 0;
    const runSeq = ++runSeqRef.current;
    const timeoutMs = pid === 'vidbolt' ? 36000 : 15000;

    inFlightRef.current.add(flightKey);
    setOneState(pid, { state: 'loading', error: '', note: 'loading' });
    setProbeStatus({ active: true, currentLabel: cfg.label, providerId: pid, done: 0, total: 1 });

    const finishRun = (state, patch = {}, addToDone = true) => {
      window.clearTimeout(watchdogTimer);
      if (runSeqRef.current !== runSeq) {
        onProbeEventRef.current?.({ type: 'stale_result', provider: pid, runSeq, currentSeq: runSeqRef.current });
        return;
      }
      if (settled) return;
      settled = true;
      inFlightRef.current.delete(flightKey);
      if (addToDone) doneProvidersRef.current.add(pid);
      setOneState(pid, { state, ...patch });
      setProbeStatus({ active: false, currentLabel: '', providerId: pid, done: 1, total: 1 });
    };

    watchdogTimer = window.setTimeout(() => {
      if (cancelled || settled) return;
      onProbeEventRef.current?.({ type: 'extract_err', provider: pid, err: 'watchdog' });
      cancelProviderExtraction('watchdog');
      finishRun('failed', { count: 0, note: 'watchdog', error: 'watchdog' }, true);
    }, timeoutMs + 3000);

    const mergeEntries = (newItems) => {
      if (!newItems.length || cancelled || runSeqRef.current !== runSeq) return;
      setProbedEntries((prev) => {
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
        writeCache(cKey, next);
        return next;
      });
    };

    const onProgressiveLive = (e) => {
      const ev = e?.detail;
      if (!ev || ev.kind !== 'vb_srv_streams' || !Array.isArray(ev.streams) || !ev.streams.length) return;
      if (cancelled || runSeqRef.current !== runSeq || pid !== 'vidbolt') return;
      const sname = niceCapitalize(ev.serverName || ev.serverId || 'Server');
      const srvId = `vidbolt-${sname.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}`;
      const matchedSource = (sourcesRef.current || []).find((s) => s?.url === activeUrl);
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
        sourceUrl: activeUrl,
        sourceLabel: matchedSource?.label || cfg.label,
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
      }]);
    };
    window.addEventListener('soulstash:extractor-live', onProgressiveLive);

    const runSingleSource = async () => {
      await warmLocalProxyBaseUrl().catch(() => {});
      if (cancelled || runSeqRef.current !== runSeq) return;

      const curReq = requestRef.current;
      const curSources = sourcesRef.current || [];
      onProbeEventRef.current?.({ type: 'extract_start', provider: pid, url: activeUrl, runSeq });

      // Special instant direct API engine when user selects VIDOUT;
      // if Watchout2025 GitHub returns 404/empty (as seen in beta.16), fall through to WebView/wecollege.net!
      if (pid === 'vidout') {
        try {
          const items = await extractVidoutDirect(curReq);
          if (cancelled || runSeqRef.current !== runSeq) return;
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
            mergeEntries(enriched);
            onProbeEventRef.current?.({ type: 'extract_done', provider: pid, count: enriched.length, note: 'direct_ok', ms: 0, logs: [`vidout_direct:ok=${enriched.length}`] });
            finishRun('done', { count: enriched.length, note: 'direct_ok', error: '' }, true);
            return;
          }
          onProbeEventRef.current?.({ type: 'vidout_fallback_wv', provider: pid, logs: ['vidout_direct:empty->falling_back_to_webview'] });
        } catch {
          // fall through to WebView extractor
        }
      }

      // Single-source extractor run (NO auto-advance to other sources!)
      try {
        const isTv = curReq?.mediaType === 'tv' || Number(curReq?.seasonNumber || 0) > 0;
        const matchedSource = curSources.find((s) => s?.url === activeUrl);
        const res = await extractProviderStreams({
          provider: pid,
          url: activeUrl,
          mediaType: isTv ? 'tv' : 'movie',
          tmdbId: curReq?.tmdbId || '',
          season: Number(curReq?.seasonNumber || 0) || 0,
          episode: Number(curReq?.episodeNumber || 0) || 0,
          timeoutMs
        });
        if (cancelled || runSeqRef.current !== runSeq) return;

        const streams = Array.isArray(res?.streams) ? res.streams : [];
        const rawSubs = Array.isArray(res?.subtitles) ? res.subtitles : [];
        if (rawSubs.length > 0 && !cancelled && runSeqRef.current === runSeq) {
          setProbedSubtitles((prev) => {
            const byUrl = new Map(prev.map((s) => [s.url, s]));
            for (const sub of rawSubs) {
              const u = String(sub?.url || '').trim();
              if (!u || !u.startsWith('http') || byUrl.has(u)) continue;
              const headers = sub.referer ? { referer: sub.referer, origin: sub.origin || '' } : {};
              byUrl.set(u, {
                url: u,
                label: String(sub.label || sub.language || 'Subtitle').trim(),
                proxiedUrl: buildNativeProxyUrl(u, headers),
                providerId: pid
              });
            }
            // Number duplicate labels cleanly: "English 1", "English 2", ...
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
        }
        const logs = Array.isArray(res?.logs) ? res.logs : [];
        const serverOutcomes = Array.isArray(res?.serverOutcomes) ? res.serverOutcomes : [];
        const note = String(res?.note || '');
        const dfsClicks = Number(res?.dfsClicks || 0) || 0;
        const ms = Number(res?.elapsedMs || 0) || 0;

        // WP6: record exact per-server outcomes (ok / empty / blocked / timeout / error), never fake ':extractor'
        for (const so of serverOutcomes) {
          if (!so?.serverId) continue;
          recordServerOutcome(pid, so.serverId, so.status || 'error', so.lastError || '', cKey);
        }

        onProbeEventRef.current?.({
          type: 'extract_done',
          provider: pid,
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
          const failTag = /http=404/i.test(logStr)
            ? 'http-404'
            : /http=429/i.test(logStr)
              ? 'rate-429'
              : /http=403/i.test(logStr)
                ? 'blocked-403'
                : note === 'vb_fail'
                  ? 'vb-fail'
                  : note === 'timeout'
                    ? 'timeout'
                    : 'no-stream';
          finishRun('failed', { count: 0, note, error: failTag, ms, dfsClicks }, true);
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
          const srvId = `${pid}-${srvLabel.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'main'}`;

          const langCandidate = st.language || (isLanguageLabel(candidateSrv) ? candidateSrv : '');
          const normLang = langCandidate ? normalizeLanguage(langCandidate, langCandidate) : null;
          const qualStr = st.quality ? String(st.quality).trim() : (proto === 'mp4' ? 'MP4' : '');

          let entry = grouped.get(srvId);
          if (!entry) {
            entry = {
              sourceUrl: activeUrl,
              sourceLabel: matchedSource?.label || cfg.label,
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

        if (cancelled || runSeqRef.current !== runSeq) return;
        // Record per-server ok only for non-VidBolt (or when native didn't emit explicit serverOutcomes)
        if (!serverOutcomes.length) {
          for (const entry of enrichedList) {
            recordServerOutcome(pid, entry.serverLabel, 'ok', '', cKey);
          }
        }
        mergeEntries(enrichedList);
        finishRun('done', { count: enrichedList.length, note: note || 'ok', error: '', ms, dfsClicks }, true);
      } catch (err) {
        if (!cancelled && runSeqRef.current === runSeq) {
          onProbeEventRef.current?.({ type: 'extract_err', provider: pid, err: String(err?.message || err) });
          finishRun('failed', { count: 0, note: 'error', error: String(err?.message || err) }, true);
        }
      }
    };

    startTimer = window.setTimeout(() => {
      if (!cancelled && runSeqRef.current === runSeq) runSingleSource();
    }, PROBE_START_DELAY_MS);

    return () => {
      cancelled = true;
      window.removeEventListener('soulstash:extractor-live', onProgressiveLive);
      window.clearTimeout(startTimer);
      window.clearTimeout(watchdogTimer);
      if (!settled) {
        inFlightRef.current.delete(flightKey);
        cancelProviderExtraction('effect_cleanup');
        setOneState(pid, { state: 'idle', note: 'cancelled' });
      }
    };
  }, [activeRunKey, cKey, enabled]);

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
    probeStatus,
    sourceStates,
    retrySource,
    probeIframeUrl: ''
  };
}
