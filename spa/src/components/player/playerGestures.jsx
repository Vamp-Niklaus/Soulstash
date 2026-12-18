import { useEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { saveVolumePref } from './playerPrefs.js';

export const playerZoom = registerPlugin('ZoomPlugin');
export const playerTap = registerPlugin('NativeTap');
const native = Capacitor.isNativePlatform();

const TAP_MOVE = 14;
const SWIPE_START = 22;
const PINCH_STEP = 0.16;
const LEVEL_SWIPE = 170;
const FIT_ORDER = ['normal', 'fit', 'stretch'];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Finds the rectangle inside a video frame that is not a black bar.
function measureContent(video, box) {
  if (!video || !box || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const maxEdge = 96;
  const ratio = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.max(8, Math.round(video.videoWidth * ratio));
  const height = Math.max(8, Math.round(video.videoHeight * ratio));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  const bright = (x, y) => {
    const i = (y * width + x) * 4;
    return data[i] > 18 || data[i + 1] > 18 || data[i + 2] > 18;
  };
  const rowEmpty = (y) => {
    let hits = 0;
    for (let x = 0; x < width; x += 2) if (bright(x, y)) hits += 1;
    return hits < width * 0.02;
  };
  const colEmpty = (x) => {
    let hits = 0;
    for (let y = 0; y < height; y += 2) if (bright(x, y)) hits += 1;
    return hits < height * 0.02;
  };
  let top = 0;
  let bottom = height - 1;
  let left = 0;
  let right = width - 1;
  while (top < bottom && rowEmpty(top)) top += 1;
  while (bottom > top && rowEmpty(bottom)) bottom -= 1;
  while (left < right && colEmpty(left)) left += 1;
  while (right > left && colEmpty(right)) right -= 1;
  const fracW = (right - left + 1) / width;
  const fracH = (bottom - top + 1) / height;
  if (fracW < 0.2 || fracH < 0.2 || !box.width || !box.height) return null;

  const ew = video.offsetWidth || box.width;
  const eh = video.offsetHeight || box.height;
  const boxRatio = ew / eh;
  const videoRatio = video.videoWidth / video.videoHeight;
  const dispW = videoRatio > boxRatio ? ew : eh * videoRatio;
  const dispH = videoRatio > boxRatio ? ew / videoRatio : eh;
  const contentW = Math.max(1, dispW * fracW);
  const contentH = Math.max(1, dispH * fracH);
  const scaleX = clamp(box.width / contentW, 1, 2.4);
  const scaleY = clamp(box.height / contentH, 1, 2.4);
  const fit = Math.max(scaleX, scaleY);
  if (fit < 1.04) return null;
  return { fit, x: scaleX, y: scaleY };
}

export function playerStageStyle({ fitMode, fitScale, buttonScale, brightness, kind, boxAspect }) {
  const zoom = buttonScale || 1;
  const measured = kind === 'video' && Boolean(fitScale?.measured);
  let objectFit;
  let transform = zoom !== 1 ? `scale(${zoom})` : 'none';
  if (fitMode === 'fit') {
    if (measured) {
      objectFit = 'contain';
      transform = `scale(${(fitScale.fit || 1) * zoom})`;
    } else if (kind === 'video') {
      objectFit = 'cover';
    } else {
      const wideFit = boxAspect && boxAspect > 1.85 ? clamp(boxAspect / (16 / 9), 1.15, 1.32) : 1.15;
      transform = `scale(${(wideFit * zoom).toFixed(3)})`;
    }
  } else if (fitMode === 'stretch') {
    if (measured) {
      objectFit = 'contain';
      transform = `scale(${(fitScale.x || 1) * zoom}, ${(fitScale.y || 1) * zoom})`;
    } else if (kind === 'video') {
      objectFit = 'fill';
    } else if (boxAspect && boxAspect > 1.85) {
      const sx = clamp(boxAspect / (16 / 9), 1.12, 1.35);
      transform = `scale(${(sx * zoom).toFixed(3)}, ${zoom.toFixed(3)})`;
    } else {
      transform = `scale(${(1.06 * zoom).toFixed(3)}, ${(1.22 * zoom).toFixed(3)})`;
    }
  }
  const style = {
    transform,
    transformOrigin: 'center center',
    transition: 'transform 0.18s ease'
  };
  if (objectFit) style.objectFit = objectFit;
  if (!native && brightness < 0.999) style.filter = `brightness(${(0.15 + brightness * 0.85).toFixed(3)})`;
  return style;
}

export function PlayerGestureHud({ hud }) {
  if (!hud) return null;
  const label = String(hud.value || '');
  const icon = hud.kind === 'volume'
    ? (hud.value <= 0 ? 'fa-volume-mute' : hud.value < 0.5 ? 'fa-volume-down' : 'fa-volume-up')
    : hud.kind === 'brightness'
      ? 'fa-sun'
      : label === 'Stretch'
        ? 'fa-arrows-alt'
        : label.includes('Crop')
          ? 'fa-expand-arrows-alt'
          : label === 'Fit' || label.includes('Fill')
            ? 'fa-expand'
            : 'fa-compress';
  const numeric = typeof hud.value === 'number';
  return (
    <div
      style={{
        pointerEvents: 'none',
        position: 'absolute',
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
        zIndex: 80,
        width: 176,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 8,
        borderRadius: 16,
        background: 'rgba(0,0,0,0.78)',
        padding: '12px 16px',
        color: '#fff'
      }}
    >
      <i className={`fas ${icon}`} style={{ fontSize: 18 }} />
      {numeric ? (
        <>
          <div style={{ height: 6, width: '100%', overflow: 'hidden', borderRadius: 999, background: 'rgba(255,255,255,0.2)' }}>
            <div style={{ height: '100%', width: `${Math.round(hud.value * 100)}%`, background: '#fff' }} />
          </div>
          <span style={{ fontSize: 12 }}>{Math.round(hud.value * 100)}%</span>
        </>
      ) : (
        <span style={{ fontSize: 14, fontWeight: 600 }}>{hud.value}</span>
      )}
    </div>
  );
}

function currentBoxAspect(boxRef) {
  const rect = boxRef?.current?.getBoundingClientRect?.();
  if (rect && rect.height > 0) return rect.width / rect.height;
  if (typeof window !== 'undefined' && window.innerHeight > 0) return window.innerWidth / window.innerHeight;
  return 16 / 9;
}

export function usePlayerGestures({ enabled, videoRef, boxRef, passClickRef, resetKey, buttonScale = 1, onFitChange, onTap }) {
  const [fitMode, setFitMode] = useState('normal');
  const [fitScale, setFitScale] = useState({ fit: 1, x: 1, y: 1, measured: false });
  const [brightness, setBrightness] = useState(1);
  const [hud, setHud] = useState(null);
  const [boxAspect, setBoxAspect] = useState(() => currentBoxAspect(boxRef));
  const pointers = useRef(new Map());
  const gesture = useRef(false);
  const multiTouch = useRef(false);
  const swipeChanged = useRef(false);
  const pinch = useRef(null);
  const levels = useRef({ volume: 1, brightness: 1 });
  const origin = useRef(null);
  const hideTimer = useRef(0);
  const onTapRef = useRef(onTap);
  const onFitChangeRef = useRef(onFitChange);
  const fitModeRef = useRef(fitMode);
  const buttonScaleRef = useRef(buttonScale);
  onTapRef.current = onTap;
  onFitChangeRef.current = onFitChange;
  fitModeRef.current = fitMode;
  buttonScaleRef.current = buttonScale;

  const clearTouches = () => {
    pointers.current.clear();
    gesture.current = false;
    multiTouch.current = false;
    swipeChanged.current = false;
    pinch.current = null;
    origin.current = null;
  };

  useEffect(() => {
    if (!enabled) {
      pinch.current = null;
      swipeChanged.current = false;
    }
  }, [enabled]);

  useEffect(() => {
    setFitMode('normal');
    setFitScale({ fit: 1, x: 1, y: 1, measured: false });
    clearTouches();
  }, [resetKey]);

  useEffect(() => {
    const syncAspect = () => setBoxAspect(currentBoxAspect(boxRef));
    syncAspect();
    window.addEventListener('resize', syncAspect);
    window.addEventListener('orientationchange', syncAspect);
    window.addEventListener('blur', clearTouches);
    return () => {
      window.removeEventListener('resize', syncAspect);
      window.removeEventListener('orientationchange', syncAspect);
      window.removeEventListener('blur', clearTouches);
    };
  }, [boxRef]);

  useEffect(() => {
    if (!native) return undefined;
    playerZoom.getVolume?.().then((res) => {
      if (Number.isFinite(res?.value)) levels.current.volume = res.value;
    }).catch(() => {});
    playerZoom.getBrightness?.().then((res) => {
      if (Number.isFinite(res?.value) && res.value >= 0) {
        levels.current.brightness = res.value;
        setBrightness(res.value);
      }
    }).catch(() => {});
    return undefined;
  }, []);

  const showHud = (next) => {
    setHud(next);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setHud(null), 700);
  };

  const applyVolume = (value) => {
    const next = clamp(value, 0, 1);
    levels.current.volume = next;
    const video = videoRef?.current;
    if (native) playerZoom.setVolume?.({ value: next }).catch(() => {});
    else if (video) {
      video.volume = next;
      video.muted = next === 0;
    }
    showHud({ kind: 'volume', value: next });
  };

  const applyBrightness = (value) => {
    const next = clamp(value, 0.02, 1);
    levels.current.brightness = next;
    setBrightness(next);
    if (native) playerZoom.setBrightness?.({ value: next }).catch(() => {});
    showHud({ kind: 'brightness', value: next });
  };

  const applyFit = (mode, { silent = false } = {}) => {
    const video = videoRef?.current;
    const box = boxRef?.current?.getBoundingClientRect();
    if (box && box.height > 0) setBoxAspect(box.width / box.height);
    let measured = null;
    if (video && box && mode !== 'normal') {
      try { measured = measureContent(video, box); } catch { measured = null; }
    }
    if (mode === 'normal' || !measured) setFitScale({ fit: 1, x: 1, y: 1, measured: false });
    else setFitScale({ fit: measured.fit, x: measured.x, y: measured.y, measured: true });
    setFitMode(mode);
    if (!silent) {
      onFitChangeRef.current?.(mode);
      showHud({ kind: 'fit', value: mode === 'fit' ? 'Fit' : mode === 'stretch' ? 'Stretch' : 'Normal' });
    }
  };

  const resetFit = () => applyFit('normal', { silent: true });

  const showZoomHud = (label) => {
    showHud({ kind: 'fit', value: label });
  };

  const screenZone = (clientX) => {
    const rect = boxRef?.current?.getBoundingClientRect?.();
    const left = rect ? rect.left : 0;
    const width = (rect && rect.width > 0 ? rect.width : window.innerWidth) || 1;
    const x = (clientX - left) / width;
    if (x < 1 / 3) return 'brightness';
    if (x > 2 / 3) return 'volume';
    return 'middle';
  };

  const quietLevel = (kind, value) => {
    const next = kind === 'brightness' ? clamp(value, 0.02, 1) : clamp(value, 0, 1);
    if (kind === 'volume') {
      levels.current.volume = next;
      if (native) playerZoom.setVolume?.({ value: next }).catch(() => {});
      else if (videoRef?.current) {
        videoRef.current.muted = next <= 0.001;
        videoRef.current.volume = next;
      }
    } else {
      levels.current.brightness = next;
      setBrightness(next);
      if (native) playerZoom.setBrightness?.({ value: next }).catch(() => {});
    }
  };

  const onPointerDown = (event) => {
    if (event.target?.closest?.('button, a, input, select, textarea, [data-player-action], [data-direct-slider], [data-direct-menu]')) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 1) {
      multiTouch.current = false;
      gesture.current = false;
      swipeChanged.current = false;
      pinch.current = null;
      const video = videoRef?.current;
      const volume = !native && video ? (video.muted ? 0 : video.volume) : levels.current.volume;
      const touchOrigin = { x: event.clientX, y: event.clientY, volume, brightness: levels.current.brightness, side: null };
      origin.current = touchOrigin;
      if (native) {
        playerZoom.getVolume?.().then((res) => {
          if (Number.isFinite(res?.value)) {
            levels.current.volume = res.value;
            if (origin.current === touchOrigin && !swipeChanged.current && !multiTouch.current) {
              touchOrigin.volume = res.value;
            }
          }
        }).catch(() => {});
        playerZoom.getBrightness?.().then((res) => {
          if (Number.isFinite(res?.value) && res.value >= 0) {
            levels.current.brightness = res.value;
            if (origin.current === touchOrigin && !swipeChanged.current && !multiTouch.current) {
              touchOrigin.brightness = res.value;
            }
          }
        }).catch(() => {});
      }
    } else if (pointers.current.size >= 2) {
      multiTouch.current = true;
      gesture.current = true;
      if (swipeChanged.current && origin.current?.side) {
        const activeSide = origin.current.side;
        quietLevel(activeSide, activeSide === 'volume' ? origin.current.volume : origin.current.brightness);
        swipeChanged.current = false;
        origin.current.side = null;
      }
      if (enabled) {
        const [a, b] = [...pointers.current.values()];
        pinch.current = { distance: distance(a, b) || 1, stepped: false };
      }
    }
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };

  const onPointerMove = (event) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.stopPropagation();
    if (!enabled) return;
    if (pointers.current.size >= 2) {
      if (pinch.current && !pinch.current.stepped) {
        const [a, b] = [...pointers.current.values()];
        const ratio = distance(a, b) / pinch.current.distance;
        if (ratio > 1 + PINCH_STEP || ratio < 1 - PINCH_STEP) {
          pinch.current.stepped = true;
          gesture.current = true;
          let next;
          if (fitModeRef.current === 'normal' && buttonScaleRef.current > 1.01) {
            next = ratio > 1 ? (buttonScaleRef.current >= 1.2 ? 'stretch' : 'fit') : 'normal';
          } else {
            const index = FIT_ORDER.indexOf(fitModeRef.current);
            next = FIT_ORDER[clamp(index + (ratio > 1 ? 1 : -1), 0, FIT_ORDER.length - 1)];
          }
          applyFit(next);
        }
      }
      if (event.cancelable) event.preventDefault();
      return;
    }
    // Never fall back into single-finger brightness/volume when lifting a finger after a pinch.
    if (multiTouch.current) return;
    const start = origin.current;
    if (!start || pointers.current.size !== 1) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!gesture.current) {
      if (Math.abs(dy) < SWIPE_START || Math.abs(dy) < Math.abs(dx) * 1.15) return;
      const side = screenZone(start.x);
      if (side === 'middle') return;
      gesture.current = true;
      origin.current = { ...start, side };
    }
    const activeSide = origin.current?.side;
    if (!gesture.current || !activeSide) return;
    const delta = -(event.clientY - start.y) / LEVEL_SWIPE;
    if (activeSide === 'volume') {
      if (!native && !videoRef?.current) return;
      swipeChanged.current = true;
      applyVolume(start.volume + delta);
    } else if (activeSide === 'brightness') {
      swipeChanged.current = true;
      applyBrightness(start.brightness + delta);
    }
    if (event.cancelable) event.preventDefault();
  };

  const finishPointer = (event) => {
    const tracked = pointers.current.has(event.pointerId);
    pointers.current.delete(event.pointerId);
    if (!tracked) return;
    if (pointers.current.size === 1) {
      pinch.current = null;
    }
    if (pointers.current.size === 0) {
      const moved = origin.current
        ? Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y)
        : 0;
      const wasGesture = gesture.current || multiTouch.current || moved > TAP_MOVE;
      gesture.current = false;
      multiTouch.current = false;
      swipeChanged.current = false;
      pinch.current = null;
      origin.current = null;
      if (!wasGesture) {
        onTapRef.current?.();
        if (passClickRef?.current && event.currentTarget) {
          const surface = event.currentTarget;
          const x = event.clientX;
          const y = event.clientY;
          const restore = () => { surface.style.pointerEvents = 'auto'; };
          window.setTimeout(() => {
            surface.style.pointerEvents = 'none';
            if (!native) {
              restore();
              return;
            }
            const dpr = window.devicePixelRatio || 1;
            Promise.resolve(playerTap.tap?.({ x: x * dpr, y: y * dpr }))
              .catch(() => {})
              .finally(() => window.setTimeout(restore, 160));
          }, 320);
        }
      } else if (videoRef?.current && !native) {
        saveVolumePref(videoRef.current);
      }
    }
    event.stopPropagation();
  };

  return {
    fitMode,
    fitScale,
    brightness,
    boxAspect,
    hud,
    applyFit,
    resetFit,
    showZoomHud,
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: finishPointer,
      onPointerCancel: finishPointer,
      onClick: (event) => {
        event.preventDefault();
        event.stopPropagation();
      },
      onTouchStart: (event) => {
        if (event.target?.closest?.('button, a, input, select, textarea, [data-player-action], [data-direct-slider], [data-direct-menu]')) return;
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
      }
    }
  };
}
