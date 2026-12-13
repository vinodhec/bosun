import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getDoc } from 'firebase/firestore';
import { useAuth } from '../hooks/useAuth.js';
import { onboardingRequestRef } from '../firebase/firestore.js';
import { submitOnboardingRequest } from '../firebase/functions.js';
import Navbar from '../components/Navbar.jsx';
import { ONBOARDING_LIMITS, CONSENT_TEXT, validateOnboardingInput } from '@shared/onboarding.js';

const field = 'w-full rounded-lg border border-line px-3 py-2 outline-none focus:border-brand-500';
const btn = 'rounded-lg bg-brand-600 px-4 py-2 font-semibold text-white transition hover:bg-brand-700 disabled:opacity-60';

// Self-onboarding: asks to be set up. Creates ONE "pending" request and nothing else — no workspace,
// no credits, no payment. The Bosun team reviews it and sets the account up by hand.
export default function Onboarding() {
  const { user } = useAuth();
  const [existing, setExisting] = useState(undefined); // undefined = loading, null = none
  const [form, setForm] = useState({ businessName: '', contactName: '', phone: '', city: '', gstin: '', billingAddress: '', notes: '', consent: false });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!user) return;
    getDoc(onboardingRequestRef(user.uid))
      .then((s) => setExisting(s.exists() ? s.data() : null))
      .catch(() => setExisting(null));
  }, [user]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    const { ok, errors: errs, value } = validateOnboardingInput(form);
    setErrors(errs);
    if (!ok) return;
    setBusy(true);
    try {
      await submitOnboardingRequest(form);
      setExisting({ ...value, status: 'pending' });
    } catch (e2) {
      setErr(e2?.code === 'functions/already-exists'
        ? 'You have already sent a request. Reload this page to see its status.'
        : 'We could not send your request. Please check the details and try again in a minute.');
    } finally { setBusy(false); }
  };

  const wrap = (children) => (
    <div className="page-bg min-h-screen">
      <Navbar balance={null} />
      <main className="mx-auto max-w-xl space-y-4 px-4 py-6">{children}</main>
    </div>
  );

  if (existing === undefined) return wrap(<p className="text-ink-soft">Loading…</p>);

  if (existing) {
    const s = existing.status;
    return wrap(
      <section className="card space-y-2 p-5 sm:p-6">
        <h1 className="text-xl font-bold text-ink">
          {s === 'approved' ? 'You’re approved' : s === 'rejected' ? 'We couldn’t set you up yet' : 'Request received'}
        </h1>
        <p className="text-sm text-ink-soft">
          {s === 'approved' && 'Your account is ready. Sign out and sign in again, then open your dashboard.'}
          {s === 'rejected' && 'The Bosun team will get in touch with you about this.'}
          {s !== 'approved' && s !== 'rejected' && `Thanks, ${existing.contactName}. The Bosun team will review it and set up ${existing.businessName} for you. Nothing is charged.`}
        </p>
        <Link to="/dashboard" className="inline-block text-sm font-semibold text-brand-600">Back to dashboard</Link>
      </section>,
    );
  }

  const L = ONBOARDING_LIMITS;
  const fieldErr = (k) => errors[k] && <p className="mt-1 text-xs text-bad">{errors[k]}</p>;
  return wrap(
    <form onSubmit={submit} className="card space-y-4 p-5 sm:p-6">
      <div>
        <h1 className="text-xl font-bold text-ink">Get started with Bosun</h1>
        <p className="mt-1 text-sm text-ink-soft">
          Tell us about your business. We’ll review your request and set up your account. Nothing is charged by sending this. Credits are added by the Bosun team and invoiced to you.
        </p>
      </div>
      {err && <p className="rounded-xl bg-rose-50 px-4 py-2 text-sm text-bad">{err}</p>}
      <label className="block text-sm font-medium text-ink">Business name
        <input className={field} value={form.businessName} onChange={set('businessName')} maxLength={L.businessName.max} />
        {fieldErr('businessName')}
      </label>
      <label className="block text-sm font-medium text-ink">Contact person
        <input className={field} value={form.contactName} onChange={set('contactName')} maxLength={L.contactName.max} />
        {fieldErr('contactName')}
      </label>
      <label className="block text-sm font-medium text-ink">Mobile number
        <input className={field} inputMode="tel" value={form.phone} onChange={set('phone')} maxLength={L.phone.max + 6} placeholder="98xxxxxxxx" />
        {fieldErr('phone')}
      </label>
      <label className="block text-sm font-medium text-ink">City
        <input className={field} value={form.city} onChange={set('city')} maxLength={L.city.max} />
        {fieldErr('city')}
      </label>
      <label className="block text-sm font-medium text-ink">GSTIN (optional)
        <input className={field} value={form.gstin} onChange={set('gstin')} maxLength={L.gstin.len + 4} placeholder="15 characters, leave blank if you have none" />
        {fieldErr('gstin')}
      </label>
      <label className="block text-sm font-medium text-ink">Billing address
        <textarea className={field} rows={3} value={form.billingAddress} onChange={set('billingAddress')} maxLength={L.billingAddress.max} />
        {fieldErr('billingAddress')}
      </label>
      <label className="block text-sm font-medium text-ink">Anything else we should know? (optional)
        <textarea className={field} rows={3} value={form.notes} onChange={set('notes')} maxLength={L.notes.max} />
        {fieldErr('notes')}
      </label>
      <label className="flex items-start gap-2 text-xs text-ink-soft">
        <input type="checkbox" className="mt-0.5" checked={form.consent} onChange={(e) => setForm((f) => ({ ...f, consent: e.target.checked }))} />
        <span>{CONSENT_TEXT}</span>
      </label>
      {fieldErr('consent')}
      <button className={btn} disabled={busy}>{busy ? 'Sending…' : 'Send request'}</button>
    </form>,
  );
}
