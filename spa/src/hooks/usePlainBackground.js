import { useEffect, useState } from 'react';

const KEY = 'ss_plain_background';
const EVENT = 'ss-plain-background';

export function plainBackgroundEnabled() {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function setPlainBackgroundEnabled(on) {
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch { /* private mode */ }
  window.dispatchEvent(new Event(EVENT));
}

export function usePlainBackground() {
  const [on, setOn] = useState(plainBackgroundEnabled);
  useEffect(() => {
    const sync = () => setOn(plainBackgroundEnabled());
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return [on, setPlainBackgroundEnabled];
}
