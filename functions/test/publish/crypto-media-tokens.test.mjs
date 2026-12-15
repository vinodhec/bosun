import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fakeDb, fakeFetch, fakeBucket, json, noSleep } from './fakes.mjs';
import { encryptJson, decryptJson, loadKey, safeEqual, pkcePair, canonicalJson } from '../../utils/publish/crypto.js';
import { assertFetchableUrl, ensureMediaCopied, chunked } from '../../utils/publish/media.js';
import { makeTokenStore, needsMaintenanceRefresh, TOKENS } from '../../utils/publish/tokens.js';
import { PlatformError } from '../../utils/publish/http.js';
import { appCredentials, redirectUri } from '../../utils/publish/clients.js';

const KEY_B64 = crypto.randomBytes(32).toString('base64');
const KEY = loadKey(KEY_B64);

// ── crypto ────────────────────────────────────────────────────────────────────────────────────

test('token box round-trips and is bound to its client/platform', () => {
  const box = encryptJson({ accessToken: 'a', refreshToken: 'r' }, KEY, 'etn/x');
  assert.ok(!JSON.stringify(box).includes('"a"'));
  assert.deepEqual(decryptJson(box, KEY, 'etn/x'), { accessToken: 'a', refreshToken: 'r' });
  assert.throws(() => decryptJson(box, KEY, 'other/x'));
  assert.throws(() => decryptJson(box, crypto.randomBytes(32), 'etn/x'));
  assert.throws(() => loadKey('c2hvcnQ='), /32 random bytes/);
});

test('safeEqual, PKCE and canonical JSON', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('', ''), false);
  const { verifier, challenge } = pkcePair();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
});

test('app credentials come from per-client env names; redirect URIs match the registered ones', () => {
  const env = { ETN_X_CLIENT_ID: 'id', ETN_X_CLIENT_SECRET: 'sec' };
  assert.deepEqual(appCredentials('etn', 'x', env), { clientId: 'id', clientSecret: 'sec' });
  assert.equal(appCredentials('etn', 'youtube', env), null);
  assert.equal(appCredentials('nope', 'x', env), null);
  for (const p of ['x', 'youtube', 'instagram']) assert.equal(redirectUri(p, {}), `https://practicethedeal.com/oauth/${p}/callback`);
});

// ── media ─────────────────────────────────────────────────────────────────────────────────────

test('SSRF guard refuses internal hosts and plain http', () => {
  for (const bad of ['http://cdn.example.com/a.jpg', 'https://localhost/a.jpg', 'https://127.0.0.1/a', 'https://10.1.2.3/a', 'https://169.254.169.254/latest', 'https://[::1]/a', 'https://metadata.google.internal/a', 'https://192.168.0.5/a']) {
    assert.throws(() => assertFetchableUrl(bad), PlatformError, bad);
  }
  assert.ok(assertFetchableUrl('https://cdn.example.com/a.jpg'));
});

test('chunked() re-slices a stream into fixed-size buffers', async () => {
  const out = [];
  for await (const c of chunked([Buffer.alloc(3), Buffer.alloc(5), Buffer.alloc(4)], 5)) out.push(c.length);
  assert.deepEqual(out, [5, 5, 2]);
});

test('media is copied to the bucket with a download token; PNG gets a JPEG copy for Instagram', async () => {
  const bucket = fakeBucket('bosun-76bba.firebasestorage.app');
  const f = fakeFetch([
    { match: 'https://cdn.example.com/redirect.png', reply: () => new Response(null, { status: 302, headers: { location: 'https://cdn2.example.com/a.png' } }) },
    { match: 'https://cdn2.example.com/a.png', reply: () => new Response(Buffer.from('PNGDATA'), { headers: { 'content-type': 'image/png' } }) },
    { match: 'https://cdn.example.com/b', reply: () => new Response(Buffer.from('JPG'), { headers: { 'content-type': 'application/octet-stream' } }) },
  ]);
  const post = {
    id: 'pst_1', clientId: 'etn', routing: { instagram: { run: true } },
    media: [{ url: 'https://cdn.example.com/redirect.png', type: 'image' }, { url: 'https://cdn.example.com/b', type: 'image' }],
  };
  // The second item has no extension and a generic type → refused (we cannot tell what it is).
  await assert.rejects(ensureMediaCopied({ fetch: f, bucket, post, convert: async () => Buffer.from('JPEG') }), /expected a JPEG, PNG, WebP or GIF/);

  post.media[1].url = 'https://cdn.example.com/b.jpg';
  f.calls.length = 0;
  const f2 = fakeFetch([
    { match: 'https://cdn.example.com/redirect.png', reply: () => new Response(null, { status: 302, headers: { location: 'https://cdn2.example.com/a.png' } }) },
    { match: 'https://cdn2.example.com/a.png', reply: () => new Response(Buffer.from('PNGDATA'), { headers: { 'content-type': 'image/png' } }) },
    { match: 'https://cdn.example.com/b.jpg', reply: () => new Response(Buffer.from('JPG'), { headers: { 'content-type': 'application/octet-stream' } }) },
  ]);
  const { media } = await ensureMediaCopied({ fetch: f2, bucket, post, convert: async () => Buffer.from('JPEG!') });
  assert.equal(media[0].storagePath, 'publish-media/etn/pst_1/0.png');
  assert.equal(media[0].contentType, 'image/png');
  assert.equal(media[0].bytes, 7);
  assert.match(media[0].publicUrl, /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/bosun-76bba\.firebasestorage\.app\/o\/publish-media%2Fetn%2Fpst_1%2F0\.png\?alt=media&token=[0-9a-f-]{36}$/);
  assert.equal(media[0].igStoragePath, 'publish-media/etn/pst_1/0.ig.jpg');
  assert.equal(bucket.files.get('publish-media/etn/pst_1/0.ig.jpg').data.toString(), 'JPEG!');
  assert.equal(media[1].contentType, 'image/jpeg');
  assert.equal(media[1].igUrl, undefined);
  const token = media[0].publicUrl.split('token=')[1];
  assert.equal(bucket.files.get('publish-media/etn/pst_1/0.png').opts.metadata.metadata.firebaseStorageDownloadTokens, token);
});

test('a redirect to an internal address is refused', async () => {
  const f = fakeFetch([{ match: 'https://cdn.example.com/a.jpg', reply: () => new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/' } }) }]);
  await assert.rejects(ensureMediaCopied({ fetch: f, bucket: fakeBucket(), post: { id: 'p', clientId: 'etn', media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] } }), /must be https/);
});

test('media download 404 is not retryable, 503 is', async () => {
  for (const [status, retryable] of [[404, false], [503, true]]) {
    const f = fakeFetch([{ match: 'https://cdn.example.com/a.mp4', reply: () => json(status, {}) }]);
    await assert.rejects(ensureMediaCopied({ fetch: f, bucket: fakeBucket(), post: { id: 'p', clientId: 'etn', media: [{ url: 'https://cdn.example.com/a.mp4', type: 'video' }] } }), (e) => e.retryable === retryable);
  }
});

// ── tokens ────────────────────────────────────────────────────────────────────────────────────

function store({ now, refreshers }) {
  const db = fakeDb();
  return { db, tokens: makeTokenStore({ db, key: KEY, refreshers, now: () => now.t, sleep: noSleep }) };
}

test('tokens are stored encrypted and returned while fresh', async () => {
  const now = { t: 1_000_000 };
  const { db, tokens } = store({ now, refreshers: {} });
  await tokens.save('etn', 'x', { accessToken: 'AT', refreshToken: 'RT', expiresIn: 7200, account: { id: '1', username: 'etnnewstamil' } });
  const raw = db.raw(TOKENS, 'etn__x');
  assert.ok(!JSON.stringify(raw).includes('AT') && !JSON.stringify(raw).includes('RT'));
  assert.deepEqual(await tokens.get('etn', 'x'), { accessToken: 'AT', account: { id: '1', username: 'etnnewstamil' } });
  const st = await tokens.status('etn');
  assert.equal(st.x.connected, true);
  assert.equal(st.x.username, 'etnnewstamil');
  assert.equal(st.youtube.connected, false);
  assert.ok(!JSON.stringify(st).includes('AT'));
});

test('an expiring token is refreshed and the rotated refresh token stored', async () => {
  const now = { t: 1_000_000 };
  const seen = [];
  const { tokens } = store({ now, refreshers: { x: async (a) => { seen.push(a.refreshToken); return { accessToken: 'AT2', refreshToken: 'RT2', expiresIn: 7200 }; } } });
  await tokens.save('etn', 'x', { accessToken: 'AT', refreshToken: 'RT', expiresIn: 7200 });
  now.t += 7200 * 1000 - 60_000; // 1 minute left: inside the 2-minute skew
  assert.equal((await tokens.get('etn', 'x')).accessToken, 'AT2');
  now.t += 7200 * 1000;
  assert.equal((await tokens.get('etn', 'x')).accessToken, 'AT2');
  assert.deepEqual(seen, ['RT', 'RT2']);
});

test('a revoked refresh token marks the connection as needing reconnect', async () => {
  const now = { t: 1_000_000 };
  const { tokens } = store({ now, refreshers: { youtube: async () => { throw new PlatformError('Google refresh: invalid_grant', { status: 400, reconnect: true }); } } });
  await tokens.save('etn', 'youtube', { accessToken: 'A', refreshToken: 'R', expiresIn: 1 });
  await assert.rejects(tokens.get('etn', 'youtube'), /reconnected/);
  assert.equal(await tokens.isConnected('etn', 'youtube'), false);
  await assert.rejects(tokens.get('etn', 'youtube'), (e) => e.code === 'NEEDS_RECONNECT');
});

test('refresh is single-flight: a held lock makes the second caller use the winner\'s token', async () => {
  const now = { t: 1_000_000 };
  let calls = 0;
  const { db, tokens } = store({ now, refreshers: { x: async () => { calls += 1; return { accessToken: 'NEW', refreshToken: 'R2', expiresIn: 7200 }; } } });
  await tokens.save('etn', 'x', { accessToken: 'OLD', refreshToken: 'R', expiresIn: 60 });
  // Someone else holds the lock and finishes while we wait.
  await db.collection(TOKENS).doc('etn__x').update({ lockUntil: now.t + 60_000 });
  const winner = makeTokenStore({ db, key: KEY, refreshers: { x: async () => ({ accessToken: 'WINNER', refreshToken: 'RW', expiresIn: 7200 }) }, now: () => now.t, sleep: noSleep });
  let slept = 0;
  const loser = makeTokenStore({
    db, key: KEY, refreshers: { x: async () => { calls += 1; return {}; } }, now: () => now.t,
    sleep: async () => { if (++slept === 1) { await db.collection(TOKENS).doc('etn__x').update({ lockUntil: 0 }); await winner.refresh('etn', 'x', { force: true }); } },
  });
  assert.equal((await loser.get('etn', 'x')).accessToken, 'WINNER');
  assert.equal(calls, 0);
  void tokens;
});

test('maintenance refresh: Instagram inside 15 days of expiry, X/YouTube weekly', () => {
  const day = 86_400_000;
  const now = 100 * day;
  assert.equal(needsMaintenanceRefresh({ platform: 'instagram', accessExpiresAt: now + 10 * day, lastRefreshAt: now - 50 * day }, now), true);
  assert.equal(needsMaintenanceRefresh({ platform: 'instagram', accessExpiresAt: now + 40 * day, lastRefreshAt: now - 20 * day }, now), false);
  assert.equal(needsMaintenanceRefresh({ platform: 'instagram', accessExpiresAt: now + 10 * day, lastRefreshAt: now - 3600_000 }, now), false);
  assert.equal(needsMaintenanceRefresh({ platform: 'instagram', accessExpiresAt: now - 1, lastRefreshAt: now - 70 * day }, now), false);
  assert.equal(needsMaintenanceRefresh({ platform: 'x', accessExpiresAt: 0, lastRefreshAt: now - 8 * day }, now), true);
  assert.equal(needsMaintenanceRefresh({ platform: 'youtube', accessExpiresAt: 0, lastRefreshAt: now - 2 * day }, now), false);
  assert.equal(needsMaintenanceRefresh({ platform: 'x', needsReconnect: true, lastRefreshAt: 0 }, now), false);
});
