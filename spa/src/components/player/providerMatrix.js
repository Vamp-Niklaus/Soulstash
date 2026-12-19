// N-Dimensional Provider Knowledge Matrix (auto-curated from 78 MongoDB developer_logs dumps).
//
// Shape:
//   providerId -> {
//     id, label,
//     embedHosts: string[],
//     manifestPatterns: RegExp[],
//     subtitlePatterns: RegExp[],
//     serverApiPatterns: RegExp[],
//     requiredHeaders: { referer?: string, origin?: string },
//     protocol: 'hls' | 'dash' | 'mp4' | 'embed',
//     telemetryDialect: 'simple' | 'player_event' | 'vidly_event' | 'none',
//     knownServers: Array<{ id, label, matchPattern?: RegExp, protocol?: string, supports?: { quality, audio, subtitle } }>,
//     externalSubtitles: string[],
//     capabilities: { play, pause, seek, quality, audio, subtitle, speed, aspect, servers }
//   }
//
// As new dumps are analyzed or new servers are discovered at runtime, add/update entries here.
// providerFactory.js consumes this file dynamically to bind the Kartoons-style Unified UI
// to whichever stream + server is currently active.

export const PROVIDER_MATRIX = {
  kartoons: {
    id: 'kartoons',
    label: 'Kartoons',
    embedHosts: ['kartoons.me', 'kartoons.to'],
    manifestPatterns: [/\.m3u8/i, /master\.txt/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\/kartoons\//i],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'kartoons-main', label: 'Kartoons HLS', protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidbolt: {
    id: 'vidbolt',
    label: 'VidBolt',
    embedHosts: ['vidbolt.xyz'],
    manifestPatterns: [/api\.vidbolt\.cymru\/p\/.*\/(master|video|playlist)/i, /\.m3u8/i],
    subtitlePatterns: [/api\.thesubtitledb\.org\/v1\//i, /img\.vidbolt\.cymru\/.*\/subs\/.*\.vtt/i, /api\.vidbolt\.cymru\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidbolt\.xyz\/api\/resolve/i, /vidbolt\.xyz\/api\/skip/i],
    requiredHeaders: { referer: 'https://vidbolt.xyz/', origin: 'https://vidbolt.xyz' },
    protocol: 'hls',
    telemetryDialect: 'simple',
    knownServers: [
      { id: 'vidbolt-cymru', label: 'Cymru HLS', matchPattern: /api\.vidbolt\.cymru/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-default', label: 'VidBolt Default', protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: ['https://api.thesubtitledb.org/v1/by-tmdb/{type}/{tmdbId}'],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidly: {
    id: 'vidly',
    label: 'Vidly',
    embedHosts: ['vidly.pro'],
    manifestPatterns: [/api\.rousav\.tech\/p\/.*\/(master|video|playlist)/i, /\.m3u8/i],
    subtitlePatterns: [/simp\.rousav\.tech\/.*\/subs\/.*\.vtt/i, /api\.rousav\.tech\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidly\.pro\/api\/sources/i, /vidly\.pro\/api\/thumbs/i],
    requiredHeaders: { referer: 'https://vidly.pro/', origin: 'https://vidly.pro' },
    protocol: 'hls',
    telemetryDialect: 'vidly_event',
    knownServers: [
      { id: 'rousav-main', label: 'Rousav HLS', matchPattern: /api\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  filmu: {
    id: 'filmu',
    label: 'Filmu',
    embedHosts: ['embed.filmu.in', 'vidly.pro'],
    manifestPatterns: [/api\.rousav\.tech\/p\/.*\/(master|video|playlist)/i, /\.m3u8/i],
    subtitlePatterns: [/simp\.rousav\.tech\/.*\/subs\/.*\.vtt/i, /api\.rousav\.tech\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidly\.pro\/api\/sources/i, /vidly\.pro\/api\/thumbs/i],
    requiredHeaders: { referer: 'https://vidly.pro/', origin: 'https://vidly.pro' },
    protocol: 'hls',
    telemetryDialect: 'vidly_event',
    knownServers: [
      { id: 'rousav-main', label: 'Rousav HLS', matchPattern: /api\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidout: {
    id: 'vidout',
    label: 'VIDOUT',
    embedHosts: ['vidout.pages.dev', 'vidy.st'],
    manifestPatterns: [/moon\.goldenkite\.top\/vd/i, /sun\d*\.warmsquare\.top/i, /\.m3u8/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/raw\.githubusercontent\.com\/Watchout2025\/api\//i],
    requiredHeaders: { referer: 'https://vidout.pages.dev/', origin: 'https://vidout.pages.dev' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'goldenkite', label: 'GoldenKite', matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'warmsquare', label: 'WarmSquare', matchPattern: /warmsquare\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'orion', label: 'Orion', matchPattern: /\/orion\//i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'bigbang', label: 'BigBang', matchPattern: /\/bigbang\//i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'kisskh', label: 'KissKH', matchPattern: /\/kisskh\//i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidfast: {
    id: 'vidfast',
    label: 'vidfast',
    embedHosts: ['vidfast.pro'],
    manifestPatterns: [/moon\.goldenkite\.top\/vd/i, /sun\d*\.warmsquare\.top/i, /\.m3u8/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidfast\.pro\/api\//i],
    requiredHeaders: { referer: 'https://vidfast.pro/', origin: 'https://vidfast.pro' },
    protocol: 'hls',
    telemetryDialect: 'player_event',
    knownServers: [
      { id: 'goldenkite', label: 'GoldenKite', matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'warmsquare', label: 'WarmSquare', matchPattern: /warmsquare\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidlink: {
    id: 'vidlink',
    label: 'VidLink',
    embedHosts: ['vidlink.pro'],
    manifestPatterns: [/\.mpd/i, /\.m3u8/i],
    subtitlePatterns: [/cacdn\.hakunaymatata\.com\/subtitle\//i, /\.srt/i, /\.vtt/i],
    serverApiPatterns: [/vidlink\.pro\/api\/(b|mercury|venus)/i],
    requiredHeaders: { referer: 'https://vidlink.pro/', origin: 'https://vidlink.pro' },
    protocol: 'dash',
    telemetryDialect: 'player_event',
    knownServers: [
      { id: 'flooderrr-dash', label: 'Flooderrr DASH', matchPattern: /flooderrr\.store/i, protocol: 'dash', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'mercury', label: 'Mercury', matchPattern: /\/mercury/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'venus', label: 'Venus', matchPattern: /\/venus/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidsrc_pm: {
    id: 'vidsrc_pm',
    label: 'VidSrc PM',
    embedHosts: ['vidsrc.pm', 'vidprime.top'],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/rest\.opensubtitles\.org\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidprime\.top\/api\/vidora\//i],
    requiredHeaders: { referer: 'https://vidprime.top/', origin: 'https://vidprime.top' },
    protocol: 'embed',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'vidora', label: 'Vidora', matchPattern: /\/vidora\//i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidnest: {
    id: 'vidnest',
    label: 'VidNest',
    embedHosts: ['vidnest.fun'],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidnest\./i],
    requiredHeaders: {},
    protocol: 'embed',
    telemetryDialect: 'player_event',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: false }
  },

  '2embed': {
    id: '2embed',
    label: '2Embed',
    embedHosts: ['2embed.cc', 'www.2embed.cc'],
    manifestPatterns: [/moon\.goldenkite\.top\/vd/i, /\.m3u8/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: { referer: 'https://www.2embed.cc/', origin: 'https://www.2embed.cc' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'goldenkite', label: 'GoldenKite', matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  autoembed: {
    id: 'autoembed',
    label: 'AutoEmbed',
    embedHosts: ['autoembed.co', 'autoembed.me', 'player.autoembed.me'],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: { referer: 'https://player.autoembed.me/', origin: 'https://player.autoembed.me' },
    protocol: 'embed',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: false, pause: false, seek: false, quality: false, audio: false, subtitle: false, speed: false, aspect: false, servers: false }
  },

  framextv: {
    id: 'framextv',
    label: 'FrameXTV',
    embedHosts: ['framextv.cc'],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: { referer: 'https://framextv.cc/', origin: 'https://framextv.cc' },
    protocol: 'embed',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: false, pause: false, seek: false, quality: false, audio: false, subtitle: false, speed: false, aspect: false, servers: false }
  },

  generic: {
    id: 'generic',
    label: 'Stream',
    embedHosts: [],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i, /master\.txt/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i, /\.ass/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'embed',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: false, pause: false, seek: false, quality: false, audio: false, subtitle: false, speed: false, aspect: false, servers: false }
  }
};

/** Resolve a provider config from a source object or URL. */
export function resolveProviderConfig(sourceOrUrl) {
  const url = typeof sourceOrUrl === 'string' ? sourceOrUrl : String(sourceOrUrl?.url || '');
  const label = typeof sourceOrUrl === 'object' ? String(sourceOrUrl?.label || sourceOrUrl?.name || '') : '';
  const id = typeof sourceOrUrl === 'object' ? String(sourceOrUrl?.id || '') : '';

  const normalizedLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const normalizedId = id.toLowerCase().replace(/[^a-z0-9]+/g, '');

  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch (_) {}

  for (const cfg of Object.values(PROVIDER_MATRIX)) {
    if (cfg.id === 'generic') continue;
    const cfgIdNorm = cfg.id.replace(/[^a-z0-9]+/g, '');
    const cfgLabelNorm = cfg.label.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (normalizedId && normalizedId.includes(cfgIdNorm)) return cfg;
    if (normalizedLabel && normalizedLabel.includes(cfgLabelNorm)) return cfg;
    if (host && cfg.embedHosts.some((h) => host === h.replace(/^www\./, '') || host.endsWith('.' + h.replace(/^www\./, '')))) {
      return cfg;
    }
  }
  return PROVIDER_MATRIX.generic;
}

/** Identify which known server inside a provider matches a captured URL. */
export function matchServerForUrl(providerConfig, url) {
  const u = String(url || '');
  if (!u || !providerConfig) return null;
  for (const srv of providerConfig.knownServers || []) {
    if (srv.matchPattern && srv.matchPattern.test(u)) return srv;
  }
  let host = '';
  try {
    host = new URL(u).hostname;
  } catch (_) {
    host = 'captured';
  }
  return {
    id: `srv-${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
    label: host.replace(/^www\./, ''),
    protocol: /\.mpd/i.test(u) ? 'dash' : 'hls',
    supports: { quality: true, audio: providerConfig.capabilities?.audio ?? false, subtitle: true }
  };
}
