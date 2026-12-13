// GST tax-invoice helpers. A wallet top-up (adminAddCredits) issues ONE tax invoice for the
// credited amount as taxable value + 18% GST (see shared/billing.js#gstBreakdown). Pure helpers
// only — the atomic Firestore reads/writes (counter + invoice doc) live in admin.js so they run
// inside the same transaction as the credit. Invoices are backend-only writes (cardinal rule).
import { gstBreakdown, INVOICE_SAC_CODE, OUTPUT_GST_RATE, PLATFORM_FEE_RATE, platformFeeInr } from '../shared/billing.js';
import { SIGNATURE_DATA_URI } from './signatureAsset.js';
import { LOGO_DATA_URI } from './logoAsset.js';
import { invoiceDueInr, paymentStatusOf } from './payments.js';

// Where the public (share-by-link) invoice page lives — Hosting rewrites /i/** to the
// `publicInvoice` function (firebase.json). Override with PUBLIC_BASE_URL when a custom domain lands.
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://bosun-76bba.web.app').replace(/\/$/, '');
export const shareUrlFor = (token) => `${PUBLIC_BASE_URL}/i/${encodeURIComponent(token)}`;
export const duesUrlFor = (token) => `${PUBLIC_BASE_URL}/d/${encodeURIComponent(token)}`;

/** The WhatsApp message that accompanies a shared invoice link (plain text, no markdown). */
export function shareMessageFor(inv, url) {
  const payable = Math.round(inv.payableInr ?? inv.totalInr ?? 0);
  const due = invoiceDueInr(inv);
  const status = paymentStatusOf(inv);
  const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
  const lines = [
    `Tax invoice ${inv.number} from ${inv.supplier?.legalName || SUPPLIER.legalName}`,
    `Amount: ${money(payable)}`,
    status === 'paid' ? 'Status: Paid — thank you!' : status === 'partial' ? `Balance due: ${money(due)}` : `Payment pending: ${money(due)}`,
    `View / download: ${url}`,
  ];
  return lines.join('\n');
}

// The GST-registered supplier. Invoices show THIS legal name only — never the "Bosun" brand.
// NOTE: `address` is legally required on a tax invoice — fill the real registered address before
// issuing invoices to customers (placeholder kept explicit so it can't ship unnoticed).
export const SUPPLIER = {
  legalName: 'SRI BALAMURUGAN TRADERS',
  proprietor: 'THANGAVEL S',
  gstin: '33ACJPT9393A1ZC',
  stateCode: '33',
  state: 'Tamil Nadu',
  address: '96 N.M.K Compound, Old Karur Road, opp PWD office, Konavaikkal, Erode, Tamil Nadu - 638002',
  pincode: '638002',
  phone: '9443025052, 9443125052',
  // Logo (Murugan emblem) shown top-left of the invoice. Inline data URI (self-contained HTML).
  logoDataUri: LOGO_DATA_URI,
  // Scanned signature (+ printed name) of the proprietor / authorized signatory, shown above the
  // "Authorized Signatory" line. Inline transparent-PNG data URI. Empty = printed line only.
  signatureDataUri: SIGNATURE_DATA_URI,
  bank: { name: 'ICICI Bank, Erode Main Branch', account: '606205039174', ifsc: 'ICIC0006062', holder: 'SRI BALAMURUGAN TRADERS' },
};

// Software-line invoice series, kept SEPARATE from the proprietor's existing trading-business
// invoices (auditor's requirement) — 'SW' marks it as the software series under the same GSTIN.
const INVOICE_PREFIX = 'SW';

/** Indian financial year label for a date: Apr 1–Mar 31 → 'YYYY-YY' (e.g. 2026-27). */
export function financialYear(date = new Date()) {
  const y = date.getFullYear();
  const startYear = date.getMonth() >= 3 ? y : y - 1; // months are 0-based; 3 = April
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

/** Gapless per-FY invoice number, e.g. SBT/2026-27/0001. */
export function formatInvoiceNumber(fy, seq) {
  return `${INVOICE_PREFIX}/${fy}/${String(seq).padStart(4, '0')}`;
}

/** Buyer block from an org's billing profile (see organisations/{id}.billing), or an
 *  unregistered fallback using the org name. Determines intra- vs inter-state. */
export function buyerFromOrg(org) {
  const b = org?.billing || {};
  const stateCode = b.stateCode || null;
  const intraState =
    typeof b.intraState === 'boolean' ? b.intraState
    : stateCode ? stateCode === SUPPLIER.stateCode
    : true; // default: assume same-state as supplier (TN) when place of supply is unknown
  return {
    legalName: b.legalName || org?.name || 'Customer',
    gstin: b.gstin || null,                 // null → unregistered (B2C)
    address: b.address || null,
    state: b.state || null,
    stateCode,
    placeOfSupply: b.placeOfSupply || (stateCode ? `${stateCode}-${b.state || ''}` : null),
    placeOfSupplyKnown: !!stateCode,
    intraState,
  };
}

/**
 * Build the frozen invoice record for a top-up. `creditInr` is the wallet-credit amount (whole
 * rupees) that actually lands in the wallet; a PLATFORM_FEE_RATE platform fee is charged ON TOP as
 * a second taxable line, and GST is computed ONCE on the combined (credit + fee) taxable base. So
 * a ₹5000 top-up bills ₹5000 credit + ₹500 fee + 18% GST on ₹5500 = ₹6490 payable, wallet +₹5000.
 * Everything the invoice needs is snapshotted so a later change to the org's billing profile (or to
 * the fee rate) never mutates a historical invoice.
 */
export function buildInvoiceRecord({ org, orgId, creditInr, number, fy, seq, txnId, by, issuedAtMs }) {
  const buyer = buyerFromOrg(org);
  const credit = Math.round(Number(creditInr));
  const feeInr = platformFeeInr(credit);
  const gst = gstBreakdown(credit + feeInr, { intraState: buyer.intraState });
  return {
    number, fy, seq,
    orgId,
    kind: 'topup',
    status: 'issued',
    txnId: txnId || null,
    issuedBy: by || null,
    issuedAtMs: issuedAtMs || Date.now(),
    // Snapshot supplier WITHOUT the heavy branding data URIs (identical on every invoice) — the
    // renderer pulls the logo/signature from the live SUPPLIER constant, keeping each doc tiny.
    supplier: (({ logoDataUri, signatureDataUri, ...rest }) => rest)(SUPPLIER),
    buyer,
    reverseCharge: false,
    lineItems: [
      {
        // Framed as prepaid access to an AUTOMATED platform (SaaS, SAC 998315) — not bespoke
        // IT consultancy — which supports the presumptive-business (44AD) substance.
        description: 'Subscription credits — automated website platform access',
        sac: INVOICE_SAC_CODE,
        taxableInr: credit,
      },
      {
        description: `Platform fee (${Math.round(PLATFORM_FEE_RATE * 100)}%)`,
        sac: INVOICE_SAC_CODE,
        taxableInr: feeInr,
      },
    ],
    gstRate: OUTPUT_GST_RATE,
    platformFeeInr: feeInr,                                // the fee line, snapshotted for reporting
    taxableInr: gst.taxable,                               // credit + fee (the combined GST base)
    cgstInr: gst.cgst,
    sgstInr: gst.sgst,
    igstInr: gst.igst,
    taxInr: gst.tax,
    totalInr: gst.total,                                  // taxable + tax, to the paise (for GST returns)
    roundOffInr: Math.round((Math.round(gst.total) - gst.total) * 100) / 100,
    payableInr: Math.round(gst.total),                    // rounded to whole rupee — what the customer pays
    creditInr: credit,                                    // credits actually added to the wallet (fee excluded)
    // Receivables (see utils/payments.js). Issued UNPAID; adminRecordPayment allocates money in,
    // oldest invoice first, and keeps these three in step. `payments` lists each allocation.
    paidInr: 0,
    dueInr: Math.round(gst.total),
    paymentStatus: 'unpaid',
    paidAtMs: null,
    payments: [],
  };
}

// Bespoke work billed outside the wallet (e.g. freelance development for a customer) — IT design &
// development services. Deliberately NOT INVOICE_SAC_CODE: that one frames the automated platform.
export const SERVICE_INVOICE_SAC_CODE = '998314';

/**
 * Build the frozen record for a SERVICE invoice: one free-text line, same SW/ series + GSTIN as a
 * top-up, but no wallet credit and no platform fee. `amountInr` is the taxable value, or — with
 * `inclusive` — the GST-inclusive total, backed out to the paise (₹50,000 incl. → ₹42,372.88 +
 * ₹7,627.12 GST). Receivables (payments, advance, share link) treat it like any other invoice.
 */
export function buildServiceInvoiceRecord({ org, orgId, amountInr, inclusive = false, description, sac, number, fy, seq, by, issuedAtMs }) {
  const buyer = buyerFromOrg(org);
  const amount = Number(amountInr);
  const taxableInr = inclusive ? Math.round((amount / (1 + OUTPUT_GST_RATE)) * 100) / 100 : amount;
  const gst = gstBreakdown(taxableInr, { intraState: buyer.intraState });
  return {
    number, fy, seq,
    orgId,
    kind: 'service',
    status: 'issued',
    txnId: null,
    issuedBy: by || null,
    issuedAtMs: issuedAtMs || Date.now(),
    supplier: (({ logoDataUri, signatureDataUri, ...rest }) => rest)(SUPPLIER),
    buyer,
    reverseCharge: false,
    lineItems: [{ description, sac: sac || SERVICE_INVOICE_SAC_CODE, taxableInr: gst.taxable }],
    gstRate: OUTPUT_GST_RATE,
    platformFeeInr: 0,
    taxableInr: gst.taxable,
    cgstInr: gst.cgst,
    sgstInr: gst.sgst,
    igstInr: gst.igst,
    taxInr: gst.tax,
    totalInr: gst.total,
    roundOffInr: Math.round((Math.round(gst.total) - gst.total) * 100) / 100,
    payableInr: Math.round(gst.total),
    creditInr: 0,                                         // nothing lands in the wallet
    paidInr: 0,
    dueInr: Math.round(gst.total),
    paymentStatus: 'unpaid',
    paidAtMs: null,
    payments: [],
  };
}

// Indian-system number to words for whole rupees (…Thousand, …Lakh, …Crore). e.g. 234560 →
// "Two Lakh Thirty Four Thousand Five Hundred Sixty Rupees only".
export function amountInWords(num) {
  num = Math.round(Number(num) || 0);
  if (num === 0) return 'Zero Rupees only';
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
    'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : ''));
  const three = (n) => (Math.floor(n / 100) ? ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + two(n % 100) : '') : two(n % 100));
  let w = '';
  const crore = Math.floor(num / 10000000); num %= 10000000;
  const lakh = Math.floor(num / 100000); num %= 100000;
  const thousand = Math.floor(num / 1000); num %= 1000;
  if (crore) w += three(crore) + ' Crore ';
  if (lakh) w += two(lakh) + ' Lakh ';
  if (thousand) w += two(thousand) + ' Thousand ';
  if (num) w += three(num) + ' ';
  return w.trim() + ' Rupees only';
}

/** The safe list-view shape (no need to ship the full frozen snapshot to list rows). */
export function invoiceSummary(inv) {
  return {
    number: inv.number,
    issuedAtMs: inv.issuedAtMs || null,
    buyerName: inv.buyer?.legalName || null,
    taxableInr: inv.taxableInr,
    taxInr: inv.taxInr,
    totalInr: inv.payableInr ?? inv.totalInr,
    creditInr: inv.creditInr,
    status: inv.status || 'issued',
    source: inv.source || 'manual',              // 'auto_topup' = issued by the auto top-up credit line
    // Receivables — computed from the amounts; an invoice with no paidInr reads as fully due.
    paidInr: Math.round(Number(inv.paidInr ?? 0)),
    dueInr: invoiceDueInr(inv),
    paymentStatus: paymentStatusOf(inv),
    paidAtMs: inv.paidAtMs || null,
    hasShareLink: !!inv.shareToken,
    // Cashfree payment (set only by the webhook / status check; see utils/cashfreeSettle.js).
    paymentId: inv.gateway?.cfPaymentId || null,
    paymentMethod: inv.gateway?.paymentMethod || null,
    gatewayOrderId: inv.gateway?.orderId || null,
  };
}

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Self-contained printable HTML for one invoice (customer opens it and saves as PDF). */
export function renderInvoiceHtml(inv) {
  const d = new Date(inv.issuedAtMs || Date.now());
  const date = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  // Branding (logo/signature) comes from the live SUPPLIER constant, not the (stripped) snapshot.
  const s = { ...inv.supplier, logoDataUri: SUPPLIER.logoDataUri, signatureDataUri: SUPPLIER.signatureDataUri };
  const b = inv.buyer || {};
  const posState = b.state || s.state;
  const posCode = b.stateCode || (b.intraState ? s.stateCode : null);
  const placeOfSupply = posCode ? `${posState} (State code ${posCode})` : (b.placeOfSupply || posState);
  const payable = inv.payableInr ?? Math.round(inv.totalInr);
  const roundOff = inv.roundOffInr ?? Math.round((payable - inv.totalInr) * 100) / 100;
  // Receivables stamp: what has been received against this invoice and what is still due.
  const paid = Math.min(payable, Math.round(Number(inv.paidInr ?? 0)));
  const due = invoiceDueInr(inv);
  const payStatus = paymentStatusOf(inv);
  const stamp = payStatus === 'paid' ? { text: 'PAID', color: '#15803d' }
    : payStatus === 'partial' ? { text: 'PARTLY PAID', color: '#b45309' }
    : { text: 'PAYMENT DUE', color: '#b91c1c' };
  const paidOn = inv.paidAtMs ? new Date(inv.paidAtMs).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null;
  const payRows = `
    <tr><td>Received</td><td class="r">${inr(paid)}</td></tr>
    <tr class="${due > 0 ? 'due' : ''}"><td>Balance due</td><td class="r">${inr(due)}</td></tr>`;
  const taxRows = inv.igstInr
    ? `<tr><td>IGST @ ${Math.round(inv.gstRate * 100)}%</td><td class="r">${inr(inv.igstInr)}</td></tr>`
    : `<tr><td>CGST @ ${Math.round(inv.gstRate * 50)}%</td><td class="r">${inr(inv.cgstInr)}</td></tr>
       <tr><td>SGST @ ${Math.round(inv.gstRate * 50)}%</td><td class="r">${inr(inv.sgstInr)}</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(inv.number)}</title>
<style>
  body{font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#111;max-width:720px;margin:32px auto;padding:0 20px}
  h1{font-size:20px;margin:0 0 2px} .muted{color:#666;font-size:12px}
  .head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #111;padding-bottom:12px}
  .meta{text-align:right} .parties{display:flex;gap:24px;margin:18px 0}
  .parties>div{flex:1} .lbl{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#888;margin-bottom:4px}
  table{width:100%;border-collapse:collapse;margin-top:12px} th,td{padding:8px 10px;border-bottom:1px solid #eee;text-align:left}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#888;border-bottom:1px solid #ccc}
  .r{text-align:right} .totals{margin-left:auto;width:280px;margin-top:12px}
  .totals td{border:0;padding:4px 10px} .grand{font-weight:700;font-size:16px;border-top:2px solid #111}
  .foot{margin-top:24px;font-size:12px;color:#444;border-top:1px solid #eee;padding-top:14px}
  .payrow{display:flex;gap:20px;align-items:flex-start;justify-content:space-between}
  .sign{text-align:center;min-width:190px}
  .sigspace{min-height:56px;display:flex;align-items:flex-end;justify-content:center}
  .sigspace img{max-height:64px;max-width:200px}
  .sigline{border-top:1px solid #999;padding-top:4px;margin-top:2px}
  .stamp{display:inline-block;margin-top:6px;padding:2px 10px;border:2px solid;border-radius:6px;font-weight:800;font-size:12px;letter-spacing:.08em}
  .due td{font-weight:700;color:#b91c1c} @media print{body{margin:0}}
</style></head><body>
  <div class="head">
    <div>${s.logoDataUri ? `<img src="${s.logoDataUri}" alt="" style="max-height:52px;max-width:200px;margin-bottom:8px;display:block" />` : ''}<h1>${esc(s.legalName)}</h1>
      ${s.address ? `<div class="muted">${esc(s.address)}</div>` : ''}
      ${s.phone ? `<div class="muted">Ph: ${esc(s.phone)}</div>` : ''}
      <div class="muted">GSTIN: ${esc(s.gstin)}</div></div>
    <div class="meta"><div style="font-weight:700">TAX INVOICE</div>
      <div class="muted">No: ${esc(inv.number)}</div><div class="muted">Date: ${esc(date)}</div>
      <div class="stamp" style="color:${stamp.color};border-color:${stamp.color}">${stamp.text}</div>
      ${paidOn && payStatus === 'paid' ? `<div class="muted">Paid on ${esc(paidOn)}</div>` : ''}</div>
  </div>
  <div class="parties">
    <div><div class="lbl">Bill to</div><div style="font-weight:600">${esc(b.legalName)}</div>
      ${b.address ? `<div class="muted">${esc(b.address)}</div>` : ''}
      ${b.gstin ? `<div class="muted">GSTIN: ${esc(b.gstin)}</div>` : `<div class="muted">Unregistered</div>`}</div>
    <div><div class="lbl">Place of supply</div><div>${esc(placeOfSupply)}</div>
      <div class="lbl" style="margin-top:8px">Reverse charge</div><div>No</div></div>
  </div>
  <table><thead><tr><th>Description</th><th>SAC</th><th class="r">Taxable value</th></tr></thead>
  <tbody>${(inv.lineItems || []).map((li) => `<tr><td>${esc(li.description)}</td><td>${esc(li.sac || li.hsn)}</td><td class="r">${inr(li.taxableInr)}</td></tr>`).join('')}</tbody></table>
  <table class="totals"><tbody>
    <tr><td>Taxable value</td><td class="r">${inr(inv.taxableInr)}</td></tr>
    ${taxRows}
    ${roundOff ? `<tr><td>Round off</td><td class="r">${roundOff < 0 ? '−' : '+'}${inr(Math.abs(roundOff))}</td></tr>` : ''}
    <tr class="grand"><td>Total</td><td class="r">${inr(payable)}</td></tr>
    ${payRows}
  </tbody></table>
  <div style="clear:both"></div>
  <div style="margin-top:10px;font-size:12px"><span class="lbl" style="display:inline">Amount in words:</span> <b>${esc(amountInWords(payable))}</b></div>
  <div class="foot">
    <div class="payrow">
      <div style="flex:1">
        <div class="lbl">Pay by UPI / bank transfer</div>
        ${s.bank ? `<div style="font-weight:600">${esc(s.bank.holder || s.legalName)}</div>
        <div>${esc(s.bank.name)}</div>
        <div>A/C ${esc(s.bank.account)} · IFSC ${esc(s.bank.ifsc)}</div>` : ''}
      </div>
      <div class="sign">
        <div style="font-weight:600">For ${esc(s.legalName)}</div>
        <div class="sigspace">${s.signatureDataUri ? `<img src="${s.signatureDataUri}" alt="signature" />` : ''}</div>
        <div class="sigline">Authorized Signatory</div>
      </div>
    </div>
    <div class="muted" style="margin-top:14px">Subject to Erode, Tamil Nadu jurisdiction. E. &amp; O.E.</div>
  </div>
</body></html>`;
}

/** The WhatsApp message that accompanies an org's payment-due link (plain text). */
export function duesMessageFor(orgName, totalDueInr, count, url) {
  const money = `₹${Number(totalDueInr || 0).toLocaleString('en-IN')}`;
  return [
    `Payment due to ${SUPPLIER.legalName}${orgName ? ` — ${orgName}` : ''}`,
    count ? `${count} invoice${count === 1 ? '' : 's'} pending · total ${money}` : 'Nothing pending — thank you!',
    `View invoices and how to pay: ${url}`,
  ].join('\n');
}

/**
 * Public "payment due" page for one org: the invoices that still have a balance due (oldest
 * first), each linking to its own invoice page, the total, and the bank details to pay. Read-only;
 * `rows` are { inv, url } with url the invoice's /i/ share link.
 */
export function renderDuesHtml({ orgName, rows }) {
  const s = SUPPLIER;
  const total = rows.reduce((a, r) => a + invoiceDueInr(r.inv), 0);
  const day = (ms) => new Date(ms || Date.now()).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const body = rows.length
    ? `<table><thead><tr><th>Invoice</th><th class="r">Amount</th><th class="r">Due</th></tr></thead><tbody>
      ${rows.map(({ inv, url }) => `<tr><td><a href="${esc(url)}">${esc(inv.number)}</a></td>
        <td class="r">${inr(inv.payableInr ?? inv.totalInr)}</td><td class="r">${inr(invoiceDueInr(inv))}</td></tr>`).join('')}
      </tbody><tfoot><tr><td colspan="2">Total due</td><td class="r">${inr(total)}</td></tr></tfoot></table>`
    : '<p class="ok">Nothing is due right now. Thank you!</p>';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payment due — ${esc(orgName || s.legalName)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<style>
body{font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#111;background:#f6f7f9;margin:0;padding:24px 16px}
.card{max-width:640px;margin:0 auto 16px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#6b7280;font-size:13px}.lbl{color:#6b7280;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
.total{font-size:28px;font-weight:700;color:#b91c1c;margin:8px 0 0}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{padding:8px 4px;border-bottom:1px solid #eee;text-align:left}
th{font-size:12px;color:#6b7280;font-weight:600}td a{white-space:nowrap}.r{text-align:right}tfoot td{font-weight:700;border-bottom:0}
a{color:#1d4ed8}.ok{color:#15803d;font-weight:600}.bank div{margin:2px 0}
</style></head><body>
<div class="card"><div class="lbl">Payment due</div>
  <h1>${esc(orgName || '')}</h1>
  <div class="muted">From ${esc(s.legalName)} · GSTIN ${esc(s.gstin)} · as of ${day(Date.now())}</div>
  ${rows.length ? `<div class="total">${inr(total)}</div><div class="muted">${rows.length} invoice${rows.length === 1 ? '' : 's'} pending</div>` : ''}
</div>
<div class="card"><div class="lbl">Pending invoices</div>${body}
  ${rows.length ? '<div class="muted" style="margin-top:8px">Tap an invoice number to view or download it.</div>' : ''}</div>
${rows.length && s.bank ? `<div class="card bank"><div class="lbl">How to pay (bank transfer / UPI to account)</div>
  <div style="font-weight:600;margin-top:6px">${esc(s.bank.holder || s.legalName)}</div>
  <div>${esc(s.bank.name)}</div><div>A/C <b>${esc(s.bank.account)}</b></div><div>IFSC <b>${esc(s.bank.ifsc)}</b></div>
  <div class="muted" style="margin-top:8px">Please mention the invoice numbers in the payment note${s.phone ? ` and share the receipt on ${esc(s.phone.split(',')[0].trim())}` : ''}.</div></div>` : ''}
</body></html>`;
}
