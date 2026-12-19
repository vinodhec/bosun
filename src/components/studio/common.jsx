import { useCallback, useEffect, useRef, useState } from 'react';
import { formatINR } from '@shared/currency.js';
import { studio } from '../../firebase/functions.js';
import { copyText } from '../../utils/share.js';

/** One Studio action for one org. Errors from the server are already plain English. */
export async function run(action, orgId, data = {}) {
  const res = await studio({ action, orgId, ...data });
  return res.data;
}
export const errText = (e) => e?.message || 'Something went wrong. Please try again.';

/**
 * Load one action's result for the org; reloads when the org changes and ignores a
 * late answer for an org the user already switched away from.
 * → { data, error, loading, reload }
 */
export function useStudio(action, orgId, data = null) {
  const [state, setState] = useState({ data: null, error: '', loading: !!action });
  const seq = useRef(0);
  const dataKey = JSON.stringify(data || {});
  const reload = useCallback(async () => {
    if (!orgId || !action) return; // no action: nothing to load (a part that is switched off)
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: '' }));
    try {
      const d = await run(action, orgId, JSON.parse(dataKey));
      if (mine === seq.current) setState({ data: d, error: '', loading: false });
    } catch (e) {
      if (mine === seq.current) setState({ data: null, error: errText(e), loading: false });
    }
  }, [action, orgId, dataKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

// ── Formatting ─────────────────────────────────────────────────────────────────────────────────
export const inr = (n) => formatINR(Number(n) || 0);
export const paiseINR = (p) => {
  const r = (Number(p) || 0) / 100;
  // Small amounts (a single shot) keep their paise so a ₹2.50 charge does not read as ₹3.
  if (r > 0 && r < 100 && Math.round(r) !== r) return `₹${r.toFixed(2)}`;
  return formatINR(r);
};
export const dateShort = (ms) => (ms ? new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');
export const dateLong = (ms) => (ms ? new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
export const dateTime = (ms) => (ms ? new Date(ms).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
export const isoMs = (iso) => (iso ? Date.parse(iso) || null : null);
export const mmss = (sec) => {
  const s = Math.round(Number(sec) || 0);
  if (!s) return '';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
export const monthLabel = (ym) => {
  const [y, m] = String(ym || '').split('-').map(Number);
  if (!y || !m) return ym || '';
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
};
export function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return dateShort(ms);
}

// ── Small pieces ───────────────────────────────────────────────────────────────────────────────

/** The number customers use to pick a voice, track or background ("voice 4"). */
export function NumBadge({ n, size = 'md', tone = 'dark' }) {
  const sz = size === 'lg' ? 'h-11 w-11 text-lg' : size === 'sm' ? 'h-7 w-7 text-xs' : 'h-9 w-9 text-base';
  const tn = tone === 'brand' ? 'bg-brand-600 text-white' : 'bg-ink text-white';
  return <span className={`grid shrink-0 place-items-center rounded-lg font-bold tabular-nums ${sz} ${tn}`}>{n}</span>;
}

export function Loading({ label = 'Loading' }) {
  return (
    <div className="flex items-center gap-2 py-6 text-sm text-ink-muted">
      <span className="spinner" aria-hidden /> {label}...
    </div>
  );
}

export function ErrorLine({ children }) {
  if (!children) return null;
  return <p className="rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{children}</p>;
}

export function OkLine({ children }) {
  if (!children) return null;
  return <p className="rounded-lg bg-good-soft px-3 py-2 text-sm text-green-700">{children}</p>;
}

export function Section({ title, subtitle, action, children, className = '' }) {
  return (
    <section className={`card p-5 ${className}`}>
      {(title || action) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {title && <h2 className="text-base font-semibold text-ink">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-sm text-ink-muted">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function Chip({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-3 py-1 text-sm font-medium transition ${active ? 'bg-ink text-white' : 'bg-white text-ink-soft ring-1 ring-line hover:bg-canvas'}`}
    >
      {children}
    </button>
  );
}

export function StatusPill({ tone = 'muted', children }) {
  const cls = {
    good: 'bg-good-soft text-green-700',
    warn: 'bg-warn-soft text-warn',
    bad: 'bg-bad-soft text-bad',
    brand: 'bg-brand-50 text-brand-700',
    premium: 'bg-warn-soft text-warn ring-1 ring-inset ring-warn/30',
    muted: 'bg-canvas text-ink-muted',
  }[tone] || 'bg-canvas text-ink-muted';
  return <span className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${cls}`}>{children}</span>;
}

// Only one sample plays at a time across the whole page.
const PLAY_EVENT = 'studio:play';

/** Round play/stop button for an audio sample. */
export function PlayButton({ src, label = 'Play', size = 'md' }) {
  const audio = useRef(null);
  const [playing, setPlaying] = useState(false);
  const me = useRef(Math.random().toString(36));

  useEffect(() => {
    const onOther = (e) => { if (e.detail !== me.current && audio.current) { audio.current.pause(); setPlaying(false); } };
    window.addEventListener(PLAY_EVENT, onOther);
    return () => {
      window.removeEventListener(PLAY_EVENT, onOther);
      if (audio.current) { audio.current.pause(); audio.current = null; }
    };
  }, []);

  const toggle = () => {
    if (!src) return;
    if (playing && audio.current) { audio.current.pause(); setPlaying(false); return; }
    if (!audio.current) {
      audio.current = new Audio(src);
      audio.current.addEventListener('ended', () => setPlaying(false));
      audio.current.addEventListener('error', () => setPlaying(false));
    }
    window.dispatchEvent(new CustomEvent(PLAY_EVENT, { detail: me.current }));
    audio.current.currentTime = 0;
    audio.current.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
  };

  const sz = size === 'sm' ? 'h-8 w-8' : 'h-10 w-10';
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={!src}
      aria-label={playing ? `Stop ${label}` : label}
      title={playing ? 'Stop' : label}
      className={`grid shrink-0 place-items-center rounded-full transition disabled:opacity-40 ${sz} ${playing ? 'bg-brand-600 text-white' : 'bg-white text-ink ring-1 ring-line hover:bg-brand-50'}`}
    >
      {playing ? (
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor" aria-hidden><rect x="3" y="3" width="10" height="10" rx="1.5" /></svg>
      ) : (
        <svg viewBox="0 0 16 16" className="ml-0.5 h-3.5 w-3.5" fill="currentColor" aria-hidden><path d="M4 2.8v10.4a.8.8 0 0 0 1.2.7l8.4-5.2a.8.8 0 0 0 0-1.4L5.2 2.1A.8.8 0 0 0 4 2.8Z" /></svg>
      )}
    </button>
  );
}

/** Decorative waveform bars, stable per seed (voice/track number). */
export function Wave({ seed = 1, bars = 28, className = '' }) {
  const hs = [];
  let x = (Number(seed) || 1) * 9301 + 49297;
  for (let i = 0; i < bars; i += 1) {
    x = (x * 9301 + 49297) % 233280;
    hs.push(25 + Math.round((x / 233280) * 75));
  }
  return (
    <span className={`flex h-6 items-center gap-[2px] ${className}`} aria-hidden>
      {hs.map((h, i) => <span key={i} className="w-[3px] rounded-full bg-line-strong" style={{ height: `${h}%` }} />)}
    </span>
  );
}

/**
 * A value shown ONCE (a new access key, a new signing secret): copy button and a clear note that it
 * will not be shown again. Nothing here is stored; closing it throws the value away.
 */
export function ShowOnce({ title, value, note, onDone }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3 rounded-xl border border-warn/40 bg-warn-soft p-4">
      <p className="text-sm font-semibold text-ink">{title}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-white px-3 py-2 font-mono text-sm text-ink ring-1 ring-line">{value}</code>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={async () => { setCopied(await copyText(value)); }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="text-xs text-ink-soft">{note || 'Copy it now and keep it safe. For your security it will not be shown again.'}</p>
      {onDone && (
        <button type="button" className="btn btn-outline btn-sm" onClick={onDone}>I have saved it</button>
      )}
    </div>
  );
}

export const PALETTE_COLORS = {
  navy: ['#0a1634', '#162c60'],
  red: ['#4e080e', '#820e16'],
  charcoal: ['#16181d', '#2a2e36'],
};
export const paletteBg = (p) => {
  const [a, b] = PALETTE_COLORS[p] || PALETTE_COLORS.navy;
  return `linear-gradient(180deg, ${a} 0%, ${b} 100%)`;
};
