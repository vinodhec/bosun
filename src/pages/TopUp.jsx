import { useEffect, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { useBalance } from '../hooks/useBalance.js';
import { useOrg } from '../hooks/useOrg.js';
import { createWalletTopUpOrder, checkCashfreePayment } from '../firebase/functions.js';
import { openCashfreeCheckout, needsPhone } from '../utils/cashfreeCheckout.js';
import Navbar from '../components/Navbar.jsx';
import { formatINR } from '@shared/currency.js';

const PACKAGES = [
  { amount: 500, blurb: 'Good for ~6 fixes' },
  { amount: 1000, blurb: 'Good for ~13 fixes', popular: true },
  { amount: 2000, blurb: 'Good for ~26 fixes' },
];

// Self top-up through Cashfree: pick credits -> the server prices the invoice (credits + fee + GST)
// and opens a Cashfree order -> hosted checkout (UPI mainly) -> back here with ?cf_order=…. The wallet
// is credited and the tax invoice issued by the server only once Cashfree confirms the payment
// (webhook, or the status check below if the webhook is late). Nothing here can credit a wallet.
export default function TopUp() {
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const balance = useBalance(user?.uid);
  const org = useOrg(user);
  const auto = org?.autoTopUp?.enabled ? org.autoTopUp : null;
  const [busy, setBusy] = useState(0);
  const [phone, setPhone] = useState('');
  const [askPhone, setAskPhone] = useState(false);
  const [pendingAmount, setPendingAmount] = useState(0);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  // Back from Cashfree: ask the server for the real outcome (it asks Cashfree), a few times in case the webhook is slow.
  const returned = params.get('cf_order');
  useEffect(() => {
    if (!returned) return undefined;
    let live = true;
    setMsg('Confirming your payment…');
    (async () => {
      for (let i = 0; i < 6 && live; i += 1) {
        try {
          const { data } = await checkCashfreePayment({ orderId: returned });
          if (!live) return;
          if (data.status === 'paid') { setMsg(`Payment received. Credits added${data.invoiceNumber ? ` (invoice ${data.invoiceNumber})` : ''}.`); setParams({}, { replace: true }); return; }
          if (data.status === 'review') { setMsg(''); setErr('We received your payment but need to check it before adding credits. We will sort it out shortly.'); return; }
          if (data.status !== 'pending') { setMsg(''); setErr('That payment did not go through. You have not been charged for credits.'); setParams({}, { replace: true }); return; }
        } catch { /* try again */ }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (live) setMsg('We are still waiting for the bank to confirm. Your credits will appear here automatically once it does.');
    })();
    return () => { live = false; };
  }, [returned, setParams]);

  const buy = async (amount, mobile) => {
    setErr(''); setMsg('');
    setBusy(amount);
    try {
      const { data } = await createWalletTopUpOrder({ amount, ...(mobile ? { phone: mobile } : {}) });
      await openCashfreeCheckout(data); // redirects to Cashfree's hosted checkout
    } catch (e) {
      setBusy(0);
      if (needsPhone(e)) { setPendingAmount(amount); setAskPhone(true); return; }
      setErr(e?.code === 'functions/failed-precondition' && e?.message ? e.message : 'We couldn’t start the payment. Please try again.');
    }
  };

  return (
    <div className="page-bg min-h-screen">
      <Navbar balance={balance} />
      <main className="container-app mx-auto px-4 py-10">
        <h1 className="text-xl font-bold text-ink">Add Credits</h1>
        {state?.message && (
          <p className="mt-3 rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
            {state.message}
          </p>
        )}
        {auto && (
          <p className="mt-3 rounded-xl bg-brand-50 px-4 py-3 text-sm text-ink">
            Automatic top-up is on: when your credits drop below {formatINR(auto.thresholdInr)}, we add{' '}
            {formatINR(auto.amountInr)} and send you the bill.
          </p>
        )}
        {msg && (
          <p className="mt-3 rounded-xl bg-green-50 px-4 py-3 text-sm font-medium text-green-700">{msg}</p>
        )}
        {err && <p className="mt-3 text-sm text-bad">{err}</p>}
        <p className="mt-3 text-xs text-ink-soft">The amount you pay includes a 10% platform fee and 18% GST; you get the full credit amount in your wallet and a tax invoice.</p>

        {askPhone && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-white p-3">
            <label className="text-sm text-ink" htmlFor="pay-phone">Your mobile number (needed for UPI)</label>
            <input id="pay-phone" className="rounded-lg border border-line px-3 py-1.5 text-sm" inputMode="numeric" placeholder="10-digit mobile" value={phone} onChange={(e) => setPhone(e.target.value)} />
            <button type="button" className="rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-semibold text-white" onClick={() => { setAskPhone(false); buy(pendingAmount, phone); }}>Continue</button>
          </div>
        )}

        <div className="mt-5 grid gap-4 sm:grid-cols-3">
          {PACKAGES.map((p) => (
            <div
              key={p.amount}
              className={`relative rounded-2xl border bg-white p-5 text-center ${p.popular ? 'border-brand-500 ring-1 ring-brand-500' : 'border-line'
                }`}
            >
              {p.popular && (
                <span className="absolute -top-2 left-1/2 -translate-x-1/2 rounded-full bg-brand-600 px-2.5 py-0.5 text-xs font-semibold text-white">
                  POPULAR
                </span>
              )}
              <p className="text-2xl font-extrabold text-ink">{formatINR(p.amount)}</p>
              <p className="mt-1 text-sm text-ink-soft">{p.blurb}</p>
              <button
                onClick={() => buy(p.amount)}
                disabled={busy === p.amount}
                className="mt-4 w-full rounded-xl bg-brand-600 px-4 py-2.5 font-semibold text-white transition hover:bg-brand-700 disabled:opacity-60"
              >
                {busy === p.amount ? 'Opening…' : 'Add'}
              </button>
            </div>
          ))}
        </div>
      </main>
    </div>
  );
}
