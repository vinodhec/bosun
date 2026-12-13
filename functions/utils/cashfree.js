// Cashfree Payment Gateway client + webhook signature check. The ONLY file that talks HTTP to Cashfree.
//
// FAIL CLOSED: if CASHFREE_APP_ID / CASHFREE_SECRET_KEY are missing, every call throws a clear
// error. There is deliberately NO dev/stub mode — a missing key must never look like a payment.
//
// Secrets (Secret Manager, bound per function in handlers/cashfree.js): CASHFREE_APP_ID,
// CASHFREE_SECRET_KEY, CASHFREE_ENV ('sandbox' default | 'production').
import crypto from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';

export const API_VERSION = '2025-01-01';
const URLS = { sandbox: 'https://sandbox.cashfree.com/pg', production: 'https://api.cashfree.com/pg' };

/** Resolve credentials + environment, or throw. Unknown CASHFREE_ENV values are an error, never "sandbox". */
export function cashfreeConfig(env = process.env) {
  const appId = String(env.CASHFREE_APP_ID ?? '').trim();
  const secret = String(env.CASHFREE_SECRET_KEY ?? '').trim();
  if (!appId || !secret) {
    throw new HttpsError('failed-precondition', 'Online payments are not set up yet (Cashfree keys are missing). Please pay by UPI as usual or contact support.');
  }
  const raw = String(env.CASHFREE_ENV ?? '').trim().toLowerCase();
  const mode = raw === '' || raw === 'sandbox' ? 'sandbox' : raw === 'production' || raw === 'prod' ? 'production' : null;
  if (!mode) throw new HttpsError('failed-precondition', `CASHFREE_ENV must be "sandbox" or "production" (got "${raw}").`);
  return { appId, secret, mode, baseUrl: URLS[mode] };
}

/**
 * Cashfree ids (cf_payment_id, cf_order_id) can exceed 2^53; quote long integers BEFORE parsing so
 * they survive JSON.parse as exact strings.
 */
export function parseCashfreeJson(text) {
  const safe = String(text).replace(/"(cf_payment_id|cf_order_id|cf_settlement_id|payment_gateway_id)"\s*:\s*(\d{12,})/g, '"$1":"$2"');
  return JSON.parse(safe);
}

/** Webhook signature = base64( HMAC-SHA256( secret, timestamp + rawBody ) ). Constant-time compare; no secret = false. */
export function verifyWebhookSignature(rawBody, signature, timestamp, secret) {
  if (!secret || !signature || !timestamp || rawBody == null) return false;
  const expected = crypto.createHmac('sha256', secret).update(String(timestamp) + String(rawBody)).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function call(method, path, body, cfg = cashfreeConfig(), fetchImpl = fetch) {
  const res = await fetchImpl(`${cfg.baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-api-version': API_VERSION,
      'x-client-id': cfg.appId,
      'x-client-secret': cfg.secret,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? parseCashfreeJson(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    console.error(`[cashfree] ${method} ${path} -> ${res.status}`, text.slice(0, 500));
    const err = new HttpsError('failed-precondition', `Cashfree: ${data?.message || `HTTP ${res.status}`}`);
    err.cashfreeCode = data?.code || null;
    err.httpStatus = res.status;
    throw err;
  }
  return data;
}

/** Create an order. `amountInr` is whole rupees decided by the SERVER from the invoice. */
export function createOrder({ orderId, amountInr, customer, returnUrl, note, tags }, cfg, fetchImpl) {
  return call('POST', '/orders', {
    order_id: orderId,
    order_amount: Number(amountInr),
    order_currency: 'INR',
    customer_details: {
      customer_id: customer.id,
      customer_phone: customer.phone,
      ...(customer.name ? { customer_name: customer.name } : {}),
      ...(customer.email ? { customer_email: customer.email } : {}),
    },
    order_meta: { return_url: returnUrl },
    ...(note ? { order_note: String(note).slice(0, 200) } : {}),
    ...(tags ? { order_tags: tags } : {}),
  }, cfg, fetchImpl);
}

export const getOrder = (orderId, cfg, fetchImpl) => call('GET', `/orders/${encodeURIComponent(orderId)}`, null, cfg, fetchImpl);

export async function getOrderPayments(orderId, cfg, fetchImpl) {
  const data = await call('GET', `/orders/${encodeURIComponent(orderId)}/payments`, null, cfg, fetchImpl);
  return Array.isArray(data) ? data : Array.isArray(data?.payments) ? data.payments : [];
}

const METHOD_LABELS = {
  upi: 'UPI', card: 'Card', credit_card: 'Card', debit_card: 'Card', net_banking: 'Net Banking', netbanking: 'Net Banking',
  wallet: 'Wallet', app: 'Wallet', paylater: 'Pay Later', emi: 'EMI', cardless_emi: 'EMI', banktransfer: 'Bank Transfer',
};
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * One shape for a payment, whether it came from a webhook (`data.payment`) or the order-payments
 * API. `chargesDetails` (Cashfree's own fee/tax breakdown) is passed through verbatim when present so
 * an auditor sees exactly what the gateway sent; feeInr/taxInr are filled only if it carries them.
 */
export function normalizePayment(p, chargesDetails = null) {
  if (!p || typeof p !== 'object') return null;
  const group = String(p.payment_group ?? (typeof p.payment_method === 'string' ? p.payment_method : Object.keys(p.payment_method || {})[0] ?? '')).toLowerCase();
  const charges = chargesDetails || p.charges_details || null;
  const paidAt = Date.parse(p.payment_completion_time || p.payment_time || '');
  return {
    cfPaymentId: p.cf_payment_id == null ? null : String(p.cf_payment_id),
    status: String(p.payment_status ?? '').toUpperCase(),
    amountInr: num(p.payment_amount),
    paymentGroup: group || null,
    paymentMethod: group ? (METHOD_LABELS[group] || group.replace(/_/g, ' ')) : null,
    bankReference: p.bank_reference ? String(p.bank_reference) : null,
    paidAtMs: Number.isFinite(paidAt) ? paidAt : null,
    feeInr: num(charges?.service_charge ?? charges?.service_charge_amount),
    taxInr: num(charges?.service_tax ?? charges?.service_tax_amount),
    chargesDetails: charges && typeof charges === 'object' ? charges : null,
  };
}
