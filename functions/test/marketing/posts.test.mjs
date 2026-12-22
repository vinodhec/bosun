import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketingPost, marketingPostBody } from '../../utils/marketingPosts.js';
import { OPS } from '../../utils/marketingOps.js';
import { POSTS } from '../../utils/publish/runner.js';
import { orgDb, yes, clock } from './helpers.mjs';

const input = { opId: 'post-1', platforms: ['instagram', 'facebook_page'], caption: 'New 2BHK in Erode', mediaUrl: 'https://cdn.example.com/a.jpg' };
const live = { posting: { mode: 'live' } };
const posts = (db) => [...db.docs.keys()].filter((k) => k.startsWith(`${POSTS}/`));

async function connectedDb(conn = live) {
  const db = await orgDb(conn, { features: { publish: true }, publish: { enabled: true } });
  for (const p of ['instagram', 'facebook']) await db.collection('publishTokens').doc(`org1__${p}`).set({ orgId: 'org1', platform: p, needsReconnect: false });
  return db;
}

test('body maps to the publish API shape with an mkt: idempotency key', () => {
  const b = marketingPostBody(input);
  assert.equal(b.idempotency_key, 'mkt:post-1');
  assert.deepEqual(b.targets, ['instagram', 'facebook']);
  assert.deepEqual(b.media, [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }]);
});

test('mode off (the default) refuses and queues nothing', async () => {
  const db = await connectedDb({});
  const r = await createMarketingPost(db, 'org1', input, { contentGuard: yes });
  assert.equal(r.status, 'refused'); assert.equal(r.code, 'MODE_OFF');
  assert.equal(posts(db).length, 0);
});

test('kill switch refuses', async () => {
  const db = await connectedDb({ ...live, killSwitch: true });
  const r = await createMarketingPost(db, 'org1', input, { contentGuard: yes });
  assert.equal(r.code, 'KILL_SWITCH'); assert.equal(posts(db).length, 0);
});

test('caption goes through contentGuard first; a no stops the post', async () => {
  const db = await connectedDb();
  let seen;
  const r = await createMarketingPost(db, 'org1', input, { contentGuard: async (a) => { seen = a; return { ok: false, reason: 'claims guaranteed returns' }; } });
  assert.equal(r.code, 'CONTENT_REFUSED'); assert.match(r.reason, /guaranteed/);
  assert.deepEqual(seen.texts, ['New 2BHK in Erode']);
  assert.equal(posts(db).length, 0);
});

test('live with no contentGuard refuses', async () => {
  const db = await connectedDb();
  const r = await createMarketingPost(db, 'org1', input, {});
  assert.equal(r.code, 'CONTENT_REFUSED'); assert.match(r.reason, /no contentGuard/);
});

test('dry logs what it would queue and queues nothing', async () => {
  const db = await connectedDb({ posting: { mode: 'dry' } });
  const r = await createMarketingPost(db, 'org1', input, {});
  assert.equal(r.status, 'dry');
  assert.deepEqual(r.result.wouldQueue.targets, ['instagram', 'facebook']);
  assert.equal(posts(db).length, 0);
  assert.equal(db.raw(OPS, 'org1__post-1').status, 'dry');
});

test('live queues one post; the same opId again returns the same post', async () => {
  const db = await connectedDb();
  const now = clock();
  const r = await createMarketingPost(db, 'org1', input, { contentGuard: yes, now });
  assert.equal(r.status, 'done'); assert.match(r.result.postId, /^pst_/);
  const p = db.raw(POSTS, r.result.postId);
  assert.equal(p.orgId, 'org1'); assert.equal(p.idempotencyKey, 'mkt:post-1');
  assert.deepEqual(Object.keys(p.platforms).sort(), ['facebook', 'instagram']);
  const again = await createMarketingPost(db, 'org1', input, { contentGuard: yes, now });
  assert.equal(again.replay, true); assert.equal(again.result.postId, r.result.postId);
  assert.equal(posts(db).length, 1);
});

test('live refuses when a platform is not connected or publishing is off', async () => {
  const db = await connectedDb();
  await db.collection('publishTokens').doc('org1__facebook').delete();
  assert.equal((await createMarketingPost(db, 'org1', input, { contentGuard: yes })).code, 'NOT_CONNECTED');
  const off = await orgDb(live, { publish: { enabled: false } });
  assert.equal((await createMarketingPost(off, 'org1', { ...input, opId: 'p2' }, { contentGuard: yes })).code, 'PUBLISH_DISABLED');
});

test('bad input is refused with a reason', async () => {
  const db = await connectedDb();
  assert.equal((await createMarketingPost(db, 'org1', { ...input, opId: 'b1', platforms: ['tiktok'] }, { contentGuard: yes })).code, 'BAD_PLATFORM');
  assert.equal((await createMarketingPost(db, 'org1', { ...input, opId: 'b2', publishAt: '2020-01-01T00:00:00Z' }, { contentGuard: yes })).code, 'VALIDATION_FAILED');
});
