// Guest voice-pick link (utils/studio/voicePick.js): only a hash of the token is stored, links expire
// and can be revoked, a premium voice is accepted only while the org's premiumVoices switch is on,
// a pick never touches studio.voices, and nothing the page reads carries a price.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb, fakeReq, fakeRes } from '../publish/fakes.mjs';
import * as VP from '../../utils/studio/voicePick.js';
import * as C from '../../utils/studio/catalogue.js';

const NOW = Date.UTC(2026, 11, 19, 6, 0, 0);
const DAY = 86400000;
const ORG = 'org1';
const VOICES = { male: 5, female: 1, default: 'female' };

function setup({ premium = true } = {}) {
  const db = fakeDb();
  db.docs.set(`organisations/${ORG}`, {
    name: 'Test Homes', balance: 5000,
    features: { studio: true, voices: true, premiumVoices: premium },
    studio: { voices: { ...VOICES }, music: { default: 2 } },
  });
  return db;
}
async function link(db, opts = {}) {
  const r = await VP.createVoicePickLink(db, { orgId: ORG, by: 'op@example.com', nowMs: NOW, ...opts });
  return { ...r, token: r.url.split('/').pop() };
}
async function call(db, { method = 'GET', token, body, nowMs = NOW, headers } = {}) {
  const res = fakeRes();
  const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = { ...fakeReq({ method, path: `/api/voice-pick/${token}`, body, headers: headers || (body !== undefined ? { 'content-type': 'application/json' } : {}) }), rawBody: raw };
  await VP.handleVoicePick({ db, now: () => nowMs }, req, res);
  return res;
}
const PRICE_RE = /price|cost|paise|inr|rupee|₹|credit|charge|wallet|balance|elevenlabs|gemini|engine/i;

test('token: 32-hex, stored only as its sha256 (the doc id), with orgId, expiry and creator; audited', async () => {
  const db = setup();
  const r = await link(db);
  assert.match(r.token, VP.TOKEN_RE);
  assert.equal(r.url, `https://bosun-76bba.web.app/voices/${r.token}`);
  assert.equal(r.expiresAtMs, NOW + 14 * DAY);
  const hash = VP.hashToken(r.token);
  assert.equal(hash.length, 64);
  const stored = db.raw(VP.VOICE_PICK_LINKS, hash);
  assert.deepEqual({ orgId: stored.orgId, expiresAtMs: stored.expiresAtMs, createdBy: stored.createdBy, revokedAtMs: stored.revokedAtMs },
    { orgId: ORG, expiresAtMs: NOW + 14 * DAY, createdBy: 'op@example.com', revokedAtMs: null });
  // The plain token is nowhere in the database.
  for (const [path, doc] of db.docs) assert.ok(!path.includes(r.token) && !JSON.stringify(doc).includes(r.token), path);
  assert.ok([...db.docs].some(([p, d]) => p.startsWith('adminAudit/') && d.action === 'voicePick.link' && d.orgId === ORG));
  // days is checked; an unknown org is refused.
  assert.equal((await link(db, { days: 3 })).expiresAtMs, NOW + 3 * DAY);
  await assert.rejects(link(db, { days: 0 }), /days must be/);
  await assert.rejects(link(db, { days: 61 }), /days must be/);
  await assert.rejects(VP.createVoicePickLink(db, { orgId: 'nope', by: 'x', nowMs: NOW }), /not found/);
});

test('unknown, malformed, expired and revoked links are a plain 404 (GET and POST)', async () => {
  const db = setup();
  const r = await link(db, { days: 2 });
  assert.equal((await call(db, { token: r.token })).statusCode, 200);
  for (const t of ['0'.repeat(32), 'abc', 'ZZ'.repeat(16), '']) {
    const res = await call(db, { token: t });
    assert.equal(res.statusCode, 404, t);
    assert.equal(res.body.error, VP.GONE_MESSAGE);
  }
  const late = await call(db, { token: r.token, nowMs: NOW + 2 * DAY + 1 });
  assert.equal(late.statusCode, 404);
  assert.equal((await call(db, { method: 'POST', token: r.token, body: { voice: 1 }, nowMs: NOW + 3 * DAY })).statusCode, 404);
  // Revoke: every live link of the org stops at once.
  const r2 = await link(db);
  assert.deepEqual(await VP.revokeVoicePickLinks(db, { orgId: ORG, by: 'op', nowMs: NOW + 1 }), { orgId: ORG, revoked: 2 });
  assert.equal((await call(db, { token: r2.token, nowMs: NOW + 2 })).statusCode, 404);
  assert.equal((await call(db, { method: 'POST', token: r2.token, body: { voice: 1 }, nowMs: NOW + 2 })).statusCode, 404);
  assert.equal(db.raw('organisations', ORG).studio.tutorialVoice, undefined);
});

test('GET: org name, every voice the org may use (premium first, flagged), no price anywhere; noindex, no-store', async () => {
  const db = setup({ premium: true });
  const { token } = await link(db);
  const res = await call(db, { token });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-robots-tag'], 'noindex, nofollow');
  assert.match(res.headers['cache-control'], /no-store/);
  const v = res.body;
  assert.equal(v.org_name, 'Test Homes');
  assert.equal(v.expires_at_ms, NOW + 14 * DAY);
  assert.equal(v.current, null);
  assert.equal(v.voices.length, C.ALL_VOICES.length);
  assert.deepEqual(v.voices.slice(0, 4).map((x) => x.number), [2, 3, 6, 7]);
  assert.ok(v.voices.slice(0, 4).every((x) => x.premium === true));
  assert.ok(v.voices.slice(4).every((x) => x.premium === false));
  assert.deepEqual(Object.keys(v.voices[0]).sort(), ['gender', 'name', 'number', 'premium', 'sample_url', 'tone']);
  assert.equal(v.voices.find((x) => x.number === 2).sample_url, '/studio/voices/v2.mp3');
  assert.ok(!PRICE_RE.test(JSON.stringify(v)), JSON.stringify(v));

  // Switch off: the premium voices are not listed at all.
  const off = setup({ premium: false });
  const t2 = (await link(off)).token;
  const v2 = (await call(off, { token: t2 })).body;
  assert.deepEqual(v2.voices.map((x) => x.number).sort((a, b) => a - b), C.VOICES.map((x) => x.number).sort((a, b) => a - b));
  assert.ok(v2.voices.every((x) => x.premium === false));
});

test('POST: a premium voice is refused when the switch is off and saved when it is on; studio.voices never changes', async () => {
  const off = setup({ premium: false });
  const t1 = (await link(off)).token;
  for (const n of [2, 3, 6, 7]) {
    const res = await call(off, { method: 'POST', token: t1, body: { voice: n } });
    assert.equal(res.statusCode, 400, String(n));
    assert.match(res.body.error, new RegExp(`Voice ${n} is not available`));
  }
  assert.equal(off.raw('organisations', ORG).studio.tutorialVoice, undefined);
  // A standard voice is fine with the switch off.
  assert.equal((await call(off, { method: 'POST', token: t1, body: { voice: 4 } })).statusCode, 200);
  assert.equal(off.raw('organisations', ORG).studio.tutorialVoice.number, 4);

  const db = setup({ premium: true });
  const before = structuredClone(db.raw('organisations', ORG));
  const { token } = await link(db);
  const res = await call(db, { method: 'POST', token, body: { voice: '7' }, nowMs: NOW + 1000 });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.current, { number: 7, name: 'Chakravarti', premium: true, picked_at_ms: NOW + 1000 });
  assert.ok(!PRICE_RE.test(JSON.stringify(res.body)));
  const after = db.raw('organisations', ORG);
  assert.deepEqual(after.studio.tutorialVoice, { number: 7, name: 'Chakravarti', premium: true, pickedAtMs: NOW + 1000, via: 'guest-link' });
  // Only studio.tutorialVoice was added: reel / news defaults, music, features and money are untouched.
  assert.deepEqual(after.studio.voices, before.studio.voices);
  const { tutorialVoice, ...restStudio } = after.studio;
  assert.deepEqual({ ...after, studio: restStudio }, before);
  // Audit row in adminAudit and a line in the org's activity.
  const audit = [...db.docs].filter(([p, d]) => p.startsWith('adminAudit/') && d.action === 'studio.tutorialVoice').map(([, d]) => d);
  assert.equal(audit.length, 1);
  assert.deepEqual({ by: audit[0].by, orgId: audit[0].orgId, before: audit[0].before, after: audit[0].after },
    { by: 'guest-link', orgId: ORG, before: null, after: { number: 7, name: 'Chakravarti', premium: true } });
  assert.ok([...db.docs].some(([p, d]) => p.startsWith('studioActivity/') && d.orgId === ORG && /Voice 7/.test(d.detail)));
  // GET now shows the pick; changing it records the previous one.
  assert.equal((await call(db, { token })).body.current.number, 7);
  await call(db, { method: 'POST', token, body: { voice: 1 }, nowMs: NOW + 2000 });
  assert.equal(db.raw('organisations', ORG).studio.tutorialVoice.number, 1);
  assert.ok([...db.docs].some(([p, d]) => p.startsWith('adminAudit/') && d.before?.number === 7 && d.after.number === 1));
  // A premium pick made while on is no longer shown as current after the switch goes off.
  await call(db, { method: 'POST', token, body: { voice: 3 }, nowMs: NOW + 3000 });
  db.raw('organisations', ORG).features.premiumVoices = false;
  assert.equal((await call(db, { token })).body.current, null);
});

test('POST: bad input, wrong method, big body, non-JSON and the per-link rate limit', async () => {
  const db = setup();
  const { token } = await link(db);
  for (const voice of [undefined, null, 0, -1, 1.5, 'Kore', '', [3], 99]) {
    const res = await call(db, { method: 'POST', token, body: { voice } });
    assert.equal(res.statusCode, 400, JSON.stringify(voice));
  }
  assert.equal((await call(db, { method: 'PUT', token, body: { voice: 1 } })).statusCode, 405);
  assert.equal((await call(db, { method: 'POST', token, body: { voice: 1, pad: 'x'.repeat(600) } })).statusCode, 413);
  assert.equal((await call(db, { method: 'POST', token, body: { voice: 1 }, headers: { 'content-type': 'text/plain' } })).statusCode, 415);
  // 20 picks in one 10-minute window, then 429 with Retry-After; the next window is open again.
  let last;
  for (let i = 0; i < VP.PICK_LIMIT + 1; i += 1) last = await call(db, { method: 'POST', token, body: { voice: 1 + (i % 2) * 3 } });
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers['retry-after']) > 0);
  assert.equal((await call(db, { method: 'POST', token, body: { voice: 1 }, nowMs: NOW + VP.PICK_WINDOW_MS })).statusCode, 200);
});

test('Studio catalogue: members see the tutorial pick (number and name, no price); absent until one is made', async () => {
  const { runStudioAction } = await import('../../utils/studio/actions.js');
  const db = setup();
  await db.collection('users').doc('mem').set({ email: 'mem@test.in', orgIds: [ORG], activeOrgId: ORG });
  const deps = { db, storage: null, key: () => null, env: {}, now: () => NOW };
  const cat = () => runStudioAction(deps, { uid: 'mem', token: { email: 'mem@test.in' } }, { action: 'catalogue' });
  assert.equal((await cat()).tutorial_voice, null);
  const { token } = await link(db);
  await call(db, { method: 'POST', token, body: { voice: 2 }, nowMs: NOW + 5 });
  const c = await cat();
  assert.deepEqual(c.tutorial_voice, { number: 2, name: 'Harini', picked_at_ms: NOW + 5 });
  assert.ok(!PRICE_RE.test(JSON.stringify(c.tutorial_voice)));
});

test('sample sets: an org with studio.voiceSampleSet plays its own clip per voice; missing clip, unknown or no set → generic; still no price or engine', async () => {
  const SET = 'maadiveedu-post-property';
  const db = setup({ premium: true });
  const { token } = await link(db);
  // No set: every voice plays the generic sample.
  const plain = (await call(db, { token })).body;
  assert.ok(plain.voices.every((x) => x.sample_url === `/studio/voices/v${x.number}.mp3`));
  // Set present: each listed voice plays the set's clip.
  db.docs.get(`organisations/${ORG}`).studio.voiceSampleSet = SET;
  const v = (await call(db, { token })).body;
  for (const x of v.voices) {
    const want = C.VOICE_SAMPLE_SETS[SET].includes(x.number) ? `/studio/voices/sets/${SET}/v${x.number}.mp3` : `/studio/voices/v${x.number}.mp3`;
    assert.equal(x.sample_url, want, `voice ${x.number}`);
  }
  assert.equal(v.voices.find((x) => x.number === 23).sample_url, `/studio/voices/sets/${SET}/v23.mp3`);
  assert.deepEqual(Object.keys(v.voices[0]).sort(), ['gender', 'name', 'number', 'premium', 'sample_url', 'tone']);
  assert.ok(!PRICE_RE.test(JSON.stringify(v)), JSON.stringify(v));
  // A voice with no file in the set keeps the generic sample.
  const partial = { 'some-set': [23] };
  assert.equal(C.sampleUrlFor(C.findVoice(23), 'some-set', partial), '/studio/voices/sets/some-set/v23.mp3');
  assert.equal(C.sampleUrlFor(C.findVoice(1), 'some-set', partial), '/studio/voices/v1.mp3');
  // An unknown set name, or junk, is the generic sample (never a made-up path).
  for (const bad of ['no-such-set', '../x', 'toString', '__proto__', 7, null]) {
    db.docs.get(`organisations/${ORG}`).studio.voiceSampleSet = bad;
    const b = (await call(db, { token })).body;
    assert.ok(b.voices.every((x) => x.sample_url === `/studio/voices/v${x.number}.mp3`), String(bad));
  }
});

test('sample sets: the Studio catalogue uses the org set too; members of other orgs do not', () => {
  const SET = 'maadiveedu-post-property';
  const withSet = C.catalogueView({ studio: { voiceSampleSet: SET }, assets: [], premium: true });
  assert.equal(withSet.voices.find((x) => x.number === 2).sample_url, `/studio/voices/sets/${SET}/v2.mp3`);
  assert.equal(withSet.voices.find((x) => x.number === 23).sample_url, `/studio/voices/sets/${SET}/v23.mp3`);
  const plain = C.catalogueView({ studio: {}, assets: [] });
  assert.ok(plain.voices.every((x) => x.sample_url === `/studio/voices/v${x.number}.mp3`));
});
