import { onCall } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { requireAdmin } from '../utils/admin.js';
import { listRequests, resolveRequest } from '../utils/onboardingRequest.js';

// Operator-only. Clients create their own request straight into Firestore (rules-gated); these two
// callables are the only other way to read or change it. No credits, no invoices, no vault, no
// scraping here — approve = the Admin page runs adminCreateOrg + adminSetUserOrg, then calls this.
const REGION = 'asia-south1';

export const adminListOnboardingRequests = onCall({ region: REGION }, async (request) => {
  requireAdmin(request);
  const status = ['pending', 'approved', 'rejected'].includes(request.data?.status) ? request.data.status : 'pending';
  return { requests: await listRequests(getFirestore(), { status }) };
});

export const adminResolveOnboardingRequest = onCall({ region: REGION }, async (request) => {
  const by = requireAdmin(request);
  const d = request.data || {};
  return resolveRequest(getFirestore(), {
    uid: String(d.uid ?? ''), decision: d.decision, orgId: d.orgId, note: d.note, by,
    nowFn: () => FieldValue.serverTimestamp(),
  });
});
