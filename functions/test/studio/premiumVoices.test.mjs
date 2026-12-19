// Premium voices 2, 3, 6, 7 (ElevenLabs), back 19 Dec 2026 only for an org with the `premiumVoices`
// switch: absent and rejected when it is off (every org today), listed with `premium: true` and
// accepted as a default when it is on; news shots speak them through ElevenLabs; reels fall back to 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fakeDb, fakeFetch, fakeReq, fakeRes } from '../publish/fakes.mjs';
import * as C from '../../utils/studio/catalogue.js';
import * as F from '../../utils/features.js';
import { runStudioAction } from '../../utils/studio/actions.js';
import { handle } from '../../utils/publish/routes.js';
import { makeTokenStore } from '../../utils/publish/tokens.js';
import { loadKey } from '../../utils/publish/crypto.js';
import { ORGS } from '../../utils/publish/orgs.js';
import { SHOTS, validateShotRequest } from '../../utils/studio/shots.js';
import { synthesize } from '../../utils/studio/tts.js';

const PREMIUM = [2, 3, 6, 7];
const ETN = { voices: { male: 5, female: 4, default: 'female' } };

test('switch: premiumVoices is off for new orgs and for orgs from before the switches; the Admin rows list it', () => {
  assert.ok(F.isFeatureKey('premiumVoices'));
  assert.equal(F.newOrgFeatures().premiumVoices, false);
  assert.equal(F.featureOn({ name: 'legacy org' }, 'premiumVoices'), false);
  assert.equal(F.featureOn({ features: { studio: true, voices: true } }, 'premiumVoices'), false);
  assert.equal(F.featureOn({ features: { premiumVoices: true } }, 'premiumVoices'), true);
  assert.deepEqual(F.featureRows({ features: { premiumVoices: true } }).find((r) => r.key === 'premiumVoices'),
    { key: 'premiumVoices', label: 'Premium voices', on: true, explicit: true });
});

test('catalogue: the premium voices keep their old numbers, ids and samples', () => {
  assert.deepEqual(C.PREMIUM_VOICES.map((v) => `${v.number}:${v.name}:${v.engine}:${v.voiceId}:${v.gender}:${v.tone}`), [
    '2:Harini:elevenlabs:izSi63MW0URDnszWlZMX:female:Strong narrator',
    '3:Vanishree:elevenlabs:OUBMjq0LvBjb07bhwD3H:female:Friendly, modern',
    '6:Rajan:elevenlabs:YGQ072NxhyK8tmfTr86d:male:Strong, clear',
    '7:Chakravarti:elevenlabs:QQi0BaxoWChvvX4kUPre:male:Warm narrator',
  ]);
  assert.deepEqual(C.ALL_VOICES.map((v) => v.number), Array.from({ length: 24 }, (_, i) => i + 1));
  for (const v of C.PREMIUM_VOICES) {
    assert.equal(v.premium, true);
    assert.ok(fs.existsSync(new URL(`../../../public${v.sample}`, import.meta.url)), v.sample);
  }
  assert.ok(C.VOICES.every((v) => !v.premium && v.engine === 'gemini'));
});

test('switch off: 2, 3, 6, 7 are absent from the view, rejected in requests, and a stored premium default is ignored', () => {
  const view = C.catalogueView({ studio: ETN, assets: [] });
  assert.deepEqual(view, C.catalogueView({ studio: ETN, assets: [], premium: false })); // the default is off
  assert.deepEqual(view.voices.map((v) => v.number), C.VOICES.map((v) => v.number));
  assert.ok(!JSON.stringify(view).includes('premium'));
  for (const n of PREMIUM) {
    const r = C.resolveSelection({ voice: n }, { studio: ETN, assets: [] });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].field, 'voice');
    assert.match(r.errors[0].message, new RegExp(`Voice ${n} is no longer offered`));
  }
  assert.equal(C.resolveSelection({ voice: 'Harini' }, { studio: ETN, assets: [] }).ok, false);
  // A default set while the switch was on falls back to the built-in once it is off.
  const was = { voices: { female: 2, male: 7, default: 'male' } };
  assert.deepEqual(C.voiceDefaults(was), { female: 1, male: 5, default: 'male' });
  assert.equal(C.resolveSelection({}, { studio: was, assets: [] }).voice.number, 5);
});

test('switch on: 2, 3, 6, 7 are listed with premium: true and accepted, also as the org default', () => {
  const view = C.catalogueView({ studio: ETN, assets: [], premium: true });
  assert.deepEqual(view.voices.map((v) => v.number), Array.from({ length: 24 }, (_, i) => i + 1));
  assert.deepEqual(view.voices.filter((v) => v.premium).map((v) => v.number), PREMIUM);
  assert.ok(view.voices.filter((v) => !PREMIUM.includes(v.number)).every((v) => !('premium' in v)));
  assert.equal(view.voices.find((v) => v.number === 2).sample_url, '/studio/voices/v2.mp3');
  assert.ok(!/price|inr|paise|cost/i.test(JSON.stringify(view.voices))); // no price in the listing

  const r = C.resolveSelection({ voice: '7' }, { studio: ETN, assets: [], premium: true });
  assert.deepEqual(r.voice, { number: 7, name: 'Chakravarti', gender: 'male', engine: 'elevenlabs', voiceId: 'QQi0BaxoWChvvX4kUPre', premium: true });
  const mv = { voices: { female: 3, default: 'female' } };
  assert.equal(C.resolveSelection({}, { studio: mv, assets: [], premium: true }).voice.name, 'Vanishree');
  assert.equal(C.catalogueView({ studio: mv, assets: [], premium: true }).voices.find((v) => v.number === 3).default_for, 'female');
  // A standard voice resolves exactly as before (no premium key), so shot fingerprints do not change.
  assert.deepEqual(C.resolveSelection({ voice: 4 }, { studio: ETN, assets: [], premium: true }).voice,
    C.resolveSelection({ voice: 4 }, { studio: ETN, assets: [] }).voice);
});

test('reels: a premium voice falls back to the built-in voice of its gender (1 or 5); a standard voice is kept', () => {
  for (const n of PREMIUM) {
    const sel = C.resolveSelection({ voice: n }, { studio: {}, assets: [], fields: ['voice'], premium: true });
    assert.equal(C.reelVoice(sel.voice).number, sel.voice.gender === 'male' ? 5 : 1);
    assert.equal(C.reelVoice(sel.voice).engine, 'gemini');
  }
  const def = C.resolveSelection({}, { studio: { voices: { female: 2, default: 'female' } }, assets: [], fields: ['voice'], premium: true });
  assert.equal(C.reelVoice(def.voice).name, 'Kore');
  assert.equal(C.reelVoice(C.findVoice(5)).name, 'Charon');
  assert.equal(C.reelVoice(null).number, 1);
  // a premium male voice keeps the gender: built-in male voice 5
  assert.equal(C.reelVoice(C.findVoice(6, { premium: true })).number, 5);
  assert.equal(C.reelVoice(C.findVoice(7, { premium: true })).name, 'Charon');
});

// ── Studio actions (the "Voices & backgrounds" tab) ──────────────────────────────────────────

async function studioSetup(features) {
  const db = fakeDb();
  await db.collection('organisations').doc('mv').set({ name: 'MaadiVeedu', balance: 5000, features });
  await db.collection('users').doc('adm').set({ email: 'a@mv.in', orgIds: ['mv'], orgRoles: { mv: 'admin' } });
  const deps = { db, storage: {}, key: () => crypto.randomBytes(32), env: {}, now: () => Date.UTC(2026, 11, 19) };
  return { db, adm: (data) => runStudioAction(deps, { uid: 'adm', token: { email: 'a@mv.in' } }, { orgId: 'mv', ...data }) };
}
const MV_FEATURES = { studio: true, media: true, voices: true, reels: true, billing: true, team: true };

test('Studio, switch off: catalogue has no premium voices and defaults.set refuses them', async () => {
  const { db, adm } = await studioSetup(MV_FEATURES);
  const cat = await adm({ action: 'catalogue' });
  assert.ok(cat.voices.every((v) => !PREMIUM.includes(v.number) && !v.premium));
  await assert.rejects(adm({ action: 'defaults.set', voices: { female: 2 } }), /Voice 2 is no longer offered/);
  await assert.rejects(adm({ action: 'defaults.set', voices: { male: 6 } }), /Voice 6 is no longer offered/);
  assert.equal(db.raw('organisations', 'mv').studio, undefined);
});

test('Studio, switch on: catalogue marks premium voices and a premium voice can be the default', async () => {
  const { db, adm } = await studioSetup({ ...MV_FEATURES, premiumVoices: true });
  let cat = await adm({ action: 'catalogue' });
  assert.deepEqual(cat.voices.filter((v) => v.premium).map((v) => v.number), PREMIUM);
  await adm({ action: 'defaults.set', voices: { female: 2, male: 7 } });
  assert.deepEqual(db.raw('organisations', 'mv').studio.voices, { female: 2, male: 7 });
  cat = await adm({ action: 'catalogue' });
  assert.deepEqual([cat.voice_defaults.female, cat.voice_defaults.male], [2, 7]);
  await assert.rejects(adm({ action: 'defaults.set', voices: { female: 6 } }), /not a female voice/);
  // Switched off again: the stored premium defaults stop counting.
  await db.collection('organisations').doc('mv').update({ 'features.premiumVoices': false });
  cat = await adm({ action: 'catalogue' });
  assert.deepEqual([cat.voice_defaults.female, cat.voice_defaults.male], [1, 5]);
});

// ── Customer API: catalogue and news shots ───────────────────────────────────────────────────

const ADMIN = 'test-admin-key-not-real';
const ENV = { PUBLISH_ADMIN_KEY: ADMIN, PUBLISH_TOKEN_KEY: crypto.randomBytes(32).toString('base64') };
async function apiCtx(features) {
  const db = fakeDb();
  const key = loadKey(ENV.PUBLISH_TOKEN_KEY);
  const tokens = makeTokenStore({ db, key, refreshers: {}, now: () => 0 });
  const ctx = { db, env: ENV, fetch: fakeFetch([]), now: () => Date.parse('2026-12-19T05:00:00Z'), tokens, log: () => {} };
  await db.collection(ORGS).doc('o').set({ name: 'Org', balance: 5000, features, studio: ETN });
  const call = async (opts) => { const res = fakeRes(); await handle(fakeReq(opts), res, ctx); return res; };
  const k = (await call({ method: 'POST', path: '/api/publish/v1/admin/orgs/o/api-keys', headers: { 'X-Admin-Key': ADMIN }, body: { label: 'CMS' } })).body.api_key;
  return { db, call, k };
}
const SHOT = { headline: 'Premium voice test', body: 'One sentence of news. Another one.', music: 'none' };

test('API, switch off: GET /catalogue has no premium voices; POST /shots with voice 2 is a voice field error', async () => {
  const { call, k } = await apiCtx({ shots: true });
  const c = await call({ method: 'GET', path: '/api/v1/catalogue', headers: { 'X-API-Key': k } });
  assert.equal(c.statusCode, 200);
  assert.ok(c.body.voices.every((v) => !PREMIUM.includes(v.number) && !('premium' in v)));
  const r = await call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...SHOT, voice: 2 } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.error.details[0].field, 'voice');
  assert.match(r.body.error.details[0].message, /no longer offered/);
});

test('API, switch on: GET /catalogue lists them; POST /shots with voice 6 queues an ElevenLabs shot', async () => {
  const { db, call, k } = await apiCtx({ shots: true, premiumVoices: true });
  const c = await call({ method: 'GET', path: '/api/v1/catalogue', headers: { 'X-API-Key': k } });
  assert.deepEqual(c.body.voices.filter((v) => v.premium).map((v) => v.number), PREMIUM);
  const r = await call({ method: 'POST', path: '/api/v1/shots', headers: { 'X-API-Key': k }, body: { ...SHOT, voice: 6 } });
  assert.equal(r.statusCode, 202, JSON.stringify(r.body));
  const job = db.raw(SHOTS, r.body.id);
  assert.deepEqual([job.voice.number, job.voice.engine, job.voice.voiceId], [6, 'elevenlabs', 'YGQ072NxhyK8tmfTr86d']);
  assert.equal(validateShotRequest({ ...SHOT, voice: 6 }, { studio: ETN, assets: [] }).ok, false); // switch not passed → refused
});

test('TTS: a premium voice is spoken by ElevenLabs with its voice id and the key (fake fetch, no network)', async () => {
  const fetch = fakeFetch([{ method: 'POST', match: 'https://api.elevenlabs.io/v1/text-to-speech/', reply: () => new Response(Buffer.alloc(48000), { status: 200 }) }]);
  const out = await synthesize({ voice: C.findVoice(2, { premium: true }), text: 'Hello there.', elevenKey: 'k-test', fetch });
  assert.equal(out.engine, 'elevenlabs');
  assert.equal(fetch.calls.length, 1);
  assert.ok(fetch.calls[0].url.includes('/izSi63MW0URDnszWlZMX?'));
  assert.equal(fetch.calls[0].headers['xi-api-key'], 'k-test');
  await assert.rejects(synthesize({ voice: C.findVoice(2, { premium: true }), text: 'x', elevenKey: '', fetch }), /not configured/);
});
