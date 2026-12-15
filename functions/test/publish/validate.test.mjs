import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePostRequest, xWeightedLength, countHashtags, youtubeTagsLength, SKIP_REASONS } from '../../utils/publish/validate.js';

const NOW = Date.parse('2026-12-15T10:00:00Z');
const base = (over = {}) => ({
  idempotency_key: 'cms-1', text: 'Breaking', caption: 'cap', title: 'Title', description: 'Desc', tags: ['news'],
  media: [{ url: 'https://cdn.example.com/a.mp4', type: 'video' }], targets: ['x', 'instagram', 'youtube'], ...over,
});
const fields = (r) => r.errors.map((e) => e.field);

test('video routes to X video, Instagram Reel and YouTube', () => {
  const r = validatePostRequest(base(), NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(r.post.routing, { x: { run: true, kind: 'video' }, instagram: { run: true, kind: 'reel' }, youtube: { run: true, kind: 'video' } });
});

test('images route to X and an Instagram carousel; YouTube is skipped', () => {
  const media = [1, 2, 3].map((i) => ({ url: `https://cdn.example.com/${i}.jpg`, type: 'image' }));
  const r = validatePostRequest(base({ media }), NOW);
  assert.equal(r.ok, true);
  assert.equal(r.post.routing.instagram.kind, 'carousel');
  assert.deepEqual(r.post.routing.youtube, { run: false, reason: SKIP_REASONS.youtubeNeedsVideo });
  const one = validatePostRequest(base({ media: media.slice(0, 1) }), NOW);
  assert.equal(one.post.routing.instagram.kind, 'image');
});

test('no media: X text post, Instagram and YouTube skipped', () => {
  const r = validatePostRequest(base({ media: [] }), NOW);
  assert.equal(r.ok, true);
  assert.equal(r.post.routing.x.run, true);
  assert.equal(r.post.routing.instagram.run, false);
  assert.equal(r.post.routing.youtube.run, false);
});

test('X counts URLs as 23 and emoji as 2; Tamil letters as 1', () => {
  assert.equal(xWeightedLength('hi https://example.com/very/long/path?x=1'), 3 + 23);
  assert.equal(xWeightedLength('👍🏽'), 2);
  assert.equal(xWeightedLength('தமிழ்'), [...'தமிழ்'].length);
  const tamil280 = 'த'.repeat(280);
  assert.equal(validatePostRequest(base({ text: tamil280 }), NOW).ok, true);
  const r = validatePostRequest(base({ text: 'a'.repeat(281) }), NOW);
  assert.equal(r.ok, false);
  assert.match(r.errors[0].message, /281 characters.*280/);
});

test('X takes at most 4 images; a post takes at most 10', () => {
  const imgs = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://c.example.com/${i}.jpg`, type: 'image' }));
  const five = validatePostRequest(base({ media: imgs(5) }), NOW);
  assert.equal(five.ok, false);
  assert.match(five.errors[0].message, /X takes at most 4 images/);
  assert.equal(validatePostRequest(base({ media: imgs(5), targets: ['instagram'] }), NOW).ok, true);
  assert.equal(validatePostRequest(base({ media: imgs(11), targets: ['instagram'] }), NOW).ok, false);
});

test('mixed media and two videos are refused', () => {
  const mixed = validatePostRequest(base({ media: [{ url: 'https://c.example.com/a.jpg', type: 'image' }, { url: 'https://c.example.com/a.mp4', type: 'video' }] }), NOW);
  assert.ok(fields(mixed).includes('media'));
  const two = validatePostRequest(base({ media: [{ url: 'https://c.example.com/a.mp4', type: 'video' }, { url: 'https://c.example.com/b.mp4', type: 'video' }] }), NOW);
  assert.ok(two.errors.some((e) => /one video/.test(e.message)));
});

test('Instagram caption length and hashtag count', () => {
  assert.equal(validatePostRequest(base({ caption: 'x'.repeat(2201) }), NOW).ok, false);
  const tags31 = Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(' ');
  const r = validatePostRequest(base({ caption: tags31 }), NOW);
  assert.match(r.errors[0].message, /31 hashtags/);
  assert.equal(countHashtags('#தமிழ் #news #a_b'), 3);
});

test('YouTube title, description bytes (Tamil = 3 bytes), angle brackets, tags', () => {
  assert.equal(validatePostRequest(base({ title: 'x'.repeat(101) }), NOW).ok, false);
  assert.equal(validatePostRequest(base({ title: '' }), NOW).ok, false);
  const tamil = validatePostRequest(base({ description: 'த'.repeat(1700) }), NOW);
  assert.equal(tamil.ok, false);
  assert.match(tamil.errors[0].message, /5100 bytes/);
  assert.equal(validatePostRequest(base({ title: 'a <b>' }), NOW).ok, false);
  assert.equal(youtubeTagsLength(['a b', 'c']), 5 + 1 + 1);
  assert.equal(validatePostRequest(base({ tags: Array.from({ length: 60 }, (_, i) => `tag number ${i}`) }), NOW).ok, false);
});

test('YouTube limits are not applied when YouTube is skipped', () => {
  const r = validatePostRequest(base({ title: '', media: [{ url: 'https://c.example.com/a.jpg', type: 'image' }] }), NOW);
  assert.equal(r.ok, true);
});

test('publish_at needs a timezone, must not be in the past; near-now means now', () => {
  assert.ok(fields(validatePostRequest(base({ publish_at: '2026-12-20T10:00:00' }), NOW)).includes('publish_at'));
  assert.ok(fields(validatePostRequest(base({ publish_at: '2026-12-14T10:00:00Z' }), NOW)).includes('publish_at'));
  assert.equal(validatePostRequest(base({ publish_at: '2026-12-20T18:30:00+05:30' }), NOW).post.publishAtMs, Date.parse('2026-12-20T13:00:00Z'));
  assert.equal(validatePostRequest(base({ publish_at: '2026-12-15T10:00:30Z' }), NOW).post.publishAtMs, null);
});

test('required fields and bad input give field-level errors', () => {
  const r = validatePostRequest({ targets: ['facebook'], media: [{ url: 'http://insecure', type: 'gif' }] }, NOW);
  assert.equal(r.ok, false);
  const f = fields(r);
  for (const k of ['idempotency_key', 'targets', 'media[0].url', 'media[0].type']) assert.ok(f.includes(k), k);
  assert.equal(validatePostRequest(null, NOW).ok, false);
  assert.ok(fields(validatePostRequest(base({ thumbnail_url: 'https://c.example.com/t.jpg', media: [{ url: 'https://c.example.com/a.jpg', type: 'image' }] }), NOW)).includes('thumbnail_url'));
});
