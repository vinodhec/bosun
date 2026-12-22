// The HTTP surface: org-scoped auth, rate limit, on/off switch, keys, validation, idempotency,
// status, the per-org OAuth connect flow, admin screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fakeDb, fakeFetch, fakeReq, fakeRes, json } from './fakes.mjs';
import { handle } from '../../utils/publish/routes.js';
import { makeTokenStore } from '../../utils/publish/tokens.js';
import { loadKey } from '../../utils/publish/crypto.js';
import { POSTS } from '../../utils/publish/runner.js';
import { OAUTH_STATES, API_KEYS } from '../../utils/publish/service.js';
import { ORGS, setAppCredentials, mirrorAccount } from '../../utils/publish/orgs.js';
import * as X from '../../utils/publish/x.js';
import * as YT from '../../utils/publish/youtube.js';
import * as IG from '../../utils/publish/instagram.js';
import * as FB from '../../utils/publish/facebook.js';

const T0 = Date.parse('2026-12-15T10:00:00Z');
const ADMIN = 'test-admin-key-not-real';
const ENV = { PUBLISH_ADMIN_KEY: ADMIN, PUBLISH_TOKEN_KEY: crypto.randomBytes(32).toString('base64') };
const APPS = { x: ['x-cid', 'x-sec'], youtube: ['g-cid', 'g-sec'], instagram: ['ig-cid', 'ig-sec'], facebook: ['fb-cid', 'fb-sec'] };

/** Two orgs in bosun's organisations collection; orgA has its apps set and publishing on. */
function ctxWith({ fetch = fakeFetch([]), connected = ['x', 'instagram', 'youtube'], env = ENV, apps = ['x', 'instagram', 'youtube'], enabled = true } = {}) {
  const db = fakeDb();
  const clock = { t: T0 };
  const key = loadKey(env.PUBLISH_TOKEN_KEY);
  const tokens = makeTokenStore({ db, key, refreshers: {}, now: () => clock.t, onStatus: (o, p, st) => mirrorAccount(db, o, p, st, clock.t) });
  const ctx = { db, env, fetch, now: () => clock.t, tokens, log: () => {} };
  const ready = (async () => {
    await db.collection(ORGS).doc('orgA').set({ name: 'Org A', balance: 0, publish: { enabled } });
    await db.collection(ORGS).doc('orgB').set({ name: 'Org B', balance: 0, publish: { enabled: true } });
    for (const p of apps) await setAppCredentials(db, key, 'orgA', p, { clientId: APPS[p][0], clientSecret: APPS[p][1] }, T0);
    for (const p of connected) await tokens.save('orgA', p, { accessToken: 'a', refreshToken: 'r', expiresIn: 3600 });
  })();
  return { ctx, db, clock, tokens, ready };
}

async function call(ctx, opts) {
  const res = fakeRes();
  await handle(fakeReq(opts), res, ctx);
  return res;
}

const A = { 'X-Admin-Key': ADMIN };

async function apiKey(ctx, org = 'orgA', body = { label: 'CMS' }) {
  const r = await call(ctx, { method: 'POST', path: `/api/publish/v1/admin/orgs/${org}/api-keys`, headers: A, body });
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  assert.match(r.body.api_key, /^bpub_[A-Za-z0-9_-]{40,}$/);
  assert.equal(r.body.prefix, r.body.api_key.slice(0, 12));
  return r.body;
}

const startUrl = async (ctx, p, org = 'orgA') => {
  const r = await call(ctx, { method: 'POST', path: `/oauth/${p}/start`, headers: A, query: { org_id: org } });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  return new URL(r.body.authorize_url);
};

const video = { idempotency_key: 'article-42', text: 'செய்தி', caption: 'cap #news', title: 'தலைப்பு', description: 'விவரம்', tags: ['news'], media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }], targets: ['x', 'instagram', 'youtube'] };

test('the client API needs an API key', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  for (const headers of [{}, { 'X-API-Key': 'bpub_wrong' }, { 'X-Admin-Key': 'wrong' }]) {
    const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers, body: video });
    assert.equal(r.statusCode, 401);
    assert.equal(r.body.error.code, 'UNAUTHORIZED');
  }
});

test('admin endpoints need the admin key; an API key is not enough; orgs come from organisations', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs', headers: { 'X-API-Key': api_key } })).statusCode, 401);
  const list = await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs', headers: A });
  assert.deepEqual(list.body.orgs.map((o) => [o.org_id, o.name, o.publish_enabled]), [['orgA', 'Org A', true], ['orgB', 'Org B', true]]);
  assert.equal(list.body.orgs[0].apps.x.configured, true);
  assert.equal(list.body.orgs[0].accounts.x.connected, true, 'connection mirrored on the org doc');
  const one = await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/orgA', headers: A });
  assert.equal(one.statusCode, 200);
  assert.equal(one.body.accounts.youtube.connected, true);
  assert.ok(!JSON.stringify(one.body).includes('x-sec'));
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/nope', headers: A })).body.error.code, 'UNKNOWN_ORG');
  assert.equal((await call(ctx, { method: 'POST', path: '/api/publish/v1/admin/orgs', headers: A, body: { name: 'x' } })).statusCode, 405);
});

test('create → 201 with per-platform status; GET returns it; same key+body → 200 replay', async () => {
  const { ctx, db, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  const h = { 'X-API-Key': api_key };
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: h, body: video });
  assert.equal(r.statusCode, 201, JSON.stringify(r.body));
  assert.match(r.body.id, /^pst_/);
  assert.equal(r.body.status, 'in_progress');
  assert.equal(r.body.idempotent_replay, false);
  assert.deepEqual(Object.keys(r.body.platforms), ['x', 'instagram', 'youtube']);
  assert.equal(r.body.platforms.instagram.format, 'reel');
  assert.equal(r.body.platforms.youtube.status, 'queued');
  assert.equal(db.raw(POSTS, r.body.id).orgId, 'orgA');

  const g = await call(ctx, { method: 'GET', path: `/api/publish/v1/posts/${r.body.id}`, headers: h });
  assert.equal(g.statusCode, 200);
  assert.equal(g.body.id, r.body.id);
  assert.ok(!JSON.stringify(g.body).includes('storagePath'));

  const again = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: h, body: video });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.id, r.body.id);
  assert.equal(again.body.idempotent_replay, true);
  assert.equal([...db.docs.keys()].filter((k) => k.startsWith(`${POSTS}/`)).length, 1);

  const list = await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: h, query: { limit: '5' } });
  assert.equal(list.body.posts.length, 1);
});

test('same idempotency key with a different body → 409 IDEMPOTENCY_CONFLICT', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: video });
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: { ...video, text: 'changed' } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error.code, 'IDEMPOTENCY_CONFLICT');
});

test('a replay after publish_at has passed still returns the post, not a 400', async () => {
  const { ctx, clock, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  const body = { ...video, idempotency_key: 'sched-1', publish_at: '2026-12-15T12:00:00+00:00' };
  const first = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body });
  assert.equal(first.statusCode, 201);
  assert.equal(first.body.publish_at, '2026-12-15T12:00:00.000Z');
  clock.t = Date.parse('2026-12-15T13:00:00Z');
  const again = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.id, first.body.id);
});

test('validation errors → 400 VALIDATION_FAILED with field details', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: { ...video, text: 'x'.repeat(300), title: 'y'.repeat(120) } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.deepEqual(r.body.error.details.map((d) => d.field).sort(), ['text', 'title']);
  const bad = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: '{not json' });
  assert.equal(bad.body.error.code, 'INVALID_JSON');
});

test('a target that is not connected → 409 PLATFORM_NOT_CONNECTED; a skipped one does not matter', async () => {
  const { ctx, ready } = ctxWith({ connected: ['x', 'instagram'] });
  await ready;
  const { api_key } = await apiKey(ctx);
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: video });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error.code, 'PLATFORM_NOT_CONNECTED');
  assert.match(r.body.error.message, /YouTube is not connected/);
  const imgs = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: { ...video, idempotency_key: 'img', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } });
  assert.equal(imgs.statusCode, 201);
  assert.equal(imgs.body.platforms.youtube.status, 'skipped');
  assert.equal(imgs.body.platforms.youtube.reason, 'YouTube needs a video');
});

test('orgs are isolated: another org\'s key cannot see the post, and keys are per org', async () => {
  const { ctx, db, ready } = ctxWith();
  await ready;
  const a = await apiKey(ctx, 'orgA');
  const b = await apiKey(ctx, 'orgB');
  const created = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': a.api_key }, body: { ...video, targets: ['x'] } });
  assert.equal(created.statusCode, 201);
  assert.equal((await call(ctx, { method: 'GET', path: `/api/publish/v1/posts/${created.body.id}`, headers: { 'X-API-Key': b.api_key } })).statusCode, 404);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: { 'X-API-Key': b.api_key } })).body.posts.length, 0);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts/pst_doesnotexist', headers: { 'X-API-Key': a.api_key } })).statusCode, 404);
  // orgB has no connections, so its own post with the same idempotency key is refused, not replayed.
  const other = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': b.api_key }, body: { ...video, targets: ['x'] } });
  assert.equal(other.body.error.code, 'PLATFORM_NOT_CONNECTED');
  // orgB cannot revoke orgA's key.
  assert.equal((await call(ctx, { method: 'DELETE', path: `/api/publish/v1/admin/orgs/orgB/api-keys/${a.key_id}`, headers: A })).statusCode, 404);
  assert.equal(db.raw(POSTS, created.body.id).orgId, 'orgA');
});

test('API keys: listed by prefix only, revoked keys stop working at once', async () => {
  const { ctx, db, ready } = ctxWith();
  await ready;
  const k1 = await apiKey(ctx, 'orgA', { label: 'CMS prod' });
  const k2 = await apiKey(ctx, 'orgA', { label: 'CMS staging' });
  assert.ok(!JSON.stringify([...db.docs.values()]).includes(k1.api_key), 'only the hash is stored');
  const list = await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/orgA/api-keys', headers: A });
  assert.equal(list.body.api_keys.length, 2);
  assert.deepEqual(Object.keys(list.body.api_keys[0]).sort(), ['active', 'created_at', 'key_id', 'label', 'last_used_at', 'prefix', 'rate_limit_per_minute', 'revoked_at']);
  assert.ok(!JSON.stringify(list.body).includes(k1.api_key) && !JSON.stringify(list.body).includes(k2.api_key));
  assert.deepEqual(list.body.api_keys.map((k) => k.prefix).sort(), [k1.prefix, k2.prefix].sort());
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/orgB/api-keys', headers: A })).body.api_keys.length, 0);
  const del = await call(ctx, { method: 'DELETE', path: `/api/publish/v1/admin/orgs/orgA/api-keys/${k1.key_id}`, headers: A });
  assert.equal(del.statusCode, 200);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: { 'X-API-Key': k1.api_key } })).statusCode, 401);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: { 'X-API-Key': k2.api_key } })).statusCode, 200);
  const after = (await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/orgA/api-keys', headers: A })).body.api_keys;
  const r1 = after.find((k) => k.key_id === k1.key_id);
  assert.equal(r1.active, false);
  assert.equal(r1.revoked_at, new Date(T0).toISOString());
  assert.ok(db.raw(API_KEYS, crypto.createHash('sha256').update(k2.api_key).digest('hex')));
});

test('rate limit per key: 429 RATE_LIMITED with Retry-After, other keys unaffected, next minute resets', async () => {
  const { ctx, clock, ready } = ctxWith();
  await ready;
  const slow = await apiKey(ctx, 'orgA', { label: 'slow', rate_limit_per_minute: 2 });
  const other = await apiKey(ctx, 'orgA');
  const h = { 'X-API-Key': slow.api_key };
  clock.t = T0 + 15_000;
  const r1 = await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: h });
  assert.equal(r1.headers['x-ratelimit-limit'], '2');
  assert.equal(r1.headers['x-ratelimit-remaining'], '1');
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: h })).statusCode, 200);
  const r3 = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: h, body: video });
  assert.equal(r3.statusCode, 429);
  assert.equal(r3.body.error.code, 'RATE_LIMITED');
  assert.equal(r3.headers['retry-after'], '45');
  const o = await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: { 'X-API-Key': other.api_key } });
  assert.equal(o.statusCode, 200);
  assert.equal(o.headers['x-ratelimit-limit'], '60', 'default limit');
  clock.t = T0 + 60_000;
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: h })).statusCode, 200);
  assert.equal((await call(ctx, { method: 'POST', path: '/api/publish/v1/admin/orgs/orgA/api-keys', headers: A, body: { rate_limit_per_minute: 0 } })).statusCode, 400);
});

test('per-org switch: off → POST 403 PUBLISH_DISABLED, reads still work; on again → accepted', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  const h = { 'X-API-Key': api_key };
  const off = await call(ctx, { method: 'PATCH', path: '/api/publish/v1/admin/orgs/orgA', headers: A, body: { publish_enabled: false, rate_limit_per_minute: 30 } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.body.publish_enabled, false);
  assert.equal(off.body.rate_limit_per_minute, 30);
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: h, body: video });
  assert.equal(r.statusCode, 403);
  assert.equal(r.body.error.code, 'PUBLISH_DISABLED');
  const g = await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: h });
  assert.equal(g.statusCode, 200);
  assert.equal(g.headers['x-ratelimit-limit'], '30', 'org default applies to keys without their own limit');
  assert.equal((await call(ctx, { method: 'PATCH', path: '/api/publish/v1/admin/orgs/orgA', headers: A, body: { publish_enabled: 'yes' } })).statusCode, 400);
  await call(ctx, { method: 'PATCH', path: '/api/publish/v1/admin/orgs/orgA', headers: A, body: { publish_enabled: true } });
  assert.equal((await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: h, body: video })).statusCode, 201);
});

test('an org\'s app credentials are set per platform; the secret is never echoed', async () => {
  const { ctx, db, ready } = ctxWith({ apps: [], connected: [] });
  await ready;
  const bad = await call(ctx, { method: 'PUT', path: '/api/publish/v1/admin/orgs/orgB/apps/youtube', headers: A, body: { client_id: 'only-id' } });
  assert.equal(bad.statusCode, 400);
  const r = await call(ctx, { method: 'PUT', path: '/api/publish/v1/admin/orgs/orgB/apps/youtube', headers: A, body: { client_id: 'b-gid', client_secret: 'b-gsec' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.redirect_uri, 'https://practicethedeal.com/oauth/youtube/callback');
  assert.ok(!JSON.stringify(r.body).includes('b-gsec'));
  assert.ok(!JSON.stringify(db.raw(ORGS, 'orgB')).includes('b-gsec'));
  const u = await startUrl(ctx, 'youtube', 'orgB');
  assert.equal(u.searchParams.get('client_id'), 'b-gid');
  assert.equal((await call(ctx, { method: 'PUT', path: '/api/publish/v1/admin/orgs/orgB/apps/tiktok', headers: A, body: { client_id: 'a', client_secret: 'b' } })).statusCode, 404);
});

// ── OAuth ─────────────────────────────────────────────────────────────────────────────────────

test('OAuth start needs the admin key and an org; returns that org\'s authorize URL with a one-time state', async () => {
  const { ctx, db, ready } = ctxWith({ connected: [] });
  await ready;
  assert.equal((await call(ctx, { method: 'POST', path: '/oauth/x/start', query: { org_id: 'orgA' } })).statusCode, 401);
  assert.equal((await call(ctx, { method: 'POST', path: '/oauth/x/start', headers: A })).body.error.code, 'UNKNOWN_ORG');
  const u = await startUrl(ctx, 'x');
  assert.equal(u.searchParams.get('client_id'), 'x-cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/x/callback');
  const st = db.raw(OAUTH_STATES, u.searchParams.get('state'));
  assert.equal(st.platform, 'x');
  assert.equal(st.orgId, 'orgA');
  assert.ok(st.codeVerifier);
  const yt = await startUrl(ctx, 'youtube');
  assert.equal(yt.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/youtube/callback');
  const ig = await startUrl(ctx, 'instagram');
  assert.equal(ig.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/instagram/callback');
  assert.equal(ig.searchParams.get('scope'), 'instagram_business_basic,instagram_business_content_publish');
});

test('OAuth start for an org without that app configured → 409 APP_NOT_CONFIGURED', async () => {
  const { ctx, ready } = ctxWith({ connected: [] });
  await ready;
  const r = await call(ctx, { method: 'POST', path: '/oauth/x/start', headers: A, query: { org_id: 'orgB' } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error.code, 'APP_NOT_CONFIGURED');
});

test('X callback: exchanges the code with the stored verifier, stores the token encrypted, state is single-use', async () => {
  const fetch = fakeFetch([
    { method: 'POST', match: X.X_TOKEN_URL, reply: () => ({ access_token: 'X-AT', refresh_token: 'X-RT', expires_in: 7200 }) },
    { method: 'GET', match: `${X.X_API}/users/me`, reply: () => ({ data: { id: '99', username: 'bosun_test' } }) },
  ]);
  const { ctx, db, tokens, ready } = ctxWith({ fetch, connected: [] });
  await ready;
  const state = (await startUrl(ctx, 'x')).searchParams.get('state');
  const cb = await call(ctx, { method: 'GET', path: '/oauth/x/callback', query: { state, code: 'the-code' } });
  assert.equal(cb.statusCode, 200);
  assert.match(cb.body, /connected to X as @bosun_test/);
  const form = new URLSearchParams(fetch.calls[0].body);
  assert.equal(form.get('code'), 'the-code');
  assert.ok(form.get('code_verifier').length >= 43);
  assert.deepEqual(await tokens.get('orgA', 'x'), { accessToken: 'X-AT', account: { id: '99', username: 'bosun_test' } });
  assert.equal(await tokens.isConnected('orgB', 'x'), false);
  const replay = await call(ctx, { method: 'GET', path: '/oauth/x/callback', query: { state, code: 'the-code' } });
  assert.equal(replay.statusCode, 400);
});

test('callbacks refuse unknown, expired or wrong-platform state and show platform errors', async () => {
  const { ctx, clock, ready } = ctxWith({ connected: [] });
  await ready;
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: 'A'.repeat(43), code: 'c' } })).statusCode, 400);
  const s1 = (await startUrl(ctx, 'youtube')).searchParams.get('state');
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: s1, code: 'c' } })).statusCode, 400);
  const s2 = (await startUrl(ctx, 'youtube')).searchParams.get('state');
  const denied = await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: s2, error: 'access_denied' } });
  assert.equal(denied.statusCode, 400);
  assert.match(denied.body, /access_denied/);
  const s3 = (await startUrl(ctx, 'youtube')).searchParams.get('state');
  clock.t += 11 * 60_000;
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: s3, code: 'c' } })).statusCode, 400);
});

test('YouTube and Instagram callbacks store their tokens; platform errors are shown, not thrown', async () => {
  const fetch = fakeFetch([
    { method: 'POST', match: YT.GOOGLE_TOKEN_URL, reply: () => ({ access_token: 'G-AT', refresh_token: 'G-RT', expires_in: 3599 }) },
    { method: 'POST', match: IG.IG_TOKEN_URL, times: 1, reply: () => json(400, { error_type: 'OAuthException', code: 400, error_message: 'This authorization code has been used' }) },
    { method: 'POST', match: IG.IG_TOKEN_URL, reply: () => ({ access_token: 'short', user_id: 1784 }) },
    { method: 'GET', match: `${IG.IG_GRAPH}/access_token?`, reply: () => ({ access_token: 'IG-LONG', expires_in: 5184000 }) },
    { method: 'GET', match: `${IG.IG_GRAPH}/${IG.IG_VERSION}/me?`, reply: () => ({ user_id: '1784', username: 'bosun_test' }) },
  ]);
  const { ctx, tokens, ready } = ctxWith({ fetch, connected: [] });
  await ready;
  const st = async (p) => (await startUrl(ctx, p)).searchParams.get('state');
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: await st('youtube'), code: 'g' } })).statusCode, 200);
  assert.equal((await tokens.get('orgA', 'youtube')).accessToken, 'G-AT');
  const fail = await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: await st('instagram'), code: 'i' } });
  assert.equal(fail.statusCode, 502);
  assert.match(fail.body, /authorization code has been used/);
  const ok = await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: await st('instagram'), code: 'i#_' } });
  assert.equal(ok.statusCode, 200);
  const t = await tokens.get('orgA', 'instagram');
  assert.deepEqual(t, { accessToken: 'IG-LONG', account: { id: '1784', username: 'bosun_test' } });
  const status = (await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/orgs/orgA', headers: A })).body.accounts;
  assert.equal(status.instagram.access_expires_at, new Date(T0 + 5184000 * 1000).toISOString());
});

test('Facebook Page: start asks for the Page scopes; callback stores the Page token, not the user token', async () => {
  const G = `${FB.FB_GRAPH}/${FB.FB_VERSION}`;
  const fetch = fakeFetch([
    { method: 'GET', match: `${G}/oauth/access_token?client_id`, reply: () => ({ access_token: 'short' }) },
    { method: 'GET', match: `${G}/oauth/access_token?grant_type`, reply: () => ({ access_token: 'long-user' }) },
    { method: 'GET', match: `${G}/me/accounts`, reply: () => ({ data: [{ id: '777', name: 'Org A Homes', access_token: 'PAGE-TOKEN' }] }) },
  ]);
  const { ctx, tokens, ready } = ctxWith({ fetch, connected: [], apps: ['facebook'] });
  await ready;
  const u = await startUrl(ctx, 'facebook');
  assert.equal(u.searchParams.get('client_id'), 'fb-cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/facebook/callback');
  assert.equal(u.searchParams.get('scope'), FB.FB_SCOPES.join(','));
  const cb = await call(ctx, { method: 'GET', path: '/oauth/facebook/callback', query: { state: u.searchParams.get('state'), code: 'f' } });
  assert.equal(cb.statusCode, 200);
  assert.match(cb.body, /connected to Facebook Page as @Org A Homes/);
  assert.deepEqual(await tokens.get('orgA', 'facebook'), { accessToken: 'PAGE-TOKEN', account: { id: '777', username: 'Org A Homes' } });
});

test('the upload screen is served with no-store and no secrets in it', async () => {
  const { ctx, ready } = ctxWith({ connected: [] });
  await ready;
  const r = await call(ctx, { method: 'GET', path: '/publish-admin' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.contentType, 'html');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.body, /X-Admin-Key/);
  for (const v of [...Object.values(ENV), ...Object.values(APPS).flat()]) assert.ok(!r.body.includes(v), 'no secret leaks into the page');
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/nope', headers: { 'X-Admin-Key': ADMIN } })).statusCode, 404);
});
