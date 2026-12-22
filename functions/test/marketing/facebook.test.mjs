import test from 'node:test';
import assert from 'node:assert/strict';
import * as FB from '../../utils/publish/facebook.js';
import { validatePostRequest } from '../../utils/publish/validate.js';
import { needsMaintenanceRefresh } from '../../utils/publish/tokens.js';
import { PLATFORMS, PLATFORM_NAMES } from '../../utils/publish/config.js';
import { PUBLISHERS } from '../../utils/publish/service.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { NOW, form } from './helpers.mjs';

const G = `https://graph.facebook.com/${FB.FB_VERSION}`;
const post = (routing, media = [], caption = 'Hello Erode') => ({ caption, text: '', media, routing: { facebook: routing } });
const save = () => { const s = async (p) => Object.assign(s.saved, p); s.saved = {}; return s; };

test('facebook is a publish platform with a name and a publisher', () => {
  assert.ok(PLATFORMS.includes('facebook'));
  assert.equal(PLATFORM_NAMES.facebook, 'Facebook Page');
  assert.equal(PUBLISHERS.facebook, FB.publishFacebook);
});

test('validate routes facebook: text, photo, album, video; skips an empty post', () => {
  const base = { idempotency_key: 'k', targets: ['facebook'] };
  const kind = (b) => validatePostRequest({ ...base, ...b }, NOW).post.routing.facebook;
  assert.deepEqual(kind({ caption: 'hi' }), { run: true, kind: 'text' });
  assert.equal(kind({ media: [{ url: 'https://c.example.com/a.jpg', type: 'image' }] }).kind, 'photo');
  assert.equal(kind({ media: [{ url: 'https://c.example.com/a.jpg', type: 'image' }, { url: 'https://c.example.com/b.jpg', type: 'image' }] }).kind, 'album');
  assert.equal(kind({ media: [{ url: 'https://c.example.com/a.mp4', type: 'video' }] }).kind, 'video');
  assert.equal(kind({}).run, false);
});

test('authorize URL asks for the Page scopes on the pinned version', () => {
  const u = new URL(FB.authorizeUrl({ clientId: 'app', redirectUri: 'https://x.example/oauth/facebook/callback', state: 's' }));
  assert.equal(u.pathname, `/${FB.FB_VERSION}/dialog/oauth`);
  assert.deepEqual(u.searchParams.get('scope').split(','), FB.FB_SCOPES);
  assert.ok(FB.FB_SCOPES.includes('pages_manage_posts'));
});

test('exchangeCode: short -> long-lived -> Page token of the pinned Page', async () => {
  const f = fakeFetch([
    { match: `${G}/oauth/access_token?client_id`, reply: () => json(200, { access_token: 'short' }) },
    { match: `${G}/oauth/access_token?grant_type`, reply: () => json(200, { access_token: 'long' }) },
    { match: `${G}/me/accounts`, reply: () => json(200, { data: [{ id: '1', name: 'A', access_token: 'pa' }, { id: '2', name: 'B', access_token: 'pb' }] }) },
  ]);
  const t = await FB.exchangeCode({ fetch: f, clientId: 'c', clientSecret: 's', redirectUri: 'r', code: 'x', pageId: '2' });
  assert.equal(t.accessToken, 'pb'); assert.deepEqual(t.account, { id: '2', username: 'B' });
  assert.ok(t.expiresIn >= 365 * 24 * 3600, 'Page tokens are stored as not expiring');
  assert.match(f.calls[2].url, /access_token=long/);
});

test('choosePage refuses many Pages without a pin, and a Page not granted', () => {
  const pages = [{ id: '1', access_token: 'a' }, { id: '2', access_token: 'b' }];
  assert.throws(() => FB.choosePage(pages), /2 Pages/);
  assert.throws(() => FB.choosePage(pages, '9'), /does not manage/);
  assert.throws(() => FB.choosePage([]), /no Page/);
  assert.equal(FB.choosePage([pages[0]]).id, '1');
});

test('Page tokens never refresh: maintenance skips them, a refresh means reconnect', async () => {
  assert.equal(needsMaintenanceRefresh({ platform: 'facebook', lastRefreshAt: 0, accessExpiresAt: NOW * 2 }, NOW), false);
  await assert.rejects(() => FB.refreshToken(), (e) => e.reconnect === true);
});

test('publish text, photo and video to the right edges', async () => {
  const f = fakeFetch([
    { method: 'POST', match: `${G}/55/feed`, reply: () => json(200, { id: '55_1' }) },
    { method: 'POST', match: `${G}/55/photos`, reply: () => json(200, { id: 'ph', post_id: '55_2' }) },
    { method: 'POST', match: `https://graph-video.facebook.com/${FB.FB_VERSION}/55/videos`, reply: () => json(200, { id: 'v1' }) },
  ]);
  const acct = { id: '55' };
  const s1 = save();
  assert.deepEqual(await FB.publishFacebook({ fetch: f, post: post({ kind: 'text' }), job: {}, accessToken: 'T', account: acct, save: s1 }), { platformId: '55_1', url: 'https://www.facebook.com/55_1' });
  assert.equal(form(f.calls[0]).message, 'Hello Erode');
  const r2 = await FB.publishFacebook({ fetch: f, post: post({ kind: 'photo' }, [{ publicUrl: 'https://cdn/a.jpg' }]), job: {}, accessToken: 'T', account: acct, save: save() });
  assert.equal(r2.platformId, '55_2'); assert.equal(form(f.calls[1]).url, 'https://cdn/a.jpg');
  const r3 = await FB.publishFacebook({ fetch: f, post: post({ kind: 'video' }, [{ publicUrl: 'https://cdn/v.mp4' }]), job: {}, accessToken: 'T', account: acct, save: save() });
  assert.equal(r3.platformId, 'v1'); assert.equal(form(f.calls[2]).file_url, 'https://cdn/v.mp4');
});

test('album: unpublished photos then one feed post; a retry reuses uploaded photos and never re-posts', async () => {
  let n = 0;
  const f = fakeFetch([
    { method: 'POST', match: `${G}/55/photos`, reply: () => json(200, { id: `p${++n}` }) },
    { method: 'POST', match: `${G}/55/feed`, reply: () => json(200, { id: '55_9' }) },
  ]);
  const media = [{ publicUrl: 'https://cdn/a.jpg' }, { publicUrl: 'https://cdn/b.jpg' }];
  const s = save();
  const r = await FB.publishFacebook({ fetch: f, post: post({ kind: 'album' }, media), job: { childIds: ['p0'] }, accessToken: 'T', account: { id: '55' }, save: s });
  assert.equal(r.platformId, '55_9');
  assert.equal(f.calls.length, 2, 'only the missing photo was uploaded');
  assert.equal(form(f.calls[0]).published, 'false');
  assert.deepEqual(JSON.parse(form(f.calls[1]).attached_media), [{ media_fbid: 'p0' }, { media_fbid: 'p1' }]);
  const again = await FB.publishFacebook({ fetch: f, post: post({ kind: 'album' }, media), job: { platformId: '55_9', url: 'u' }, accessToken: 'T', account: { id: '55' }, save: s });
  assert.equal(again.platformId, '55_9'); assert.equal(f.calls.length, 2);
});
