import { useEffect, useState } from 'react';
import { listMyInvoices, getMyInvoiceHtml, getMyInvoiceShareLink, createInvoicePaymentOrder, checkCashfreePayment } from '@/firebase/functions';
import { openCashfreeCheckout, needsPhone } from '@/utils/cashfreeCheckout.js';
import { shareOnWhatsApp } from '@/utils/share.js';

const fmt = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmt0 = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const date = (ms) => (ms ? new Date(ms).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

const CHIP = {
  paid: 'bg-green-50 text-green-700 ring-green-200',
  partial: 'bg-amber-50 text-amber-700 ring-amber-200',
  unpaid: 'bg-red-50 text-red-700 ring-red-200',
};
function StatusChip({ inv }) {
  const label = inv.paymentStatus === 'paid' ? 'Paid'
    : inv.paymentStatus === 'partial' ? `${fmt0(inv.dueInr)} to pay`
    : 'To pay';
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ${CHIP[inv.paymentStatus] || CHIP.unpaid}`}>{label}</span>;
}

// Customer view of GST tax invoices (issued when the team adds credits to the wallet). Visibility
// is granted per-user by the operator: on mount we ask the backend whether this person is allowed;
// if not, the whole panel renders nothing. Each invoice shows whether it is paid or still to pay,
// opens as a printable page to save as a PDF, and can be sent on WhatsApp (to the accountant, a
// partner…) as a public link that always shows the current status.
export default function InvoicesPanel({ orgId }) {
  const [allowed, setAllowed] = useState(null); // null = checking, false = hide, true = show
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [payingId, setPayingId] = useState(null);   // invoice being paid / awaiting a phone number
  const [askPhone, setAskPhone] = useState(null);   // invoice id that needs a mobile number first
  const [phone, setPhone] = useState('');
  const [note, setNote] = useState('');

  const reload = () => listMyInvoices(orgId ? { orgId } : {}).then(({ data }) => setRows(data?.invoices || [])).catch(() => {});

  // Back from Cashfree checkout (?cf_order=…): ask the server to confirm (it asks Cashfree), then refresh.
  useEffect(() => {
    const order = new URLSearchParams(window.location.search).get('cf_order');
    if (!order) return undefined;
    let live = true;
    setOpen(true); setNote('Confirming your payment…');
    (async () => {
      for (let i = 0; i < 6 && live; i += 1) {
        try {
          const { data } = await checkCashfreePayment({ orderId: order });
          if (!live) return;
          if (data.status === 'paid') { setNote('Payment received. Thank you!'); await reload(); return; }
          if (data.status === 'review') { setNote('We received your payment and will confirm it shortly.'); return; }
          if (data.status !== 'pending') { setNote('That payment did not go through. You have not been charged.'); return; }
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (live) setNote('Still waiting for the bank to confirm. This will update on its own.');
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One lightweight call on mount / org switch decides both access AND fills the list.
  useEffect(() => {
    let live = true;
    setBusy(true); setErr('');
    listMyInvoices(orgId ? { orgId } : {})
      .then(({ data }) => {
        if (!live) return;
        setAllowed(data?.allowed !== false);
        setRows(data?.invoices || []);
      })
      .catch(() => { if (live) { setAllowed(false); } })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [orgId]);

  async function download(id) {
    try {
      const { data } = await getMyInvoiceHtml({ invoiceId: id });
      const w = window.open('', '_blank');
      if (!w) return;
      w.document.write(data.html);
      w.document.close();
      w.focus();
      setTimeout(() => w.print(), 400);
    } catch {
      setErr('Could not open that invoice.');
    }
  }

  async function pay(id, mobile) {
    setErr(''); setNote(''); setPayingId(id);
    try {
      const { data } = await createInvoicePaymentOrder({ invoiceId: id, ...(mobile ? { phone: mobile } : {}) });
      if (data.alreadyPaid) { setNote('This invoice is already paid.'); setPayingId(null); await reload(); return; }
      await openCashfreeCheckout(data); // redirects to Cashfree's hosted checkout
    } catch (e) {
      setPayingId(null);
      if (needsPhone(e)) { setAskPhone(id); return; }
      setErr(e?.code === 'functions/failed-precondition' && e?.message ? e.message : 'Could not start the payment. Please try again.');
    }
  }

  async function share(id) {
    setErr('');
    try {
      const { data } = await getMyInvoiceShareLink({ invoiceId: id });
      shareOnWhatsApp(data.message);
    } catch {
      setErr('Could not share that invoice.');
    }
  }

  // Hidden entirely while checking access and for users without the grant.
  if (allowed !== true) return null;

  const pending = (rows || []).filter((r) => r.paymentStatus !== 'paid');
  const dueTotal = pending.reduce((a, r) => a + (r.dueInr || 0), 0);

  return (
    <div className="w-full sm:w-auto">
      <button type="button" onClick={() => setOpen((o) => !o)} className="text-sm font-medium text-brand-700 hover:underline">
        {open ? 'Hide invoices' : pending.length ? `Invoices · ${pending.length} to pay` : 'Invoices'}
      </button>
      {open && (
        <div className="card mt-2 p-3 sm:min-w-[22rem]">
          {busy && <p className="text-sm text-ink-soft">Loading…</p>}
          {err && <p className="text-sm text-red-600">{err}</p>}
          {note && <p className="text-sm text-green-700">{note}</p>}
          {!busy && !err && rows && rows.length === 0 && (
            <p className="text-sm text-ink-soft">No invoices yet. One is created each time credits are added.</p>
          )}
          {!busy && rows && rows.length > 0 && (
            <>
              <p className="mb-1 text-xs text-ink-soft">
                {rows.length - pending.length} paid · {pending.length} to pay{dueTotal > 0 ? ` · ${fmt0(dueTotal)} outstanding` : ''}
              </p>
              <ul className="divide-y divide-black/5">
                {rows.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink"><span className="truncate">{r.number}</span><StatusChip inv={r} /></p>
                      <p className="text-xs text-ink-soft">{date(r.issuedAtMs)} · {fmt(r.totalInr)}{r.paymentStatus === 'paid' && r.paidAtMs ? ` · paid ${date(r.paidAtMs)}` : ''}</p>
                    </div>
                    <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
                      {r.paymentStatus !== 'paid' && r.dueInr > 0 && (
                        askPhone === r.id ? (
                          <span className="flex items-center gap-1">
                            <input className="w-32 rounded-lg border border-line px-2 py-1 text-xs" inputMode="numeric" placeholder="Mobile number" value={phone} onChange={(e) => setPhone(e.target.value)} />
                            <button type="button" className="btn btn-sm bg-brand-600 text-white" onClick={() => { setAskPhone(null); pay(r.id, phone); }}>Continue</button>
                          </span>
                        ) : (
                          <button type="button" disabled={payingId === r.id} onClick={() => pay(r.id)} className="btn btn-sm bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-60">
                            {payingId === r.id ? 'Opening…' : `Pay now · ${fmt0(r.dueInr)}`}
                          </button>
                        )
                      )}
                      <button type="button" onClick={() => download(r.id)} className="btn btn-outline btn-sm">
                        Download
                      </button>
                      <button type="button" onClick={() => share(r.id)} className="btn btn-sm bg-[#25D366] text-white hover:bg-[#1ebe5d]" title="Send on WhatsApp">
                        WhatsApp
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
