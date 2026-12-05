// Volume, mute and playback speed the viewer last chose in the direct player, kept across videos.
//
// Preferences are saved only from the viewer's own actions, never from the video's
// volumechange / ratechange events: autoplay can mute the video by itself (see safePlay)
// and a new stream resets the speed, and neither should overwrite what the viewer picked.

const PREFS_KEY = 'soulstash_player_prefs';

function readPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writePrefs(patch) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch }));
  } catch (_) { /* storage unavailable or full; the setting just lasts for this video */ }
}

/** Remembers the video's current volume and mute state. Call after the viewer changes either. */
export function saveVolumePref(video) {
  if (!video) return;
  writePrefs({ volume: video.volume, muted: video.muted });
}

/** Remembers the playback speed the viewer picked. */
export function saveRatePref(rate) {
  if (Number.isFinite(rate) && rate > 0) writePrefs({ rate });
}

/** Applies the remembered volume, mute state and speed to a video element. */
export function applyPlayerPrefs(video) {
  if (!video) return;
  const { volume, muted, rate } = readPrefs();
  if (Number.isFinite(volume) && volume >= 0 && volume <= 1) video.volume = volume;
  if (typeof muted === 'boolean') video.muted = muted;
  if (Number.isFinite(rate) && rate > 0) {
    // Loading a new stream resets playbackRate to defaultPlaybackRate, so set both.
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
  }
}
