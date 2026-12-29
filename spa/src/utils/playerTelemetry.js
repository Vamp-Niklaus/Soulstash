// Silent, zero-UI player telemetry reporter for Alpha / Beta / Production builds.
// Logs deadlocks, HTTP errors, fallback switches, YouTube errors, and extraction failures
// in small deduplicated batches to MongoDB (/api/admin/player-telemetry) without ever
// showing errors or slowing down playback.

import { Capacitor } from '@capacitor/core';
import { apiFetch } from '../api/client.js';

const queue = [];
const recentKeys = new Map();
let flushTimer = 0;

const DEDUPE_MS = 30000;
const FLUSH_DELAY_MS = 4000;
const MAX_BATCH = 20;

export function reportPlayerIssue(event, data = {}) {
  try {
    const key = `${event}|${data.provider || ''}|${data.server || ''}|${data.reason || ''}|${data.tmdbId || ''}`;
    const now = Date.now();
    const last = recentKeys.get(key) || 0;
    if (now - last < DEDUPE_MS) return;
    recentKeys.set(key, now);
    if (recentKeys.size > 120) {
      for (const [k, ts] of recentKeys.entries()) {
        if (now - ts > DEDUPE_MS) recentKeys.delete(k);
      }
    }

    queue.push({
      ts: now,
      type: String(event || 'issue'),
      provider: String(data.provider || '').slice(0, 60),
      server: String(data.server || '').slice(0, 80),
      reason: String(data.reason || '').slice(0, 120),
      mediaTitle: String(data.mediaTitle || '').slice(0, 120),
      mediaType: String(data.mediaType || '').slice(0, 20),
      tmdbId: String(data.tmdbId || '').slice(0, 24),
      season: Number(data.season || 0) || 0,
      episode: Number(data.episode || 0) || 0,
      url: String(data.url || '').slice(0, 220),
      detail: data.detail ? String(data.detail).slice(0, 240) : undefined
    });
    if (queue.length > 60) queue.splice(0, queue.length - 60);

    if (!flushTimer) {
      flushTimer = window.setTimeout(flushTelemetry, FLUSH_DELAY_MS);
    }

    // Always push APK playback/extraction failures straight into MongoDB developer_logs
    // (including Alpha builds, no Developer Mode toggle or admin login required).
    const isApk = Boolean(Capacitor.isNativePlatform?.());
    const isErrorEvent = /(fail|error|stall|timeout|block|reject|mismatch)/i.test(String(event || ''));
    if (isApk && isErrorEvent) {
      apiFetch('/api/admin/developer-logs', {
        method: 'POST',
        body: JSON.stringify({
          provider: String(data.provider || 'unknown').slice(0, 60),
          sourceId: String(data.server || data.sourceId || '').slice(0, 80),
          streamUrl: String(data.url || '').slice(0, 400),
          mediaTitle: String(data.mediaTitle || '').slice(0, 140),
          mediaType: String(data.mediaType || '').slice(0, 20),
          tmdbId: String(data.tmdbId || '').slice(0, 24),
          season: Number(data.season || 0) || 0,
          episode: Number(data.episode || 0) || 0,
          reason: `${event}${data.reason ? `: ${data.reason}` : ''}`.slice(0, 200),
          appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
          platform: Capacitor.getPlatform?.() || 'android',
          consoleEvents: [
            {
              ts: now,
              level: 'error',
              event: String(event || 'issue'),
              detail: data.detail ? String(data.detail).slice(0, 800) : ''
            }
          ]
        })
      }).catch(() => {});
    }
  } catch { /* never break playback */ }
}

export function flushTelemetry() {
  window.clearTimeout(flushTimer);
  flushTimer = 0;
  if (!queue.length) return;
  const batch = queue.splice(0, MAX_BATCH);
  try {
    apiFetch('/api/admin/player-telemetry', {
      method: 'POST',
      body: JSON.stringify({
        appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
        platform: Capacitor.getPlatform?.() || 'web',
        events: batch
      })
    }).catch(() => {});
  } catch { /* silent */ }
  if (queue.length > 0 && !flushTimer) {
    flushTimer = window.setTimeout(flushTelemetry, FLUSH_DELAY_MS);
  }
}
