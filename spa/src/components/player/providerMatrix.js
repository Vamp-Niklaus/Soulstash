// N-Dimensional Provider Knowledge Matrix (curated from 78 MongoDB dumps + Beta.3 coredump).
//
// Shape:
//   providerId -> {
//     id, label, priority,
//     captcha?,
//     embedHosts: string[],
//     manifestPatterns: RegExp[],
//     mediaPatterns?: RegExp[],
//     subtitlePatterns: RegExp[],
//     serverApiPatterns: RegExp[],
//     requiredHeaders: { referer?: string, origin?: string },
//     protocol: 'hls' | 'dash' | 'mp4' | 'embed',
//     telemetryDialect: 'simple' | 'player_event' | 'vidly_event' | 'vidrift' | 'none',
//     knownServers: Array<{ id, label, priority?, matchPattern?: RegExp, protocol?: string, supports?: { quality, audio, subtitle } }>,
//     externalSubtitles: string[],
//     capabilities: { play, pause, seek, quality, audio, subtitle, speed, aspect, servers }
//   }

export const PROVIDER_MATRIX = {
  kartoons: {
    id: 'kartoons',
    label: 'Kartoons',
    priority: 100,
    embedHosts: ['kartoons.me', 'kartoons.to'],
    manifestPatterns: [/\.m3u8/i, /master\.txt/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\/kartoons\//i],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'kartoons-main', label: 'Kartoons', priority: 100, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidbolt: {
    id: 'vidbolt',
    label: 'VidBolt',
    priority: 95,
    embedHosts: ['vidbolt.xyz', 'vidbolt.st', 'vidbolt.pro'],
    manifestPatterns: [/api\.vidbolt\.cymru\/p\/.*\/(master|video|playlist)/i, /\.m3u8/i],
    mediaPatterns: [/bcdnt\.hakunaymatata\.com\/.*\.mp4/i, /hakunaymatata\.com\/.*\.mp4/i],
    subtitlePatterns: [/api\.thesubtitledb\.org\/v1\//i, /img\.vidbolt\.cymru\/.*\/subs\/.*\.vtt/i, /api\.vidbolt\.cymru\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidbolt\.xyz\/api\/resolve/i, /vidbolt\.xyz\/api\/skip/i],
    requiredHeaders: { referer: 'https://vidbolt.xyz/', origin: 'https://vidbolt.xyz' },
    protocol: 'hls',
    telemetryDialect: 'simple',
    knownServers: [
      { id: 'vidbolt-cymru', label: 'Cymru', priority: 100, matchPattern: /api\.vidbolt\.cymru/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-orion', label: 'Orion', priority: 92, matchPattern: /only=orion|provider=orion/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-atlas', label: 'Atlas', priority: 90, matchPattern: /hakunaymatata\.com|only=atlas/i, protocol: 'mp4', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-comet', label: 'Comet', priority: 84, matchPattern: /only=comet/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-quantum', label: 'Quantum', priority: 82, matchPattern: /proxy\.vidbolt|only=quantum/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidbolt-vega', label: 'Vega', priority: 78, matchPattern: /only=vega/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidbolt-dracula', label: 'Dracula', priority: 72, matchPattern: /only=dracula/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidbolt-stray', label: 'Stray', priority: 68, matchPattern: /only=stray/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: ['https://api.thesubtitledb.org/v1/by-tmdb/{type}/{tmdbId}'],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  hdplay4u: {
    id: 'hdplay4u',
    label: 'HDPlay4u',
    priority: 92,
    embedHosts: ['hdplay4u.net', 'hdplay4u'],
    manifestPatterns: [/\.m3u8/i, /master\.txt/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/hdplay4u\.net\/api\//i],
    requiredHeaders: { referer: 'https://hdplay4u.net/', origin: 'https://hdplay4u.net' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'hdplay4u-main', label: 'HDPlay4u', priority: 92, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidrift: {
    id: 'vidrift',
    label: 'VidRift',
    priority: 90,
    embedHosts: ['embed.vidrift.net', 'vidrift.net'],
    manifestPatterns: [/api\.nexora\d*\.top\/p\/.*\/(master|video|playlist)/i, /\.m3u8/i],
    subtitlePatterns: [/img\.cloudnest\d*\.top\/.*\/subs\/.*\.vtt/i, /\/subs\/.*\.vtt/i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/embed\.vidrift\.net\/api\/source\//i],
    requiredHeaders: { referer: 'https://embed.vidrift.net/', origin: 'https://embed.vidrift.net' },
    protocol: 'hls',
    telemetryDialect: 'vidrift',
    knownServers: [
      { id: 'vidrift-nexora', label: 'Nexora', priority: 95, matchPattern: /nexora\d*\.top/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidrift-orion', label: 'Orion', priority: 88, matchPattern: /provider=orion/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidrift-polaris', label: 'Polaris', priority: 84, matchPattern: /provider=polaris/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidrift-titan', label: 'Titan', priority: 80, matchPattern: /provider=titan/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidrift-vela', label: 'Vela', priority: 78, matchPattern: /provider=vela/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidrift-atlas', label: 'Atlas', priority: 76, matchPattern: /provider=atlas/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'vidrift-lyra', label: 'Lyra', priority: 72, matchPattern: /provider=lyra/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidrift-bigbang', label: 'BigBang', priority: 70, matchPattern: /provider=bigbang/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidly: {
    id: 'vidly',
    label: 'Vidly',
    priority: 88,
    embedHosts: ['vidly.pro'],
    manifestPatterns: [/api\.rousav\.tech\/p\/.*\/(master|video|playlist)/i, /proxy\.streamrip\.fun\/m\//i, /\.m3u8/i],
    subtitlePatterns: [/simp\.rousav\.tech\/.*\/subs\/.*\.vtt/i, /api\.rousav\.tech\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidly\.pro\/api\/sources/i, /vidly\.pro\/api\/thumbs/i],
    requiredHeaders: { referer: 'https://vidly.pro/', origin: 'https://vidly.pro' },
    protocol: 'hls',
    telemetryDialect: 'vidly_event',
    knownServers: [
      { id: 'rousav-main', label: 'Rousav', priority: 100, matchPattern: /api\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'streamrip-main', label: 'StreamRip', priority: 95, matchPattern: /proxy\.streamrip\.fun/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  filmu: {
    id: 'filmu',
    label: 'Filmu',
    priority: 86,
    embedHosts: ['embed.filmu.in', 'vidly.pro', 'vidfast.vc'],
    manifestPatterns: [/api\.rousav\.tech\/p\/.*\/(master|video|playlist)/i, /moon\.goldenkite\.top\/vd/i, /proxy\.streamrip\.fun\/m\//i, /\.m3u8/i],
    subtitlePatterns: [/simp\.rousav\.tech\/.*\/subs\/.*\.vtt/i, /api\.rousav\.tech\/.*\/subs\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidly\.pro\/api\/sources/i, /vidly\.pro\/api\/thumbs/i],
    requiredHeaders: { referer: 'https://vidly.pro/', origin: 'https://vidly.pro' },
    protocol: 'hls',
    telemetryDialect: 'vidly_event',
    knownServers: [
      { id: 'rousav-main', label: 'Rousav', priority: 100, matchPattern: /api\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'streamrip-main', label: 'StreamRip', priority: 95, matchPattern: /proxy\.streamrip\.fun/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'goldenkite', label: 'GoldenKite', priority: 70, matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidnest: {
    id: 'vidnest',
    label: 'VidNest',
    priority: 82,
    embedHosts: ['vidnest.fun'],
    manifestPatterns: [/pwcloud\.animanga\.fun\/hls\//i, /\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidnest\./i],
    requiredHeaders: { referer: 'https://vidnest.fun/', origin: 'https://vidnest.fun' },
    protocol: 'hls',
    telemetryDialect: 'player_event',
    knownServers: [
      { id: 'pwcloud', label: 'PWCloud', priority: 95, matchPattern: /pwcloud\.animanga\.fun/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidfast: {
    id: 'vidfast',
    label: 'vidfast',
    priority: 80,
    embedHosts: ['vidfast.pro', 'vidfast.vc'],
    manifestPatterns: [/moon\.goldenkite\.top\/vd/i, /sun\d*\.warmsquare\.top/i, /\.m3u8/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidfast\.(pro|vc)\/api\//i],
    requiredHeaders: { referer: 'https://vidfast.pro/', origin: 'https://vidfast.pro' },
    protocol: 'hls',
    telemetryDialect: 'player_event',
    knownServers: [
      { id: 'goldenkite', label: 'GoldenKite', priority: 85, matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'warmsquare', label: 'WarmSquare', priority: 80, matchPattern: /warmsquare\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  cineverse: {
    id: 'cineverse',
    label: 'Cineverse',
    priority: 75,
    embedHosts: ['rozgarlelo.modiplay.xyz', 'modiplay.xyz', 'cineverse.'],
    manifestPatterns: [/silverwavegroup\.space\/.*master\.txt/i, /master\.txt/i, /\.m3u8/i],
    subtitlePatterns: [/subtitle_fetch\.php/i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vsembed\.com\/api\//i],
    requiredHeaders: { referer: 'https://rozgarlelo.modiplay.xyz/', origin: 'https://rozgarlelo.modiplay.xyz' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'silverwave', label: 'SilverWave', priority: 85, matchPattern: /silverwavegroup\.space/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidout: {
    id: 'vidout',
    label: 'VIDOUT',
    priority: 72,
    embedHosts: ['vidout.pages.dev', 'vidy.st'],
    manifestPatterns: [/mortgagerefinance\.cfd/i, /darkbright\d*\.top/i, /sooplive\.com/i, /img1\.hscow\.com/i, /moon\.goldenkite\.top\/vd/i, /\.m3u8/i, /master\.txt/i],
    subtitlePatterns: [/acek-cdn\.com\/vtt\//i, /dramiyos-cdn\.com\/vtt\//i, /subtitles\.vidy\.st/i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/raw\.githubusercontent\.com\/Watchout2025\/api\//i],
    requiredHeaders: { referer: 'https://vidout.pages.dev/', origin: 'https://vidout.pages.dev' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'vidout-refinance', label: 'Alpha', priority: 90, matchPattern: /mortgagerefinance\.cfd/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidout-img1', label: 'Beta', priority: 82, matchPattern: /img1\.hscow\.com/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidout-maple', label: 'Maple', priority: 78, matchPattern: /darkbright\d*\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidout-soop', label: 'Gamma', priority: 70, matchPattern: /sooplive\.com/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'vidout-rousav-img', label: 'Mirror', priority: 20, matchPattern: /img\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: false } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidlink: {
    id: 'vidlink',
    label: 'VidLink',
    priority: 68,
    embedHosts: ['vidlink.pro'],
    manifestPatterns: [/\.mpd/i, /\.m3u8/i],
    subtitlePatterns: [/cacdn\.hakunaymatata\.com\/subtitle\//i, /\.srt/i, /\.vtt/i],
    serverApiPatterns: [/vidlink\.pro\/api\/(b|mercury|venus)/i],
    requiredHeaders: { referer: 'https://vidlink.pro/', origin: 'https://vidlink.pro' },
    protocol: 'dash',
    telemetryDialect: 'player_event',
    knownServers: [
      { id: 'flooderrr-dash', label: 'Flooderrr DASH', priority: 40, matchPattern: /flooderrr\.store/i, protocol: 'dash', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'mercury', label: 'Mercury', priority: 70, matchPattern: /\/mercury/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } },
      { id: 'venus', label: 'Venus', priority: 65, matchPattern: /\/venus/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  gogo: {
    id: 'gogo',
    label: 'Gogo Server',
    priority: 72,
    embedHosts: ['gogoanime.me.uk', 'gogoanime', 'anihdplay'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/newplayer\.php/i],
    requiredHeaders: { referer: 'https://gogoanime.me.uk/', origin: 'https://gogoanime.me.uk' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidhawk: {
    id: 'vidhawk',
    label: 'VidHawk',
    priority: 66,
    embedHosts: ['vidhawk.buzz'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\//i],
    requiredHeaders: { referer: 'https://vidhawk.buzz/', origin: 'https://vidhawk.buzz' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  tryembed: {
    id: 'tryembed',
    label: 'TryEmbed',
    priority: 64,
    embedHosts: ['tryembed.us.cc'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\//i],
    requiredHeaders: { referer: 'https://tryembed.us.cc/', origin: 'https://tryembed.us.cc' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidstreaming: {
    id: 'vidstreaming',
    label: 'Vidstreaming',
    priority: 62,
    embedHosts: ['vidsrc.me'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\//i],
    requiredHeaders: { referer: 'https://vidsrc.me/', origin: 'https://vidsrc.me' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  multinime: {
    id: 'multinime',
    label: 'MultiNime',
    priority: 65,
    embedHosts: ['multinime', 'flixcloud', 'anihdplay'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [/\/api\//i],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  h1: {
    id: 'h1',
    label: 'H1',
    priority: 74,
    embedHosts: ['filesforever', 'smwh', 'streamwish', 'hglink', 'swishsrv'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  h2: {
    id: 'h2',
    label: 'H2',
    priority: 73,
    embedHosts: ['rpmshre', 'rpmshare', 'rpmvid', 'rpmplay'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  h3: {
    id: 'h3',
    label: 'H3',
    priority: 72,
    embedHosts: ['upnshr', 'upns.one', 'upnshare', 'uns.bio'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  h4: {
    id: 'h4',
    label: 'H4',
    priority: 71,
    embedHosts: ['strmp2', 'streamp2p', 'p2pplay'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  h5: {
    id: 'h5',
    label: 'H5',
    priority: 70,
    embedHosts: ['flls', 'filelions', 'vidhide', 'minochinos'],
    manifestPatterns: [/\.m3u8/i, /\.mp4/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: {},
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  vidsrc_pm: {
    id: 'vidsrc_pm',
    label: 'VidSrc PM',
    priority: 60,
    embedHosts: ['vidsrc.pm', 'vidprime.top'],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i],
    subtitlePatterns: [/rest\.opensubtitles\.org\//i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidprime\.top\/api\/vidora\//i],
    requiredHeaders: { referer: 'https://vidprime.top/', origin: 'https://vidprime.top' },
    protocol: 'embed',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'vidora', label: 'Vidora', priority: 60, matchPattern: /\/vidora\//i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  framextv: {
    id: 'framextv',
    label: 'FrameXTV',
    priority: 50,
    embedHosts: ['framextv.cc', 'framextv.app', 'vidly.pro'],
    manifestPatterns: [/api\.rousav\.tech\/p\/.*\/(master|video|playlist)/i, /edge\d*\.framextv\.app\/api\/proxy/i, /\.m3u8/i],
    subtitlePatterns: [/simp\.rousav\.tech\/.*\/subs\/.*\.vtt/i, /\.vtt/i, /\.srt/i],
    serverApiPatterns: [/vidly\.pro\/api\/sources/i],
    requiredHeaders: { referer: 'https://vidly.pro/', origin: 'https://vidly.pro' },
    protocol: 'hls',
    telemetryDialect: 'vidly_event',
    knownServers: [
      { id: 'rousav-main', label: 'Rousav', priority: 95, matchPattern: /api\.rousav\.tech/i, protocol: 'hls', supports: { quality: true, audio: true, subtitle: true } },
      { id: 'framex-proxy', label: 'FrameX', priority: 90, matchPattern: /framextv\.app\/api\/proxy/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: true, subtitle: true, speed: true, aspect: true, servers: true }
  },

  '2embed': {
    id: '2embed',
    label: '2Embed',
    priority: 30,
    embedHosts: ['2embed.cc', 'www.2embed.cc'],
    manifestPatterns: [/moon\.goldenkite\.top\/vd/i, /\.m3u8/i],
    subtitlePatterns: [/\.vtt/i, /\.srt/i],
    serverApiPatterns: [],
    requiredHeaders: { referer: 'https://www.2embed.cc/', origin: 'https://www.2embed.cc' },
    protocol: 'hls',
    telemetryDialect: 'none',
    knownServers: [
      { id: 'goldenkite', label: 'GoldenKite', priority: 60, matchPattern: /moon\.goldenkite\.top/i, protocol: 'hls', supports: { quality: true, audio: false, subtitle: true } }
    ],
    externalSubtitles: [],
    capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
  },

  autoembed: {
    id: 'autoembed',
    label: 'AutoEmbed',
    priority: 10,
    captcha: true,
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

  generic: {
    id: 'generic',
    label: 'Stream',
    priority: 5,
    embedHosts: [],
    manifestPatterns: [/\.m3u8/i, /\.mpd/i, /master\.txt/i],
    mediaPatterns: [/\.mp4(\?|$)/i],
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

/** Generate a clean, user-friendly server name instead of raw random CDN hostnames. */
export function friendlyServerLabel(urlOrHost) {
  const s = String(urlOrHost || '').toLowerCase();
  if (s.includes('vidbolt.cymru')) return 'Cymru';
  if (s.includes('api.rousav.tech')) return 'Rousav';
  if (s.includes('img.rousav.tech')) return 'Mirror';
  if (s.includes('nexora')) return 'Nexora';
  if (s.includes('pwcloud')) return 'PWCloud';
  if (s.includes('goldenkite')) return 'GoldenKite';
  if (s.includes('warmsquare')) return 'WarmSquare';
  if (s.includes('silverwave') || s.includes('rozgarlelo') || s.includes('modiplay')) return 'SilverWave';
  if (s.includes('hakunaymatata')) return 'Atlas';
  if (s.includes('mortgagerefinance')) return 'Alpha';
  if (s.includes('img1.hscow')) return 'Beta';
  if (s.includes('darkbright')) return 'Maple';
  if (s.includes('sooplive')) return 'Gamma';
  if (s.includes('flooderrr')) return 'Flooderrr';
  try {
    const host = new URL(urlOrHost).hostname.replace(/^www\./, '').replace(/^api\./, '');
    const core = host.split('.')[0];
    if (core && core.length <= 14) return core.charAt(0).toUpperCase() + core.slice(1);
  } catch (_) {}
  return 'Server';
}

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
    if (host && cfg.embedHosts.some((h) => host === h.replace(/^www\./, '') || host.endsWith('.' + h.replace(/^www\./, '')) || host.includes(h.replace(/^www\./, '')))) {
      return cfg;
    }
  }
  // Never leave non-YouTube embed sources unextracted as inert 'generic':
  // build a dynamic host-scoped config with real Referer/Origin headers!
  if (host && !/youtube|youtu\.be/i.test(host)) {
    const origin = `https://${host}`;
    const core = host.split('.')[0].replace(/[^a-z0-9]/gi, '') || 'source';
    return {
      ...PROVIDER_MATRIX.generic,
      id: core.toLowerCase(),
      label: label || (core.charAt(0).toUpperCase() + core.slice(1)),
      protocol: 'hls',
      embedHosts: [host],
      requiredHeaders: { referer: `${origin}/`, origin },
      capabilities: { play: true, pause: true, seek: true, quality: true, audio: false, subtitle: true, speed: true, aspect: true, servers: true }
    };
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
  const proto = /\.mpd(\?|$)/i.test(u) ? 'dash' : /\.mp4(\?|$)/i.test(u) ? 'mp4' : 'hls';
  return {
    id: `srv-${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
    label: friendlyServerLabel(u),
    priority: proto === 'hls' ? 65 : proto === 'mp4' ? 55 : 30,
    protocol: proto,
    supports: {
      quality: proto === 'hls',
      audio: proto === 'hls' && (providerConfig.capabilities?.audio ?? false),
      subtitle: true
    }
  };
}
