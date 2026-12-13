import { HttpsError } from 'firebase-functions/v2/https';
import { validateOnboardingInput, CONSENT_VERSION } from '../shared/onboarding.js';
import { writeWalletCredit, invoiceCounterRef } from './walletCredit.js';

// Handling of self-onboarding requests (onboardingRequests/{uid}).
// Clients cannot write the collection (firestore.rules); EVERYTHING goes through the Admin SDK via
// the helpers below: submitRequest (the client's callable), listRequests / resolveRequest (operator)
// and purgeStaleRequests (scheduled retention).

const col = (db) => db.collection('onboardingRequests');

export const REJECTED_RETENTION_DAYS = 30;
export const PENDING_RETENTION_DAYS = 60;
export const MAX_OPENING_CREDIT_INR = 100000;
const DAY_MS = 24 * 60 * 60 * 1000;

const tsMs = (t, fallback = null) => (t?.toMillis ? t.toMillis() : (typeof t === 'number' ? t : fallback));

/**
 * Create the caller's ONE request. The doc id is the uid, so the create fails with `already-exists`
 * if they already have a request (pending, approved or rejected): that is the per-uid rate limit.
 * Validation is the shared validator, re-run here; nothing from the input but the validated fields
 * (plus server-set identity/status/timestamp) is ever stored.
 */
export async function submitRequest(db, { uid, email, input, nowFn }) {
  if (!uid) throw new HttpsError('unauthenticated', 'Please sign in.');
  if (!email) throw new HttpsError('failed-precondition', 'Your account has no email address.');
  const { ok, errors, value } = validateOnboardingInput(input);
  if (!ok) throw new HttpsError('invalid-argument', Object.values(errors)[0], { errors });
  const doc = {
    userId: uid, email: String(email), ...value, consentVersion: CONSENT_VERSION, status: 'pending', createdAt: nowFn(),
  };
  if (!doc.notes) delete doc.notes;
  if (!doc.gstin) delete doc.gstin;
  const ref = col(db).doc(uid);
  try {
    await ref.create(doc);
  } catch (e) {
    if (e?.code === 6 || e?.code === 'already-exists') throw new HttpsError('already-exists', 'You have already sent a request.');
    throw e;
  }
  return { uid, status: 'pending', doc };
}

// Operator-facing row. Re-validates, so a doc edited by hand in the console cannot inject junk.
export function requestSummary(id, d = {}) {
  const { value } = validateOnboardingInput(d);
  return {
    id,
    status: d.status || 'pending',
    email: String(d.email || ''),
    ...value,
    createdAtMs: tsMs(d.createdAt, d.createdAtMs || null),
    orgId: d.orgId || null,
    resolvedBy: d.resolvedBy || null,
    note: d.note || '',
    creditGranted: Number(d.creditGranted || 0),
    invoiceStatus: d.invoiceStatus || null,
  };
}

export async function listRequests(db, { status = 'pending', max = 100 } = {}) {
  const snap = await col(db).where('status', '==', status).limit(Math.min(Number(max) || 100, 200)).get();
  return snap.docs.map((s) => requestSummary(s.id, s.data())).sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
}

/**
 * Close a pending request. `approve` needs the orgId the operator just created/assigned (must
 * exist) and optionally `creditInr`, the opening credit. If creditInr > 0 the credit goes through
 * the SAME helper as adminAddCredits (utils/walletCredit.js: balance + `credit` transaction + an
 * UNPAID invoice) inside this transaction, so request-closed and wallet-credited commit together
 * or not at all. The request records `creditGranted` and `invoiceStatus: 'pending'` (the client
 * pays the invoice later; no payment is collected here). The request's GSTIN/billing address seed
 * the org's billing profile (only if the org has none) so the invoice has the right buyer block.
 * `reject` takes an optional note. Only a 'pending' request can be resolved.
 */
export async function resolveRequest(db, { uid, decision, orgId, creditInr, note, by, nowFn }) {
  if (!uid) throw new HttpsError('invalid-argument', 'uid required.');
  if (decision !== 'approve' && decision !== 'reject') throw new HttpsError('invalid-argument', 'decision must be approve or reject.');
  let credit = 0;
  if (decision === 'approve' && creditInr !== undefined && creditInr !== null && creditInr !== '') {
    credit = Math.round(Number(creditInr));
    if (!Number.isFinite(credit) || credit < 0 || credit > MAX_OPENING_CREDIT_INR) {
      throw new HttpsError('invalid-argument', `Opening credit must be between 0 and ${MAX_OPENING_CREDIT_INR}.`);
    }
  }
  const ref = col(db).doc(uid);
  return db.runTransaction(async (tx) => {
    // All reads first.
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Request not found.');
    const req = snap.data();
    if ((req.status || 'pending') !== 'pending') throw new HttpsError('failed-precondition', 'Already resolved.');
    const patch = { resolvedBy: by, resolvedAt: nowFn(), note: String(note || '').slice(0, 300) };
    if (decision === 'reject') {
      patch.status = 'rejected';
      tx.update(ref, patch);
      return { uid, status: 'rejected', orgId: null, creditGranted: 0, invoiceStatus: null };
    }
    if (!orgId) throw new HttpsError('invalid-argument', 'orgId required to approve.');
    const orgRef = db.collection('organisations').doc(String(orgId));
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) throw new HttpsError('not-found', 'Organisation not found.');
    const counterSnap = credit > 0 ? await tx.get(invoiceCounterRef(db)) : null;

    // Writes.
    let org = orgSnap.data();
    if (!org.billing && (req.gstin || req.billingAddress)) {
      const billing = {
        legalName: req.businessName || null, gstin: req.gstin || null, state: null,
        stateCode: req.gstin ? String(req.gstin).slice(0, 2) : null, address: req.billingAddress || null,
      };
      tx.update(orgRef, { billing });
      org = { ...org, billing };
    }
    Object.assign(patch, { status: 'approved', orgId: String(orgId), creditGranted: credit, invoiceStatus: credit > 0 ? 'pending' : 'none' });
    let invoiceNumber = null;
    if (credit > 0) {
      const w = writeWalletCredit(tx, { db, orgId: String(orgId), org, counterSnap, amount: credit, by, txnExtra: { source: 'onboarding', onboardingUid: uid } });
      patch.invoiceId = w.invoiceId;
      invoiceNumber = w.invoiceNumber;
      patch.invoiceNumber = w.invoiceNumber;
    }
    tx.update(ref, patch);
    return { uid, status: 'approved', orgId: String(orgId), creditGranted: credit, invoiceStatus: patch.invoiceStatus, invoiceNumber };
  });
}

/**
 * Retention: rejected requests are deleted REJECTED_RETENTION_DAYS after they were resolved, pending
 * ones PENDING_RETENTION_DAYS after they were created. Approved requests are kept (they are the
 * record of the opening credit and invoice). Filters in memory so no composite index is needed.
 */
export async function purgeStaleRequests(db, { nowMs = Date.now(), max = 500 } = {}) {
  const out = { rejected: 0, pending: 0 };
  for (const [status, key, days, field] of [
    ['rejected', 'rejected', REJECTED_RETENTION_DAYS, 'resolvedAt'],
    ['pending', 'pending', PENDING_RETENTION_DAYS, 'createdAt'],
  ]) {
    const snap = await col(db).where('status', '==', status).limit(max).get();
    for (const s of snap.docs) {
      const t = tsMs(s.data()[field]);
      if (t != null && nowMs - t > days * DAY_MS) { await s.ref.delete(); out[key] += 1; }
    }
  }
  return out;
}
