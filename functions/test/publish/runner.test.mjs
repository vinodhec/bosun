// The runner with fake publishers: per-platform isolation, retries with backoff, scheduling,
// idempotent re-runs, leases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './fakes.mjs';
import { processPost, POSTS, backoffMs, MAX_ATTEMPTS, summarize, DISABLED_HOLD_MS } from '../../utils/publish/runner.js';
import { createPost } from '../../utils/publish/service.js';
import { validatePostRequest } from '../../utils/publish/validate.js';
import { PlatformError } from '../../utils/publish/http.js';
import { NotReadyYet } from '../../utils/publish/instagram.js';

const T0 = Date.parse('2026-12-15T10:00:00Z');

async function setup(body, { publishers = {}, ensureMedia } = {}) {
  const db = fakeDb();
  const clock = { t: T0 };
  const v = validatePostRequest({ idempotency_key: 'k1', text: 't', caption: 'c', title: 'T', description: 'D', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }], targets: ['x', 'instagram', 'youtube'], ...body }, T0);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const { id } = await createPost(db, { orgId: 'orgA', post: v.post, nowMs: T0 });
  const calls = { x: 0, instagram: 0, youtube: 0, media: 0 };
  const ok = (p) => async ({ save }) => { calls[p] += 1; await save({ platformId: `${p}-id` }); return { platformId: `${p}-id`, url: `https://${p}/1` }; };
  const deps = {
    db, now: () => clock.t, sleep: async () => {}, fetch: null, open: () => [],
    tokens: { get: async () => ({ accessToken: 'at', account: { id: '1', username: 'u' } }) },
    publishers: { x: ok('x'), instagram: ok('instagram'), youtube: ok('youtube'), ...Object.fromEntries(Object.entries(publishers).map(([p, f]) => [p, async (a) => { calls[p] += 1; return f(a); }])) },
    ensureMedia: ensureMedia || (async (post) => { calls.media += 1; return { media: post.media.map((m, i) => ({ ...m, storagePath: `s/${i}`, publicUrl: `https://s/${i}`, bytes: 10, contentType: 'video/mp4' })), thumbnail: null }; }),
  };
  const doc = () => db.raw(POSTS, id);
  return { db, id, deps, clock, calls, doc };
}

test('all three publish; the post succeeds and stops being due', async () => {
  const s = await setup({});
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  const d = s.doc();
  for (const p of ['x', 'instagram', 'youtube']) {
    assert.equal(d.platforms[p].state, 'published');
    assert.equal(d.platforms[p].platformId, `${p}-id`);
  }
  assert.equal(d.nextRunAt, null);
  assert.equal(d.lease, null);
  assert.equal(d.mediaState, 'ready');
  assert.ok(d.purgeAfter > T0);
  assert.deepEqual(await processPost(s.id, s.deps), { claimed: false }); // done posts are not re-run
  assert.deepEqual([s.calls.x, s.calls.instagram, s.calls.youtube, s.calls.media], [1, 1, 1, 1]);
});

test('one platform failing permanently does not block the others', async () => {
  const s = await setup({}, { publishers: { instagram: async () => { throw new PlatformError('Instagram create container: The aspect ratio is not supported.', { status: 400 }); } } });
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'partially_failed');
  const d = s.doc();
  assert.equal(d.platforms.x.state, 'published');
  assert.equal(d.platforms.youtube.state, 'published');
  assert.equal(d.platforms.instagram.state, 'failed');
  assert.match(d.platforms.instagram.error, /aspect ratio/);
});

test('a transient failure retries with exponential backoff, then fails after MAX_ATTEMPTS', async () => {
  const s = await setup({ targets: ['x'] }, { publishers: { x: async () => { throw new PlatformError('X create post: Service Unavailable', { status: 503, retryable: true }); } } });
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    const r = await processPost(s.id, s.deps);
    assert.equal(r.status, 'in_progress');
    const j = s.doc().platforms.x;
    assert.equal(j.state, 'retrying');
    assert.equal(j.attempts, attempt);
    assert.equal(j.nextAttemptAt, s.clock.t + backoffMs(attempt));
    assert.equal(s.doc().nextRunAt, j.nextAttemptAt);
    assert.deepEqual(await processPost(s.id, s.deps), { claimed: true, done: false, status: 'in_progress', nextRunAt: j.nextAttemptAt }); // not due yet: no call
    s.clock.t = j.nextAttemptAt;
  }
  assert.equal(s.calls.x, MAX_ATTEMPTS - 1);
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'failed');
  assert.equal(s.doc().platforms.x.state, 'failed');
  assert.equal(s.calls.x, MAX_ATTEMPTS);
  assert.deepEqual([backoffMs(1), backoffMs(2), backoffMs(3), backoffMs(10)], [60_000, 120_000, 240_000, 1_800_000]);
});

test('a retry after a partial success does not re-post (saved platform id is passed back)', async () => {
  let n = 0;
  const s = await setup({ targets: ['youtube'] }, {
    publishers: {
      youtube: async ({ job, save }) => {
        n += 1;
        if (n === 1) { await save({ platformId: 'vid1' }); throw new PlatformError('YouTube thumbnail: backend error', { status: 500, retryable: true }); }
        assert.equal(job.platformId, 'vid1');
        return { platformId: job.platformId, url: 'https://www.youtube.com/watch?v=vid1' };
      },
    },
  });
  await processPost(s.id, s.deps);
  assert.equal(s.doc().platforms.youtube.state, 'retrying');
  s.clock.t += backoffMs(1);
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  assert.equal(s.doc().platforms.youtube.platformId, 'vid1');
});

test('scheduled: YouTube uploads now as scheduled; X and Instagram wait for publish_at', async () => {
  const publishAt = T0 + 3 * 3600_000;
  const s = await setup({ publish_at: new Date(publishAt).toISOString() }, { publishers: { youtube: async () => ({ platformId: 'v', url: 'u', state: 'scheduled' }) } });
  let r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'in_progress');
  let d = s.doc();
  assert.equal(d.platforms.youtube.state, 'scheduled');
  assert.equal(d.platforms.x.state, 'waiting');
  assert.equal(d.platforms.instagram.state, 'waiting');
  assert.equal(d.nextRunAt, publishAt);
  assert.equal(s.calls.x + s.calls.instagram, 0);
  s.clock.t = publishAt;
  r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  d = s.doc();
  assert.equal(d.platforms.x.state, 'published');
  assert.equal(s.calls.media, 1);
});

test('scheduled X/Instagram-only post copies media at once; a media retry is never earlier than publish_at', async () => {
  const publishAt = T0 + 30 * 60_000;
  const s = await setup({ publish_at: new Date(publishAt).toISOString(), targets: ['x', 'instagram'] }, {
    ensureMedia: async () => { throw new PlatformError('could not download media: HTTP 503', { retryable: true }); },
  });
  await processPost(s.id, s.deps);
  const d = s.doc();
  assert.equal(d.platforms.x.state, 'retrying');
  assert.equal(d.platforms.x.nextAttemptAt, publishAt);
  assert.match(d.platforms.x.error, /^media: could not download/);
});

test('a broken media URL fails every pending platform with the reason', async () => {
  const s = await setup({}, { ensureMedia: async () => { throw new PlatformError('media is "text/html", expected an MP4 or MOV video', { code: 'BAD_MEDIA_TYPE' }); } });
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'failed');
  const d = s.doc();
  for (const p of ['x', 'instagram', 'youtube']) assert.match(d.platforms[p].error, /text\/html/);
  assert.equal(d.status, 'failed');
  assert.equal(d.lease, null);
  assert.equal(summarize(d.platforms).status, 'failed');
});

test('Instagram still processing → re-checked next minute without counting an attempt', async () => {
  let n = 0;
  const s = await setup({ targets: ['instagram'] }, { publishers: { instagram: async () => { n += 1; if (n < 3) throw new NotReadyYet('Instagram is still processing the media'); return { platformId: 'ig1', url: 'https://www.instagram.com/reel/1/' }; } } });
  await processPost(s.id, s.deps);
  let j = s.doc().platforms.instagram;
  assert.equal(j.state, 'processing');
  assert.equal(j.attempts, 0);
  assert.equal(j.waits, 1);
  s.clock.t = j.nextAttemptAt;
  await processPost(s.id, s.deps);
  s.clock.t = s.doc().platforms.instagram.nextAttemptAt;
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  j = s.doc().platforms.instagram;
  assert.equal(j.attempts, 0);
});

test('a run that crashed mid-flight is counted as an attempt and resumed', async () => {
  const s = await setup({ targets: ['x'] });
  await s.db.collection(POSTS).doc(s.id).update({ 'platforms.x.state': 'processing', 'platforms.x.nextAttemptAt': null, mediaState: 'ready' });
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  assert.equal(s.doc().platforms.x.attempts, 1);
});

test('an active lease blocks a second runner', async () => {
  const s = await setup({});
  await s.db.collection(POSTS).doc(s.id).update({ lease: { until: T0 + 60_000, by: 'other' } });
  assert.deepEqual(await processPost(s.id, s.deps), { claimed: false });
  s.clock.t = T0 + 60_001; // expired lease (crashed runner) is taken over
  assert.equal((await processPost(s.id, s.deps)).status, 'succeeded');
});

test('images: YouTube is skipped with its reason and never called', async () => {
  const s = await setup({ media: [{ url: 'https://cdn.example.com/a.jpg', type: 'image' }] });
  const r = await processPost(s.id, s.deps);
  assert.equal(r.status, 'succeeded');
  const d = s.doc();
  assert.equal(d.platforms.youtube.state, 'skipped');
  assert.equal(d.platforms.youtube.reason, 'YouTube needs a video');
  assert.equal(s.calls.youtube, 0);
});

test('a switched-off org: nothing is published or counted, the post is held and resumes when switched on', async () => {
  const s = await setup({});
  let enabled = false;
  s.deps.isEnabled = async (orgId) => { assert.equal(orgId, 'orgA'); return enabled; };
  const held = await processPost(s.id, s.deps);
  assert.equal(held.held, true);
  assert.deepEqual([s.calls.x, s.calls.instagram, s.calls.youtube, s.calls.media], [0, 0, 0, 0]);
  const d = s.doc();
  assert.equal(d.nextRunAt, T0 + DISABLED_HOLD_MS);
  assert.equal(d.lease, null);
  assert.match(d.heldReason, /switched off/);
  assert.equal(d.platforms.x.attempts, 0);
  enabled = true;
  s.clock.t = T0 + DISABLED_HOLD_MS;
  assert.equal((await processPost(s.id, s.deps)).status, 'succeeded');
  assert.equal(s.doc().heldReason, null);
});
