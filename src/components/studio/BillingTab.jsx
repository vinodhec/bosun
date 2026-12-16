import { useMemo, useState } from 'react';
import { WALLET_STOP_BELOW_INR, isLowBalance, blocksNewWork } from '@shared/billing.js';
import { getMyInvoiceHtml, getMyInvoiceShareLink } from '../../firebase/functions.js';
import { useStudio, inr, paiseINR, dateShort, dateLong, monthLabel, Loading, ErrorLine, Section, StatusPill } from './common.jsx';

const PAY_TONE = { paid: 'good', partial: 'warn', unpaid: 'warn' };
const PAY_LABEL = { paid: 'Paid', partial: 'Part paid', unpaid: 'Unpaid' };
const COLORS = ['#6366f1', '#10b981', '#f59e0b', '#0ea5e9', '#ec4899', '#94a3b8'];

// Invoice pages and pay links are served by the existing invoice handlers.
async function openInvoice(id) {
  const w = window.open('', '_blank');
  try {
    const { data } = await getMyInvoiceHtml({ invoiceId: id });
    if (!w) return null;
    w.document.write(data.html);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 400);
    return null;
  } catch (e) {
    if (w) w.close();
    return e?.code === 'functions/permission-denied'
      ? 'Your login cannot open invoice copies yet. Ask Bosun to allow invoice access for you.'
      : 'Could not open that invoice. Please try again.';
  }
}

function Invoices({ data }) {
  const [showAll, setShowAll] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = [...data.pending].sort((a, b) => (b.issuedAtMs || 0) - (a.issuedAtMs || 0));
  const paid = [...data.paid].sort((a, b) => (b.issuedAtMs || 0) - (a.issuedAtMs || 0));
  const rows = [...pending, ...(showAll ? paid : paid.slice(0, Math.max(0, 6 - pending.length)))];
  const hiddenPaid = paid.length - (rows.length - pending.length);

  // Pay pending: open the oldest unpaid invoice's page, which carries the UPI and bank details.
  const payPending = async () => {
    const oldest = [...pending].sort((a, b) => (a.issuedAtMs || 0) - (b.issuedAtMs || 0))[0];
    if (!oldest) return;
    setBusy(true); setErr('');
    const w = window.open('', '_blank');
    try {
      const { data: link } = await getMyInvoiceShareLink({ invoiceId: oldest.id });
      if (w) w.location.href = link.url; else window.location.href = link.url;
    } catch (e) {
      if (w) w.close();
      setErr(e?.code === 'functions/permission-denied'
        ? `To pay ${inr(data.totals.pending_inr)}, ask Bosun for the payment details, or ask Bosun to allow invoice access for your login.`
        : 'Could not open the payment page. Please try again.');
    }
    setBusy(false);
  };

  const open = async (id) => { setErr(''); const m = await openInvoice(id); if (m) setErr(m); };

  return (
    <Section
      title="Invoices"
      action={pending.length ? <StatusPill tone="warn">{pending.length} pending</StatusPill> : <StatusPill tone="good">All paid</StatusPill>}
    >
      {!rows.length ? (
        <p className="text-sm text-ink-muted">No invoices yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
                <th className="py-2 pr-3 font-semibold">Invoice</th>
                <th className="py-2 pr-3 font-semibold">Date</th>
                <th className="py-2 pr-3 text-right font-semibold">Amount</th>
                <th className="py-2 pr-3 font-semibold">Status</th>
                <th className="py-2 font-semibold"><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((i) => {
                const due = i.dueInr > 0;
                return (
                  <tr key={i.id}>
                    <td className={`py-2 pr-3 font-mono text-xs ${due ? 'font-bold text-ink' : 'text-ink-soft'}`}>{i.number}</td>
                    <td className="whitespace-nowrap py-2 pr-3 text-ink-soft" title={dateLong(i.issuedAtMs)}>{dateShort(i.issuedAtMs)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {inr(i.totalInr)}
                      {i.paymentStatus === 'partial' && <span className="block text-[11px] text-warn">{inr(i.dueInr)} to pay</span>}
                    </td>
                    <td className="py-2 pr-3"><StatusPill tone={PAY_TONE[i.paymentStatus] || 'muted'}>{PAY_LABEL[i.paymentStatus] || i.paymentStatus}</StatusPill></td>
                    <td className="py-2 text-right"><button type="button" className="text-xs font-semibold text-brand-600 hover:text-brand-700" onClick={() => open(i.id)}>Open</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-soft">
        <span>{data.totals.invoices} invoice{data.totals.invoices === 1 ? '' : 's'} in all</span>
        {pending.length > 0 && (
          <button type="button" disabled={busy} onClick={payPending} className="font-semibold text-brand-600 hover:text-brand-700 disabled:opacity-60">
            Pay pending {inr(data.totals.pending_inr)}
          </button>
        )}
        {(hiddenPaid > 0 || showAll) && paid.length > 0 && (
          <button type="button" onClick={() => setShowAll((s) => !s)} className="font-semibold text-brand-600 hover:text-brand-700">
            {showAll ? 'Show fewer' : 'Show all paid'}
          </button>
        )}
      </div>
      {err && <p className="mt-2 rounded-lg bg-warn-soft px-3 py-2 text-sm text-ink">{err}</p>}
    </Section>
  );
}

function Wallet({ balance, stopBelow = WALLET_STOP_BELOW_INR }) {
  const stopped = blocksNewWork(balance, stopBelow);
  const low = !stopped && stopBelow >= WALLET_STOP_BELOW_INR && isLowBalance(balance);
  return (
    <Section title="Wallet">
      <p className={`text-3xl font-bold tabular-nums ${stopped ? 'text-bad' : 'text-ink'}`}>{inr(balance)}</p>
      <p className="mt-1 text-sm text-ink-soft">New work stops when the balance is below {inr(stopBelow)}.</p>
      {(stopped || low) && (
        <p className="mt-3 rounded-lg bg-warn-soft px-3 py-2 text-sm text-ink">
          {stopped ? 'New work is paused until the wallet is topped up.' : 'The balance is running low.'} To add money, pay a pending invoice or ask Bosun.
        </p>
      )}
    </Section>
  );
}

function Costs({ orgId }) {
  const res = useStudio('costs', orgId, { months: 6 });
  const months = useMemo(() => [...(res.data?.by_month || [])].sort((a, b) => (a.month < b.month ? 1 : -1)), [res.data]);
  const [pick, setPick] = useState(null);
  const month = months.find((m) => m.month === pick) || months[0] || null;

  const labels = useMemo(() => Object.fromEntries((res.data?.services || []).map((s) => [s.key, s.label])), [res.data]);
  const svc = useMemo(() => {
    if (!month) return [];
    const list = [...month.services].filter((s) => s.paise > 0 || s.count > 0).sort((a, b) => b.paise - a.paise)
      .map((s) => ({ ...s, label: labels[s.key] || s.key }));
    return list;
  }, [month, labels]);
  // The bar shows the five biggest and folds the rest into "Everything else".
  const bar = useMemo(() => {
    const top = svc.filter((s) => s.paise > 0).slice(0, 5);
    const restPaise = svc.filter((s) => s.paise > 0).slice(5).reduce((a, s) => a + s.paise, 0);
    const parts = top.map((s, i) => ({ key: s.key, label: s.label, paise: s.paise, color: COLORS[i] }));
    if (restPaise > 0) parts.push({ key: '_rest', label: 'Everything else', paise: restPaise, color: COLORS[5] });
    return parts;
  }, [svc]);
  const total = month?.total_paise || 0;

  return (
    <Section
      title="Cost breakdown"
      action={months.length > 1 ? (
        <select className="select py-1 text-sm" value={month?.month || ''} onChange={(e) => setPick(e.target.value)}>
          {months.map((m) => <option key={m.month} value={m.month}>{monthLabel(m.month)}</option>)}
        </select>
      ) : month ? <StatusPill>{monthLabel(month.month)}</StatusPill> : null}
    >
      {res.loading && !res.data ? <Loading /> : res.error ? <ErrorLine>{res.error}</ErrorLine> : !month || !svc.length ? (
        <p className="text-sm text-ink-muted">No charges in the last six months.</p>
      ) : (
        <>
          {total > 0 && (
            <>
              <div className="flex h-3 overflow-hidden rounded-full bg-canvas">
                {bar.map((p) => <i key={p.key} title={`${p.label}: ${paiseINR(p.paise)}`} style={{ width: `${(p.paise / total) * 100}%`, background: p.color }} />)}
              </div>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-soft">
                {bar.map((p) => (
                  <span key={p.key} className="inline-flex items-center gap-1.5"><b className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} />{p.label}</span>
                ))}
              </div>
            </>
          )}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
                  <th className="py-2 pr-3 font-semibold">Service</th>
                  <th className="py-2 pr-3 text-right font-semibold">Count</th>
                  <th className="py-2 text-right font-semibold">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {svc.map((s) => (
                  <tr key={s.key}>
                    <td className="py-2 pr-3">{s.label}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-ink-soft">{s.count.toLocaleString('en-IN')}</td>
                    <td className="py-2 text-right tabular-nums">{paiseINR(s.paise)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className="py-2 pr-3">Total</td>
                  <td />
                  <td className="py-2 text-right tabular-nums">{paiseINR(total)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          {months.length > 1 && (
            <div className="mt-5">
              <p className="section-label mb-2">By month</p>
              <div className="space-y-1.5">
                {months.map((m) => {
                  const max = Math.max(...months.map((x) => x.total_paise), 1);
                  return (
                    <button key={m.month} type="button" onClick={() => setPick(m.month)} className={`flex w-full items-center gap-3 rounded-lg px-2 py-1 text-left text-sm transition ${m.month === month.month ? 'bg-brand-50' : 'hover:bg-canvas'}`}>
                      <span className="w-20 shrink-0 text-ink-soft">{monthLabel(m.month)}</span>
                      <span className="h-2 flex-1 overflow-hidden rounded-full bg-canvas"><span className="block h-full rounded-full bg-brand-500" style={{ width: `${(m.total_paise / max) * 100}%` }} /></span>
                      <span className="w-24 shrink-0 text-right tabular-nums">{paiseINR(m.total_paise)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

export default function BillingTab({ orgId }) {
  const res = useStudio('billing', orgId);
  if (res.loading && !res.data) return <Loading />;
  if (res.error) return <ErrorLine>{res.error}</ErrorLine>;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-6">
        <Invoices data={res.data} />
        <Wallet balance={res.data.wallet.balance_inr} stopBelow={res.data.wallet.stop_below_inr ?? WALLET_STOP_BELOW_INR} />
      </div>
      <Costs orgId={orgId} />
    </div>
  );
}
