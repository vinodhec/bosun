import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { NumBadge, PlayButton, StatusPill, ErrorLine, dateLong } from '../components/studio/common.jsx';

/**
 * GUEST page (no login), opened from a link sent on WhatsApp: the client plays every voice their org
 * may use and picks ONE for their tutorial videos. Talks only to the public `voicePick` function
 * (same origin, Hosting rewrite /api/voice-pick/**; functions/utils/studio/voicePick.js). Never shows
 * a price. Mobile first. Not indexed (meta robots here + X-Robots-Tag on /voices/** and the API).
 */
const GROUPS = [['female', 'Female voices'], ['male', 'Male voices']];
const api = (token) => `/api/voice-pick/${encodeURIComponent(token)}`;
const GONE = 'It may have expired or been withdrawn. Please ask Bosun to send a new one.';

async function call(token, init) {
  let res;
  try {
    res = await fetch(api(token), { cache: 'no-store', ...init });
  } catch {
    throw new Error('Could not reach the server. Please check your connection and try again.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || (res.status === 404 ? GONE : 'Something went wrong. Please try again.'));
    err.status = res.status;
    throw err;
  }
  return body;
}

function VoiceRow({ v, chosen, busy, onChoose }) {
  return (
    <li className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 transition ${chosen ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500' : 'border-line bg-white'}`}>
      <NumBadge n={v.number} size="lg" tone={chosen ? 'brand' : 'dark'} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-ink">
          <span>{v.name}</span>
          {v.premium && <StatusPill tone="premium">Premium</StatusPill>}
        </p>
        <p className="truncate text-xs text-ink-muted">{v.tone}</p>
      </div>
      <PlayButton src={v.sample_url} label={`Play voice ${v.number}`} />
      {chosen ? (
        <span className="inline-flex w-[5.25rem] shrink-0 items-center justify-center gap-1 rounded-xl bg-brand-600 px-2 py-2 text-xs font-bold text-white">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden><path d="M3 8.5l3.2 3L13 4.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          Chosen
        </span>
      ) : (
        <button type="button" disabled={busy} onClick={() => onChoose(v)} className="btn btn-outline btn-sm w-[5.25rem] shrink-0">
          Choose
        </button>
      )}
    </li>
  );
}

export default function VoicePick() {
  const { token = '' } = useParams();
  const [data, setData] = useState(null);
  const [state, setState] = useState('loading'); // loading | ready | gone | error
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [justChose, setJustChose] = useState(false);

  useEffect(() => {
    document.title = 'Pick a voice for your tutorial videos';
    let live = true;
    call(token)
      .then((d) => { if (live) { setData(d); setState('ready'); } })
      .catch((e) => { if (live) { setErr(e.message); setState(e.status === 404 ? 'gone' : 'error'); } });
    return () => { live = false; };
  }, [token]);

  const choose = async (v) => {
    setBusy(true); setErr('');
    try {
      const d = await call(token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voice: v.number }) });
      setData(d); setJustChose(true);
    } catch (e) {
      if (e.status === 404) setState('gone');
      setErr(e.message);
    }
    setBusy(false);
  };

  const current = data?.current || null;
  const until = dateLong(data?.expires_at_ms);
  const confirm = current ? `Voice ${current.number} chosen. You can change it until ${until}.` : '';
  const hasPremium = !!data?.voices?.some((v) => v.premium);

  return (
    <div className="page-bg min-h-screen">
      <meta name="robots" content="noindex, nofollow" />
      <meta name="referrer" content="no-referrer" />
      <header className="mx-auto flex w-full max-w-xl items-center gap-2 px-4 py-4">
        <span className="logo-mark" aria-hidden>✦</span>
        <span className="text-lg font-bold text-ink">Bosun</span>
      </header>

      <main className={`mx-auto w-full max-w-xl px-4 ${current && justChose ? 'pb-28' : 'pb-10'}`}>
        {state === 'loading' && (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-ink-muted"><span className="spinner" aria-hidden /> Loading...</div>
        )}

        {(state === 'gone' || state === 'error') && (
          <div className="card p-6 text-center">
            <h1 className="text-lg font-bold text-ink">{state === 'gone' ? 'This link is not valid any more' : 'Something went wrong'}</h1>
            <p className="mt-2 text-sm text-ink-soft">{state === 'gone' ? GONE : err}</p>
          </div>
        )}

        {state === 'ready' && data && (
          <div className="space-y-5">
            <div className="card p-5">
              <h1 className="text-xl font-bold leading-snug text-ink">Pick a voice for your tutorial videos</h1>
              {data.org_name && <p className="mt-1 text-sm font-semibold text-brand-700">{data.org_name}</p>}
              <p className="mt-3 text-sm text-ink-soft">Tap play to listen. Then tap <span className="font-semibold text-ink">Choose</span> on the voice you like.</p>
              {hasPremium && <p className="mt-2 text-xs text-ink-muted">Premium voices are used in tutorial and full videos.</p>}
              {current && (
                <p className="mt-4 rounded-lg bg-good-soft px-3 py-2 text-sm font-medium text-green-700">
                  {justChose ? confirm : `Your choice: voice ${current.number} (${current.name}). You can change it until ${until}.`}
                </p>
              )}
            </div>

            <ErrorLine>{err}</ErrorLine>

            {GROUPS.map(([g, label]) => {
              const list = data.voices.filter((v) => v.gender === g);
              if (!list.length) return null;
              return (
                <section key={g} className="space-y-2">
                  <p className="section-label">{label}</p>
                  <ul className="space-y-2">
                    {list.map((v) => (
                      <VoiceRow key={v.number} v={v} chosen={current?.number === v.number} busy={busy} onChoose={choose} />
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </main>

      {state === 'ready' && current && justChose && (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-line bg-white/95 px-4 py-3 shadow-lg backdrop-blur" role="status" aria-live="polite">
          <p className="mx-auto max-w-xl text-center text-sm font-semibold text-green-700">{confirm}</p>
        </div>
      )}
    </div>
  );
}
