import { useState } from 'react';

const PUBLIC_SHARE_ORIGIN = 'https://soulstash.onrender.com';

function pageUrl(path) {
  if (!path) {
    const loc = `${window.location.pathname || '/'}${window.location.search || ''}${window.location.hash || ''}`;
    return new URL(loc, PUBLIC_SHARE_ORIGIN).href;
  }
  if (/^https?:\/\//i.test(path)) {
    try {
      const u = new URL(path);
      return new URL(`${u.pathname}${u.search}${u.hash}`, PUBLIC_SHARE_ORIGIN).href;
    } catch {
      return path;
    }
  }
  return new URL(path, PUBLIC_SHARE_ORIGIN).href;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    const input = document.createElement('textarea');
    input.value = value;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
  }
}

export function ShareButton({ path, className = '' }) {
  const [copied, setCopied] = useState(false);

  async function copy(event) {
    event.preventDefault();
    event.stopPropagation();
    await copyText(pageUrl(path));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? 'Copied' : 'Share link'}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors ${
        copied
          ? 'border-white bg-white text-black'
          : 'border-white/15 bg-white/[0.08] text-white/90 hover:bg-white/[0.15] hover:text-white'
      } ${className}`}
    >
      <i className={`fas ${copied ? 'fa-check' : 'fa-link'} text-[11px]`} />
      <span>{copied ? 'Copied' : 'Share'}</span>
    </button>
  );
}
