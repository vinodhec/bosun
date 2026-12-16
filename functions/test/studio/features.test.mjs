// Per-org feature switches, operator changes (audited), roles and the Studio access check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import * as F from '../../utils/features.js';
import { setOrgFeature, setUserOrgRole } from '../../utils/studio/adminOps.js';
import { memberContext, orgRole } from '../../utils/studio/access.js';
import { isPublishEnabled } from '../../utils/publish/orgs.js';

test('registry: new orgs get studio/media/billing/team only; one line per feature', () => {
  const n = F.newOrgFeatures();
  assert.deepEqual(Object.keys(n), F.FEATURE_KEYS);
  assert.deepEqual(Object.entries(n).filter(([, v]) => v).map(([k]) => k), ['studio', 'media', 'billing', 'team']);
  for (const k of ['studio', 'media', 'voices', 'backgrounds', 'apiKeys', 'publish', 'shots', 'reels', 'sourcing', 'callPoint', 'billing', 'team']) assert.ok(F.isFeatureKey(k), k);
});

test('older orgs keep today\'s behaviour; explicit switches win; publish folds in publish.enabled', () => {
  const legacy = { name: 'MV' };
  assert.equal(F.featureOn(legacy, 'reels'), true);
  assert.equal(F.featureOn(legacy, 'sourcing'), true);
  assert.equal(F.featureOn(legacy, 'callPoint'), true);
  assert.equal(F.featureOn(legacy, 'publish'), false);
  assert.equal(F.featureOn(legacy, 'shots'), false);
  assert.equal(F.featureOn(legacy, 'studio'), true);
  assert.equal(F.featureOn({ publish: { enabled: true } }, 'publish'), true);
  assert.equal(isPublishEnabled({ publish: { enabled: true }, features: { publish: false } }), false);
  assert.equal(isPublishEnabled({ publish: { enabled: false }, features: { publish: true } }), true);
  // An org with a features map: unset keys take the new-org default, not the legacy rule.
  assert.equal(F.featureOn({ features: { studio: true } }, 'reels'), false);
  assert.equal(F.featureOn({ features: { reels: true } }, 'reels'), true);
  assert.equal(F.featureOn({}, 'nope'), false);
  assert.throws(() => F.requireFeature({ features: {} }, 'shots'), (e) => e.code === 'FEATURE_DISABLED' && e.feature === 'shots');
  const rows = F.featureRows({ features: { shots: true } });
  assert.deepEqual(rows.find((r) => r.key === 'shots'), { key: 'shots', label: 'News shots (video from text)', on: true, explicit: true });
});

test('setOrgFeature: writes the switch, audits it, logs Studio activity; publish keeps publish.enabled in step', async () => {
  const db = fakeDb();
  await db.collection('organisations').doc('o1').set({ name: 'Orca', publish: { enabled: false } });
  const r = await setOrgFeature(db, { orgId: 'o1', key: 'publish', on: true, by: 'op@x', nowMs: 5 });
  assert.deepEqual(r, { orgId: 'o1', key: 'publish', on: true, before: false });
  const org = db.raw('organisations', 'o1');
  assert.equal(org.features.publish, true);
  assert.equal(org.publish.enabled, true);
  assert.equal(org.featuresUpdatedAt, 5);
  const audit = [...db.docs.entries()].filter(([p]) => p.startsWith('adminAudit/')).map(([, d]) => d);
  assert.deepEqual(audit, [{ atMs: 5, by: 'op@x', action: 'org.feature', orgId: 'o1', key: 'publish', before: false, after: true }]);
  const act = [...db.docs.entries()].filter(([p]) => p.startsWith('studioActivity/')).map(([, d]) => d);
  assert.equal(act[0].detail, 'Publishing to X, Instagram and YouTube switched on');
  await assert.rejects(setOrgFeature(db, { orgId: 'o1', key: 'bogus', on: true, by: 'x' }), /Unknown feature/);
  await assert.rejects(setOrgFeature(db, { orgId: 'o1', key: 'shots', on: 'yes', by: 'x' }), /true or false/);
  await assert.rejects(setOrgFeature(db, { orgId: 'nope', key: 'shots', on: true, by: 'x' }), (e) => e.code === 'not-found');
});

test('setOrgFeature on an org with no features map keeps its legacy reels/sourcing on', async () => {
  const db = fakeDb();
  await db.collection('organisations').doc('mv').set({ name: 'MV' });
  await setOrgFeature(db, { orgId: 'mv', key: 'voices', on: true, by: 'op', nowMs: 9 });
  const org = db.raw('organisations', 'mv');
  for (const k of ['reels', 'sourcing', 'callPoint', 'voices', 'studio']) assert.equal(F.featureOn(org, k), true, k);
  assert.equal(F.featureOn(org, 'shots'), false);
  await setOrgFeature(db, { orgId: 'mv', key: 'shots', on: true, by: 'op', nowMs: 10 });
  assert.equal(F.featureOn(db.raw('organisations', 'mv'), 'reels'), true);
  assert.equal(F.featureOn(db.raw('organisations', 'mv'), 'shots'), true);
});

test('roles: operator sets owner/admin/member for members only; audited', async () => {
  const db = fakeDb();
  await db.collection('users').doc('u1').set({ email: 'a@orca', orgIds: ['o1'] });
  await db.collection('users').doc('u2').set({ email: 'b@else', orgIds: ['o2'] });
  await setUserOrgRole(db, { uid: 'u1', orgId: 'o1', role: 'admin', by: 'op', nowMs: 1 });
  assert.equal(orgRole(db.raw('users', 'u1'), 'o1'), 'admin');
  assert.equal(orgRole(db.raw('users', 'u1'), 'o2'), null);
  await setUserOrgRole(db, { uid: 'u1', orgId: 'o1', role: 'member', by: 'op', nowMs: 2 });
  assert.equal(orgRole(db.raw('users', 'u1'), 'o1'), 'member');
  await assert.rejects(setUserOrgRole(db, { uid: 'u2', orgId: 'o1', role: 'admin', by: 'op' }), (e) => e.code === 'failed-precondition');
  await assert.rejects(setUserOrgRole(db, { uid: 'u1', orgId: 'o1', role: 'god', by: 'op' }), /owner, admin or member/);
});

test('memberContext: membership, studio + feature switches, manager-only actions, operators act as admin', async () => {
  const db = fakeDb();
  await db.collection('organisations').doc('o1').set({ name: 'Orca', features: { studio: true, apiKeys: true } });
  await db.collection('organisations').doc('o2').set({ name: 'Off', features: { studio: false } });
  await db.collection('users').doc('m').set({ email: 'm@orca', orgIds: ['o1', 'o2'], activeOrgId: 'o1' });
  await db.collection('users').doc('a').set({ email: 'a@orca', orgIds: ['o1'], orgRoles: { o1: 'owner' } });
  await db.collection('users').doc('op').set({ email: 'vinodhec@gmail.com', orgIds: ['o1'] });
  const auth = (uid, email) => ({ uid, token: { email } });

  const c = await memberContext(db, auth('m', 'm@orca'), null);
  assert.equal(c.orgId, 'o1');
  assert.equal(c.role, 'member');
  assert.equal(c.features.apiKeys, true);
  assert.equal(c.features.shots, false);
  await assert.rejects(memberContext(db, auth('m', 'm@orca'), 'o1', { manage: true }), (e) => e.details?.code === 'MANAGER_ONLY');
  await assert.rejects(memberContext(db, auth('m', 'm@orca'), 'o1', { features: ['shots'] }), (e) => e.details?.code === 'FEATURE_DISABLED' && e.details.feature === 'shots');
  await assert.rejects(memberContext(db, auth('m', 'm@orca'), 'o2'), (e) => e.details?.code === 'FEATURE_DISABLED' && e.details.feature === 'studio');
  await assert.rejects(memberContext(db, auth('a', 'a@orca'), 'o2'), (e) => e.details?.code === 'NOT_MEMBER');
  await assert.rejects(memberContext(db, null, 'o1'), (e) => e.code === 'unauthenticated');
  assert.equal((await memberContext(db, auth('a', 'a@orca'), 'o1', { manage: true })).role, 'owner');
  const op = await memberContext(db, auth('op', 'vinodhec@gmail.com'), 'o1', { manage: true });
  assert.equal(op.role, 'admin');
  assert.equal(op.operator, true);
});
