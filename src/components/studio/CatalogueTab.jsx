import { useCallback, useMemo, useState } from 'react';
import { ref as storageRef, uploadBytes } from 'firebase/storage';
import { storage } from '../../firebase/config.js';
import {
  run, errText, useStudio, mmss, paletteBg, Loading, ErrorLine, OkLine, Section, NumBadge, PlayButton, Wave, StatusPill,
} from './common.jsx';

const GENDER = { female: 'Female', male: 'Male' };
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');


// ── Voices ────────────────────────────────────────────────────────────────────────────────────
function VoiceRow({ v, usage, totalVoiced, unit, canManage, busy, onMakeDefault }) {
  const isDef = !!v.default_for;
  let line = v.tone;
  if (usage) line = totalVoiced && usage === totalVoiced ? `Used in all ${usage} ${unit}` : `Used in ${usage} of your ${unit}`;
  return (
    <div className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 ${isDef ? 'border-brand-200 bg-brand-50' : 'border-line bg-white'}`}>
      <NumBadge n={v.number} size="lg" tone={isDef ? 'brand' : 'dark'} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-ink">
          <span>{v.name} · {cap(v.tone)}</span>
          {v.premium && <StatusPill tone="premium">Premium</StatusPill>}
          {isDef && <StatusPill tone="brand">Default {v.default_for}</StatusPill>}
        </p>
        <p className="truncate text-xs text-ink-muted">{isDef && usage ? `Default ${v.default_for}, ${line.charAt(0).toLowerCase()}${line.slice(1)}` : line}</p>
      </div>
      <Wave seed={v.number} className="hidden md:flex" />
      {canManage && !isDef && (
        <button type="button" disabled={busy} onClick={() => onMakeDefault(v)} className="btn btn-ghost btn-sm hidden whitespace-nowrap sm:inline-flex">
          Make default
        </button>
      )}
      <PlayButton src={v.sample_url} label={`Play voice ${v.number}`} />
    </div>
  );
}

function Voices({ orgId, cat, usage, totalVoiced, unit, canManage, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ ok: '', err: '' });
  const [showAll, setShowAll] = useState(false);
  const def = cat.voice_defaults || {};

  const save = async (voices, ok) => {
    setBusy(true); setMsg({ ok: '', err: '' });
    try { await run('defaults.set', orgId, { voices }); setMsg({ ok, err: '' }); onSaved(); } catch (e) { setMsg({ ok: '', err: errText(e) }); }
    setBusy(false);
  };
  const makeDefault = (v) => save({ [v.gender]: v.number }, `Voice ${v.number} is now the default ${v.gender} voice.`);

  const groups = ['female', 'male'].map((g) => {
    const all = cat.voices.filter((v) => v.gender === g);
    // Default and used voices first; the rest on request so the list stays short.
    const first = all.filter((v) => v.default_for || usage[v.number] || v.premium);
    const rest = all.filter((v) => !first.includes(v));
    return { g, all, list: showAll ? all : [...first, ...rest.slice(0, Math.max(0, 3 - first.length))] };
  });
  const hidden = groups.reduce((a, x) => a + (x.all.length - x.list.length), 0);
  const hasPremium = cat.voices.some((v) => v.premium);

  return (
    <Section
      title="Voices"
      subtitle="Every video uses your default voice unless the request names a number."
      action={
        canManage ? (
          <div className="flex items-center gap-2 text-sm">
            <span className="text-ink-soft">Default</span>
            <div className="inline-flex rounded-lg bg-canvas p-0.5 ring-1 ring-line">
              {['female', 'male'].map((g) => (
                <button
                  key={g}
                  type="button"
                  disabled={busy || def.default === g}
                  onClick={() => save({ default: g }, `The default voice is now the ${g} one (voice ${def[g]}).`)}
                  className={`rounded-md px-3 py-1 text-xs font-semibold transition ${def.default === g ? 'bg-white text-brand-700 shadow-sm' : 'text-ink-soft hover:text-ink'}`}
                >
                  {GENDER[g]}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <StatusPill tone="brand">Default: {GENDER[def.default] || 'Female'}</StatusPill>
        )
      }
    >
      <div className="space-y-5">
        {groups.map(({ g, list }) => (
          <div key={g} className="space-y-2">
            <p className="section-label">{GENDER[g]} voices{def.default === g ? ' · used by default' : ''}</p>
            {list.map((v) => (
              <VoiceRow key={v.number} v={v} usage={usage[v.number] || 0} totalVoiced={totalVoiced} unit={unit} canManage={canManage} busy={busy} onMakeDefault={makeDefault} />
            ))}
          </div>
        ))}
        {hasPremium && (
          <p className="text-xs text-ink-muted">Premium voices are used in tutorial and full videos; reels use a standard voice.</p>
        )}
        {cat.tutorial_voice && (
          <p className="text-sm text-ink-soft">
            Picked for tutorials: <span className="font-semibold text-ink">voice {cat.tutorial_voice.number}{cat.tutorial_voice.name ? ` (${cat.tutorial_voice.name})` : ''}</span>
          </p>
        )}
        {(hidden > 0 || showAll) && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAll((s) => !s)}>
            {showAll ? 'Show fewer voices' : `Show all ${cat.voices.length} voices`}
          </button>
        )}
        <OkLine>{msg.ok}</OkLine>
        <ErrorLine>{msg.err}</ErrorLine>
      </div>
    </Section>
  );
}

// ── Upload (music or background) ──────────────────────────────────────────────────────────────
const audioDuration = (file) => new Promise((resolve) => {
  const url = URL.createObjectURL(file);
  const a = new Audio();
  const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
  a.preload = 'metadata';
  a.onloadedmetadata = () => done(Number.isFinite(a.duration) ? a.duration : null);
  a.onerror = () => done(null);
  a.src = url;
  setTimeout(() => done(null), 8000);
});

function UploadForm({ orgId, kind, rule, prefix, onAdded, onCancel }) {
  const [name, setName] = useState('');
  const [file, setFile] = useState(null);
  const [palette, setPalette] = useState('navy');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const music = kind === 'music';
  const types = rule?.types || [];
  const maxMb = rule?.max_bytes ? Math.round(rule.max_bytes / 1024 / 1024) : (music ? 10 : 5);

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    if (!file) { setErr(music ? 'Choose a music file.' : 'Choose a picture.'); return; }
    if (types.length && !types.includes(file.type)) { setErr(music ? 'Music must be an MP3, M4A, AAC or WAV file.' : 'Pictures must be JPEG, PNG or WebP.'); return; }
    if (rule?.max_bytes && file.size > rule.max_bytes) { setErr(`That file is too big (limit ${maxMb} MB).`); return; }
    setBusy(true);
    try {
      const safe = file.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'file';
      const path = `${prefix}${Date.now()}-${safe}`;
      try {
        await uploadBytes(storageRef(storage, path), file, { contentType: file.type });
      } catch (upErr) {
        if (String(upErr?.code || '').includes('unauthorized')) {
          throw new Error('Upload was refused. Please sign out and sign in again, then try once more. If it still fails, ask Bosun.');
        }
        throw new Error('The upload did not finish. Please check your connection and try again.');
      }
      const durationSec = music ? await audioDuration(file) : null;
      const added = await run('asset.add', orgId, {
        kind, uploadPath: path, name: name.trim() || file.name.replace(/\.[^.]+$/, ''),
        ...(music ? { durationSec } : { palette }),
      });
      onAdded(added);
    } catch (e2) {
      setErr(errText(e2));
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} className="card-subtle mt-4 space-y-3 rounded-xl p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink">Name</span>
          <input className="input w-full" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={music ? 'e.g. Calm piano' : 'e.g. City skyline'} />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium text-ink">{music ? 'Music file' : 'Picture'} <span className="font-normal text-ink-muted">(up to {maxMb} MB)</span></span>
          <input type="file" accept={types.join(',')} onChange={(e) => setFile(e.target.files?.[0] || null)} className="block w-full text-sm text-ink-soft file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-3 file:py-1.5 file:text-sm file:font-semibold file:text-brand-700" />
        </label>
        {!music && (
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-ink">Colour behind the words</span>
            <select className="select w-full" value={palette} onChange={(e) => setPalette(e.target.value)}>
              <option value="navy">Navy</option>
              <option value="red">Red</option>
              <option value="charcoal">Charcoal</option>
            </select>
          </label>
        )}
      </div>
      <ErrorLine>{err}</ErrorLine>
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>{busy ? 'Uploading...' : 'Upload'}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

// Default pickers (owners and admins): one for normal videos, one for breaking news.
function DefaultPickers({ items, value, breakingValue, allowNone, onSet, busy }) {
  const opts = items.map((x) => <option key={x.number} value={x.number}>{x.number} · {x.name}</option>);
  return (
    <div className="mb-4 grid gap-3 sm:grid-cols-2">
      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink">Default</span>
        <select className="select w-full" disabled={busy} value={value ?? 'none'} onChange={(e) => onSet('default', e.target.value)}>
          {allowNone && <option value="none">No music</option>}
          {opts}
        </select>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink">For breaking news</span>
        <select className="select w-full" disabled={busy} value={breakingValue ?? 'none'} onChange={(e) => onSet('breakingDefault', e.target.value)}>
          {allowNone && <option value="none">No music</option>}
          {opts}
        </select>
      </label>
    </div>
  );
}

function useLibraryActions(orgId, onSaved) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ ok: '', err: '' });
  const act = useCallback(async (fn, ok) => {
    setBusy(true); setMsg({ ok: '', err: '' });
    try { await fn(); setMsg({ ok, err: '' }); onSaved(); } catch (e) { setMsg({ ok: '', err: errText(e) }); }
    setBusy(false);
  }, [onSaved]);
  return { busy, msg, setMsg, act };
}

function Music({ orgId, cat, canManage, ids, onSaved }) {
  const { busy, msg, setMsg, act } = useLibraryActions(orgId, onSaved);
  const [adding, setAdding] = useState(false);
  const setDef = (k, v) => act(() => run('defaults.set', orgId, { music: { [k]: v === 'none' ? 'none' : Number(v) } }), 'Music default saved.');
  const remove = (m) => {
    const id = ids?.[`music:${m.number}`];
    if (!id || !window.confirm(`Remove music ${m.number} (${m.name})? Its number is not reused.`)) return;
    act(() => run('asset.delete', orgId, { id }), `Music ${m.number} removed.`);
  };

  return (
    <Section
      title="Music"
      subtitle="Pick a track by its number, or let the default play."
      action={!adding && <button type="button" className="btn btn-outline btn-sm" onClick={() => { setAdding(true); setMsg({ ok: '', err: '' }); }}>Upload music</button>}
    >
      {canManage && <DefaultPickers items={cat.music} value={cat.music_default} breakingValue={cat.music_breaking_default} allowNone onSet={setDef} busy={busy} />}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
              <th className="py-2 pr-3 font-semibold">No.</th>
              <th className="py-2 pr-3 font-semibold">Track</th>
              <th className="py-2 pr-3 font-semibold">Length</th>
              <th className="py-2 text-right font-semibold"><span className="sr-only">Play</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {cat.music.map((m) => (
              <tr key={m.number} className={m.default ? 'bg-brand-50/60' : ''}>
                <td className="py-2 pr-3"><NumBadge n={m.number} size="sm" tone={m.default ? 'brand' : 'dark'} /></td>
                <td className="py-2 pr-3">
                  <span className="font-medium text-ink">{m.name}</span>
                  <span className="ml-2 inline-flex flex-wrap gap-1 align-middle">
                    {m.default && <StatusPill tone="brand">Default</StatusPill>}
                    {m.breaking_default && <StatusPill tone="bad">Breaking news</StatusPill>}
                    {!m.builtin && <StatusPill>Yours</StatusPill>}
                  </span>
                </td>
                <td className="py-2 pr-3 tabular-nums text-ink-soft">{mmss(m.duration_sec) || '-'}</td>
                <td className="py-2">
                  <div className="flex items-center justify-end gap-2">
                    {canManage && !m.builtin && ids?.[`music:${m.number}`] && (
                      <button type="button" disabled={busy} onClick={() => remove(m)} className="btn btn-ghost btn-sm text-bad">Remove</button>
                    )}
                    <PlayButton src={m.url} size="sm" label={`Play music ${m.number}`} />
                  </div>
                </td>
              </tr>
            ))}
            {cat.music_default == null && (
              <tr><td colSpan={4} className="py-2 text-xs text-ink-muted">No music plays by default.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {adding && (
        <UploadForm
          orgId={orgId} kind="music" rule={cat.upload?.music} prefix={cat.upload_prefix}
          onCancel={() => setAdding(false)}
          onAdded={(a) => { setAdding(false); setMsg({ ok: `Added as music ${a.number}.`, err: '' }); onSaved(); }}
        />
      )}
      <div className="mt-3 space-y-2"><OkLine>{msg.ok}</OkLine><ErrorLine>{msg.err}</ErrorLine></div>
    </Section>
  );
}

function Backgrounds({ orgId, cat, canManage, ids, onSaved }) {
  const { busy, msg, setMsg, act } = useLibraryActions(orgId, onSaved);
  const [adding, setAdding] = useState(false);
  const setDef = (k, v) => act(() => run('defaults.set', orgId, { background: { [k]: Number(v) } }), 'Background default saved.');
  const remove = (b) => {
    const id = ids?.[`background:${b.number}`];
    if (!id || !window.confirm(`Remove background ${b.number} (${b.name})? Its number is not reused.`)) return;
    act(() => run('asset.delete', orgId, { id }), `Background ${b.number} removed.`);
  };

  return (
    <Section
      title="Backgrounds"
      subtitle="What sits behind the words when a video has no picture of its own."
      action={!adding && <button type="button" className="btn btn-outline btn-sm" onClick={() => { setAdding(true); setMsg({ ok: '', err: '' }); }}>Upload background</button>}
    >
      {canManage && <DefaultPickers items={cat.backgrounds} value={cat.background_default} breakingValue={cat.background_breaking_default} onSet={setDef} busy={busy} />}
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4">
        {cat.backgrounds.map((b) => (
          <div key={b.number} className="space-y-1.5">
            <a
              href={b.url || undefined}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => { if (!b.url) e.preventDefault(); }}
              className={`relative block aspect-[9/16] overflow-hidden rounded-xl ring-2 ${b.default ? 'ring-brand-500' : 'ring-transparent'}`}
              style={{ background: b.url ? undefined : paletteBg(b.palette) }}
              title={b.url ? 'Open full size' : `${b.name} colours`}
            >
              {b.url && <img src={b.url} alt="" loading="lazy" className="h-full w-full object-cover" />}
              <span className="absolute left-1.5 top-1.5"><NumBadge n={b.number} size="sm" tone={b.default ? 'brand' : 'dark'} /></span>
              <span className="absolute inset-x-1.5 bottom-1.5 flex flex-wrap gap-1">
                {b.default && <span className="rounded bg-white/90 px-1.5 py-0.5 text-[10px] font-bold text-brand-700">Default</span>}
                {b.breaking_default && <span className="rounded bg-white/90 px-1.5 py-0.5 text-[10px] font-bold text-bad">Breaking</span>}
              </span>
            </a>
            <div className="flex items-start justify-between gap-1">
              <p className="min-w-0 truncate text-xs font-medium text-ink" title={b.name}>{b.number} · {b.name}</p>
              {canManage && !b.builtin && ids?.[`background:${b.number}`] && (
                <button type="button" disabled={busy} onClick={() => remove(b)} className="shrink-0 text-[11px] font-semibold text-bad hover:underline">Remove</button>
              )}
            </div>
          </div>
        ))}
      </div>
      {adding && (
        <UploadForm
          orgId={orgId} kind="background" rule={cat.upload?.background} prefix={cat.upload_prefix}
          onCancel={() => setAdding(false)}
          onAdded={(a) => { setAdding(false); setMsg({ ok: `Added as background ${a.number}.`, err: '' }); onSaved(); }}
        />
      )}
      <div className="mt-3 space-y-2"><OkLine>{msg.ok}</OkLine><ErrorLine>{msg.err}</ErrorLine></div>
    </Section>
  );
}

export default function CatalogueTab({ orgId, overview }) {
  const on = new Set(overview.on || []);
  const canManage = !!overview.can_manage;
  const cat = useStudio('catalogue', orgId);
  const media = useStudio(on.has('media') && on.has('voices') ? 'media.list' : null, orgId, { limit: 200 });
  // Uploaded music and backgrounds by number → their id (removing one needs the id).
  const ids = useMemo(() => {
    const m = {};
    for (const x of cat.data?.music || []) if (x.id) m[`music:${x.number}`] = x.id;
    for (const x of cat.data?.backgrounds || []) if (x.id) m[`background:${x.number}`] = x.id;
    return m;
  }, [cat.data]);
  const onSaved = cat.reload;

  // How often each voice was used, for "Used in all 28 reels".
  const { usage, totalVoiced, unit } = useMemo(() => {
    const u = {};
    let total = 0;
    const items = on.has('media') && on.has('voices') ? media.data?.items || [] : [];
    for (const m of items) {
      if (m.voice?.number) { u[m.voice.number] = (u[m.voice.number] || 0) + 1; total += 1; }
    }
    const kinds = new Set(items.map((m) => m.kind));
    return { usage: u, totalVoiced: total, unit: kinds.size === 1 && kinds.has('reel') ? 'reels' : 'videos' };
  }, [media.data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (cat.loading && !cat.data) return <Loading />;
  if (cat.error) return <ErrorLine>{cat.error}</ErrorLine>;
  const c = cat.data;

  return (
    <div className="space-y-6">
      {!canManage && (
        <p className="text-sm text-ink-soft">You can listen to everything and upload your own music and backgrounds. Owners and admins choose the defaults and remove uploads.</p>
      )}
      {on.has('voices') && <Voices orgId={orgId} cat={c} usage={usage} totalVoiced={totalVoiced} unit={unit} canManage={canManage} onSaved={onSaved} />}
      {on.has('backgrounds') && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Music orgId={orgId} cat={c} canManage={canManage} ids={ids} onSaved={onSaved} />
          <Backgrounds orgId={orgId} cat={c} canManage={canManage} ids={ids} onSaved={onSaved} />
        </div>
      )}
    </div>
  );
}
