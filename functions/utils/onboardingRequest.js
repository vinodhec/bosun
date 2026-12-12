import { HttpsError } from 'firebase-functions/v2/https';
import { validateOnboardingInput } from '../shared/onboarding.js';

// Operator-side handling of self-onboarding requests (onboardingRequests/{uid}).
// The client can only CREATE a 'pending' doc (firestore.rules). Everything after that is Admin SDK,
// through these helpers. Nothing here touches wallets, invoices, billing or the `users` claims:
// org creation and membership stay in adminCreateOrg / adminSetUserOrg, which the Admin page calls
// first; this only closes the request out and records which org it became.

const col = (db) => db.collection('onboardingRequests');

// Operator-facing row. Re-validates, so a doc edited by hand in the console cannot inject junk.
export function requestSummary(id, d = {}) {
  const { value } = validateOnboardingInput(d);
  return {
    id,
    status: d.status || 'pending',
    email: String(d.email || ''),
    ...value,
    createdAtMs: d.createdAt?.toMillis ? d.createdAt.toMillis() : (d.createdAtMs || null),
    orgId: d.orgId || null,
    resolvedBy: d.resolvedBy || null,
    note: d.note || '',
  };
}

export async function listRequests(db, { status = 'pending', max = 100 } = {}) {
  const snap = await col(db).where('status', '==', status).limit(Math.min(Number(max) || 100, 200)).get();
  return snap.docs.map((s) => requestSummary(s.id, s.data())).sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
}

// Close a pending request. `approve` needs the orgId the operator just created/assigned (must
// exist); `reject` takes an optional note. Idempotent-safe: only a 'pending' request can be resolved.
export async function resolveRequest(db, { uid, decision, orgId, note, by, nowFn }) {
  if (!uid) throw new HttpsError('invalid-argument', 'uid required.');
  if (decision !== 'approve' && decision !== 'reject') throw new HttpsError('invalid-argument', 'decision must be approve or reject.');
  const ref = col(db).doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Request not found.');
    if ((snap.data().status || 'pending') !== 'pending') throw new HttpsError('failed-precondition', 'Already resolved.');
    const patch = { resolvedBy: by, resolvedAt: nowFn(), note: String(note || '').slice(0, 300) };
    if (decision === 'approve') {
      if (!orgId) throw new HttpsError('invalid-argument', 'orgId required to approve.');
      const org = await tx.get(db.collection('organisations').doc(String(orgId)));
      if (!org.exists) throw new HttpsError('not-found', 'Organisation not found.');
      Object.assign(patch, { status: 'approved', orgId: String(orgId) });
    } else {
      patch.status = 'rejected';
    }
    tx.update(ref, patch);
    return { uid, status: patch.status, orgId: patch.orgId || null };
  });
}
