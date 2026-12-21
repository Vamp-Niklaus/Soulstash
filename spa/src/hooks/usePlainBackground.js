import { useEffect, useState } from 'react';

const KEY = 'ss_plain_background';
const EVENT = 'ss-plain-background';

export function plainBackgroundEnabled() {
  try {
    const raw = localStorage.getItem(KEY);
    // Default OFF for page-wide misted background artwork (plain = true by default)
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function syncPlainBackgroundClass(on) {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('plain-page-bg', Boolean(on));
  }
}

syncPlainBackgroundClass(plainBackgroundEnabled());

export function setPlainBackgroundEnabled(on) {
  const next = Boolean(on);
  try {
    localStorage.setItem(KEY, next ? '1' : '0');
  } catch { /* private mode */ }
  syncPlainBackgroundClass(next);
  window.dispatchEvent(new Event(EVENT));
}

export function usePlainBackground() {
  const [on, setOn] = useState(plainBackgroundEnabled);
  useEffect(() => {
    syncPlainBackgroundClass(on);
  }, [on]);
  useEffect(() => {
    const sync = () => {
      const next = plainBackgroundEnabled();
      syncPlainBackgroundClass(next);
      setOn(next);
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [on, setPlainBackgroundEnabled];
}
