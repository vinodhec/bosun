// X, YouTube and Instagram clients against a scripted fetch — no network, no real credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fakeFetch, json, noSleep } from './fakes.mjs';
import * as X from '../../utils/publish/x.js';
import * as YT from '../../utils/publish/youtube.js';
import * as IG from '../../utils/publish/instagram.js';
import { PlatformError } from '../../utils/publish/http.js';

const bytesOf = (n, fill = 1) => Buffer.alloc(n, fill);
const opener = (buf) => () => Readable.from([buf.subarray(0, Math.floor(buf.length / 2)), buf.subarray(Math.floor(buf.length / 2))]);

// ── X ─────────────────────────────────────────────────────────────────────────────────────────

test('X authorize URL carries PKCE S256, scopes and the registered redirect', () => {
  const u = new URL(X.authorizeUrl({ clientId: 'cid', redirectUri: 'https://practicethedeal.com/oauth/x/callback', state: 's1', codeChallenge: 'ch' }));
  assert.equal(u.origin + u.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'tweet.read tweet.write users.read media.write offline.access');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://practicethedeal.com/oauth/x/callback');
});

test('X code exchange uses Basic auth and the PKCE verifier', async () => {
  const f = fakeFetch([{ method: 'POST', match: X.X_TOKEN_URL, reply: () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 7200, scope: 'tweet.write' }) }]);
  const t = await X.exchangeCode({ fetch: f, clientId: 'cid', clientSecret: 'sec', redirectUri: 'r', code: 'c', codeVerifier: 'v' });
  assert.deepEqual(t, { accessToken: 'at', refreshToken: 'rt', expiresIn: 7200, scope: 'tweet.write' });
  assert.equal(f.calls[0].headers.Authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
  const form = new URLSearchParams(f.calls[0].body);
  assert.equal(form.get('code_verifier'), 'v');
  assert.equal(form.get('grant_type'), 'authorization_code');
});

test('X refresh failure with 400 marks the connection for reconnect', async () => {
  const f = fakeFetch([{ method: 'POST', match: X.X_TOKEN_URL, reply: () => json(400, { error: 'invalid_request', error_description: 'Value passed for the token was invalid.' }) }]);
  await assert.rejects(X.refreshToken({ fetch: f, clientId: 'c', clientSecret: 's', refreshToken: 'old' }), (e) => e.reconnect === true && /invalid/.test(e.message));
});

test('X image post: chunked upload then a post with the media id', async () => {
  const f = fakeFetch([
    { method: 'POST', match: `${X.X_API}/media/upload/initialize`, reply: () => ({ data: { id: 'm1' } }) },
    { method: 'POST', match: `${X.X_API}/media/upload/m1/append`, reply: () => new Response(null, { status: 204 }) },
    { method: 'POST', match: `${X.X_API}/media/upload/m1/finalize`, reply: () => ({ data: { id: 'm1' } }) },
    { method: 'POST', match: `${X.X_API}/tweets`, reply: (r) => ({ data: { id: '1799', text: JSON.parse(r.body).text } }) },
  ]);
  const saved = [];
  const img = { type: 'image', contentType: 'image/jpeg', bytes: 1000, storagePath: 'p/0.jpg' };
  const r = await X.publishX({ fetch: f, post: { text: 'செய்தி', media: [img] }, job: {}, accessToken: 'at', account: { username: 'etnnewstamil' }, open: () => opener(bytesOf(1000))(), save: async (p) => saved.push(p), sleep: noSleep });
  assert.deepEqual(r, { platformId: '1799', url: 'https://x.com/etnnewstamil/status/1799' });
  const init = JSON.parse(f.calls[0].body);
  assert.deepEqual(init, { media_type: 'image/jpeg', total_bytes: 1000, media_category: 'tweet_image' });
  assert.equal(f.calls[1].body.segment_index, '0');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { text: 'செய்தி', media: { media_ids: ['m1'] } });
  assert.deepEqual(saved, [{ platformId: '1799', url: r.url }]);
});

test('X video: 9 MB goes in 3 chunks and processing is polled until it succeeds', async () => {
  let polls = 0;
  const f = fakeFetch([
    { method: 'POST', match: `${X.X_API}/media/upload/initialize`, reply: () => ({ data: { id: 'v1' } }) },
    { method: 'POST', match: `${X.X_API}/media/upload/v1/append`, reply: () => new Response(null, { status: 204 }) },
    { method: 'POST', match: `${X.X_API}/media/upload/v1/finalize`, reply: () => ({ data: { id: 'v1', processing_info: { state: 'pending', check_after_secs: 1 } } }) },
    { method: 'GET', match: `${X.X_API}/media/upload?media_id=v1&command=STATUS`, reply: () => ({ data: { processing_info: { state: ++polls < 2 ? 'in_progress' : 'succeeded' } } }) },
  ]);
  const item = { type: 'video', contentType: 'video/mp4', bytes: 9 * 1024 * 1024 };
  const id = await X.uploadMedia({ fetch: f, accessToken: 'at', item, open: opener(bytesOf(item.bytes)), sleep: noSleep });
  assert.equal(id, 'v1');
  const appends = f.calls.filter((c) => c.url.endsWith('/append'));
  assert.deepEqual(appends.map((c) => c.body.segment_index), ['0', '1', '2']);
  assert.deepEqual(appends.map((c) => c.body.media.length), [4194304, 4194304, 1048576]);
  assert.equal(JSON.parse(f.calls[0].body).media_category, 'tweet_video');
  assert.equal(polls, 2);
});

test('X refuses an over-size image before calling the API', async () => {
  const f = fakeFetch([]);
  await assert.rejects(X.uploadMedia({ fetch: f, accessToken: 'at', item: { contentType: 'image/png', bytes: 6 * 1024 * 1024 }, open: () => [] }), /X allows 5 MB/);
  assert.equal(f.calls.length, 0);
});

test('X 429 and 503 are retryable; 403 is not', async () => {
  for (const [status, retryable] of [[429, true], [503, true], [403, false]]) {
    const f = fakeFetch([{ method: 'POST', match: `${X.X_API}/tweets`, reply: () => json(status, { title: 'Forbidden', detail: 'You are not allowed to create a Tweet with duplicate content.' }) }]);
    await assert.rejects(X.createPost({ fetch: f, accessToken: 'at', text: 'hi' }), (e) => e instanceof PlatformError && e.retryable === retryable && e.status === status);
  }
});

test('X does not post twice when the job already has a post id', async () => {
  const f = fakeFetch([]);
  const r = await X.publishX({ fetch: f, post: { text: 'x', media: [] }, job: { platformId: '5', url: 'u' }, accessToken: 'at', open: null, save: null });
  assert.deepEqual(r, { platformId: '5', url: 'u' });
  assert.equal(f.calls.length, 0);
});

// ── YouTube ───────────────────────────────────────────────────────────────────────────────────

test('YouTube authorize URL asks for offline access with consent and youtube.upload only', () => {
  const u = new URL(YT.authorizeUrl({ clientId: 'g', redirectUri: 'https://practicethedeal.com/oauth/youtube/callback', state: 's' }));
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'consent');
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.upload');
});

test('YouTube video resource: News & Politics, Tamil, public or private+publishAt', () => {
  const now = YT.videoResource({ title: 'T', description: 'D', tags: ['a'], publishAtMs: null });
  assert.deepEqual(now.snippet, { title: 'T', description: 'D', categoryId: '25', defaultLanguage: 'ta', tags: ['a'] });
  assert.equal(now.status.privacyStatus, 'public');
  assert.equal(now.status.publishAt, undefined);
  const later = YT.videoResource({ title: 'T', description: '', tags: [], publishAtMs: Date.parse('2026-12-20T13:00:00Z') });
  assert.equal(later.status.privacyStatus, 'private');
  assert.equal(later.status.publishAt, '2026-12-20T13:00:00.000Z');
  assert.equal(later.snippet.tags, undefined);
});

test('YouTube code exchange without a refresh token is refused', async () => {
  const f = fakeFetch([{ method: 'POST', match: YT.GOOGLE_TOKEN_URL, reply: () => ({ access_token: 'a', expires_in: 3599 }) }]);
  await assert.rejects(YT.exchangeCode({ fetch: f, clientId: 'c', clientSecret: 's', redirectUri: 'r', code: 'x' }), /no refresh token/);
});

test('YouTube refresh keeps the existing refresh token; invalid_grant means reconnect', async () => {
  const ok = fakeFetch([{ method: 'POST', match: YT.GOOGLE_TOKEN_URL, reply: () => ({ access_token: 'new', expires_in: 3599 }) }]);
  assert.equal((await YT.refreshToken({ fetch: ok, clientId: 'c', clientSecret: 's', refreshToken: 'keep' })).refreshToken, 'keep');
  const bad = fakeFetch([{ method: 'POST', match: YT.GOOGLE_TOKEN_URL, reply: () => json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) }]);
  await assert.rejects(YT.refreshToken({ fetch: bad, clientId: 'c', clientSecret: 's', refreshToken: 'old' }), (e) => e.reconnect && /invalid_grant: Token has been expired/.test(e.message));
});

test('YouTube resumable upload: 8 MiB chunks with Content-Range, 308 in between, then thumbnail', async () => {
  const size = 8 * 1024 * 1024 + 500;
  const f = fakeFetch([
    { method: 'POST', match: `${YT.YT_UPLOAD_URL}?uploadType=resumable`, reply: () => new Response(null, { status: 200, headers: { location: 'https://upload.example/session/1' } }) },
    { method: 'PUT', match: 'https://upload.example/session/1', times: 1, reply: () => new Response(null, { status: 308, headers: { range: 'bytes=0-8388607' } }) },
    { method: 'PUT', match: 'https://upload.example/session/1', reply: () => ({ id: 'vid123', status: { uploadStatus: 'uploaded' } }) },
    { method: 'POST', match: YT.YT_THUMBNAIL_URL, reply: () => ({ items: [] }) },
  ]);
  const saved = [];
  const video = { type: 'video', contentType: 'video/mp4', bytes: size };
  const thumb = { type: 'image', contentType: 'image/jpeg', bytes: 10 };
  const post = { title: 'T', description: 'D', tags: [], publishAtMs: Date.parse('2026-12-20T13:00:00Z'), media: [video], thumbnail: thumb };
  const open = (it) => (it === thumb ? Readable.from([bytesOf(10)]) : opener(bytesOf(size))());
  const r = await YT.publishYouTube({ fetch: f, post, job: {}, accessToken: 'at', open, save: async (p) => saved.push(p) });
  assert.deepEqual(r, { platformId: 'vid123', url: 'https://www.youtube.com/watch?v=vid123', warning: null, state: 'scheduled' });
  const start = f.calls[0];
  assert.equal(start.headers['X-Upload-Content-Length'], String(size));
  assert.equal(JSON.parse(start.body).status.privacyStatus, 'private');
  const puts = f.calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => c.headers['Content-Range']), [`bytes 0-8388607/${size}`, `bytes 8388608-${size - 1}/${size}`]);
  assert.match(f.calls.at(-1).url, /videoId=vid123/);
  assert.deepEqual(saved, [{ platformId: 'vid123', url: r.url }, { thumbnailSet: true }]);
});

test('YouTube thumbnail failure is a warning, not a failure; a retry does not re-upload', async () => {
  const f = fakeFetch([{ method: 'POST', match: YT.YT_THUMBNAIL_URL, reply: () => json(403, { error: { message: 'The authenticated user doesnt have permissions to upload and set custom video thumbnails.' } }) }]);
  const thumb = { contentType: 'image/jpeg', bytes: 10 };
  const r = await YT.publishYouTube({ fetch: f, post: { media: [{ type: 'video' }], thumbnail: thumb, publishAtMs: null }, job: { platformId: 'v9' }, accessToken: 'at', open: () => Readable.from([bytesOf(10)]), save: async () => {} });
  assert.equal(r.state, 'published');
  assert.match(r.warning, /thumbnail not set: YouTube thumbnail: The authenticated user/);
  assert.equal(f.calls.length, 1);
});

// ── Instagram ─────────────────────────────────────────────────────────────────────────────────

const G = `${IG.IG_GRAPH}/${IG.IG_VERSION}`;

test('Instagram code → short-lived → long-lived token; the "#_" suffix is stripped', async () => {
  const f = fakeFetch([
    { method: 'POST', match: IG.IG_TOKEN_URL, reply: () => ({ data: [{ access_token: 'short', user_id: 1784, permissions: 'instagram_business_basic' }] }) },
    { method: 'GET', match: `${IG.IG_GRAPH}/access_token?`, reply: () => ({ access_token: 'long', token_type: 'bearer', expires_in: 5183944 }) },
  ]);
  const t = await IG.exchangeCode({ fetch: f, clientId: 'ig', clientSecret: 's', redirectUri: 'r', code: 'abc#_' });
  assert.deepEqual(t, { accessToken: 'long', refreshToken: null, expiresIn: 5183944, userId: '1784' });
  assert.equal(new URLSearchParams(f.calls[0].body).get('code'), 'abc');
  assert.equal(new URL(f.calls[1].url).searchParams.get('grant_type'), 'ig_exchange_token');
});

test('Instagram refresh uses ig_refresh_token', async () => {
  const f = fakeFetch([{ method: 'GET', match: `${IG.IG_GRAPH}/refresh_access_token?`, reply: () => ({ access_token: 'long2', expires_in: 5184000 }) }]);
  const t = await IG.refreshToken({ fetch: f, accessToken: 'long' });
  assert.equal(t.accessToken, 'long2');
  assert.equal(new URL(f.calls[0].url).searchParams.get('grant_type'), 'ig_refresh_token');
});

test('Instagram Reel: REELS container, wait for FINISHED, publish, permalink', async () => {
  let checks = 0;
  const f = fakeFetch([
    { method: 'POST', match: `${G}/1784/media_publish`, reply: () => ({ id: '9001' }) },
    { method: 'POST', match: `${G}/1784/media`, reply: () => ({ id: 'c1' }) },
    { method: 'GET', match: `${G}/c1?`, reply: () => ({ status_code: ++checks < 3 ? 'IN_PROGRESS' : 'FINISHED' }) },
    { method: 'GET', match: `${G}/9001?`, reply: () => ({ permalink: 'https://www.instagram.com/reel/XYZ/' }) },
  ]);
  const saved = [];
  const post = { caption: 'cap', routing: { instagram: { kind: 'reel' } }, media: [{ type: 'video', bytes: 1000, publicUrl: 'https://storage/v.mp4' }] };
  const r = await IG.publishInstagram({ fetch: f, post, job: {}, accessToken: 'tok', account: { id: '1784' }, save: async (p) => saved.push(p), sleep: noSleep });
  assert.deepEqual(r, { platformId: '9001', url: 'https://www.instagram.com/reel/XYZ/' });
  const form = new URLSearchParams(f.calls[0].body);
  assert.equal(form.get('media_type'), 'REELS');
  assert.equal(form.get('video_url'), 'https://storage/v.mp4');
  assert.equal(form.get('caption'), 'cap');
  assert.deepEqual(saved[0], { containerId: 'c1', childIds: [] });
  assert.equal(new URLSearchParams(f.calls.find((c) => c.url.endsWith('/media_publish')).body).get('creation_id'), 'c1');
});

test('Instagram carousel: child containers (JPEG copies), then a CAROUSEL container', async () => {
  let n = 0;
  const f = fakeFetch([
    { method: 'POST', match: `${G}/1784/media_publish`, reply: () => ({ id: '9002' }) },
    { method: 'POST', match: `${G}/1784/media`, reply: () => ({ id: `k${++n}` }) },
    { method: 'GET', match: /\/k\d\?/, reply: () => ({ status_code: 'FINISHED' }) },
    { method: 'GET', match: `${G}/9002?`, reply: () => json(500, {}) },
  ]);
  const media = [
    { type: 'image', bytes: 10, publicUrl: 'https://s/0.jpg' },
    { type: 'image', bytes: 10, publicUrl: 'https://s/1.png', igUrl: 'https://s/1.ig.jpg', igBytes: 9 },
  ];
  const r = await IG.publishInstagram({ fetch: f, post: { caption: 'c', routing: { instagram: { kind: 'carousel' } }, media }, job: {}, accessToken: 't', account: { id: '1784' }, save: async () => {}, sleep: noSleep });
  assert.deepEqual(r, { platformId: '9002', url: null }); // permalink failure does not fail the publish
  const creates = f.calls.filter((c) => c.url === `${G}/1784/media`).map((c) => Object.fromEntries(new URLSearchParams(c.body)));
  assert.equal(creates[0].image_url, 'https://s/0.jpg');
  assert.equal(creates[1].image_url, 'https://s/1.ig.jpg');
  assert.equal(creates[1].is_carousel_item, 'true');
  assert.equal(creates[2].media_type, 'CAROUSEL');
  assert.equal(creates[2].children, 'k1,k2');
});

test('Instagram still processing at the deadline → NotReadyYet (container kept for next time)', async () => {
  const f = fakeFetch([{ method: 'GET', match: `${G}/c7?`, reply: () => ({ status_code: 'IN_PROGRESS' }) }]);
  const post = { caption: 'c', routing: { instagram: { kind: 'reel' } }, media: [{ type: 'video', bytes: 1, publicUrl: 'u' }] };
  await assert.rejects(IG.publishInstagram({ fetch: f, post, job: { containerId: 'c7' }, accessToken: 't', account: { id: '1784' }, save: async () => {}, sleep: noSleep, maxWaitMs: -1 }), IG.NotReadyYet);
  assert.ok(f.calls.every((c) => !c.url.endsWith('/media')), 'no new container is created');
});

test('Instagram container ERROR fails with the platform status text', async () => {
  const f = fakeFetch([{ method: 'GET', match: `${G}/c8?`, reply: () => ({ status_code: 'ERROR', status: 'Error: Media upload has failed with error code 2207026' }) }]);
  const post = { caption: 'c', routing: { instagram: { kind: 'reel' } }, media: [{ type: 'video', bytes: 1, publicUrl: 'u' }] };
  await assert.rejects(IG.publishInstagram({ fetch: f, post, job: { containerId: 'c8' }, accessToken: 't', account: { id: '1784' }, save: async () => {}, sleep: noSleep }), (e) => e instanceof PlatformError && !e.retryable && /2207026/.test(e.message));
});

test('Instagram refuses an image over 8 MB before calling the API', async () => {
  const f = fakeFetch([]);
  const post = { caption: 'c', routing: { instagram: { kind: 'image' } }, media: [{ type: 'image', bytes: 9 * 1024 * 1024, publicUrl: 'u' }] };
  await assert.rejects(IG.publishInstagram({ fetch: f, post, job: {}, accessToken: 't', account: { id: '1' }, save: async () => {}, sleep: noSleep }), /Instagram allows 8 MB/);
  assert.equal(f.calls.length, 0);
});
