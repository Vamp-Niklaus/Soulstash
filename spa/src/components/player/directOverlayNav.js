// Shared keyboard / remote navigation for the Kartoon internal player overlay.
// Used by the TV spatial-nav hook and by the desktop key handler, so both behave the same.
//
// Rows (top to bottom):
//   0  CC / Audio / Quality / Settings
//   1  -10s / Play-Pause / +10s
//   2  seek line (Left/Right = -120s / +120s)
//   3  Play-Pause / Prev / Next / Mute / volume (Left/Right = -/+ volume) / Fullscreen
// Up/Down move between rows (nearest button by horizontal position).
// Down from the last row returns focus to the video. Inside an open menu, Up/Down move through its items.

import { seekTo } from './hlsSession.js';
import { saveVolumePref } from './playerPrefs.js';

// Left/Right on the focused seek line jump this many seconds (the -10s / +10s buttons and the focused video keep 10s).
export const SEEK_LINE_STEP = 120;

export function seekVideo(video, delta, hls = null) {
  if (!video) return;
  // seekTo clamps to the real duration (video.duration can be Infinity for HLS, which used to block forward seeks).
  seekTo(video, (video.currentTime || 0) + delta, hls);
}

export function changeVideoVolume(video, delta) {
  if (!video) return;
  const next = Math.max(0, Math.min(1, video.volume + delta));
  video.volume = next;
  video.muted = next === 0;
  saveVolumePref(video);
}

const itemsIn = (container) => Array.from(
  container.querySelectorAll('button:not(:disabled), input[data-direct-slider]')
).filter((el) => el.getClientRects().length > 0);

const centreX = (el) => {
  const r = el.getBoundingClientRect();
  return r.left + r.width / 2;
};

// Returns true when the key was handled.
export function handleDirectOverlayKey(key, active, overlay, video, focusEl) {
  if (!overlay || !active || !overlay.contains(active)) return false;

  const menu = active.closest('[data-direct-menu]');
  if (menu) {
    const rowWrappers = Array.from(menu.querySelectorAll('[data-menu-row="true"]'))
      .filter((rw) => itemsIn(rw).length > 0);

    // Fallback when rows don't use data-menu-row
    if (rowWrappers.length > 0) {
      const rIdx = rowWrappers.findIndex((rw) => rw.contains(active));
      if (rIdx >= 0) {
        const rowBtns = itemsIn(rowWrappers[rIdx]);
        const cIdx = rowBtns.indexOf(active);

        if (key === 'ArrowLeft' || key === 'ArrowRight') {
          if (active.getAttribute('data-step-item') === 'true') {
            active.dispatchEvent(new CustomEvent('ss-step', { detail: key === 'ArrowRight' ? 1 : -1 }));
            return true;
          }
          // Strictly 2D within the current row (Source <-> Retry/Star); clamp at both ends!
          const dir = key === 'ArrowRight' ? 1 : -1;
          const nextCol = cIdx + dir;
          if (nextCol >= 0 && nextCol < rowBtns.length) {
            focusEl(rowBtns[nextCol]);
          }
          return true;
        }

        if (key === 'ArrowUp' || key === 'ArrowDown') {
          // Up on first row returns to the owning trigger button
          if (key === 'ArrowUp' && rIdx === 0) {
            const trigger = overlay.querySelector('[data-direct-row="0"] button[aria-expanded="true"]');
            if (trigger) {
              focusEl(trigger);
              return true;
            }
          }
          // Move strictly between rows' primary (first) button; clamp at last row (NO wrap!)
          const nextRow = rIdx + (key === 'ArrowDown' ? 1 : -1);
          if (nextRow >= 0 && nextRow < rowWrappers.length) {
            const nextPrimary = itemsIn(rowWrappers[nextRow])[0];
            if (nextPrimary) focusEl(nextPrimary);
          }
          return true;
        }
      }
      return false;
    }

    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (active.getAttribute('data-step-item') === 'true') {
        active.dispatchEvent(new CustomEvent('ss-step', { detail: key === 'ArrowRight' ? 1 : -1 }));
      }
      return true;
    }
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return false;
    const items = itemsIn(menu);
    const idx = items.indexOf(active);
    if (idx < 0 || !items.length) return true;
    if (key === 'ArrowUp' && idx === 0) {
      const trigger = overlay.querySelector('[data-direct-row="0"] button[aria-expanded="true"]');
      if (trigger) {
        focusEl(trigger);
        return true;
      }
    }
    const nextIdx = idx + (key === 'ArrowDown' ? 1 : -1);
    if (nextIdx >= 0 && nextIdx < items.length) {
      focusEl(items[nextIdx]);
    }
    return true;
  }

  // Handle vertical Cast side sliders (left Brightness, right TV Volume) when focused
  const sideRole = active.getAttribute('data-cast-side');
  if (sideRole === 'brightness' || sideRole === 'volume') {
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      const step = key === 'ArrowUp' ? 1 : -1;
      overlay.dispatchEvent(new CustomEvent('soulstash:cast-side-step', { detail: { side: sideRole, step } }));
      return true;
    }
    if ((sideRole === 'brightness' && key === 'ArrowRight') || (sideRole === 'volume' && key === 'ArrowLeft')) {
      const row1 = overlay.querySelector('[data-direct-row="1"]');
      const r1Items = row1 ? itemsIn(row1) : [];
      const target = sideRole === 'brightness' ? r1Items[0] : r1Items[r1Items.length - 1];
      if (target) focusEl(target);
      return true;
    }
    return true;
  }

  const rows = Array.from(overlay.querySelectorAll('[data-direct-row]'));
  const r = rows.findIndex((row) => row.contains(active));
  if (r < 0) return false;

  const slider = active.getAttribute('data-direct-slider');
  const rowItems = itemsIn(rows[r]);
  const idx = rowItems.indexOf(active);

  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const dir = key === 'ArrowRight' ? 1 : -1;
    if (slider === 'seek') {
      const ev = new CustomEvent('soulstash:direct-seek-delta', { detail: { delta: dir * SEEK_LINE_STEP }, cancelable: true });
      const notCancelled = overlay.dispatchEvent(ev);
      if (notCancelled) seekVideo(video, dir * SEEK_LINE_STEP, video?.__hls || null);
      return true;
    }
    if (slider === 'volume') {
      const ev = new CustomEvent('soulstash:direct-vol-delta', { detail: { delta: dir * 0.05 }, cancelable: true });
      const notCancelled = overlay.dispatchEvent(ev);
      if (notCancelled) changeVideoVolume(video, dir * 0.05);
      return true;
    }
    if (idx < 0 || rowItems.length === 0) return true;
    // In Cast mode, Left from first Row 1 button -> Brightness slider; Right from last Row 1 button -> TV Volume slider
    if (rows[r].getAttribute('data-direct-row') === '1') {
      if (dir === -1 && idx === 0) {
        const bEl = overlay.querySelector('[data-cast-side="brightness"]');
        if (bEl && bEl.getClientRects().length > 0) { focusEl(bEl); return true; }
      }
      if (dir === 1 && idx === rowItems.length - 1) {
        const vEl = overlay.querySelector('[data-cast-side="volume"]');
        if (vEl && vEl.getClientRects().length > 0) { focusEl(vEl); return true; }
      }
    }
    // Leaving an open dropdown's trigger button horizontally closes the dropdown!
    if (active.getAttribute('aria-expanded') === 'true') {
      overlay.dispatchEvent(new CustomEvent('ss-close-menu'));
    }
    focusEl(rowItems[(idx + dir + rowItems.length) % rowItems.length]);
    return true;
  }

  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const dir = key === 'ArrowDown' ? 1 : -1;
    const targetRow = rows[r + dir];
    if (!targetRow) {
      if (dir === 1 && video) focusEl(video);
      return true;
    }
    const targets = itemsIn(targetRow);
    if (targets.length === 0) return true;
    const from = centreX(active);
    let best = targets[0];
    let bestDist = Infinity;
    for (const t of targets) {
      const d = Math.abs(centreX(t) - from);
      if (d < bestDist) { bestDist = d; best = t; }
    }
    focusEl(best);
    return true;
  }

  return false;
}
