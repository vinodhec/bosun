// Auto thumbnails: frame choice, Tamil title drawing, the media step (client thumbnail wins,
// auto_thumbnail:false, failures are warnings), the Instagram Reel cover and the YouTube Short wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { fakeBucket, fakeFetch, noSleep } from './fakes.mjs';
import * as T from '../../utils/publish/thumbnail.js';
import { ensureMediaCopied } from '../../utils/publish/media.js';
import { validatePostRequest } from '../../utils/publish/validate.js';
import * as YT from '../../utils/publish/youtube.js';
import * as IG from '../../utils/publish/instagram.js';
import { NotReadyYet } from '../../utils/publish/instagram.js';
import { PALETTES } from '../../utils/studio/catalogue.js';
import { fontsReady, FAMILY_TA } from '../../utils/studio/fonts.js';

const NOW = Date.parse('2026-12-16T10:00:00Z');
const G = `${IG.IG_GRAPH}/${IG.IG_VERSION}`;

test('probe parsing: duration, size, and phone rotation swapping width and height', () => {
  const banner = 'Duration: 00:00:31.60, start: 0.0\n  Stream #0:0[0x1](und): Video: h264 (High), yuv420p(tv), 1080x1920 [SAR 1:1 DAR 9:16], 25 fps';
  assert.deepEqual(T.parseProbe(banner), { durationSec: 31.6, width: 1080, height: 1920 });
  const rotated = 'Duration: 00:01:00.00\n Stream #0:0: Video: h264, yuv420p, 1920x1080, 30 fps\n    Side data:\n      displaymatrix: rotation of -90.00 degrees';
  assert.deepEqual(T.parseProbe(rotated), { durationSec: 60, width: 1080, height: 1920 });
});

test('frame offsets start about a fifth in, never at the first frame, and stay inside the video', () => {
  assert.deepEqual(T.frameOffsets(30), [6, 12, 18, 1]);
  for (const t of T.frameOffsets(2)) assert.ok(t > 0 && t <= 1.7, String(t));
  assert.ok(T.frameOffsets(0).every((t) => t > 0));
});

test('Shorts are vertical and at most 3 minutes', () => {
  assert.equal(T.isShortVideo({ width: 1080, height: 1920, durationSec: 31 }), true);
  assert.equal(T.isShortVideo({ width: 1080, height: 1920, durationSec: 181 }), false);
  assert.equal(T.isShortVideo({ width: 1920, height: 1080, durationSec: 30 }), false);
  assert.equal(T.isShortVideo({ type: 'video' }), false);
});

test('the title comes from title, else the first caption line without hashtags', () => {
  assert.equal(T.thumbnailTitle({ title: 'தலைப்பு' }), 'தலைப்பு');
  assert.equal(T.thumbnailTitle({ caption: '\nமுதல் வரி #news\nஇரண்டாம்' }), 'முதல் வரி');
});

/** A scripted ffmpeg: the probe banner, then PNG frames from `frames` (one per call). */
function scriptedFfmpeg({ banner, frames }) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args.length === 2 && args[0] === '-i') return { ok: false, stderr: banner };
    const out = args.at(-1);
    const colour = frames[Math.min(frames.length - 1, calls.filter((a) => a.includes('-frames:v')).length - 1)];
    const c = createCanvas(108, 192);
    const g = c.getContext('2d');
    if (colour === 'pattern') {
      for (let i = 0; i < 12; i++) { g.fillStyle = `hsl(${i * 30}, 80%, 50%)`; g.fillRect(0, i * 16, 108, 16); }
    } else { g.fillStyle = colour; g.fillRect(0, 0, 108, 192); }
    await fs.writeFile(out, c.encodeSync('png'));
    return { ok: true, stderr: '' };
  };
  run.calls = calls;
  return run;
}

test('a black frame is skipped for the next offset (ffmpeg mocked)', async () => {
  const run = scriptedFfmpeg({ banner: 'Duration: 00:00:30.00\n Stream #0:0: Video: h264, 1080x1920', frames: ['#000000', 'pattern'] });
  const r = await T.makeAutoThumbnail({ source: 'https://bucket/v.mp4', title: 'செய்தி', run });
  assert.equal(r.offsetSec, 12); // 6 s was black → 12 s
  assert.deepEqual([r.width, r.height], [1080, 1920]);
  const seeks = run.calls.filter((a) => a.includes('-ss')).map((a) => a[a.indexOf('-ss') + 1]);
  assert.deepEqual(seeks, ['6.00', '12.00']);
  assert.ok(run.calls.every((a) => a.includes('https://bucket/v.mp4')));
});

test('a landscape video gets a 16:9 thumbnail', async () => {
  const run = scriptedFfmpeg({ banner: 'Duration: 00:05:00.00\n Stream #0:0: Video: h264, 1920x1080', frames: ['pattern'] });
  const r = await T.makeAutoThumbnail({ source: 'x.mp4', title: 'Headline', run });
  assert.deepEqual([r.width, r.height], [1280, 720]);
  const img = await loadImage(r.jpeg);
  assert.deepEqual([img.width, img.height], [1280, 720]);
});

test('Tamil title renders with the bundled Tamil font (real ffmpeg, real canvas)', async () => {
  assert.ok(fontsReady());
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumbtest-'));
  try {
    const src = path.join(dir, 'v.mp4');
    // 1 s of black, then a colour test pattern: the black first second must not be chosen.
    const { default: ffmpegPath } = await import('ffmpeg-static');
    const { execFileSync } = await import('node:child_process');
    execFileSync(ffmpegPath, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=180x320:d=1', '-f', 'lavfi', '-i', 'testsrc2=s=180x320:d=4',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', src]);
    const title = 'உச்ச நீதிமன்றம் கடும் அதிருப்தி: அரசு மெளனம் காப்பது ஏன்?';
    const r = await T.makeAutoThumbnail({ source: src, title, style: { palette: PALETTES.red, brandName: 'செய்திகள்' } });
    assert.ok(r.offsetSec >= 1, `offset ${r.offsetSec}`);
    assert.equal(Math.round(r.durationSec), 5);
    const img = await loadImage(r.jpeg);
    assert.deepEqual([img.width, img.height], [1080, 1920]);
    assert.ok(T.goodFrame(T.frameStats(img)));
    if (process.env.THUMB_OUT) await fs.writeFile(process.env.THUMB_OUT, r.jpeg);
    // Tamil shapes in the Tamil face: its advance differs from the Latin-only fallback's (tofu boxes).
    const g = createCanvas(10, 10).getContext('2d');
    g.font = `bold 60px ${FAMILY_TA}`;
    const ta = g.measureText('நீதிமன்றம்').width;
    g.font = 'bold 60px "Noto Sans"';
    const tofu = g.measureText('நீதிமன்றம்').width;
    assert.ok(ta > 100 && Math.abs(ta - tofu) > 5, `${ta} vs ${tofu}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ── the media step ──────────────────────────────────────────────────────────────────────────────

const VIDEO_BYTES = Buffer.alloc(64, 7);
const videoFetch = (extra = []) => fakeFetch([
  { method: 'GET', match: 'https://cdn.example.com/v.mp4', reply: () => new Response(VIDEO_BYTES, { headers: { 'content-type': 'video/mp4' } }) },
  ...extra,
]);
function postFor(body) {
  const v = validatePostRequest({ idempotency_key: 'k', caption: 'c', title: 'தலைப்பு', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }], targets: ['instagram', 'youtube'], ...body }, NOW);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  return { id: 'pst_1', orgId: 'orgA', ...v.post };
}
const jpeg = () => { const c = createCanvas(9, 16); c.getContext('2d').fillRect(0, 0, 9, 16); return c.encodeSync('jpeg'); };
const stubThumbs = () => {
  const s = { made: 0, probed: 0 };
  s.make = async (post, video) => { s.made += 1; assert.ok(video.publicUrl); return { jpeg: jpeg(), width: 1080, height: 1920, offsetSec: 6, durationSec: 30, video: { width: 1080, height: 1920 } }; };
  s.probe = async () => { s.probed += 1; return { width: 1080, height: 1920, durationSec: 30 }; };
  return s;
};

test('no thumbnail_url: an auto thumbnail is stored and the video size is recorded', async () => {
  const bucket = fakeBucket();
  const thumbs = stubThumbs();
  const r = await ensureMediaCopied({ fetch: videoFetch(), bucket, post: postFor({}), thumbs });
  assert.equal(thumbs.made, 1);
  assert.equal(r.thumbnail.auto, true);
  assert.equal(r.thumbnail.contentType, 'image/jpeg');
  assert.equal(r.thumbnail.storagePath, 'publish-media/orgA/pst_1/thumbnail.auto.jpg');
  assert.ok(bucket.files.has('publish-media/orgA/pst_1/thumbnail.auto.jpg'));
  assert.deepEqual([r.media[0].width, r.media[0].height, r.media[0].durationSec], [1080, 1920, 30]);
  assert.equal(r.thumbnailError, null);
  assert.equal(IG.reelCoverUrl(r.thumbnail), r.thumbnail.publicUrl);
});

test("the client's thumbnail_url wins: nothing is generated", async () => {
  const thumbs = stubThumbs();
  const f = videoFetch([{ method: 'GET', match: 'https://cdn.example.com/t.jpg', reply: () => new Response(jpeg(), { headers: { 'content-type': 'image/jpeg' } }) }]);
  const r = await ensureMediaCopied({ fetch: f, bucket: fakeBucket(), post: postFor({ thumbnail_url: 'https://cdn.example.com/t.jpg' }), thumbs });
  assert.equal(thumbs.made, 0);
  assert.equal(thumbs.probed, 1); // still probed, so YouTube can tell a Short
  assert.equal(r.thumbnail.url, 'https://cdn.example.com/t.jpg');
  assert.equal(r.thumbnail.auto, undefined);
});

test('auto_thumbnail:false turns it off; it must be a boolean; omitted it leaves the body hash unchanged', async () => {
  const thumbs = stubThumbs();
  const r = await ensureMediaCopied({ fetch: videoFetch(), bucket: fakeBucket(), post: postFor({ auto_thumbnail: false }), thumbs });
  assert.equal(thumbs.made, 0);
  assert.equal(r.thumbnail, null);
  assert.equal(postFor({}).autoThumbnail, undefined);
  assert.equal(postFor({ auto_thumbnail: true }).autoThumbnail, undefined);
  const bad = validatePostRequest({ idempotency_key: 'k', title: 't', media: [{ url: 'https://cdn.example.com/v.mp4', type: 'video' }], targets: ['youtube'], auto_thumbnail: 'no' }, NOW);
  assert.deepEqual(bad.errors.map((e) => e.field), ['auto_thumbnail']);
});

test('a thumbnail that cannot be made is a warning, never a media failure', async () => {
  const thumbs = { make: async () => { throw new Error('could not take a frame from the video'); } };
  const r = await ensureMediaCopied({ fetch: videoFetch(), bucket: fakeBucket(), post: postFor({}), thumbs });
  assert.equal(r.thumbnail, null);
  assert.match(r.thumbnailError, /auto thumbnail not made: could not take a frame/);
  assert.ok(r.media[0].storagePath);
});

test('X-only video posts get no thumbnail', async () => {
  const thumbs = stubThumbs();
  const r = await ensureMediaCopied({ fetch: videoFetch(), bucket: fakeBucket(), post: postFor({ targets: ['x'], text: 't' }), thumbs });
  assert.equal(thumbs.made, 0);
  assert.equal(r.thumbnail, null);
});

test('a PNG client thumbnail gets a JPEG copy for the Instagram Reel cover', async () => {
  const png = createCanvas(9, 16).encodeSync('png');
  const f = videoFetch([{ method: 'GET', match: 'https://cdn.example.com/t.png', reply: () => new Response(png, { headers: { 'content-type': 'image/png' } }) }]);
  const r = await ensureMediaCopied({ fetch: f, bucket: fakeBucket(), post: postFor({ thumbnail_url: 'https://cdn.example.com/t.png' }), thumbs: stubThumbs(), convert: async () => jpeg() });
  assert.equal(r.thumbnail.contentType, 'image/png');
  assert.match(r.thumbnail.igStoragePath, /thumbnail\.ig\.jpg$/);
  assert.equal(IG.reelCoverUrl(r.thumbnail), r.thumbnail.igUrl);
});

// ── platforms ───────────────────────────────────────────────────────────────────────────────────

test('Instagram Reel container carries cover_url when there is a thumbnail', async () => {
  const f = fakeFetch([
    { method: 'POST', match: `${G}/1784/media_publish`, reply: () => ({ id: '9001' }) },
    { method: 'POST', match: `${G}/1784/media`, reply: () => ({ id: 'c1' }) },
    { method: 'GET', match: `${G}/c1?`, reply: () => ({ status_code: 'FINISHED' }) },
    { method: 'GET', match: `${G}/9001?`, reply: () => ({ permalink: 'https://www.instagram.com/reel/X/' }) },
  ]);
  const post = {
    caption: 'cap', routing: { instagram: { kind: 'reel', run: true } },
    media: [{ type: 'video', bytes: 1000, publicUrl: 'https://storage/v.mp4' }],
    thumbnail: { contentType: 'image/jpeg', bytes: 5000, publicUrl: 'https://storage/thumb.jpg', auto: true },
  };
  await IG.publishInstagram({ fetch: f, post, job: {}, accessToken: 'tok', account: { id: '1784' }, save: async () => {}, sleep: noSleep });
  const form = new URLSearchParams(f.calls[0].body);
  assert.equal(form.get('cover_url'), 'https://storage/thumb.jpg');
  assert.equal(form.get('thumb_offset'), null);
});

test('YouTube Short: the thumbnail waits for processing, then is set; a long video sets it at once', async () => {
  const f = fakeFetch([{ method: 'POST', match: YT.YT_THUMBNAIL_URL, reply: () => ({ items: [] }) }]);
  const thumb = { contentType: 'image/jpeg', bytes: 10 };
  const short = { type: 'video', width: 1080, height: 1920, durationSec: 31 };
  const clock = { t: NOW };
  const job = { platformId: 'v1' };
  const save = async (p) => Object.assign(job, p);
  const args = { fetch: f, post: { media: [short], thumbnail: thumb, publishAtMs: null }, accessToken: 'at', open: () => Readable.from([Buffer.alloc(10)]), save, now: () => clock.t };
  await assert.rejects(YT.publishYouTube({ ...args, job: { ...job } }), (e) => e instanceof NotReadyYet && e.retryInMs === YT.SHORT_THUMBNAIL_DELAY_MS);
  assert.equal(job.thumbnailDueAt, NOW + YT.SHORT_THUMBNAIL_DELAY_MS);
  assert.equal(f.calls.length, 0);
  clock.t += YT.SHORT_THUMBNAIL_DELAY_MS;
  const r = await YT.publishYouTube({ ...args, job: { ...job } });
  assert.equal(r.state, 'published');
  assert.equal(job.thumbnailSet, true);
  assert.equal(f.calls.length, 1);

  const f2 = fakeFetch([{ method: 'POST', match: YT.YT_THUMBNAIL_URL, reply: () => ({ items: [] }) }]);
  const long = { type: 'video', width: 1920, height: 1080, durationSec: 300 };
  const r2 = await YT.publishYouTube({ ...args, fetch: f2, post: { media: [long], thumbnail: thumb, publishAtMs: null }, job: { platformId: 'v2' } });
  assert.equal(r2.warning, null);
  assert.equal(f2.calls.length, 1);
});
