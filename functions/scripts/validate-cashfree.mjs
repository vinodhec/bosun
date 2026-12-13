/**
 * Cashfree: webhook signature check, fail-closed config, and settle idempotency, driven against an
 * in-memory Firestore and a fake Cashfree. No network, no keys, no Firebase.
 * Run:  cd functions && node scripts/validate-cashfree.mjs
 *
 * NOT covered (needs real sandbox keys): the actual Cashfree API request/response shapes and the
 * real signature header from Cashfree. See the PR description.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cashfreeConfig, verifyWebhookSignature, normalizePayment, parseCashfreeJson } from '../utils/cashfree.js';
import { settleCashfreePayment } from '../utils/cashfreeSettle.js';
import { handleCashfreeWebhook } from '../handlers/cashfree.js';
import { deletePayment } from '../utils/receivables.js';
import { invoiceSummary } from '../utils/invoice.js';

// ── In-memory Firestore (same approach as validate-auto-topup.mjs): tx writes staged, applied on commit.
const snapOf = (store, path) => { const d = store.get(path); return { exists: d !== undefined, id: path.split('/').pop(), data: () => d, get: (k) => d?.[k] }; };
const setPath = (o, dotted, v) => { const k = dotted.split('.'); for (const x of k.slice(0, -1)) o = o[x] = { ...(o[x] || {}) }; o[k.at(-1)] = v; };
class FakeDb {
  constructor() { this.store = new Map(); this.n = 0; }
  collection(c) { return { doc: (id) => ({ path: `${c}/${id || `auto${++this.n}`}`, get id() { return this.path.split('/').pop(); } }) }; }
  async runTransaction(fn) {
    const ops = [];
    const out = await fn({
      get: async (ref) => snapOf(this.store, ref.path),
      set: (ref, d, o) => ops.push(() => this.store.set(ref.path, { ...(o?.merge ? this.store.get(ref.path) : {}), ...d })),
      update: (ref, d) => ops.push(() => { const cur = structuredClone(this.store.get(ref.path) || {}); for (const [k, v] of Object.entries(d)) setPath(cur, k, v); this.store.set(ref.path, cur); }),
    });
    ops.forEach((op) => op());
    return out;
  }
  under(prefix) { return [...this.store.entries()].filter(([p]) => p.startsWith(prefix)); }
}

// ── 1. Signature: HMAC-SHA256(secret, timestamp + rawBody), base64. Tampering and missing secret fail.
const SECRET = 'test_secret_not_real';
const sign = (raw, ts, secret = SECRET) => crypto.createHmac('sha256', secret).update(ts + raw).digest('base64');
const raw0 = '{"type":"X"}';
assert.equal(verifyWebhookSignature(raw0, sign(raw0, '1700000000000'), '1700000000000', SECRET), true);
assert.equal(verifyWebhookSignature(raw0 + ' ', sign(raw0, '1700000000000'), '1700000000000', SECRET), false, 'body tamper');
assert.equal(verifyWebhookSignature(raw0, sign(raw0, '1700000000000'), '1700000000001', SECRET), false, 'timestamp tamper');
assert.equal(verifyWebhookSignature(raw0, sign(raw0, '1', 'other'), '1', SECRET), false, 'wrong secret');
assert.equal(verifyWebhookSignature(raw0, sign(raw0, '1', ''), '1', ''), false, 'empty secret never verifies');
assert.equal(verifyWebhookSignature(raw0, '', '1', SECRET), false);

// ── 2. Fail closed: no keys = a clear error, never a stub. Bad env = error.
assert.throws(() => cashfreeConfig({}), /keys are missing/);
assert.throws(() => cashfreeConfig({ CASHFREE_APP_ID: 'a' }), /keys are missing/);
assert.equal(cashfreeConfig({ CASHFREE_APP_ID: 'a', CASHFREE_SECRET_KEY: 's' }).mode, 'sandbox');
assert.equal(cashfreeConfig({ CASHFREE_APP_ID: 'a', CASHFREE_SECRET_KEY: 's', CASHFREE_ENV: 'production' }).baseUrl, 'https://api.cashfree.com/pg');
assert.throws(() => cashfreeConfig({ CASHFREE_APP_ID: 'a', CASHFREE_SECRET_KEY: 's', CASHFREE_ENV: 'prd' }), /sandbox/);
{ // webhook without a configured secret refuses (500), not "ok"
  const r = await handleCashfreeWebhook({ db: new FakeDb(), rawBody: raw0, headers: { 'x-webhook-signature': 'x', 'x-webhook-timestamp': '1' }, secret: '' });
  assert.equal(r.status, 500);
}

// ── 3. Payload parsing keeps big ids exact.
assert.equal(parseCashfreeJson('{"cf_payment_id":5114911234567890123,"x":1}').cf_payment_id, '5114911234567890123');
const np = normalizePayment({ cf_payment_id: 123, payment_status: 'SUCCESS', payment_amount: 2360, payment_group: 'upi', payment_time: '2026-12-13T10:00:00+05:30', bank_reference: '9988' }, { service_charge: 4.72, service_tax: 0.85 });
assert.deepEqual([np.cfPaymentId, np.status, np.amountInr, np.paymentMethod, np.feeInr, np.taxInr], ['123', 'SUCCESS', 2360, 'UPI', 4.72, 0.85]);

// ── Fixtures: an org with an approval invoice (credit-first, UNPAID) and a pending order for it.
const db = new FakeDb();
db.store.set('organisations/o1', { name: 'Acme', balance: 1000, billing: { legalName: 'Acme Traders', stateCode: '33' } });
db.store.set('invoices/inv1', { number: 'SW/2026-27/0001', orgId: 'o1', payableInr: 1298, totalInr: 1298.0, creditInr: 1000, paidInr: 0, dueInr: 1298, paymentStatus: 'unpaid', paidAtMs: null, payments: [], source: 'onboarding' });
db.store.set('cashfreeOrders/bsn_inv1_1', { orderId: 'bsn_inv1_1', kind: 'invoice', orgId: 'o1', invoiceId: 'inv1', invoiceNumber: 'SW/2026-27/0001', amountInr: 1298, status: 'created', mode: 'sandbox', createdAtMs: 1 });
const hook = (orderId, { type = 'PAYMENT_SUCCESS_WEBHOOK', amount = 1298, status = 'SUCCESS', pid = '9000000000000000001' } = {}) => {
  const raw = `{"type":"${type}","data":{"order":{"order_id":"${orderId}","order_amount":${amount},"cf_order_id":777},"payment":{"cf_payment_id":${pid},"payment_status":"${status}","payment_amount":${amount},"payment_group":"upi","payment_time":"2026-12-13T10:00:00+05:30","bank_reference":"UTR1"},"charges_details":{"service_charge":2.5,"service_tax":0.45}}}`;
  const ts = String(Date.now());
  return { rawBody: raw, headers: { 'x-webhook-signature': sign(raw, ts), 'x-webhook-timestamp': ts }, secret: SECRET };
};

// ── 4. Bad signature / missing headers rejected, nothing written.
const bad = hook('bsn_inv1_1'); bad.headers['x-webhook-signature'] = 'AAAA';
assert.equal((await handleCashfreeWebhook({ db, ...bad })).status, 401);
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1'), headers: {} })).status, 400);
assert.equal(db.store.get('invoices/inv1').paymentStatus, 'unpaid');
assert.equal(db.under('payments/').length, 0);

// ── 5. A signed, non-success event and an unknown order change nothing (200 so Cashfree stops retrying).
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1', { type: 'PAYMENT_FAILED_WEBHOOK', status: 'FAILED' }) })).status, 200);
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_nope_1') })).body, 'unknown_order');
assert.equal(db.store.get('invoices/inv1').paymentStatus, 'unpaid');

// ── 6. Success marks the invoice paid, records the auditor fields, and does NOT touch the wallet.
const r1 = await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1') });
assert.deepEqual([r1.status, r1.body], [200, 'paid']);
const inv = db.store.get('invoices/inv1');
assert.deepEqual([inv.paymentStatus, inv.paidInr, inv.dueInr], ['paid', 1298, 0]);
assert.equal(inv.gateway.cfPaymentId, '9000000000000000001');
assert.equal(inv.gateway.paymentMethod, 'UPI');
assert.equal(inv.gateway.orderId, 'bsn_inv1_1');
assert.equal(inv.gateway.grossInr, 1298);
assert.equal(inv.gateway.feeInr, 2.5);
assert.equal(inv.gateway.taxInr, 0.45);
assert.ok(inv.gateway.paidAtMs > 0 && inv.paidAtMs === inv.gateway.paidAtMs);
assert.equal(db.store.get('organisations/o1').balance, 1000, 'approval invoice: wallet already credited, never credited again');
const pay = db.store.get('payments/cf_bsn_inv1_1');
assert.equal(pay.invoiceNumber, 'SW/2026-27/0001');
assert.equal(pay.method, 'cashfree');
assert.equal(db.store.get('cashfreeOrders/bsn_inv1_1').status, 'paid');
assert.equal(invoiceSummary(inv).paymentId, '9000000000000000001');

// ── 7. Duplicate and out-of-order deliveries (a late FAILED after SUCCESS) are no-ops.
const snapshot = JSON.stringify([...db.store.entries()]);
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1') })).body, 'already_paid');
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1', { pid: 5 }) })).body, 'already_paid', 'different payment id, same order');
await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1', { type: 'PAYMENT_FAILED_WEBHOOK', status: 'FAILED' }) });
assert.equal(JSON.stringify([...db.store.entries()]), snapshot, 'state unchanged by duplicates');
assert.equal(db.under('payments/').length, 1);
assert.equal(inv.payments.length, 1);

// ── 8. Concurrent duplicate deliveries: still exactly one payment (the FakeDb serialises like a tx retry).
db.store.set('invoices/inv2', { number: 'SW/2026-27/0002', orgId: 'o1', payableInr: 500, creditInr: 400, paidInr: 0, payments: [] });
db.store.set('cashfreeOrders/bsn_inv2_1', { orderId: 'bsn_inv2_1', kind: 'invoice', orgId: 'o1', invoiceId: 'inv2', amountInr: 500, status: 'created' });
const outs = [];
for (let i = 0; i < 3; i++) outs.push((await handleCashfreeWebhook({ db, ...hook('bsn_inv2_1', { amount: 500 }) })).body);
assert.deepEqual(outs, ['paid', 'already_paid', 'already_paid']);
assert.equal(db.store.get('invoices/inv2').payments.length, 1);

// ── 9. Amount mismatch: nothing marked paid, order flagged for review.
db.store.set('invoices/inv3', { number: 'SW/2026-27/0003', orgId: 'o1', payableInr: 700, creditInr: 600, paidInr: 0, payments: [] });
db.store.set('cashfreeOrders/bsn_inv3_1', { orderId: 'bsn_inv3_1', kind: 'invoice', orgId: 'o1', invoiceId: 'inv3', amountInr: 700, status: 'created' });
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_inv3_1', { amount: 650 }) })).body, 'review');
assert.equal(db.store.get('cashfreeOrders/bsn_inv3_1').status, 'review');
assert.equal(db.store.get('invoices/inv3').paidInr, 0);

// ── 10. Invoice settled another way meanwhile: only the due part is applied, the rest is held as advance.
db.store.set('invoices/inv4', { number: 'SW/2026-27/0004', orgId: 'o1', payableInr: 1000, creditInr: 800, paidInr: 600, payments: [] });
db.store.set('cashfreeOrders/bsn_inv4_1', { orderId: 'bsn_inv4_1', kind: 'invoice', orgId: 'o1', invoiceId: 'inv4', amountInr: 1000, status: 'created' });
await handleCashfreeWebhook({ db, ...hook('bsn_inv4_1', { amount: 1000 }) });
assert.equal(db.store.get('invoices/inv4').paidInr, 1000);
assert.equal(db.store.get('organisations/o1').advanceInr, 600);

// ── 11. Auto top-up invoice paid via gateway releases the credit-line counters.
db.store.set('organisations/o2', { name: 'Beta', balance: 50, autoTopUpState: { unpaid: 1, unpaidCreditInr: 1000 } });
db.store.set('invoices/inv5', { number: 'SW/2026-27/0005', orgId: 'o2', payableInr: 1298, creditInr: 1000, paidInr: 0, payments: [], source: 'auto_topup' });
db.store.set('cashfreeOrders/bsn_inv5_1', { orderId: 'bsn_inv5_1', kind: 'invoice', orgId: 'o2', invoiceId: 'inv5', amountInr: 1298, status: 'created' });
await handleCashfreeWebhook({ db, ...hook('bsn_inv5_1') });
assert.deepEqual([db.store.get('organisations/o2').autoTopUpState.unpaid, db.store.get('organisations/o2').autoTopUpState.unpaidCreditInr], [0, 0]);

// ── 12. Self top-up: credits + issues the invoice ONLY on verified payment, exactly once.
db.store.set('organisations/o3', { name: 'Gamma', balance: 0, advanceInr: 250, billing: { stateCode: '33', legalName: 'Gamma Co' } });
const { topUpPayableInr } = await import('../utils/cashfreeSettle.js');
const payable = topUpPayableInr(db.store.get('organisations/o3'), 'o3', 1000);
assert.equal(payable, 1298, '1000 credit + 10% fee + 18% GST');
db.store.set('cashfreeOrders/bsn_t_abc', { orderId: 'bsn_t_abc', kind: 'topup', orgId: 'o3', creditInr: 1000, amountInr: payable, status: 'created' });
assert.equal(db.store.get('organisations/o3').balance, 0, 'nothing credited before payment');
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_t_abc', { amount: payable }) })).body, 'paid');
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_t_abc', { amount: payable }) })).body, 'already_paid');
assert.equal(db.store.get('organisations/o3').balance, 1000, 'credited once');
assert.equal(db.store.get('organisations/o3').advanceInr, 250, 'stored advance untouched');
const topInvs = db.under('invoices/').filter(([, v]) => v.orgId === 'o3');
assert.equal(topInvs.length, 1);
assert.deepEqual([topInvs[0][1].paymentStatus, topInvs[0][1].paidInr, topInvs[0][1].source], ['paid', 1298, 'self_topup']);
assert.match(topInvs[0][1].number, /^SW\//);
assert.equal(db.under('transactions/').filter(([, v]) => v.orgId === 'o3').length, 1);
// price drift (billing profile changed between order and payment) → review, no credit
db.store.set('cashfreeOrders/bsn_t_def', { orderId: 'bsn_t_def', kind: 'topup', orgId: 'o3', creditInr: 1000, amountInr: 1111, status: 'created' });
assert.equal((await handleCashfreeWebhook({ db, ...hook('bsn_t_def', { amount: 1111 }) })).body, 'review');
assert.equal(db.store.get('organisations/o3').balance, 1000);

// ── 13. A gateway payment cannot be deleted through the operator's undo.
await assert.rejects(() => deletePayment(db, 'cf_bsn_inv1_1'), /Cashfree/);

// ── 14. Settle errors surface as 500 so Cashfree retries.
const boom = await handleCashfreeWebhook({ db, ...hook('bsn_inv1_1'), settle: async () => { throw new Error('firestore down'); } });
assert.equal(boom.status, 500);

console.log('validate-cashfree: all checks passed');
