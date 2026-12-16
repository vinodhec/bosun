// News shots: the build2 port's timing maths on synthetic audio, request validation (numbers,
// defaults, publish block), the /api/v1 routes (auth, feature switch, balance, idempotency, org
// scoping), the worker with every platform call faked (billing once, nothing on failure), and the
// cost-plus price.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fakeDb, fakeFetch, fakeReq, fakeRes, json } from '../publish/fakes.mjs';
import { handle } from '../../utils/publish/routes.js';
import { makeTokenStore } from '../../utils/publish/tokens.js';
import { loadKey } from '../../utils/publish/crypto.js';
import { createPost } from '../../utils/publish/service.js';
import { POSTS } from '../../utils/publish/runner.js';
import { ORGS } from '../../utils/publish/orgs.js';
import {
  splitSentences, buildSegments, segmentCuts, timeline, wordTimes, chunks, subtitleAt, dateLabel, pictureBounds,
} from '../../utils/studio/shotRender.js';
import { validateShotRequest, processShot, headlineLines, shotView, SHOTS } from '../../utils/studio/shots.js';
import { shotChargePaise, shotTtsCostUsd, shotRenderCostUsd } from '../../shared/billing.js';

const T0 = Date.parse('2026-12-16T05:00:00Z');
const SR = 24000;

/** Speech-like PCM: a tone burst per segment (length ∝ text), 0.5 s of silence between them. */
function fakeTake(segLens, { gap = 0.5 } = {}) {
  const parts = [];
  for (const [i, secs] of segLens.entries()) {
    const n = Math.round(secs * SR);
    const b = Buffer.alloc(n * 2);
    for (let k = 0; k < n; k += 1) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * k) / SR)), k * 2);
    parts.push(b);
    if (i < segLens.length - 1) parts.push(Buffer.alloc(Math.round(gap * SR) * 2));
  }
  return Buffer.concat(parts);
}

test('build2 port: sentences, segment cuts at the pauses, word times, 4-word chunks', () => {
  assert.deepEqual(splitSentences('ஒன்று. இரண்டு!\nமூன்று? நான்கு'), ['ஒன்று.', 'இரண்டு!', 'மூன்று?', 'நான்கு']);
  const { segs, subtitled } = buildSegments({ headline: 'aa bb cc dd', sentences: ['ee ff gg hh ii jj', 'kk ll'], followLine: 'follow us' });
  assert.equal(segs.length, 4);
  assert.equal(subtitled, 3);
  const pcm = fakeTake([2, 3, 1, 1]);
  const x = new Float32Array(pcm.length / 2).map((_, i) => pcm.readInt16LE(i * 2) / 32768);
  const cuts = segmentCuts(x, SR, segs);
  // true boundaries are the silence middles: 2.25, 5.75, 7.25
  [2.25, 5.75, 7.25].forEach((want, i) => assert.ok(Math.abs(cuts[i + 1] - want) < 0.1, `cut ${i + 1} ${cuts[i + 1]} vs ${want}`));
  const tl = timeline(x, SR, cuts);
  assert.equal(tl.T.length, 4);
  assert.ok(Math.abs(tl.T[0] - 1) < 1e-9); // the 1 s lead
  const wt = wordTimes(segs, subtitled, tl.SP, tl.P);
  const CH = chunks(wt);
  assert.deepEqual(CH.map((c) => c.length), [4, 4, 2, 2]);
  const flat = wt.flat();
  for (let i = 1; i < flat.length; i += 1) assert.ok(flat[i].s >= flat[i - 1].s - 1e-9);
  assert.equal(subtitleAt(CH, 0.2), null);
  assert.equal(subtitleAt(CH, tl.T[1] + 0.3).ci, 1);
  assert.equal(pictureBounds(tl.T, 1).length, 1);
  assert.equal(dateLabel(T0, 'ta'), '16 டிசம்பர் 2026');
  assert.equal(dateLabel(T0, 'en'), '16 December 2026');
});

test('headline split into two balanced lines unless given', () => {
  assert.deepEqual(headlineLines('Short one'), ['Short one']);
  const l = headlineLines('Warren Buffett உயில் வெளியானது: யாருக்கு எவ்வளவு சொத்து?');
  assert.equal(l.length, 2);
  assert.deepEqual(headlineLines('x', ['A', 'B', 'C']), ['A', 'B']);
});

const STUDIO = { voices: { male: 5, female: 4, default: 'female' } };
const ASSETS = [
  { number: 50, kind: 'music', name: 'Client track 50', storagePath: 'studio/o/music/50.mp3', deleted: false },
  { number: 51, kind: 'music', name: 'Client track 51', storagePath: 'studio/o/music/51.mp3', deleted: false },
];

test('validateShotRequest: numbers, defaults, every problem with its field', () => {
  const ok = validateShotRequest({ headline: 'தலைப்பு', body: 'ஒன்று. இரண்டு.' }, { studio: STUDIO, assets: [], nowMs: T0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.shot.voice.number, 4); // the org's default female
  assert.equal(ok.shot.language, 'ta');
  assert.deepEqual(ok.shot.sentences, ['ஒன்று.', 'இரண்டு.']);
  assert.equal(ok.shot.background.number, 2); // News frame
  assert.equal(ok.shot.date, '16 டிசம்பர் 2026');

  const m = validateShotRequest({ headline: 'h', body: 'b.', voice: 'male', music: 51, background: 1, breaking: true }, { studio: STUDIO, assets: ASSETS, nowMs: T0 });
  assert.equal(m.shot.voice.name, 'Charon');
  assert.equal(m.shot.music.number, 51);
  assert.equal(m.shot.music.storagePath, 'studio/o/music/51.mp3');
  assert.equal(m.shot.background.number, 1);

  const none = validateShotRequest({ headline: 'h', body: 'b.', music: 'none' }, { studio: STUDIO, assets: ASSETS });
  assert.equal(none.shot.music, null);

  const bad = validateShotRequest({
    body: '', voice: 99, music: 77, background: 9, images: ['http://x/a.png', 'https://ok/b.png'], language: 'fr', breaking: 'yes',
    publish: { targets: ['x'], media: [] },
  }, { studio: STUDIO, assets: ASSETS, nowMs: T0 });
  assert.equal(bad.ok, false);
  const fields = bad.errors.map((e) => e.field).sort();
  assert.deepEqual(fields, ['background', 'body', 'breaking', 'headline', 'images[0]', 'language', 'music', 'publish.media', 'voice'].sort());
  assert.match(bad.errors.find((e) => e.field === 'voice').message, /Voice 99 does not exist/);

  const pub = validateShotRequest({ headline: 'h', body: 'b.', publish: { targets: ['tiktok'] } }, { studio: STUDIO, assets: [], nowMs: T0 });
  assert.equal(pub.ok, false);
  assert.ok(pub.errors.every((e) => e.field.startsWith('publish.')));
});

// ── routes ───────────────────────────────────────────────────────────────────────────────────

const ADMIN = 'test-admin-key-not-real';
const ENV = { PUBLISH_ADMIN_KEY: ADMIN, PUBLISH_TOKEN_KEY: crypto.randomBytes(32).toString('base64') };

async function routesCtx({ features = { shots: true, publish: true }, balance = 5000 } = {}) {
  const db = fakeDb();
  const clock = { t: T0 };
  const key = loadKey(ENV.PUBLISH_TOKEN_KEY);
  const tokens = makeTokenStore({ db, key, refreshers: {}, now: () => clock.t });
  const ctx = { db, env: ENV, fetch: fakeFetch([]), now: () => clock.t, tokens, log: () => {} };
  await db.collection(ORGS).doc('orca').set({ name: 'Orcatek', balance, features, studio: STUDIO });
  await db.collection(ORGS).doc('other').set({ name: 'Other', balance: 5000, features: { shots: true } });
  await tokens.save('orca', 'youtube', { accessToken: 'a', refreshToken: 'r', expiresIn: 3600 });
  const call = async (opts) => { const res = fakeRes(); await handle(fakeReq(opts), res, ctx); return res; };
  const keyFor = async (org) => (await call({ method: 'POST', path: `/api/publish/v1/admin/orgs/${org}/api-keys`, headers: { 'X-Admin-Key': ADMIN }, body: { label: 'CMS' } })).body.api_key;
  return { db, ctx, clock, call, keyFor };
}

const BODY = { headline: 'Warren Buffett உயில் வெளியானது', body: 'மூன்று பிள்ளைகளுக்கும் தலா 20 மில்லியன் டாலர். ஊழியர்களுக்கு 1 லட்சம் டாலர்.', voice: 5, music: 'none' };

test('POST /api/v1/shots → 202 queued; GET by id; catalogue; other orgs see 404', async () => {
  const { call, keyFor, db } = await routesCtx();
  const k = await keyFor('orca');
  const r = await call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, idempotency_key: 'story-1' } });
  assert.equal(r.statusCode, 202, JSON.stringify(r.body));
  assert.match(r.body.id, /^sht_[a-f0-9]{16}$/);
  assert.equal(r.body.status, 'queued');
  assert.deepEqual(r.body.voice, { number: 5, name: 'Charon' });
  assert.equal(r.body.music, null);
  assert.equal(db.raw(SHOTS, r.body.id).orgId, 'orca');

  const again = await call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, idempotency_key: 'story-1' } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.id, r.body.id);
  assert.equal(again.body.idempotent_replay, true);
  const clash = await call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, headline: 'other', idempotency_key: 'story-1' } });
  assert.equal(clash.statusCode, 409);
  assert.equal(clash.body.error.code, 'IDEMPOTENCY_CONFLICT');

  const g = await call({ method: 'GET', path: `/api/v1/shots/${r.body.id}`, headers: { 'X-API-Key': k } });
  assert.equal(g.statusCode, 200);
  assert.equal(g.body.video_url, null);

  const other = await keyFor('other');
  const g2 = await call({ method: 'GET', path: `/api/v1/shots/${r.body.id}`, headers: { 'X-API-Key': other } });
  assert.equal(g2.statusCode, 404);

  const c = await call({ method: 'GET', path: '/api/v1/catalogue', headers: { 'X-API-Key': k } });
  assert.equal(c.statusCode, 200);
  assert.deepEqual(c.body.voice_defaults, { male: 5, female: 4, default: 'female' });
  assert.ok(c.body.voices.find((v) => v.number === 4).default_for === 'female');

  assert.equal((await call({ method: 'GET', path: '/api/v1/shots' , headers: { 'X-API-Key': k } })).statusCode, 405);
  assert.equal((await call({ method: 'POST', path: '/api/v1/shots', body: BODY })).statusCode, 401);
});

test('POST /api/v1/shots: 400 with field details, 403 FEATURE_DISABLED, 402 low balance, 409 not connected', async () => {
  const a = await routesCtx();
  const k = await a.keyFor('orca');
  const bad = await a.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, voice: 42, music: 9 } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_FAILED');
  assert.deepEqual(bad.body.error.details.map((d) => d.field), ['voice', 'music']);

  const nc = await a.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, publish: { targets: ['x', 'youtube'], title: 't' } } });
  assert.equal(nc.statusCode, 409);
  assert.equal(nc.body.error.code, 'PLATFORM_NOT_CONNECTED');
  const okPub = await a.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...BODY, publish: { targets: ['youtube'], title: 'Buffett will' } } });
  assert.equal(okPub.statusCode, 202, JSON.stringify(okPub.body));
  assert.deepEqual(okPub.body.publish.targets, ['youtube']);

  const off = await routesCtx({ features: { shots: false } });
  const r = await off.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': await off.keyFor('orca') }, body: BODY });
  assert.equal(r.statusCode, 403);
  assert.equal(r.body.error.code, 'FEATURE_DISABLED');

  const noPub = await routesCtx({ features: { shots: true, publish: false } });
  const r2 = await noPub.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': await noPub.keyFor('orca') }, body: { ...BODY, publish: { targets: ['youtube'], title: 't' } } });
  assert.equal(r2.statusCode, 403);
  assert.equal(r2.body.error.details[0].message, 'publish');

  const poor = await routesCtx({ balance: 100 });
  const r3 = await poor.call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': await poor.keyFor('orca') }, body: BODY });
  assert.equal(r3.statusCode, 402);
  assert.equal(r3.body.error.code, 'LOW_BALANCE');
});

// ── worker ───────────────────────────────────────────────────────────────────────────────────

function workerDeps(db, { synthFails = false } = {}) {
  const uploads = new Map();
  const settled = [];
  const clock = { t: T0 + 5000 };
  return {
    uploads, settled, clock,
    deps: {
      db,
      storage: {
        async read(p) { if (p === 'studio/orca/brand/logo.png') return Buffer.from('logo'); throw new Error('no file'); },
        async uploadFile(p, local, ct) { uploads.set(p, { bytes: (await fs.readFile(local)).length, ct }); return { url: `https://files/${p}` }; },
      },
      fetch: fakeFetch([{ method: 'GET', match: 'https://img.example/a.png', reply: () => new Response(Buffer.from('png'), { status: 200, headers: { 'content-type': 'image/png' } }) }]),
      synth: async ({ voice, text, direction }) => {
        if (synthFails) throw new Error('Gemini TTS: quota');
        assert.match(direction, /single continuous take/);
        assert.ok(text.includes('Follow'));
        return { pcm: fakeTake([1.5, 2, 1, 1]), sampleRate: SR, engine: voice.engine, chars: text.length };
      },
      render: async (o) => {
        assert.equal(o.brand.name, 'Orca News');
        assert.equal(o.segs.length, 4);
        assert.equal(o.subtitled, 3);
        assert.equal(o.pictures.length, 1);
        assert.equal(String(o.logo), 'logo');
        assert.equal(o.palette.accent !== undefined, true);
        await fs.writeFile(o.outPath, Buffer.alloc(1000));
        clock.t += 60_000; // a 60 s render
        return { durationSec: 8.2 };
      },
      poster: async (_v, out) => { await fs.writeFile(out, Buffer.alloc(10)); },
      settle: async (o) => { settled.push(o); return { charged: o.pricePaiseOverride / 100 }; },
      createPost,
      now: () => clock.t,
    },
  };
}

async function queuedShot(db, extra = {}) {
  await db.collection(ORGS).doc('orca').set({
    name: 'Orcatek', balance: 5000, studio: { ...STUDIO, brand: { name: 'Orca News', logoPath: 'studio/orca/brand/logo.png', followSpoken: 'Follow Orca News.', followLines: ['FOLLOW', 'ORCA'] } },
  });
  const v = validateShotRequest({ ...BODY, images: ['https://img.example/a.png', 'https://img.example/missing.png'], ...extra }, { studio: STUDIO, assets: [], nowMs: T0 });
  assert.ok(v.ok, JSON.stringify(v.errors));
  await db.collection(SHOTS).doc('sht_0000000000000001').set({ orgId: 'orca', status: 'queued', attempts: 0, createdAtMs: T0, ...v.shot });
}

test('worker: renders, uploads, bills once at cost-plus, records media, hands off to publishing', async () => {
  const db = fakeDb();
  await queuedShot(db, { publish: { targets: ['youtube'], title: 'Buffett will' } });
  const w = workerDeps(db);
  const r = await processShot(w.deps, 'sht_0000000000000001');
  assert.equal(r.ok, true, r.error);
  const job = db.raw(SHOTS, 'sht_0000000000000001');
  assert.equal(job.status, 'ready');
  assert.equal(job.videoUrl, 'https://files/shots/orca/sht_0000000000000001/shot.mp4');
  assert.equal(job.thumbnailUrl, 'https://files/shots/orca/sht_0000000000000001/poster.jpg');
  assert.equal(job.durationSec, 8.2);
  assert.ok(job.warnings.some((x) => x.includes('missing.png'))); // second image failed; the shot still made
  const view = shotView('sht_0000000000000001', { ...job, warnings: [...job.warnings, 'logo: HTTP 500'] });
  assert.ok(view.warnings.length >= 1 && view.warnings.every((x) => x.startsWith('image '))); // internal warnings stay internal
  assert.equal(w.settled.length, 1);
  const s = w.settled[0];
  assert.equal(s.service, 'news_shot');
  assert.equal(s.idempotencyKey, 'sht_0000000000000001');
  const expected = shotChargePaise({ ttsCostUsd: s.extra.ttsCostUsd, renderCostUsd: s.extra.renderCostUsd });
  assert.equal(s.pricePaiseOverride, expected);
  assert.equal(job.chargedPaise, expected);
  assert.ok(s.extra.renderSec >= 60);
  const media = db.raw('mediaItems', 'shot_sht_0000000000000001') || [...db.docs.entries()].find(([p]) => p.startsWith('mediaItems/'))?.[1];
  assert.equal(media.kind, 'shot');
  assert.equal(media.url, job.videoUrl);
  assert.ok(job.postId);
  const post = db.raw(POSTS, job.postId);
  assert.equal(post.orgId, 'orca');
  assert.equal(post.media[0].url, job.videoUrl);

  // a second delivery of the same event does nothing
  assert.deepEqual(await processShot(w.deps, 'sht_0000000000000001'), { skipped: true });
  assert.equal(w.settled.length, 1);
});

test('worker: a failed voice ends the job failed in plain words and bills nothing', async () => {
  const db = fakeDb();
  await queuedShot(db);
  const w = workerDeps(db, { synthFails: true });
  const r = await processShot(w.deps, 'sht_0000000000000001');
  assert.equal(r.ok, false);
  const job = db.raw(SHOTS, 'sht_0000000000000001');
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'The voice could not be made. Please try again.');
  assert.equal(w.settled.length, 0);
  assert.equal(w.uploads.size, 0);
});

test('shot price: (TTS + render) × (2 + GST), rounded up; ElevenLabs costs more', () => {
  const tts = shotTtsCostUsd({ engine: 'gemini', chars: 600, seconds: 45 });
  const render = shotRenderCostUsd({ seconds: 90 });
  const p = shotChargePaise({ ttsCostUsd: tts, renderCostUsd: render }, { rate: 90 });
  assert.equal(p, Math.ceil((tts + render) * 2.18 * 90 * 100));
  const e = shotChargePaise({ ttsCostUsd: shotTtsCostUsd({ engine: 'elevenlabs', chars: 600 }), renderCostUsd: render }, { rate: 90 });
  assert.ok(e > 10 * p);
  assert.equal(shotChargePaise({}), 0);
});

test('worker: a fixed per-org price (pricing.news_shot) wins over cost-plus', async () => {
  const db = fakeDb();
  await queuedShot(db);
  await db.collection(ORGS).doc('orca').set({ pricing: { news_shot: 3600 } }, { merge: true });
  const w = workerDeps(db);
  const r = await processShot(w.deps, 'sht_0000000000000001');
  assert.equal(r.ok, true, r.error);
  assert.equal(w.settled.length, 1);
  assert.equal(w.settled[0].pricePaiseOverride, 3600);
  assert.equal(db.raw(SHOTS, 'sht_0000000000000001').chargedPaise, 3600);
});

test('shot view: a free trial video says so; internal cost never leaves', () => {
  const v = shotView('sht_x', { status: 'ready', createdAtMs: T0, chargedPaise: 0, freeTrial: true, cost: { ttsUsd: 0.01, renderUsd: 0.01 }, warnings: [] });
  assert.equal(v.free_trial, true);
  assert.equal(v.charged_inr, 0);
  assert.ok(!JSON.stringify(v).includes('Usd'));
  assert.equal(shotView('sht_y', { status: 'ready', createdAtMs: T0, chargedPaise: 3600 }).free_trial, undefined);
});
