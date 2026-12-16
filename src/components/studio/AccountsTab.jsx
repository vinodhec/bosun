import { useState } from 'react';
import {
  run, errText, useStudio, dateLong, dateTime, isoMs, ago, Loading, ErrorLine, OkLine, Section, StatusPill, ShowOnce,
} from './common.jsx';

function Row({ icon, title, sub, right, dim }) {
  return (
    <div className={`flex items-center gap-3 rounded-xl border border-line bg-white px-3 py-3 ${dim ? 'opacity-60' : ''}`}>
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-ink text-xs font-bold text-white" aria-hidden>{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-ink">{title}</p>
        {sub && <p className="text-xs text-ink-muted">{sub}</p>}
      </div>
      {right}
    </div>
  );
}

// ── Signing secret ────────────────────────────────────────────────────────────────────────────
function SigningSecret({ orgId, info, canManage, onChanged }) {
  const [step, setStep] = useState('idle'); // idle | confirm | shown
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [secret, setSecret] = useState('');

  const rotate = async () => {
    setBusy(true); setErr('');
    try {
      const r = await run('signing.rotate', orgId, { confirm: 'ROTATE' });
      setSecret(r.secret); setStep('shown'); setTyped('');
    } catch (e) { setErr(errText(e)); }
    setBusy(false);
  };
  const done = () => { setSecret(''); setStep('idle'); onChanged(); };

  const sub = info.set
    ? `Set${info.rotated_at_ms ? ` on ${dateLong(info.rotated_at_ms)}` : ''} · rotate anytime`
    : 'Not set yet';
  return (
    <div className="space-y-3">
      <Row
        icon="KEY"
        title="Signing secret"
        sub={sub}
        right={canManage && step === 'idle' ? (
          <button type="button" className="btn btn-outline btn-sm" onClick={() => { setStep('confirm'); setErr(''); }}>{info.set ? 'Rotate' : 'Create'}</button>
        ) : null}
      />
      {step === 'confirm' && (
        <div className="space-y-3 rounded-xl border border-bad/30 bg-bad-soft p-4">
          <p className="text-sm font-semibold text-ink">{info.set ? 'Rotate the signing secret?' : 'Create the signing secret?'}</p>
          {info.set && (
            <p className="text-sm text-ink-soft">
              The old secret stops working at once. Requests from your platform will be refused until it uses the new secret, so have the person who runs your platform ready.
            </p>
          )}
          <label className="block text-sm">
            <span className="mb-1 block text-ink-soft">Type <b className="font-mono text-ink">ROTATE</b> to confirm</span>
            <input className="input w-full max-w-xs font-mono" value={typed} onChange={(e) => setTyped(e.target.value.toUpperCase())} autoComplete="off" />
          </label>
          <ErrorLine>{err}</ErrorLine>
          <div className="flex gap-2">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || typed !== 'ROTATE'} onClick={rotate}>{busy ? 'Working...' : info.set ? 'Rotate now' : 'Create now'}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setStep('idle'); setTyped(''); }}>Cancel</button>
          </div>
        </div>
      )}
      {step === 'shown' && secret && (
        <ShowOnce
          title="Your new signing secret"
          value={secret}
          note="Copy it now and give it to whoever runs your platform. It will not be shown again. The old secret has already stopped working."
          onDone={done}
        />
      )}
    </div>
  );
}

// ── Publishing platforms ──────────────────────────────────────────────────────────────────────
function PlatformCard({ orgId, p, canManage, onChanged }) {
  const [form, setForm] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ ok: '', err: '' });

  const saveApp = async (e) => {
    e.preventDefault();
    setBusy(true); setMsg({ ok: '', err: '' });
    try {
      await run('accounts.setApp', orgId, { platform: p.platform, clientId: clientId.trim(), clientSecret: clientSecret.trim() });
      setClientSecret(''); setClientId(''); setForm(false);
      setMsg({ ok: `${p.name} app keys saved.`, err: '' });
      onChanged();
    } catch (e2) { setMsg({ ok: '', err: errText(e2) }); }
    setBusy(false);
  };

  const connect = async () => {
    setBusy(true); setMsg({ ok: '', err: '' });
    // Open the window now (inside the click) so it is not blocked, then send it to the sign-in page.
    const w = window.open('', '_blank');
    try {
      const r = await run('accounts.connect', orgId, { platform: p.platform });
      if (w) { w.location.href = r.authorize_url; } else { window.location.href = r.authorize_url; }
      setMsg({ ok: `Finish signing in to ${p.name} in the new window, then come back and refresh.`, err: '' });
    } catch (e) {
      if (w) w.close();
      setMsg({ ok: '', err: errText(e) });
    }
    setBusy(false);
  };

  let status;
  if (p.connected && p.needs_reconnect) status = <StatusPill tone="warn">Needs reconnect</StatusPill>;
  else if (p.connected) status = <StatusPill tone="good">Connected</StatusPill>;
  else status = <StatusPill>Not connected</StatusPill>;

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-ink">{p.name}</p>
          <p className="text-xs text-ink-muted">
            {p.connected && p.username ? `@${String(p.username).replace(/^@/, '')}` : 'No account linked'}
            {' · '}
            {p.app_configured ? `App keys saved${p.client_id ? ` (ID ${String(p.client_id).slice(0, 6)}...)` : ''}` : 'App keys not added'}
          </p>
        </div>
        {status}
      </div>
      {canManage && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !p.app_configured} onClick={connect} title={p.app_configured ? undefined : 'Add your app keys first'}>
            {p.connected ? 'Reconnect' : 'Connect'}
          </button>
          <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => setForm((f) => !f)}>
            {p.app_configured ? 'Replace app keys' : 'Add app keys'}
          </button>
        </div>
      )}
      {form && canManage && (
        <form onSubmit={saveApp} className="space-y-2" autoComplete="off">
          <p className="text-xs text-ink-soft">From your {p.name} developer account. The secret is stored encrypted and never shown again, here or anywhere.</p>
          <input className="input w-full" placeholder="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
          <input className="input w-full" type="password" placeholder="Client secret" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="new-password" />
          <div className="flex gap-2">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !clientId.trim() || !clientSecret.trim()}>{busy ? 'Saving...' : 'Save'}</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setForm(false); setClientSecret(''); }}>Cancel</button>
          </div>
        </form>
      )}
      <OkLine>{msg.ok}</OkLine>
      <ErrorLine>{msg.err}</ErrorLine>
    </div>
  );
}

// ── Access keys ───────────────────────────────────────────────────────────────────────────────
function AccessKeys({ orgId, canManage }) {
  const res = useStudio('keys.list', orgId);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [fresh, setFresh] = useState(null);

  const create = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const r = await run('keys.create', orgId, { label: label.trim() });
      setFresh(r); setLabel(''); res.reload();
    } catch (e2) { setErr(errText(e2)); }
    setBusy(false);
  };
  const revoke = async (k) => {
    if (!window.confirm(`Stop key ${k.prefix}${k.label ? ` (${k.label})` : ''}? Anything still using it will be refused at once.`)) return;
    setBusy(true); setErr('');
    try { await run('keys.revoke', orgId, { keyId: k.key_id }); res.reload(); } catch (e) { setErr(errText(e)); }
    setBusy(false);
  };

  const keys = res.data?.keys || [];
  return (
    <Section
      title="Access keys for your systems"
      subtitle={`Give one key to each system that sends work to Bosun.${res.data?.rate_limit_per_minute ? ` Each key may send up to ${res.data.rate_limit_per_minute} requests a minute.` : ''}`}
    >
      {fresh && (
        <div className="mb-4">
          <ShowOnce title={`New key${fresh.prefix ? ` ${fresh.prefix}` : ''}`} value={fresh.api_key} onDone={() => setFresh(null)} />
        </div>
      )}
      {canManage && !fresh && (
        <form onSubmit={create} className="mb-4 flex flex-wrap items-end gap-2">
          <label className="block min-w-[14rem] flex-1 text-sm">
            <span className="mb-1 block font-medium text-ink">Name for the new key</span>
            <input className="input w-full" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Newsroom system" />
          </label>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Create key</button>
        </form>
      )}
      <ErrorLine>{err}</ErrorLine>
      {res.loading && !res.data ? <Loading /> : res.error ? <ErrorLine>{res.error}</ErrorLine> : !keys.length ? (
        <p className="text-sm text-ink-muted">No keys yet.{canManage ? '' : ' Owners and admins can create them.'}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
                <th className="py-2 pr-3 font-semibold">Key</th>
                <th className="py-2 pr-3 font-semibold">Name</th>
                <th className="py-2 pr-3 font-semibold">Created</th>
                <th className="py-2 pr-3 font-semibold">Last used</th>
                <th className="py-2 pr-3 font-semibold">Status</th>
                {canManage && <th className="py-2 font-semibold"><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {keys.map((k) => (
                <tr key={k.key_id} className={k.active ? '' : 'text-ink-muted'}>
                  <td className="py-2 pr-3 font-mono text-xs">{k.prefix}...</td>
                  <td className="py-2 pr-3">{k.label || '-'}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-ink-soft">{dateLong(isoMs(k.created_at))}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-ink-soft" title={k.last_used_at ? dateTime(isoMs(k.last_used_at)) : undefined}>{k.last_used_at ? ago(isoMs(k.last_used_at)) : 'Never'}</td>
                  <td className="py-2 pr-3">{k.active ? <StatusPill tone="good">Active</StatusPill> : <StatusPill>Stopped{k.revoked_at ? ` ${dateLong(isoMs(k.revoked_at))}` : ''}</StatusPill>}</td>
                  {canManage && (
                    <td className="py-2 text-right">
                      {k.active && <button type="button" className="btn btn-ghost btn-sm text-bad" disabled={busy} onClick={() => revoke(k)}>Stop key</button>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

export default function AccountsTab({ orgId, overview }) {
  const on = new Set(overview.on || []);
  const canManage = !!overview.can_manage;
  const acc = useStudio('accounts', orgId);

  return (
    <div className="space-y-6">
      <Section title="Connections" subtitle="Your platform calls Bosun with a signed request.">
        {acc.loading && !acc.data ? <Loading /> : acc.error ? <ErrorLine>{acc.error}</ErrorLine> : (
          <div className="space-y-3">
            {acc.data.signing_secret && <SigningSecret orgId={orgId} info={acc.data.signing_secret} canManage={canManage} onChanged={acc.reload} />}
            {!acc.data.publish_on ? (
              <Row
                dim
                icon="OUT"
                title="Publish to X / Instagram / YouTube"
                sub="Off for this organisation · ask Bosun to switch on"
                right={<StatusPill>Off</StatusPill>}
              />
            ) : (
              <div className="space-y-3 pt-2">
                <p className="section-label">Publish to X, Instagram and YouTube</p>
                {!canManage && <p className="text-xs text-ink-muted">Owners and admins connect accounts.</p>}
                <div className="grid gap-3 md:grid-cols-3">
                  {acc.data.platforms.map((p) => <PlatformCard key={p.platform} orgId={orgId} p={p} canManage={canManage} onChanged={acc.reload} />)}
                </div>
              </div>
            )}
          </div>
        )}
      </Section>
      {on.has('apiKeys') && <AccessKeys orgId={orgId} canManage={canManage} />}
    </div>
  );
}
