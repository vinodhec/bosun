// Settling a Cashfree payment — the ONE transaction behind both the webhook and the client's
// "check payment status". Idempotent by construction: the payments doc id is derived from the order
// id (`cf_<orderId>`), so a duplicate or out-of-order delivery finds it and does nothing.
//
//   cashfreeOrders/{orderId}  backend-only. kind 'invoice' (pay an EXISTING invoice — credit-first,
//                             pay-later, so the wallet is NOT touched) or 'topup' (client self
//                             top-up: pay first, and the wallet is credited + the SW/ invoice issued
//                             in this same transaction, only on a verified SUCCESS payment).
//   payments/cf_<orderId>     the receivable record, with a `gateway` block for the auditor.
//   invoices/{id}             paidInr/dueInr/paymentStatus/paidAtMs/payments[] + `gateway`.
//
// Pure of HTTP: callers pass an already-verified, normalised payment (utils/cashfree.js).
import { FieldValue } from 'firebase-admin/firestore';
import { invoiceDueInr, paymentStatusOf } from './payments.js';
import { autoTopUpDelta, applyAutoTopUpDelta } from './receivables.js';
import { writeWalletCredit, invoiceCounterRef } from './walletCredit.js';
import { buildInvoiceRecord } from './invoice.js';

export const ordersCol = (db) => db.collection('cashfreeOrders');
export const gatewayPaymentId = (orderId) => `cf_${orderId}`;

/** What a self top-up of `creditInr` costs: the invoice total (credit + 10% fee + 18% GST), whole rupees. */
export function topUpPayableInr(org, orgId, creditInr) {
  return buildInvoiceRecord({ org, orgId, creditInr, number: 'preview', fy: 'preview', seq: 0, by: 'preview' }).payableInr;
}

const review = (tx, orderRef, order, reason, extra = {}) => {
  tx.update(orderRef, { status: 'review', reviewReason: reason, reviewAtMs: Date.now(), ...extra });
  console.error(`[cashfree] order ${order.orderId} needs manual review: ${reason}`);
  return { outcome: 'review', reason, orderId: order.orderId };
};

/**
 * @param payment normalised payment (normalizePayment) — must be status SUCCESS
 * @param orderAmountInr the order_amount Cashfree reports for this order (webhook payload or GET order)
 * @param source 'webhook' | 'status_check' — recorded for the audit trail
 */
export async function settleCashfreePayment(db, { orderId, payment, orderAmountInr, mode, cfOrderId = null, source, nowMs = Date.now() }) {
  if (!payment || payment.status !== 'SUCCESS') return { outcome: 'not_success', orderId };
  return db.runTransaction(async (tx) => {
    // ── reads first
    const orderRef = ordersCol(db).doc(orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) return { outcome: 'unknown_order', orderId };
    const order = { orderId, ...orderSnap.data() };
    const payRef = db.collection('payments').doc(gatewayPaymentId(orderId));
    const paySnap = await tx.get(payRef);
    if (order.status === 'paid' || paySnap.exists) return { outcome: 'already_paid', orderId, invoiceId: order.invoiceId || null };

    const orgRef = db.collection('organisations').doc(order.orgId);
    const orgSnap = await tx.get(orgRef);
    const invRef = order.kind === 'invoice' ? db.collection('invoices').doc(order.invoiceId) : null;
    const invSnap = invRef ? await tx.get(invRef) : null;
    const counterSnap = order.kind === 'topup' ? await tx.get(invoiceCounterRef(db)) : null;

    // ── checks (nothing is credited or marked paid unless the money matches the order we created)
    const grossInr = Math.round(Number(payment.amountInr ?? orderAmountInr));
    if (!Number.isFinite(grossInr) || grossInr !== Math.round(Number(order.amountInr))) {
      return review(tx, orderRef, order, `paid amount ${grossInr} differs from order amount ${order.amountInr}`);
    }
    if (orderAmountInr != null && Math.round(Number(orderAmountInr)) !== Math.round(Number(order.amountInr))) {
      return review(tx, orderRef, order, `Cashfree order_amount ${orderAmountInr} differs from ours ${order.amountInr}`);
    }
    if (!orgSnap.exists) return review(tx, orderRef, order, 'organisation not found');
    const org = orgSnap.data();
    const receivedAtMs = payment.paidAtMs || nowMs;
    const gateway = {
      provider: 'cashfree', mode: mode || order.mode || null, orderId, cfOrderId: cfOrderId || order.cfOrderId || null,
      cfPaymentId: payment.cfPaymentId, paymentGroup: payment.paymentGroup, paymentMethod: payment.paymentMethod,
      bankReference: payment.bankReference, grossInr, feeInr: payment.feeInr, taxInr: payment.taxInr,
      chargesDetails: payment.chargesDetails, paidAtMs: receivedAtMs, settledVia: source,
    };

    let invoiceId; let invoiceNumber; let allocatedInr; let unallocatedInr = 0;
    if (order.kind === 'invoice') {
      if (!invSnap.exists) return review(tx, orderRef, order, 'invoice not found');
      const inv = invSnap.data();
      invoiceId = order.invoiceId; invoiceNumber = inv.number;
      const due = invoiceDueInr(inv);
      allocatedInr = Math.min(due, grossInr);
      unallocatedInr = grossInr - allocatedInr; // invoice was settled another way meanwhile → held as advance
      const paidInr = Math.round(Number(inv.paidInr ?? 0)) + allocatedInr;
      const next = { ...inv, paidInr };
      const paymentStatus = paymentStatusOf(next);
      tx.update(invRef, {
        paidInr, dueInr: invoiceDueInr(next), paymentStatus,
        paidAtMs: paymentStatus === 'paid' ? receivedAtMs : null,
        payments: [...(Array.isArray(inv.payments) ? inv.payments : []), { paymentId: payRef.id, amountInr: allocatedInr, receivedAtMs, source: 'cashfree', cfPaymentId: payment.cfPaymentId }],
        gateway, cashfreeOrderId: orderId,
      });
      const delta = autoTopUpDelta([{ data: inv, wasPaid: paymentStatusOf(inv) === 'paid', nowPaid: paymentStatus === 'paid' }]);
      const orgUpdate = {
        ...(unallocatedInr > 0 ? { advanceInr: Math.max(0, Math.round(Number(org.advanceInr ?? 0))) + unallocatedInr } : {}),
        ...applyAutoTopUpDelta(tx, orgRef, org, delta),
      };
      if (Object.keys(orgUpdate).length) tx.update(orgRef, orgUpdate);
    } else {
      // Self top-up: credit + issue the invoice NOW (never before payment, so no abandoned invoices
      // and no gaps in the SW/ series). Recompute the total; it must equal what the customer paid.
      const payable = topUpPayableInr(org, order.orgId, order.creditInr);
      if (payable !== grossInr) return review(tx, orderRef, order, `invoice total ${payable} no longer matches paid ${grossInr}`);
      // Zero the advance for this call so a stored advance is neither consumed nor double-counted.
      const w = writeWalletCredit(tx, {
        db, orgId: order.orgId, org: { ...org, advanceInr: 0 }, counterSnap, amount: order.creditInr, by: `cashfree:${orderId}`,
        txnExtra: { source: 'self_topup', cashfreeOrderId: orderId },
        invoiceExtra: { source: 'self_topup', cashfreeOrderId: orderId },
      });
      invoiceId = w.invoiceId; invoiceNumber = w.invoiceNumber; allocatedInr = grossInr;
      tx.update(db.collection('invoices').doc(invoiceId), {
        paidInr: grossInr, dueInr: 0, paymentStatus: 'paid', paidAtMs: receivedAtMs,
        payments: [{ paymentId: payRef.id, amountInr: grossInr, receivedAtMs, source: 'cashfree', cfPaymentId: payment.cfPaymentId }],
        gateway,
      });
    }

    tx.set(payRef, {
      orgId: order.orgId, amountInr: grossInr, receivedAtMs, method: 'cashfree', reference: payment.cfPaymentId || orderId,
      note: `Cashfree ${payment.paymentMethod || ''} · order ${orderId}`.trim(), by: 'cashfree',
      invoiceId, invoiceNumber, orderId, cfPaymentId: payment.cfPaymentId,
      allocations: [{ invoiceId, number: invoiceNumber, amountInr: allocatedInr }], unallocatedInr,
      gateway, createdAt: FieldValue.serverTimestamp(),
    });
    tx.update(orderRef, { status: 'paid', paidAtMs: receivedAtMs, settledAtMs: nowMs, cfPaymentId: payment.cfPaymentId, invoiceId, invoiceNumber, settledVia: source });
    return { outcome: 'paid', orderId, invoiceId, invoiceNumber, grossInr, unallocatedInr };
  });
}
