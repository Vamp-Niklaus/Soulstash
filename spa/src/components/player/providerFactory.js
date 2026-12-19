// Provider Adapter Factory (Factory Design Pattern)
//
// Connects the Kartoons-style Unified Player UI (DirectVideoControls) to ANY stream + server
// using the declarative PROVIDER_MATRIX knowledge base and live runtime capture data.
//
// Dimensions modeled per stream:
//   provider -> server[] -> { protocol, manifestUrl, headers, qualities[], audios[], subtitles[] }

import { resolveProviderConfig } from './providerMatrix.js';

/**
 * Normalize postMessage events from different embed player dialects into one shape:
 * { event: 'ready'|'play'|'pause'|'timeupdate'|'durationchange'|'seeking'|'servers'|'ended', currentTime?, duration?, servers? }
 */
export function parseTelemetryMessage(providerConfig, rawData) {
  if (!rawData || typeof rawData !== 'object') return null;
  const dialect = providerConfig?.telemetryDialect || 'none';

  // VidBolt simple dialect: { type: 'ready'|'play'|'pause'|'timeupdate'|'durationchange', time?, duration? }
  if (dialect === 'simple' || (rawData.type && !rawData.data && ['ready', 'play', 'pause', 'timeupdate', 'durationchange', 'ended'].includes(rawData.type))) {
    return {
      event: rawData.type,
      currentTime: Number.isFinite(rawData.time) ? rawData.time : undefined,
      duration: Number.isFinite(rawData.duration) ? rawData.duration : undefined
    };
  }

  // VidLink / VidNest / vidfast dialect: { type: 'PLAYER_EVENT', data: { event, currentTime, duration, requested? } }
  if (rawData.type === 'PLAYER_EVENT' && rawData.data && typeof rawData.data === 'object') {
    const d = rawData.data;
    return {
      event: String(d.event || '').toLowerCase(),
      currentTime: Number.isFinite(d.currentTime) ? d.currentTime : undefined,
      duration: Number.isFinite(d.duration) ? d.duration : undefined,
      servers: d.event === 'servers' ? (d.requested || d.servers || null) : undefined
    };
  }

  // Vidly / Filmu dialect: { type: 'VIDLY_PLAYER_EVENT', data: { event, currentTime, duration } }
  if (rawData.type === 'VIDLY_PLAYER_EVENT' && rawData.data && typeof rawData.data === 'object') {
    const d = rawData.data;
    return {
      event: String(d.event || '').toLowerCase(),
      currentTime: Number.isFinite(d.currentTime) ? d.currentTime : undefined,
      duration: Number.isFinite(d.duration) ? d.duration : undefined
    };
  }

  // VidRift dialect: { type: 'vidrift:providers'|'vidrift:state', providers?, ... }
  if (rawData.type === 'vidrift:providers' && Array.isArray(rawData.providers)) {
    return {
      event: 'servers',
      servers: rawData.providers
    };
  }
  if (rawData.type === 'vidrift:state') {
    return {
      event: rawData.paused ? 'pause' : 'play',
      currentTime: Number.isFinite(rawData.currentTime) ? rawData.currentTime : undefined,
      duration: Number.isFinite(rawData.duration) ? rawData.duration : undefined
    };
  }

  return null;
}

/**
 * Factory creating a unified Player Adapter for the currently active stream + server.
 *
 * @param {object} params
 * @param {object|string} params.source - active stream source descriptor or URL
 * @param {boolean} params.isDirect - true when playing directly in <video>/HLS
 * @param {object|null} params.matrixState - live captured N-dimensional matrix state from useStreamMatrix()
 * @param {string|null} params.activeServerId - currently selected server ID inside this provider
 */
export function createProviderAdapter({ source, isDirect = false, matrixState = null, activeServerId = null }) {
  const config = resolveProviderConfig(source);
  const servers = Array.isArray(matrixState?.servers) && matrixState.servers.length
    ? matrixState.servers
    : (config.knownServers || []).map((s) => ({
        ...s,
        manifestUrl: null,
        headers: config.requiredHeaders || {},
        qualities: [],
        audios: [],
        subtitles: []
      }));

  const activeServer =
    servers.find((s) => s.id === activeServerId) ||
    servers.find((s) => Boolean(s.manifestUrl)) ||
    servers[0] ||
    null;

  const canTakeover = Boolean(
    activeServer?.manifestUrl &&
    (activeServer.protocol === 'hls' || activeServer.protocol === 'mp4' || /\.m3u8|\.mp4|\/v\/main\/|\/vd\/|\/vdb\//i.test(activeServer.manifestUrl))
  );

  // Use proxiedUrl on Android APK so native shouldInterceptRequest injects Referer/Origin + CORS!
  const takeoverUrl = canTakeover ? (activeServer.proxiedUrl || activeServer.manifestUrl) : null;

  return {
    providerId: config.id,
    providerLabel: config.label,
    protocol: isDirect ? 'hls' : (activeServer?.protocol || config.protocol),
    telemetryDialect: config.telemetryDialect,
    requiredHeaders: activeServer?.headers || config.requiredHeaders || {},
    capabilities: {
      ...config.capabilities,
      servers: servers.length > 0,
      quality: Boolean(isDirect || activeServer?.supports?.quality || config.capabilities.quality),
      audio: Boolean(isDirect || activeServer?.supports?.audio || (matrixState?.audios?.length > 0) || config.capabilities.audio),
      subtitle: Boolean(isDirect || (matrixState?.subtitles?.length > 0) || config.capabilities.subtitle)
    },
    servers,
    activeServer,
    capturedManifests: matrixState?.manifests || [],
    capturedAudios: matrixState?.audios || [],
    capturedSubtitles: matrixState?.subtitles || [],
    capturedServerApis: matrixState?.serverApis || [],
    canTakeover,
    takeoverUrl,
    parseMessage: (rawData) => parseTelemetryMessage(config, rawData)
  };
}
