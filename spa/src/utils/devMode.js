import { useEffect, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { apiFetch } from '../api/client.js';

const KEY = 'ss_dev_mode';
const EVENT = 'ss-dev-mode';

export const DevSniffer = registerPlugin('DevSniffer');

export function isNativeApk() {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export function isDeveloperModeEnabled() {
  if (!isNativeApk()) return false;
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function setDeveloperModeEnabled(on) {
  if (!isNativeApk()) return;
  const next = Boolean(on);
  try {
    localStorage.setItem(KEY, next ? '1' : '0');
  } catch { /* ignore */ }
  DevSniffer.setEnabled?.({ enabled: next }).catch(() => {});
  window.dispatchEvent(new Event(EVENT));
}

export function useDeveloperMode() {
  const [on, setOn] = useState(isDeveloperModeEnabled);
  useEffect(() => {
    const sync = () => setOn(isDeveloperModeEnabled());
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [on, setDeveloperModeEnabled];
}

export function safeSerializeDevValue(value, maxLen = 1200) {
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (!raw) return '';
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}...` : raw;
  } catch {
    return String(value ?? '').slice(0, maxLen);
  }
}

export async function drainNativeSnifferLogs() {
  if (!isNativeApk()) return { networkEvents: [], consoleEvents: [] };
  try {
    const res = await DevSniffer.getLogs?.({ drain: true });
    const events = Array.isArray(res?.events) ? res.events : [];
    const networkEvents = [];
    const consoleEvents = [];
    for (const ev of events) {
      if (ev?.kind === 'console') consoleEvents.push(ev);
      else if (ev?.kind === 'network') networkEvents.push(ev);
    }
    return { networkEvents, consoleEvents };
  } catch {
    return { networkEvents: [], consoleEvents: [] };
  }
}

export async function uploadDeveloperLog(payload) {
  return apiFetch('/api/admin/developer-logs', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export async function appendCoreDumpLocally(payload) {
  if (!isNativeApk()) return { ok: false };
  try {
    const line = JSON.stringify({
      ...payload,
      savedAt: new Date().toISOString()
    });
    return await DevSniffer.appendDumpToFile?.({ payload: line });
  } catch {
    return { ok: false };
  }
}

export async function getCoreDumpFileInfo() {
  if (!isNativeApk()) return { bytes: 0, count: 0 };
  try {
    const res = await DevSniffer.getDumpFileInfo?.();
    return { bytes: Number(res?.bytes) || 0, count: Number(res?.count) || 0 };
  } catch {
    return { bytes: 0, count: 0 };
  }
}

const PROD_MODE_KEY = 'ss_beta_production_mode';
const PROD_MODE_EVENT = 'ss-beta-prod-mode';

export function isBetaProductionModeEnabled() {
  if (!isNativeApk()) return false;
  try {
    return localStorage.getItem(PROD_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setBetaProductionModeEnabled(on) {
  if (!isNativeApk()) return;
  try {
    localStorage.setItem(PROD_MODE_KEY, on ? '1' : '0');
  } catch { /* ignore */ }
  window.dispatchEvent(new Event(PROD_MODE_EVENT));
}

export function useBetaProductionMode() {
  const [on, setOn] = useState(isBetaProductionModeEnabled);
  useEffect(() => {
    const sync = () => setOn(isBetaProductionModeEnabled());
    window.addEventListener(PROD_MODE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PROD_MODE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [on, setBetaProductionModeEnabled];
}

export async function exportAndClearCoreDumps() {
  if (!isNativeApk()) throw new Error('Only available in Android APK');
  return DevSniffer.exportAndClearDumps();
}

let cachedProxyBaseUrl = '';

export function getCachedLocalProxyBaseUrl() {
  return cachedProxyBaseUrl;
}

export async function warmLocalProxyBaseUrl() {
  if (!isNativeApk()) return '';
  if (cachedProxyBaseUrl) return cachedProxyBaseUrl;
  try {
    const res = await DevSniffer.getProxyBase?.();
    if (res?.baseUrl) {
      cachedProxyBaseUrl = String(res.baseUrl).replace(/\/+$/, '');
    }
  } catch { /* fallback to shouldInterceptRequest */ }
  return cachedProxyBaseUrl;
}

export async function openExternalVideoPlayer({ url, title = 'Soulstash Stream', mimeType = 'video/*', preferPackage = 'org.videolan.vlc' }) {
  if (!isNativeApk()) throw new Error('External player is only available in the Android APK');
  return DevSniffer.openExternalPlayer({ url, title, mimeType, preferPackage });
}

export async function extractProviderStreams({ provider, url, mediaType = 'movie', tmdbId = '', season = 0, episode = 0, timeoutMs = 12000, slot = 0 }) {
  if (!isNativeApk()) return { ok: false, streams: [], subtitles: [] };
  return DevSniffer.extractStreams({ provider, url, mediaType, tmdbId: String(tmdbId || ''), season: Number(season || 0), episode: Number(episode || 0), timeoutMs, slot: Number(slot || 0) });
}

export async function cancelProviderExtraction(reason = 'unknown', slot = -1) {
  if (!isNativeApk()) return;
  try { await DevSniffer.cancelExtract?.({ reason: String(reason || 'unknown'), slot: Number(slot) }); } catch { /* ignore */ }
}

export async function setExtractorPreviewVisible(visible) {
  if (!isNativeApk()) return;
  try { await DevSniffer.setExtractorPreview?.({ visible: Boolean(visible) }); } catch { /* ignore */ }
}

const TESTER_LIVE_KEY = 'ss_beta_tester_live';
const TESTER_LIVE_EVENT = 'ss-beta-tester-live';

export function isBetaTesterLiveEnabled() {
  if (!isNativeApk()) return false;
  try {
    return localStorage.getItem(TESTER_LIVE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setBetaTesterLiveEnabled(on) {
  if (!isNativeApk()) return;
  try {
    localStorage.setItem(TESTER_LIVE_KEY, on ? '1' : '0');
  } catch { /* ignore */ }
  if (!on) {
    setExtractorPreviewVisible(false).catch(() => {});
  }
  window.dispatchEvent(new Event(TESTER_LIVE_EVENT));
}

export function useBetaTesterLive() {
  const [on, setOn] = useState(isBetaTesterLiveEnabled);
  useEffect(() => {
    const sync = () => setOn(isBetaTesterLiveEnabled());
    window.addEventListener(TESTER_LIVE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(TESTER_LIVE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [on, setBetaTesterLiveEnabled];
}
