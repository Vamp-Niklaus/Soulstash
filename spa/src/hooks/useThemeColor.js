import { useEffect, useState } from 'react';

const STORAGE_KEY = 'ss_theme_color_v1';

function readTheme() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!stored?.color) return null;
    return {
      color: String(stored.color),
      intensity: Math.max(0, Math.min(100, Number(stored.intensity) || 0))
    };
  } catch {
    return null;
  }
}

function mixWithBlack(hex, intensity) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length < 6) return '#090a0c';
  const amount = Math.max(0, Math.min(100, Number(intensity) || 0)) / 100;
  const channel = (start) => Math.round(parseInt(clean.slice(start, start + 2), 16) * amount);
  return `#${[0, 2, 4].map((start) => channel(start).toString(16).padStart(2, '0')).join('')}`;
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
      root.style.removeProperty('--cinema-bg');
      meta.setAttribute('content', '#090a0c');
      return;
    }
    const mixed = mixWithBlack(theme.color, theme.intensity);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
    root.classList.add('user-theme');
    root.style.setProperty('--cinema-bg', mixed);
    meta.setAttribute('content', mixed);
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
