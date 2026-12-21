import { useEffect, useState } from 'react';

const STORAGE_KEY = 'ss_theme_color_v1';
// Matches the default brownish texture tint in styles.css (.app-shell--textured: --page-texture-tint: 92 77 55)
export const DEFAULT_TEXTURE_HEX = '#5c4d37';
export const DEFAULT_TEXTURE_INTENSITY = 100;

function readTheme() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!stored?.color) return null;
    return {
      color: String(stored.color),
      intensity: Math.max(0, Math.min(100, Number(stored.intensity) || DEFAULT_TEXTURE_INTENSITY))
    };
  } catch {
    return null;
  }
}

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '').trim();
  if (clean.length < 6) return [92, 77, 55];
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return [92, 77, 55];
  return [r, g, b];
}

function scaleRgb(rgb, intensity) {
  const amount = Math.max(0, Math.min(100, Number(intensity) || 0)) / 100;
  return rgb.map((c) => Math.round(c * amount));
}

function rgbToHex(rgb) {
  return `#${rgb.map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0')).join('')}`;
}

export function useThemeColor() {
  const [theme, setThemeState] = useState(readTheme);

  useEffect(() => {
    const root = document.documentElement;
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      document.head.appendChild(meta);
    }
    if (!theme?.color) {
      localStorage.removeItem(STORAGE_KEY);
      root.classList.remove('user-theme');
      root.style.removeProperty('--user-texture-tint');
      root.style.removeProperty('--page-texture-tint');
      root.style.removeProperty('--cinema-bg');
      meta.setAttribute('content', '#090a0c');
      return;
    }
    const baseRgb = hexToRgb(theme.color);
    const tintRgb = scaleRgb(baseRgb, theme.intensity);
    const tintTriple = `${tintRgb[0]} ${tintRgb[1]} ${tintRgb[2]}`;
    const deepBgHex = rgbToHex(scaleRgb(baseRgb, Math.round(theme.intensity * 0.22)));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
    root.classList.add('user-theme');
    root.style.setProperty('--user-texture-tint', tintTriple);
    root.style.setProperty('--page-texture-tint', tintTriple);
    root.style.setProperty('--cinema-bg', deepBgHex);
    meta.setAttribute('content', deepBgHex);
  }, [theme]);

  const setTheme = (next) => {
    if (!next?.color) {
      setThemeState(null);
      return;
    }
    setThemeState({
      color: next.color,
      intensity: Math.max(0, Math.min(100, Number(next.intensity) || 0))
    });
  };

  return [theme, setTheme];
}
