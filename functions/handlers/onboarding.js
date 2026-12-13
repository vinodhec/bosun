import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { requireAdmin } from '../utils/admin.js';
import { listRequests, resolveRequest, submitRequest, purgeStaleRequests } from '../utils/onboardingRequest.js';

const REGION = 'asia-south1';

// Client-facing: the ONLY way a request is created (clients cannot write onboardingRequests).
// Any signed-in user; no org needed. Validates server-side against shared/onboarding.js and allows one
// request per uid (the doc id). Writes nothing but the request: no org, wallet, invoice or claims.
// TODO(founder decision 7, Telegram ping to the operator on a new request): the repo's Telegram helper
// (handlers/buyerChecks.js sendTelegram) is per-org config with the bot token in orgSecrets; there is
// no operator-level chat id or bot token to reuse, so nothing is sent yet. Wire it here, best-effort
// after the create, once an operator Telegram config exists. Never log or commit the token.
export const submitOnboardingRequest = onCall({ region: REGION }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Please sign in.');
  const { status } = await submitRequest(getFirestore(), {
    uid, email: request.auth.token?.email, input: request.data, nowFn: () => FieldValue.serverTimestamp(),
  });
  return { ok: true, status };
});

// Operator-only. Approve = the Admin page runs adminCreateOrg + adminSetUserOrg, then calls resolve
// with the opening credit (credited through the shared wallet-credit helper, see resolveRequest).
export const adminListOnboardingRequests = onCall({ region: REGION }, async (request) => {
  requireAdmin(request);
  const status = ['pending', 'approved', 'rejected'].includes(request.data?.status) ? request.data.status : 'pending';
  return { requests: await listRequests(getFirestore(), { status }) };
});

export const adminResolveOnboardingRequest = onCall({ region: REGION }, async (request) => {
  const by = requireAdmin(request);
  const d = request.data || {};
  return resolveRequest(getFirestore(), {
    uid: String(d.uid ?? ''), decision: d.decision, orgId: d.orgId, creditInr: d.creditInr, note: d.note, by,
    nowFn: () => FieldValue.serverTimestamp(),
  });
});

// Retention (personal data): rejected requests go after 30 days, stale pending ones after 60.
export const purgeOnboardingRequests = onSchedule(
  { region: REGION, schedule: 'every day 03:30', timeZone: 'Asia/Kolkata' },
  async () => { await purgeStaleRequests(getFirestore()); },
);
