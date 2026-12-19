import { useEffect, useRef, useState } from 'react';
import { setExtractorPreviewVisible } from '../../utils/devMode.js';

const KIND_COLOR = {
  click: 'text-amber-300',
  server: 'text-cyan-300',
  stream: 'text-emerald-300',
  done: 'text-emerald-400 font-semibold',
  error: 'text-rose-400',
  start: 'text-blue-300 font-semibold',
  log: 'text-white/75'
};

const STATE_BADGE = {
  idle: 'bg-white/10 text-white/60',
  loading: 'bg-amber-500/20 text-amber-300 border border-amber-400/30',
  done: 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30',
  failed: 'bg-rose-500/20 text-rose-300 border border-rose-400/30'
};

export function TesterLivePanel({ activeProviderId = '', sourceStates = {}, onRetry = null }) {
  const [events, setEvents] = useState([]);
  const [expanded, setExpanded] = useState(true);
  const [previewOn, setPreviewOn] = useState(false);
  const listRef = useRef(null);

  useEffect(() => {
    const onLive = (ev) => {
      const d = ev?.detail;
      if (!d) return;
      setEvents((prev) => {
        const next = [...prev, { ...d, id: `${d.ts || Date.now()}-${prev.length}` }];
        return next.length > 140 ? next.slice(next.length - 140) : next;
      });
    };
    window.addEventListener('soulstash:extractor-live', onLive);
    return () => {
      window.removeEventListener('soulstash:extractor-live', onLive);
      setExtractorPreviewVisible(false).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (expanded && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [events.length, expanded]);

  const togglePreview = () => {
    const next = !previewOn;
    setPreviewOn(next);
    setExtractorPreviewVisible(next).catch(() => {});
  };

  const cur = sourceStates[activeProviderId] || { state: 'idle', count: 0, dfsClicks: 0, ms: 0, error: '' };
  const last = events[events.length - 1];
  const liveClicks = Math.max(cur.dfsClicks || 0, last?.dfsClicks || 0);
  const liveStreams = Math.max(cur.count || 0, last?.streamCount || 0);

  return (
    <div
      className="pointer-events-auto absolute bottom-3 right-3 z-[80] flex flex-col rounded-xl border border-amber-400/30 bg-black/85 text-[10px] text-white shadow-2xl backdrop-blur-md"
      style={{ width: expanded ? 'min(340px, 68vw)' : 'auto', maxHeight: expanded ? '46vh' : 'auto' }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 animate-pulse" />
          <span className="font-bold tracking-wide text-amber-200 truncate">
            LIVE {activeProviderId || 'idle'}
          </span>
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase ${STATE_BADGE[cur.state] || STATE_BADGE.idle}`}>
            {cur.state}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={togglePreview}
            className={`rounded px-1.5 py-0.5 text-[9px] font-semibold transition-colors ${
              previewOn ? 'bg-blue-500 text-white' : 'bg-white/10 text-white/75 hover:bg-white/20'
            }`}
            title="Show live extractor WebView corner window"
          >
            {previewOn ? 'Hide WV' : 'View WV'}
          </button>
          {onRetry && (
            <button
              type="button"
              onClick={() => onRetry(activeProviderId)}
              className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-semibold text-white/85 hover:bg-white/20"
            >
              Retry
            </button>
          )}
          <button
            type="button"
            onClick={() => setEvents([])}
            className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] text-white/70 hover:bg-white/20"
          >
            Clr
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded bg-white/10 px-1.5 py-0.5 text-[9px] text-white/80 hover:bg-white/20"
          >
            {expanded ? '−' : '+'}
          </button>
        </div>
      </div>

      {expanded && (
        <>
          <div className="flex items-center gap-3 border-b border-white/10 px-2.5 py-1 text-[9px] text-white/60">
            <span>Streams: <b className="text-emerald-300">{liveStreams}</b></span>
            <span>Clicks: <b className="text-amber-300">{liveClicks}</b></span>
            {cur.ms > 0 && <span>{(cur.ms / 1000).toFixed(1)}s</span>}
            {cur.error && <span className="truncate text-rose-400">{cur.error}</span>}
          </div>
          <div
            ref={listRef}
            className="overflow-y-auto px-2.5 py-1.5 font-mono text-[9.5px] leading-[1.35] space-y-0.5 select-text"
            style={{ maxHeight: '32vh' }}
          >
            {events.length === 0 ? (
              <div className="text-white/40 italic">Waiting for extractor events…</div>
            ) : (
              events.map((e) => (
                <div key={e.id} className="break-all">
                  <span className="text-white/35 mr-1">+{Math.round((e.elapsedMs || 0) / 100) / 10}s</span>
                  <span className={KIND_COLOR[e.kind] || KIND_COLOR.log}>{e.message}</span>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
