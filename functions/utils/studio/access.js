/**
 * Who may do what in an org's Studio.
 *
 * Roles (users/{uid}.orgRoles.{orgId} = 'owner' | 'admin'; anyone else in orgIds is a 'member'):
 *   - any member: see the Studio, play/download media, see voices/music/backgrounds, upload a
 *     track or image, see connected-account status and the team list.
 *   - owner/admin ("managers"): everything that changes the org for everyone or touches access:
 *     create/revoke access keys, enter platform app credentials, connect accounts, set defaults,
 *     delete library items, see billing (or any member the operator granted canViewInvoices).
 * Roles are set only by Bosun operators (adminSetUserOrgRole), so a member can never promote
 * themselves. An org created before roles existed has no managers until the operator names one;
 * that is the safe default, because an access key can publish to the org's social accounts.
 *
 * Pure apart from the reads in memberContext; errors carry an HttpsError-style `code` so the
 * callable wrapper (handlers/studio.js) can rethrow them unchanged.
 */
import { isMember, resolveOrgId } from '../orgs.js';
import { featureMap, featureOn } from '../features.js';
import { adminAllowlist } from '../admin.js';

export const ROLES = ['owner', 'admin', 'member'];
export const ACTIVITY = 'studioActivity';

export function orgRole(user, orgId) {
  if (!isMember(user, orgId)) return null;
  const r = user?.orgRoles?.[orgId];
  return r === 'owner' || r === 'admin' ? r : 'member';
}
export const isManager = (role) => role === 'owner' || role === 'admin';
export const canSeeBilling = (role, user) => isManager(role) || user?.canViewInvoices === true;

export class AccessError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.code = code; // an HttpsError code
    this.details = details;
  }
}

/**
 * Load the caller's user doc, pick the org (requested, else active) and check membership, the
 * features and the role. Returns { uid, email, user, orgId, org, role, features }.
 * @param {object} o
 * @param {string[]} [o.features]  features that must be on
 * @param {boolean}  [o.manage]    caller must be owner/admin
 */
export async function memberContext(db, auth, requestedOrgId, { features = [], manage = false } = {}) {
  const uid = auth?.uid;
  if (!uid) throw new AccessError('unauthenticated', 'Please sign in.');
  const userSnap = await db.collection('users').doc(uid).get();
  const user = userSnap.exists ? userSnap.data() : null;
  const orgId = requestedOrgId ? (isMember(user, requestedOrgId) ? requestedOrgId : null) : resolveOrgId(user);
  if (!orgId) throw new AccessError('permission-denied', 'You are not a member of this organisation.', { code: 'NOT_MEMBER' });
  const orgSnap = await db.collection('organisations').doc(orgId).get();
  if (!orgSnap.exists) throw new AccessError('not-found', 'Organisation not found.');
  const org = orgSnap.data();
  for (const f of ['studio', ...features]) {
    if (!featureOn(org, f)) throw new AccessError('permission-denied', 'This part of the Studio is not switched on for your organisation.', { code: 'FEATURE_DISABLED', feature: f });
  }
  const email = auth?.token?.email || user?.email || null;
  // A Bosun operator who is a member of the org (to help a customer) acts as its admin.
  const operator = !!email && auth?.token?.email_verified !== false && adminAllowlist().includes(String(email).toLowerCase());
  const role = operator && orgRole(user, orgId) === 'member' ? 'admin' : orgRole(user, orgId);
  if (manage && !isManager(role)) throw new AccessError('permission-denied', 'Only an owner or admin of your organisation can do this.', { code: 'MANAGER_ONLY' });
  return { uid, email, user, orgId, org, role, operator, features: featureMap(org) };
}

/** Append one line to the org's activity log (shown in the Studio). Never throws. */
export async function logActivity(db, { orgId, by = null, action, detail = '', nowMs = Date.now() }) {
  try {
    await db.collection(ACTIVITY).add({ orgId, atMs: nowMs, by, action, detail: String(detail).slice(0, 300) });
  } catch { /* the log is a convenience; the change itself already happened */ }
}

export async function listActivity(db, orgId, limit = 50) {
  const snap = await db.collection(ACTIVITY).where('orgId', '==', orgId).orderBy('atMs', 'desc').limit(limit).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
