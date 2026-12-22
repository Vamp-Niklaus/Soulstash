import { useEffect, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';

const NativeCast = registerPlugin('CastPlugin');

const DEFAULT_STATE = {
  available: Capacitor.isNativePlatform(),
  castAvailable: false,
  connected: false,
  protocol: 'none', // none | chromecast | dlna | web
  deviceName: '',
  state: 'idle', // idle | connecting | buffering | playing | paused | ended | error
  title: '',
  url: '',
  error: '',
  position: 0,
  duration: 0,
  volume: 1,
  muted: false,
  isWifi: true,
  lanIp: ''
};

let currentState = { ...DEFAULT_STATE };
let currentDevices = [];
const stateListeners = new Set();
const deviceListeners = new Set();
let nativeSubscribed = false;
let webCastLoading = null;

function setState(patch) {
  currentState = { ...currentState, ...patch };
  stateListeners.forEach((fn) => {
    try { fn(currentState); } catch {}
  });
}

function setDevices(list, meta = {}) {
  currentDevices = Array.isArray(list) ? list : [];
  if (typeof meta.isWifi === 'boolean' || typeof meta.castAvailable === 'boolean') {
    setState({
      ...(typeof meta.isWifi === 'boolean' ? { isWifi: meta.isWifi } : {}),
      ...(typeof meta.castAvailable === 'boolean' ? { castAvailable: meta.castAvailable } : {})
    });
  }
  deviceListeners.forEach((fn) => {
    try { fn(currentDevices); } catch {}
  });
}

function ensureNativeListeners() {
  if (!Capacitor.isNativePlatform() || nativeSubscribed) return;
  nativeSubscribed = true;
  try {
    NativeCast.addListener('castState', (ev) => {
      if (ev && typeof ev === 'object') setState(ev);
    }).catch(() => {});
    NativeCast.addListener('castDevices', (ev) => {
      if (ev && Array.isArray(ev.devices)) {
        setDevices(ev.devices, { isWifi: ev.isWifi, castAvailable: ev.castAvailable });
      }
    }).catch(() => {});
    NativeCast.getState().then((st) => {
      if (st && typeof st === 'object') setState(st);
    }).catch(() => {});
  } catch {}
}

export function isNativeCastPlatform() {
  return Capacitor.isNativePlatform();
}

export function extractCastStreamParams(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return { url: '', referer: '', origin: '', noRef: false, mimeType: '' };
  try {
    const parsed = new URL(input, window.location.origin);
    const host = (parsed.hostname || '').toLowerCase();
    const isProxy = (host === '127.0.0.1' || host === 'localhost' || host === '__soulstash_proxy__') && parsed.pathname === '/p';
    const realUrl = isProxy ? (parsed.searchParams.get('u') || input) : input;
    const noRef = isProxy && parsed.searchParams.get('nr') === '1';
    const referer = !noRef && isProxy ? (parsed.searchParams.get('r') || '') : '';
    const origin = !noRef && isProxy ? (parsed.searchParams.get('o') || '') : '';
    const lower = realUrl.toLowerCase();
    let mimeType = '';
    if (lower.includes('.m3u8') || lower.includes('.m3u') || lower.includes('/playlist/') || lower.includes('master.txt')) {
      mimeType = 'application/x-mpegURL';
    } else if (lower.includes('.mp4') || lower.includes('.m4v')) {
      mimeType = 'video/mp4';
    } else if (lower.includes('.webm')) {
      mimeType = 'video/webm';
    } else if (lower.includes('.mkv')) {
      mimeType = 'video/x-matroska';
    } else if (lower.includes('.mov')) {
      mimeType = 'video/quicktime';
    } else if (lower.includes('.m3v')) {
      // .m3v may be either a playlist or video stream; let proxy sniff #EXTM3U if needed.
      mimeType = '';
    }
    return { url: realUrl, referer, origin, noRef, mimeType };
  } catch {
    return { url: input, referer: '', origin: '', noRef: false, mimeType: '' };
  }
}

export function normalizeCastSubtitles(subtitles = []) {
  if (!Array.isArray(subtitles)) return [];
  const seen = new Set();
  const out = [];
  for (const s of subtitles) {
    const raw = String(s?.url || s?.file || s?.src || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push({
      url: raw,
      label: String(s?.label || s?.name || s?.lang || 'Subtitle'),
      lang: String(s?.lang || s?.language || 'en').slice(0, 8)
    });
    if (out.length >= 12) break;
  }
  return out;
}

export function getCastState() {
  return currentState;
}

export function useCastState() {
  const [state, setLocalState] = useState(currentState);
  useEffect(() => {
    ensureNativeListeners();
    setLocalState(currentState);
    stateListeners.add(setLocalState);
    return () => stateListeners.delete(setLocalState);
  }, []);
  return state;
}

export function useCastDevices() {
  const [devices, setLocalDevices] = useState(currentDevices);
  useEffect(() => {
    ensureNativeListeners();
    setLocalDevices(currentDevices);
    deviceListeners.add(setLocalDevices);
    return () => deviceListeners.delete(setLocalDevices);
  }, []);
  return devices;
}

export async function discoverCastDevices() {
  if (!Capacitor.isNativePlatform()) return { devices: [], isWifi: true, castAvailable: false };
  ensureNativeListeners();
  const res = await NativeCast.discoverDevices();
  if (res?.devices) {
    setDevices(res.devices, { isWifi: res.isWifi, castAvailable: res.castAvailable });
  }
  return res || { devices: [], isWifi: true, castAvailable: false };
}

export async function connectAndCast({ deviceId, protocol, url, title, subtitle, poster, position = 0, subtitles = [] }) {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('Use browser Cast button on web');
  }
  ensureNativeListeners();
  const extracted = extractCastStreamParams(url);
  if (!extracted.url) throw new Error('No castable stream URL available');
  const res = await NativeCast.connectAndCast({
    deviceId,
    protocol,
    url: extracted.url,
    title: title || 'Soulstash',
    subtitle: subtitle || '',
    poster: poster || '',
    mimeType: extracted.mimeType,
    position: Math.max(0, Number(position) || 0),
    referer: extracted.referer,
    origin: extracted.origin,
    noRef: extracted.noRef,
    subtitles: normalizeCastSubtitles(subtitles)
  });
  if (res) setState(res);
  return res;
}

export async function castCurrentMedia({ url, title, subtitle, poster, position = 0, subtitles = [] }) {
  if (!Capacitor.isNativePlatform() || !currentState.connected) return null;
  const extracted = extractCastStreamParams(url);
  if (!extracted.url) return null;
  const res = await NativeCast.castCurrentMedia({
    url: extracted.url,
    title: title || 'Soulstash',
    subtitle: subtitle || '',
    poster: poster || '',
    mimeType: extracted.mimeType,
    position: Math.max(0, Number(position) || 0),
    referer: extracted.referer,
    origin: extracted.origin,
    noRef: extracted.noRef,
    subtitles: normalizeCastSubtitles(subtitles)
  });
  if (res) setState(res);
  return res;
}

export const castPlay = () => (Capacitor.isNativePlatform() ? NativeCast.play() : Promise.resolve());
export const castPause = () => (Capacitor.isNativePlatform() ? NativeCast.pause() : Promise.resolve());
export const castSeek = (position) => (Capacitor.isNativePlatform() ? NativeCast.seek({ position: Math.max(0, Number(position) || 0) }) : Promise.resolve());
export const castSetVolume = (volume) => (Capacitor.isNativePlatform() ? NativeCast.setVolume({ volume: Math.max(0, Math.min(1, Number(volume) || 0)) }) : Promise.resolve());
export const castSetMuted = (muted) => (Capacitor.isNativePlatform() ? NativeCast.setMuted({ muted: Boolean(muted) }) : Promise.resolve());
export const castSetSubtitle = (index) => (Capacitor.isNativePlatform() ? NativeCast.setActiveSubtitle({ index: Number(index) }) : Promise.resolve());

export async function castDisconnect() {
  if (!Capacitor.isNativePlatform()) return { lastPosition: 0 };
  const res = await NativeCast.disconnect();
  setState({ ...DEFAULT_STATE, available: true, isWifi: currentState.isWifi, castAvailable: currentState.castAvailable });
  return res || { lastPosition: 0 };
}

export async function openSystemCastSettings() {
  if (!Capacitor.isNativePlatform()) return;
  await NativeCast.openSystemCastSettings();
}

export async function openExternalUrl(url) {
  if (!url) return;
  if (Capacitor.isNativePlatform()) {
    try {
      await NativeCast.openExternalUrl({ url });
      return;
    } catch {}
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function loadWebCastSdk() {
  if (webCastLoading) return webCastLoading;
  if (window.cast?.framework?.CastContext) return Promise.resolve(true);
  webCastLoading = new Promise((resolve) => {
    window.__onGCastApiAvailable = (available) => {
      if (available && window.cast?.framework?.CastContext) {
        try {
          window.cast.framework.CastContext.getInstance().setOptions({
            receiverApplicationId: window.chrome?.cast?.media?.DEFAULT_MEDIA_RECEIVER_APP_ID || 'CC1AD845',
            autoJoinPolicy: window.chrome?.cast?.AutoJoinPolicy?.ORIGIN_SCOPED
          });
          resolve(true);
          return;
        } catch {}
      }
      resolve(false);
    };
    const script = document.createElement('script');
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    script.async = true;
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
    window.setTimeout(() => resolve(Boolean(window.cast?.framework?.CastContext)), 4500);
  });
  return webCastLoading;
}

/**
 * Web-only casting helper:
 *  1. Safari AirPlay picker if supported
 *  2. Google Cast Chrome Web Sender SDK if available
 *  3. W3C Remote Playback API fallback
 */
export async function triggerWebCast({ videoEl, url, title, poster, position = 0 }) {
  if (videoEl && typeof videoEl.webkitShowPlaybackTargetPicker === 'function') {
    try {
      videoEl.webkitShowPlaybackTargetPicker();
      return { ok: true, mode: 'airplay' };
    } catch {}
  }

  const hasCastSdk = await loadWebCastSdk();
  if (hasCastSdk && window.cast?.framework?.CastContext) {
    try {
      const ctx = window.cast.framework.CastContext.getInstance();
      await ctx.requestSession();
      const session = ctx.getCurrentSession();
      if (session && url) {
        const extracted = extractCastStreamParams(url);
        const mediaInfo = new window.chrome.cast.media.MediaInfo(
          extracted.url,
          extracted.mimeType || 'video/mp4'
        );
        const meta = new window.chrome.cast.media.GenericMediaMetadata();
        meta.title = title || 'Soulstash';
        if (poster) meta.images = [new window.chrome.cast.Image(poster)];
        mediaInfo.metadata = meta;
        const req = new window.chrome.cast.media.LoadRequest(mediaInfo);
        req.currentTime = Math.max(0, Number(position) || 0);
        await session.loadMedia(req);
        return { ok: true, mode: 'chromecast-web' };
      }
    } catch (err) {
      if (err === 'cancel') return { ok: false, cancelled: true };
    }
  }

  if (videoEl?.remote && typeof videoEl.remote.prompt === 'function') {
    try {
      await videoEl.remote.prompt();
      return { ok: true, mode: 'remote-playback' };
    } catch (err) {
      return { ok: false, error: err?.message || 'No cast device selected' };
    }
  }

  return { ok: false, error: 'Cast is not supported in this browser. Use Chrome, Safari, or the Android app.' };
}
