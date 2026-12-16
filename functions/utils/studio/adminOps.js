/**
 * Operator (Bosun admin) changes to an org's Studio set-up: feature switches and member roles.
 * Every change is written to adminAudit (operator trail) and to the org's studioActivity (so the
 * customer sees "Bosun switched on News shots"). Wrapped by adminSetOrgFeature /
 * adminSetUserOrgRole in handlers/admin.js.
 */
import { ADMIN_AUDIT, FEATURES, featureMap, featureOn, featurePatch, isFeatureKey } from '../features.js';
import { isMember } from '../orgs.js';
import { logActivity } from './access.js';

export class AdminOpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export async function setOrgFeature(db, { orgId, key, on, by, nowMs = Date.now() }) {
  if (!orgId) throw new AdminOpError('invalid-argument', 'orgId required.');
  if (!isFeatureKey(key)) throw new AdminOpError('invalid-argument', `Unknown feature "${key}".`);
  if (typeof on !== 'boolean') throw new AdminOpError('invalid-argument', 'on must be true or false.');
  const ref = db.collection('organisations').doc(orgId);
  const snap = await ref.get();
  if (!snap.exists) throw new AdminOpError('not-found', 'Organisation not found.');
  const before = featureOn(snap.data(), key);
  // An org from before the switches has no features map and runs on the legacy rules (reels,
  // sourcing, Call Point on). Writing one dotted key would create the map and flip every other key
  // to its new-org default, so the first switch writes today's full state, then the change.
  const org = snap.data();
  const patch = (org.features && typeof org.features === 'object')
    ? featurePatch(key, on, nowMs)
    : { features: { ...featureMap(org), [key]: on }, featuresUpdatedAt: nowMs };
  if (key === 'publish') patch['publish.enabled'] = on; // keep the older switch in step
  await ref.update(patch);
  const label = FEATURES.find((f) => f.key === key).label;
  await db.collection(ADMIN_AUDIT).add({ atMs: nowMs, by, action: 'org.feature', orgId, key, before, after: on });
  await logActivity(db, { orgId, by: { email: 'Bosun' }, action: on ? 'feature.on' : 'feature.off', detail: `${label} switched ${on ? 'on' : 'off'}`, nowMs });
  return { orgId, key, on, before };
}

export const ORG_ROLES = ['owner', 'admin', 'member'];

export async function setUserOrgRole(db, { uid, orgId, role, by, nowMs = Date.now() }) {
  if (!uid || !orgId) throw new AdminOpError('invalid-argument', 'uid and orgId required.');
  if (!ORG_ROLES.includes(role)) throw new AdminOpError('invalid-argument', 'role must be owner, admin or member.');
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new AdminOpError('not-found', 'User not found.');
  const u = snap.data();
  if (!isMember(u, orgId)) throw new AdminOpError('failed-precondition', 'Add the person to the organisation first.');
  const before = u.orgRoles?.[orgId] || 'member';
  // 'member' is the absence of a role; stored as null so the map stays readable.
  await ref.update({ [`orgRoles.${orgId}`]: role === 'member' ? null : role });
  await db.collection(ADMIN_AUDIT).add({ atMs: nowMs, by, action: 'org.role', orgId, uid, email: u.email || null, before, after: role });
  await logActivity(db, { orgId, by: { email: 'Bosun' }, action: 'team.role', detail: `${u.email || uid} is now ${role}`, nowMs });
  return { uid, orgId, role, before };
}
