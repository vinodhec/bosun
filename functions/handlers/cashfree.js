import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { CASHFREE_SECRETS } from '../utils/secrets.js';
import { isMember, resolveOrgId } from '../utils/orgs.js';
import { invoiceDueInr } from '../utils/payments.js';
import { PUBLIC_BASE_URL } from '../utils/invoice.js';
import {
  cashfreeConfig, createOrder, getOrder, getOrderPayments, normalizePayment, parseCashfreeJson, verifyWebhookSignature,
} from '../utils/cashfree.js';
import { settleCashfreePayment, ordersCol, topUpPayableInr } from '../utils/cashfreeSettle.js';

// Cashfree payments for Bosun invoices.
//   createInvoicePaymentOrder  client: "Pay now" on an existing (unpaid) invoice. Amount = the
//                              invoice's server-side balance due, never a client number.
//   createWalletTopUpOrder     client: self top-up (amount -> pay -> credit + invoice on payment).
//   checkCashfreePayment       client: fetch the order from Cashfree and settle it, for a late webhook.
//   cashfreeWebhook            Cashfree -> us. Signature-verified, then settleCashfreePayment().
const REGION = 'asia-south1';
const opts = { region: REGION, secrets: CASHFREE_SECRETS };
export const TOPUP_MIN_INR = 100;
export const TOPUP_MAX_INR = 100000;

const authedUid = (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please sign in.');
  return uid;
};

function cleanPhone(v) {
  let p = String(v ?? '').replace(/[\s\-()]/g, '');
  if (p.startsWith('+91')) p = p.slice(3); else if (p.startsWith('91') && p.length === 12) p = p.slice(2);
  p = p.replace(/^0+/, '');
  return /^[6-9]\d{9}$/.test(p) ? p : null;
}

/** Customer block for Cashfree. Phone is mandatory there: the client's own input, else what they gave at onboarding. */
async function customerFor(db, { uid, request, orgId, org }) {
  let phone = cleanPhone(request.data?.phone);
  if (!phone) {
    const ob = await db.collection('onboardingRequests').doc(uid).get();
    phone = cleanPhone(ob.exists ? ob.data().phone : null) || cleanPhone(org?.billing?.phone) || cleanPhone(org?.phone);
  }
  if (!phone) throw new HttpsError('failed-precondition', 'Please enter your 10-digit mobile number to pay.', { code: 'PHONE_REQUIRED' });
  return {
    id: String(uid).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50), phone,
    name: org?.billing?.legalName || org?.name || undefined, email: request.auth?.token?.email || undefined,
  };
}

const sdkMode = (cfg) => cfg.mode; // 'sandbox' | 'production' — same words the Cashfree JS SDK takes

/**
 * Get a payable session for `orderRef`'s order: reuse it if Cashfree still has it ACTIVE for the same
 * amount; if it was already PAID (webhook late) settle it; otherwise report it dead so a new
 * attempt is created. Returns { session } | { paid: settleResult } | { dead: true }.
 */
async function reuseOrSettle(db, cfg, order) {
  const cf = await getOrder(order.orderId, cfg);
  if (cf.order_status === 'PAID') return { paid: await settleFromCashfree(db, cfg, order.orderId, cf, 'status_check') };
  if (cf.order_status === 'ACTIVE' && Math.round(Number(cf.order_amount)) === Math.round(Number(order.amountInr)) && cf.payment_session_id) {
    return { session: cf.payment_session_id };
  }
  return { dead: true };
}

/** Fetch the order's payments from Cashfree and settle its SUCCESS one (same transaction as the webhook). */
async function settleFromCashfree(db, cfg, orderId, cfOrder, source) {
  const payments = (await getOrderPayments(orderId, cfg)).map((p) => normalizePayment(p)).filter(Boolean);
  const ok = payments.find((p) => p.status === 'SUCCESS');
  if (!ok) return { outcome: 'not_success', orderId };
  return settleCashfreePayment(db, {
    orderId, payment: ok, orderAmountInr: cfOrder?.order_amount, mode: cfg.mode,
    cfOrderId: cfOrder?.cf_order_id == null ? null : String(cfOrder.cf_order_id), source,
  });
}

/** Create the Cashfree order for a stored order doc (written first, so a webhook can never beat it). */
async function openOrder(db, cfg, { orderId, orderDoc, customer, returnPath, note, tags }) {
  const ref = ordersCol(db).doc(orderId);
  try { await ref.create({ ...orderDoc, orderId, status: 'created', mode: cfg.mode, createdAtMs: Date.now() }); }
  catch (e) {
    if (e?.code !== 6 && !/already exists/i.test(String(e?.message))) throw e;
    // A concurrent identical request created it: reuse that order.
    const cf = await getOrder(orderId, cfg);
    return { orderId, paymentSessionId: cf.payment_session_id };
  }
  try {
    const cf = await createOrder({
      orderId, amountInr: orderDoc.amountInr, customer,
      returnUrl: `${PUBLIC_BASE_URL}${returnPath}${returnPath.includes('?') ? '&' : '?'}cf_order={order_id}`, note, tags,
    }, cfg);
    await ref.update({ cfOrderId: cf.cf_order_id == null ? null : String(cf.cf_order_id) });
    return { orderId, paymentSessionId: cf.payment_session_id };
  } catch (e) {
    await ref.update({ status: 'failed_create', failedAtMs: Date.now(), failReason: String(e?.message || e).slice(0, 300) });
    throw e;
  }
}

export const createInvoicePaymentOrder = onCall(opts, async (request) => {
  const uid = authedUid(request);
  const invoiceId = String(request.data?.invoiceId ?? '').trim();
  if (!invoiceId) throw new HttpsError('invalid-argument', 'invoiceId required.');
  const cfg = cashfreeConfig();
  const db = getFirestore();
  const invSnap = await db.collection('invoices').doc(invoiceId).get();
  if (!invSnap.exists) throw new HttpsError('not-found', 'Invoice not found.');
  const inv = invSnap.data();
  const userSnap = await db.collection('users').doc(uid).get();
  if (!isMember(userSnap.exists ? userSnap.data() : null, inv.orgId)) throw new HttpsError('permission-denied', 'Not your invoice.');
  if ((inv.status || 'issued') === 'cancelled' || inv.status === 'void') throw new HttpsError('failed-precondition', 'This invoice was cancelled.');
  const due = invoiceDueInr(inv); // the amount comes from the stored invoice only
  if (due <= 0) return { alreadyPaid: true, invoiceId };
  const orgSnap = await db.collection('organisations').doc(inv.orgId).get();
  const customer = await customerFor(db, { uid, request, orgId: inv.orgId, org: orgSnap.data() });

  // Idempotent: order ids are bsn_<invoiceId>_<attempt>. Walk the invoice's open orders first.
  const prior = (await ordersCol(db).where('invoiceId', '==', invoiceId).get()).docs.map((d) => d.data());
  if (prior.some((o) => o.status === 'paid')) return { alreadyPaid: true, invoiceId };
  const live = prior.filter((o) => o.status === 'created').sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
  if (live) {
    const r = await reuseOrSettle(db, cfg, live);
    if (r.paid) return { alreadyPaid: r.paid.outcome === 'paid' || r.paid.outcome === 'already_paid', invoiceId, orderId: live.orderId };
    if (r.session) return { orderId: live.orderId, paymentSessionId: r.session, mode: sdkMode(cfg), amountInr: live.amountInr };
    await ordersCol(db).doc(live.orderId).update({ status: 'closed', closedAtMs: Date.now() });
  }
  const orderId = `bsn_${invoiceId}_${prior.length + 1}`;
  const out = await openOrder(db, cfg, {
    orderId,
    orderDoc: { kind: 'invoice', orgId: inv.orgId, invoiceId, invoiceNumber: inv.number, amountInr: due, requestedBy: uid },
    customer, returnPath: '/dashboard', note: `Bosun invoice ${inv.number}`, tags: { invoice_no: String(inv.number).slice(0, 60), kind: 'invoice' },
  });
  return { ...out, mode: sdkMode(cfg), amountInr: due };
});

export const createWalletTopUpOrder = onCall(opts, async (request) => {
  const uid = authedUid(request);
  const credit = Math.round(Number(request.data?.amount));
  if (!Number.isFinite(credit) || credit < TOPUP_MIN_INR || credit > TOPUP_MAX_INR) {
    throw new HttpsError('invalid-argument', `Choose an amount between ₹${TOPUP_MIN_INR} and ₹${TOPUP_MAX_INR}.`);
  }
  const cfg = cashfreeConfig();
  const db = getFirestore();
  const userSnap = await db.collection('users').doc(uid).get();
  const orgId = resolveOrgId(userSnap.exists ? userSnap.data() : null, request.data?.orgId);
  if (!orgId) throw new HttpsError('failed-precondition', 'You are not part of a workspace yet.');
  const orgSnap = await db.collection('organisations').doc(orgId).get();
  if (!orgSnap.exists) throw new HttpsError('not-found', 'Workspace not found.');
  const payable = topUpPayableInr(orgSnap.data(), orgId, credit); // credit + 10% fee + 18% GST, from the server
  const customer = await customerFor(db, { uid, request, orgId, org: orgSnap.data() });
  // Fresh order per click: nothing is credited or invoiced until the payment is verified.
  const orderId = `bsn_t_${db.collection('_').doc().id}`;
  const out = await openOrder(db, cfg, {
    orderId,
    orderDoc: { kind: 'topup', orgId, creditInr: credit, amountInr: payable, requestedBy: uid },
    customer, returnPath: '/topup', note: `Bosun credits ${credit}`, tags: { kind: 'topup' },
  });
  return { ...out, mode: sdkMode(cfg), amountInr: payable, creditInr: credit };
});

export const checkCashfreePayment = onCall(opts, async (request) => {
  const uid = authedUid(request);
  const db = getFirestore();
  const userSnap = await db.collection('users').doc(uid).get();
  const u = userSnap.exists ? userSnap.data() : null;
  const orderIdIn = String(request.data?.orderId ?? '').trim();
  const invoiceId = String(request.data?.invoiceId ?? '').trim();
  let orderDocs;
  if (orderIdIn) {
    const s = await ordersCol(db).doc(orderIdIn).get();
    orderDocs = s.exists ? [s.data()] : [];
  } else if (invoiceId) {
    orderDocs = (await ordersCol(db).where('invoiceId', '==', invoiceId).get()).docs.map((d) => d.data());
  } else throw new HttpsError('invalid-argument', 'orderId or invoiceId required.');
  orderDocs = orderDocs.filter((o) => isMember(u, o.orgId));
  if (!orderDocs.length) throw new HttpsError('not-found', 'No payment found.');
  const paidDoc = orderDocs.find((o) => o.status === 'paid');
  if (paidDoc) return { status: 'paid', orderId: paidDoc.orderId, invoiceId: paidDoc.invoiceId || null, invoiceNumber: paidDoc.invoiceNumber || null };
  const open = orderDocs.filter((o) => o.status === 'created').sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
  if (!open) return { status: orderDocs[0].status === 'review' ? 'review' : 'none', orderId: orderDocs[0].orderId };
  const cfg = cashfreeConfig();
  const cf = await getOrder(open.orderId, cfg);
  if (cf.order_status === 'PAID') {
    const r = await settleFromCashfree(db, cfg, open.orderId, cf, 'status_check');
    if (r.outcome === 'paid' || r.outcome === 'already_paid') {
      const s = await ordersCol(db).doc(open.orderId).get();
      return { status: 'paid', orderId: open.orderId, invoiceId: s.data().invoiceId || null, invoiceNumber: s.data().invoiceNumber || null };
    }
    return { status: r.outcome === 'review' ? 'review' : 'pending', orderId: open.orderId };
  }
  return { status: cf.order_status === 'ACTIVE' ? 'pending' : String(cf.order_status || 'unknown').toLowerCase(), orderId: open.orderId };
});

/**
 * Webhook handler body, separated so scripts/validate-cashfree.mjs drives it with fakes.
 * Returns { status, body }. 4xx = reject (bad/missing signature); 500 = transient, Cashfree retries.
 */
export async function handleCashfreeWebhook({ db, rawBody, headers, secret, settle = settleCashfreePayment }) {
  if (!secret) return { status: 500, body: 'Cashfree is not configured' }; // fail closed
  const signature = headers['x-webhook-signature'];
  const timestamp = headers['x-webhook-timestamp'];
  if (rawBody == null || !signature || !timestamp) return { status: 400, body: 'Missing signature, timestamp or body' };
  if (!verifyWebhookSignature(rawBody, signature, timestamp, secret)) return { status: 401, body: 'Invalid signature' };
  let payload;
  try { payload = parseCashfreeJson(rawBody); } catch { return { status: 400, body: 'Bad JSON' }; }
  const orderId = payload?.data?.order?.order_id;
  if (!orderId || payload.type !== 'PAYMENT_SUCCESS_WEBHOOK') return { status: 200, body: 'ignored' }; // includes Cashfree's dashboard "test" ping
  const payment = normalizePayment(payload.data.payment, payload.data.charges_details);
  try {
    const r = await settle(db, {
      orderId, payment, orderAmountInr: payload.data.order.order_amount, source: 'webhook',
      cfOrderId: payload.data.order.cf_order_id == null ? null : String(payload.data.order.cf_order_id),
    });
    return { status: 200, body: r.outcome };
  } catch (e) {
    console.error('[cashfree-webhook] settle failed', e);
    return { status: 500, body: 'retry' };
  }
}

export const cashfreeWebhook = onRequest({ region: REGION, secrets: CASHFREE_SECRETS, cors: false, timeoutSeconds: 60 }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).send('POST only'); return; }
  const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : null; // the exact bytes Cashfree signed
  const r = await handleCashfreeWebhook({
    db: getFirestore(), rawBody, headers: req.headers, secret: String(process.env.CASHFREE_SECRET_KEY || '').trim(),
  });
  res.status(r.status).send(r.body);
});
