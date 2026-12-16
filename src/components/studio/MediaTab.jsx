import { useMemo, useState } from 'react';
import { useStudio, paiseINR, dateShort, dateLong, mmss, Loading, ErrorLine, Section, Chip, StatusPill } from './common.jsx';

const KIND = {
  shot: { one: 'News shot', many: 'News shots' },
  reel: { one: 'Listing reel', many: 'Listing reels' },
  voice: { one: 'Voice-over', many: 'Voice-overs' },
  demo: { one: 'Demo', many: 'Demos' },
};
const kindLabel = (k, many = false) => (KIND[k] ? KIND[k][many ? 'many' : 'one'] : 'Video');

// Style and language come from tags (reels: style/locale; news shots: language).
const styleOf = (m) => {
  const s = String(m.tags?.style || '').toLowerCase();
  if (!s) return null;
  return /anim|motion|cartoon/.test(s) ? 'animated' : 'photo';
};
const langOf = (m) => {
  const l = String(m.tags?.locale || m.tags?.language || '').toLowerCase();
  if (!l) return null;
  if (l.startsWith('ta')) return 'ta';
  if (l.startsWith('en')) return 'en';
  return null;
};
const TAG_FILTERS = [
  { key: 'photo', label: 'Photo', test: (m) => styleOf(m) === 'photo' },
  { key: 'animated', label: 'Animated', test: (m) => styleOf(m) === 'animated' },
  { key: 'en', label: 'English', test: (m) => langOf(m) === 'en' },
  { key: 'ta', label: 'Tamil', test: (m) => langOf(m) === 'ta' },
];
const voiceText = (v) => (v?.number ? `v${v.number}${v.name ? ` ${v.name}` : ''}` : '');


function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function exportCsv(items, orgName) {
  const rows = [['Title', 'Kind', 'Date', 'Length (s)', 'Voice', 'Cost (Rs)', 'Status', 'Link']];
  for (const m of items) {
    rows.push([m.title, kindLabel(m.kind), m.created_at_ms ? new Date(m.created_at_ms).toISOString().slice(0, 10) : '', m.duration_sec ?? '', voiceText(m.voice),
      m.free_trial ? 'Free trial' : m.charged_paise != null ? (m.charged_paise / 100).toFixed(2) : '', m.status, m.url || '']);
  }
  const blob = new Blob([rows.map((r) => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${String(orgName || 'media').replace(/[^A-Za-z0-9]+/g, '-')}-media.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function MediaCard({ m }) {
  const [playing, setPlaying] = useState(false);
  const ready = m.status === 'ready' && !!m.url;
  const audioOnly = m.kind === 'voice';
  const style = styleOf(m);
  const lang = langOf(m);

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-white">
      {audioOnly ? (
        <div className="grid aspect-[9/16] place-items-center bg-gradient-to-b from-brand-50 to-brand-100 p-3">
          <div className="w-full space-y-3 text-center">
            <p className="text-xs font-semibold text-brand-700">Voice-over{m.duration_sec ? ` · ${mmss(m.duration_sec)}` : ''}</p>
            {ready && <audio controls preload="none" src={m.url} className="w-full" />}
          </div>
        </div>
      ) : (
        <div className="relative aspect-[9/16] bg-ink">
          {playing && ready ? (
            <video src={m.url} poster={m.thumbnail_url || undefined} controls autoPlay playsInline className="h-full w-full object-contain" />
          ) : (
            <button type="button" disabled={!ready} onClick={() => setPlaying(true)} className="group absolute inset-0 h-full w-full" aria-label={`Play ${m.title || 'video'}`}>
              {m.thumbnail_url && <img src={m.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />}
              {ready && (
                <span className="absolute left-1/2 top-1/2 grid h-11 w-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white/90 text-ink shadow transition group-hover:scale-105">
                  <svg viewBox="0 0 16 16" className="ml-0.5 h-4 w-4" fill="currentColor" aria-hidden><path d="M4 2.8v10.4a.8.8 0 0 0 1.2.7l8.4-5.2a.8.8 0 0 0 0-1.4L5.2 2.1A.8.8 0 0 0 4 2.8Z" /></svg>
                </span>
              )}
              {m.duration_sec ? <span className="absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-semibold text-white">{mmss(m.duration_sec)}</span> : null}
            </button>
          )}
        </div>
      )}
      <div className="space-y-1.5 p-2.5">
        <p className="line-clamp-2 text-sm font-semibold leading-snug text-ink" title={m.title}>{m.title || 'Untitled'}</p>
        <p className="text-xs text-ink-muted">
          {kindLabel(m.kind)} · <span title={dateLong(m.created_at_ms)}>{dateShort(m.created_at_ms)}</span>
          {m.voice?.number ? ` · ${voiceText(m.voice)}` : ''}
        </p>
        <div className="flex items-center justify-between gap-2">
          {ready ? <StatusPill tone="good">Ready</StatusPill> : m.status === 'failed' ? <StatusPill tone="bad">Failed</StatusPill> : <StatusPill>{m.status || 'Working'}</StatusPill>}
          {m.free_trial
            ? <StatusPill tone="good">Free trial</StatusPill>
            : <span className="text-xs tabular-nums text-ink-soft">{m.charged_paise != null ? paiseINR(m.charged_paise) : ''}</span>}
        </div>
        {(style || lang) && (
          <p className="text-[11px] text-ink-muted">{[style, lang === 'ta' ? 'Tamil' : lang === 'en' ? 'English' : null].filter(Boolean).join(' · ')}</p>
        )}
        {ready && (
          <a href={m.url} target="_blank" rel="noreferrer" download className="inline-flex text-xs font-semibold text-brand-600 hover:text-brand-700">
            Download
          </a>
        )}
      </div>
    </div>
  );
}

export default function MediaTab({ orgId, overview }) {
  const res = useStudio('media.list', orgId, { limit: 200 });
  const [filter, setFilter] = useState('all');

  const items = useMemo(() => {
    const list = [...(res.data?.items || [])];
    return list.sort((a, b) => (b.created_at_ms || 0) - (a.created_at_ms || 0));
  }, [res.data]);

  const kinds = useMemo(() => [...new Set(items.map((m) => m.kind))], [items]);
  const filters = useMemo(() => {
    const f = [{ key: 'all', label: 'All', test: () => true }];
    if (kinds.length > 1) kinds.forEach((k) => f.push({ key: `kind:${k}`, label: kindLabel(k, true), test: (m) => m.kind === k }));
    if (items.some((m) => m.tags)) f.push(...TAG_FILTERS);
    return f.map((x) => ({ ...x, count: items.filter(x.test).length }));
  }, [items, kinds]);
  const active = filters.find((f) => f.key === filter) || filters[0];
  const shown = items.filter(active.test);
  const heading = kinds.length === 1 ? kindLabel(kinds[0], true) : 'Everything made for you';

  return (
    <Section
      title={heading}
      subtitle="Newest first. Play, download or share anything made for your organisation."
      action={items.length ? <button type="button" className="btn btn-outline btn-sm" onClick={() => exportCsv(items, overview?.org?.name)}>Export list</button> : null}
    >
      {res.loading && !res.data ? <Loading /> : res.error ? <ErrorLine>{res.error}</ErrorLine> : !items.length ? (
        <p className="text-sm text-ink-muted">Nothing made yet. Videos and reels appear here as soon as they are ready.</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            {filters.map((f) => (
              <Chip key={f.key} active={active.key === f.key} onClick={() => setFilter(f.key)}>
                {f.label} <span className="ml-0.5 opacity-70">{f.count}</span>
              </Chip>
            ))}
          </div>
          {shown.length ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
              {shown.map((m) => <MediaCard key={m.id} m={m} />)}
            </div>
          ) : (
            <p className="text-sm text-ink-muted">Nothing matches this filter.</p>
          )}
        </>
      )}
    </Section>
  );
}
