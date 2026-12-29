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

function redactUrl(raw) {
  return String(raw || '')
    .replace(/([?&](?:token|sig|signature|key|api_key|auth|authorization|cookie|cookies|hdnts|policy|expires|x-vb-token)=)[^&]+/gi, '$1[REDACTED]');
}

function redactText(raw, maxLen = 300) {
  return redactUrl(raw)
    .replace(/(cookie|authorization|set-cookie)\s*[:=]\s*[^;\s,]+/gi, '$1=[REDACTED]')
    .slice(0, maxLen);
}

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
      const safeNetEvents = Array.isArray(data.networkEvents)
        ? data.networkEvents.slice(0, 40).map((ev) => ({
            url: redactUrl(ev?.url || '').slice(0, 220),
            kind: String(ev?.kind || '').slice(0, 24),
            decision: String(ev?.decision || '').slice(0, 24),
            reason: String(ev?.reason || '').slice(0, 60),
            status: Number(ev?.status || 0) || 0,
            t: Number(ev?.t || 0) || 0
          }))
        : [];
      const safeTimeline = Array.isArray(data.timeline)
        ? data.timeline.slice(0, 40).map((ev) => ({
            t: Number(ev?.t || 0) || 0,
            ev: String(ev?.ev || '').slice(0, 40),
            detail: redactText(ev?.detail || '', 160)
          }))
        : [];
      const safeLogs = Array.isArray(data.logs)
        ? data.logs.slice(0, 40).map((lg) => ({
            ts: now,
            level: 'log',
            message: redactText(lg, 240)
          }))
        : [];
      const consoleEvents = [
        {
          ts: now,
          level: 'error',
          event: String(event || 'issue'),
          detail: redactText(data.detail || '', 800)
        },
        ...safeLogs
      ];
      const stage = String(data.failStage || data.reason || event || 'unknown').slice(0, 80);
      apiFetch('/api/admin/developer-logs', {
        method: 'POST',
        body: JSON.stringify({
          provider: String(data.provider || 'unknown').slice(0, 60),
          sourceId: String(data.server || data.sourceId || '').slice(0, 80),
          streamUrl: redactUrl(data.url || '').slice(0, 400),
          mediaTitle: String(data.mediaTitle || '').slice(0, 140),
          mediaType: String(data.mediaType || '').slice(0, 20),
          tmdbId: String(data.tmdbId || '').slice(0, 24),
          season: Number(data.season || 0) || 0,
          episode: Number(data.episode || 0) || 0,
          reason: `${event}: ${stage}`.slice(0, 200),
          failStage: stage,
          timeoutMs: Number(data.timeoutMs || 0) || 0,
          attempts: Number(data.attempts || 0) || 0,
          firstMediaMs: Number(data.firstMediaMs ?? -1),
          networkType: String(data.networkType || '').slice(0, 24),
          webviewVersion: String(data.webviewVersion || '').slice(0, 40),
          appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
          platform: Capacitor.getPlatform?.() || 'android',
          timeline: safeTimeline,
          networkEvents: safeNetEvents,
          consoleEvents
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
