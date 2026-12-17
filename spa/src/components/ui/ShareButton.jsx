import { toast } from '../../utils/toast.js';

export function ShareButton({ title, path, className = '', label = '' }) {
  async function share(event) {
    event?.preventDefault();
    event?.stopPropagation();
    const url = path ? new URL(path, window.location.origin).href : window.location.href;
    const payload = { title: title || document.title, url };
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share(payload);
        return;
      } catch (error) {
        if (error?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast('Could not share this page', 'error');
    }
  }

  return (
    <button type="button" onClick={share} aria-label={label || 'Share'} title={label || 'Share'} className={className}>
      <i className="fas fa-share-alt" />
      {label ? <span>{label}</span> : null}
    </button>
  );
}
