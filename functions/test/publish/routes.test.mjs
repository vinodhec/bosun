// The HTTP surface: auth, validation errors, idempotency, status, OAuth connect flow, admin screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fakeDb, fakeFetch, fakeReq, fakeRes, json } from './fakes.mjs';
import { handle } from '../../utils/publish/routes.js';
import { makeTokenStore } from '../../utils/publish/tokens.js';
import { loadKey } from '../../utils/publish/crypto.js';
import { POSTS } from '../../utils/publish/runner.js';
import { OAUTH_STATES } from '../../utils/publish/service.js';
import * as X from '../../utils/publish/x.js';
import * as YT from '../../utils/publish/youtube.js';
import * as IG from '../../utils/publish/instagram.js';

const T0 = Date.parse('2026-12-15T10:00:00Z');
const ADMIN = 'test-admin-key-not-real';
const ENV = {
  PUBLISH_ADMIN_KEY: ADMIN, PUBLISH_TOKEN_KEY: crypto.randomBytes(32).toString('base64'),
  ETN_X_CLIENT_ID: 'x-cid', ETN_X_CLIENT_SECRET: 'x-sec',
  ETN_YOUTUBE_CLIENT_ID: 'g-cid', ETN_YOUTUBE_CLIENT_SECRET: 'g-sec',
  ETN_INSTAGRAM_CLIENT_ID: 'ig-cid', ETN_INSTAGRAM_CLIENT_SECRET: 'ig-sec',
};

function ctxWith({ fetch = fakeFetch([]), connected = ['x', 'instagram', 'youtube'], env = ENV } = {}) {
  const db = fakeDb();
  const clock = { t: T0 };
  const tokens = makeTokenStore({ db, key: loadKey(env.PUBLISH_TOKEN_KEY), refreshers: {}, now: () => clock.t });
  const ctx = { db, env, fetch, now: () => clock.t, tokens, log: () => {} };
  return { ctx, db, clock, tokens, ready: Promise.all(connected.map((p) => tokens.save('etn', p, { accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }))) };
}

async function call(ctx, opts) {
  const res = fakeRes();
  await handle(fakeReq(opts), res, ctx);
  return res;
}

async function apiKey(ctx) {
  const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/admin/api-keys', headers: { 'X-Admin-Key': ADMIN }, body: { label: 'OrcaTek CMS' } });
  assert.equal(r.statusCode, 201);
  assert.match(r.body.api_key, /^etnpub_/);
  return r.body;
}

const video = { idempotency_key: 'article-42', text: 'செய்தி', caption: 'cap #news', title: 'தலைப்பு', description: 'விவரம்', tags: ['news'], media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }], targets: ['x', 'instagram', 'youtube'] };

test('the client API needs an API key', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  for (const headers of [{}, { 'X-API-Key': 'etnpub_wrong' }, { 'X-Admin-Key': 'wrong' }]) {
    const r = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers, body: video });
    assert.equal(r.statusCode, 401);
    assert.equal(r.body.error.code, 'UNAUTHORIZED');
  }
});

test('admin endpoints need the admin key; an API key is not enough', async () => {
  const { ctx, ready } = ctxWith();
  await ready;
  const { api_key } = await apiKey(ctx);
  const r = await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/accounts', headers: { 'X-API-Key': api_key } });
  assert.equal(r.statusCode, 401);
  const ok = await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/accounts', headers: { 'X-Admin-Key': ADMIN } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.accounts.x.connected, true);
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
  assert.equal(db.raw(POSTS, r.body.id).clientId, 'etn');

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

test('a revoked API key stops working; another client\'s post is 404', async () => {
  const { ctx, db, ready } = ctxWith();
  await ready;
  const { api_key, key_id } = await apiKey(ctx);
  const created = await call(ctx, { method: 'POST', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key }, body: video });
  await db.collection(POSTS).doc(created.body.id).update({ clientId: 'someone-else' });
  assert.equal((await call(ctx, { method: 'GET', path: `/api/publish/v1/posts/${created.body.id}`, headers: { 'X-API-Key': api_key } })).statusCode, 404);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts/pst_doesnotexist', headers: { 'X-API-Key': api_key } })).statusCode, 404);
  const del = await call(ctx, { method: 'DELETE', path: `/api/publish/v1/admin/api-keys/${key_id}`, headers: { 'X-Admin-Key': ADMIN } });
  assert.equal(del.statusCode, 200);
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/posts', headers: { 'X-API-Key': api_key } })).statusCode, 401);
});

// ── OAuth ─────────────────────────────────────────────────────────────────────────────────────

test('OAuth start needs the admin key and returns the platform authorize URL with a one-time state', async () => {
  const { ctx, db } = ctxWith({ connected: [] });
  assert.equal((await call(ctx, { method: 'POST', path: '/oauth/x/start' })).statusCode, 401);
  const r = await call(ctx, { method: 'POST', path: '/oauth/x/start', headers: { 'X-Admin-Key': ADMIN } });
  assert.equal(r.statusCode, 200);
  const u = new URL(r.body.authorize_url);
  assert.equal(u.searchParams.get('client_id'), 'x-cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/x/callback');
  const st = db.raw(OAUTH_STATES, u.searchParams.get('state'));
  assert.equal(st.platform, 'x');
  assert.ok(st.codeVerifier);
  const yt = new URL((await call(ctx, { method: 'GET', path: '/oauth/youtube/start', headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url);
  assert.equal(yt.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/youtube/callback');
  const ig = new URL((await call(ctx, { method: 'POST', path: '/oauth/instagram/start', headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url);
  assert.equal(ig.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/instagram/callback');
  assert.equal(ig.searchParams.get('scope'), 'instagram_business_basic,instagram_business_content_publish');
});

test('OAuth start without app credentials configured → 500 NOT_CONFIGURED', async () => {
  const { ctx } = ctxWith({ connected: [], env: { ...ENV, ETN_X_CLIENT_SECRET: '' } });
  const r = await call(ctx, { method: 'POST', path: '/oauth/x/start', headers: { 'X-Admin-Key': ADMIN } });
  assert.equal(r.statusCode, 500);
  assert.equal(r.body.error.code, 'NOT_CONFIGURED');
});

test('X callback: exchanges the code with the stored verifier, stores the token encrypted, state is single-use', async () => {
  const fetch = fakeFetch([
    { method: 'POST', match: X.X_TOKEN_URL, reply: () => ({ access_token: 'X-AT', refresh_token: 'X-RT', expires_in: 7200 }) },
    { method: 'GET', match: `${X.X_API}/users/me`, reply: () => ({ data: { id: '99', username: 'etnnewstamil' } }) },
  ]);
  const { ctx, tokens } = ctxWith({ fetch, connected: [] });
  const start = await call(ctx, { method: 'POST', path: '/oauth/x/start', headers: { 'X-Admin-Key': ADMIN } });
  const state = new URL(start.body.authorize_url).searchParams.get('state');
  const cb = await call(ctx, { method: 'GET', path: '/oauth/x/callback', query: { state, code: 'the-code' } });
  assert.equal(cb.statusCode, 200);
  assert.match(cb.body, /connected to X as @etnnewstamil/);
  const form = new URLSearchParams(fetch.calls[0].body);
  assert.equal(form.get('code'), 'the-code');
  assert.ok(form.get('code_verifier').length >= 43);
  assert.deepEqual(await tokens.get('etn', 'x'), { accessToken: 'X-AT', account: { id: '99', username: 'etnnewstamil' } });
  const replay = await call(ctx, { method: 'GET', path: '/oauth/x/callback', query: { state, code: 'the-code' } });
  assert.equal(replay.statusCode, 400);
});

test('callbacks refuse unknown, expired or wrong-platform state and show platform errors', async () => {
  const { ctx, clock } = ctxWith({ connected: [] });
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: 'A'.repeat(43), code: 'c' } })).statusCode, 400);
  const s1 = new URL((await call(ctx, { method: 'POST', path: '/oauth/youtube/start', headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url).searchParams.get('state');
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: s1, code: 'c' } })).statusCode, 400);
  const s2 = new URL((await call(ctx, { method: 'POST', path: '/oauth/youtube/start', headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url).searchParams.get('state');
  const denied = await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: s2, error: 'access_denied' } });
  assert.equal(denied.statusCode, 400);
  assert.match(denied.body, /access_denied/);
  const s3 = new URL((await call(ctx, { method: 'POST', path: '/oauth/youtube/start', headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url).searchParams.get('state');
  clock.t += 11 * 60_000;
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: s3, code: 'c' } })).statusCode, 400);
});

test('YouTube and Instagram callbacks store their tokens; platform errors are shown, not thrown', async () => {
  const fetch = fakeFetch([
    { method: 'POST', match: YT.GOOGLE_TOKEN_URL, reply: () => ({ access_token: 'G-AT', refresh_token: 'G-RT', expires_in: 3599 }) },
    { method: 'POST', match: IG.IG_TOKEN_URL, times: 1, reply: () => json(400, { error_type: 'OAuthException', code: 400, error_message: 'This authorization code has been used' }) },
    { method: 'POST', match: IG.IG_TOKEN_URL, reply: () => ({ access_token: 'short', user_id: 1784 }) },
    { method: 'GET', match: `${IG.IG_GRAPH}/access_token?`, reply: () => ({ access_token: 'IG-LONG', expires_in: 5184000 }) },
    { method: 'GET', match: `${IG.IG_GRAPH}/${IG.IG_VERSION}/me?`, reply: () => ({ user_id: '1784', username: 'etnnewstamil' }) },
  ]);
  const { ctx, tokens } = ctxWith({ fetch, connected: [] });
  const st = async (p) => new URL((await call(ctx, { method: 'POST', path: `/oauth/${p}/start`, headers: { 'X-Admin-Key': ADMIN } })).body.authorize_url).searchParams.get('state');
  assert.equal((await call(ctx, { method: 'GET', path: '/oauth/youtube/callback', query: { state: await st('youtube'), code: 'g' } })).statusCode, 200);
  assert.equal((await tokens.get('etn', 'youtube')).accessToken, 'G-AT');
  const fail = await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: await st('instagram'), code: 'i' } });
  assert.equal(fail.statusCode, 502);
  assert.match(fail.body, /authorization code has been used/);
  const ok = await call(ctx, { method: 'GET', path: '/oauth/instagram/callback', query: { state: await st('instagram'), code: 'i#_' } });
  assert.equal(ok.statusCode, 200);
  const t = await tokens.get('etn', 'instagram');
  assert.deepEqual(t, { accessToken: 'IG-LONG', account: { id: '1784', username: 'etnnewstamil' } });
  const status = (await call(ctx, { method: 'GET', path: '/api/publish/v1/admin/accounts', headers: { 'X-Admin-Key': ADMIN } })).body.accounts;
  assert.equal(status.instagram.access_expires_at, new Date(T0 + 5184000 * 1000).toISOString());
});

test('the upload screen is served with no-store and no secrets in it', async () => {
  const { ctx } = ctxWith({ connected: [] });
  const r = await call(ctx, { method: 'GET', path: '/publish-admin' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.contentType, 'html');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.body, /X-Admin-Key/);
  for (const v of Object.values(ENV)) assert.ok(!r.body.includes(v), 'no env value leaks into the page');
  assert.equal((await call(ctx, { method: 'GET', path: '/api/publish/v1/nope', headers: { 'X-Admin-Key': ADMIN } })).statusCode, 404);
});
