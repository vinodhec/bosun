// The numbered Studio catalogue: voices 1–8 as OrcaTek heard them on 14 Dec, defaults, the API
// selection rules (voice / music / background), and numbers that are never reused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as C from '../../utils/studio/catalogue.js';

test('voices keep their numbers (2, 3, 6, 7 retired, never reused); numbers are unique and samples exist', () => {
  const first = C.VOICES.slice(0, 4).map((v) => `${v.number}:${v.voiceId}:${v.gender}`);
  assert.deepEqual(first, ['1:Kore:female', '4:Leda:female', '5:Charon:male', '8:Iapetus:male']);
  assert.equal(new Set(C.VOICES.map((v) => v.number)).size, C.VOICES.length);
  const nums = C.VOICES.map((v) => v.number);
  assert.deepEqual(nums, [1, 4, 5, 8, ...Array.from({ length: 16 }, (_, i) => i + 9)]);
  for (const n of C.RETIRED_VOICE_NUMBERS) assert.ok(!nums.includes(n), n);
  for (const v of C.VOICES) assert.ok(fs.existsSync(new URL(`../../../public${v.sample}`, import.meta.url)), v.sample);
  for (const m of C.BUILTIN_MUSIC) {
    assert.ok(fs.existsSync(new URL(`../../assets/studio/music/${m.file}`, import.meta.url)), m.file);
    assert.ok(fs.existsSync(new URL(`../../../public${m.url}`, import.meta.url)), m.url);
  }
  assert.deepEqual(C.BUILTIN_MUSIC.map((m) => m.number), [1, 2, 3, 4]);
});

const ETN = { voices: { male: 5, female: 4, default: 'female' }, music: { default: 50 }, background: { default: 2 } };
const ASSETS = [
  { id: 'a', kind: 'music', number: 50, name: 'ETN track 50', storagePath: 'studio/o/music/a.mpeg' },
  { id: 'b', kind: 'music', number: 51, name: 'ETN track 51', storagePath: 'studio/o/music/b.mpeg' },
  { id: 'c', kind: 'music', number: 52, name: 'Old', deletedAtMs: 1 },
  { id: 'd', kind: 'background', number: 11, name: 'Logo frame', palette: 'red', contentType: 'image/png' },
];

test('absent fields use the org defaults; "male"/"female" use the org picks', () => {
  const r = C.resolveSelection({}, { studio: ETN, assets: ASSETS });
  assert.equal(r.ok, true);
  assert.deepEqual([r.voice.number, r.voice.name, r.voice.engine], [4, 'Leda', 'gemini']);
  assert.equal(r.music.number, 50);
  assert.equal(r.background.number, 2);
  assert.equal(C.resolveSelection({ voice: 'male' }, { studio: ETN, assets: ASSETS }).voice.name, 'Charon');
  const fresh = C.resolveSelection({}, { studio: {}, assets: [] });
  assert.deepEqual([fresh.voice.number, fresh.music.number, fresh.background.number], [1, 2, 2]);
  const brk = C.resolveSelection({}, { studio: {}, assets: [], breaking: true });
  assert.deepEqual([brk.music.number, brk.background.number], [1, 1]);
  const etnBrk = C.resolveSelection({}, { studio: { ...ETN, music: { default: 50, breakingDefault: 51 } }, assets: ASSETS, breaking: true });
  assert.equal(etnBrk.music.number, 51);
});

test('numbers (also as strings), "none" music; removed premium voices are field errors', () => {
  const r = C.resolveSelection({ voice: 8, music: '51', background: 11 }, { studio: ETN, assets: ASSETS });
  assert.deepEqual([r.voice.name, r.voice.engine, r.voice.voiceId], ['Iapetus', 'gemini', 'Iapetus']);
  for (const n of [2, 3, 6, 7]) {
    const x = C.resolveSelection({ voice: n }, { studio: ETN, assets: ASSETS });
    assert.equal(x.ok, false);
    assert.match(x.errors[0].message, new RegExp(`Voice ${n} is no longer offered`));
  }
  assert.ok(C.VOICES.every((v) => v.engine === 'gemini'));
  assert.equal(r.music.name, 'ETN track 51');
  assert.equal(r.background.name, 'Logo frame');
  assert.equal(C.resolveSelection({ music: 'none' }, { studio: ETN, assets: ASSETS }).music, null);
  assert.equal(C.resolveSelection({}, { studio: { music: { default: null } }, assets: [] }).music, null);
});

test('unknown or deleted numbers are field errors', () => {
  const r = C.resolveSelection({ voice: 99, music: 52, background: 'blue' }, { studio: ETN, assets: ASSETS });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => e.field), ['voice', 'music', 'background']);
  assert.match(r.errors[0].message, /Voice 99 does not exist/);
  assert.match(r.errors[1].message, /Music 52 does not exist/);
});

test('an org default that points at a missing item falls back to the built-in', () => {
  assert.equal(C.defaultMusicNumber({ music: { default: 52 } }, ASSETS), C.BUILTIN_MUSIC_DEFAULT);
  assert.equal(C.voiceDefaults({ voices: { male: 4 } }).male, C.BUILTIN_VOICE_DEFAULTS.male); // 4 is female
});

test('numbers are never reused: deleted and seeded numbers stay taken', () => {
  assert.deepEqual(C.nextNumber({ counter: null, assets: [], kind: 'music' }), { number: C.FIRST_UPLOAD_NUMBER, counter: C.FIRST_UPLOAD_NUMBER + 1 });
  assert.equal(C.nextNumber({ counter: 12, assets: ASSETS, kind: 'music' }).number, 53); // after 50, 51, deleted 52
  assert.deepEqual(C.nextNumber({ counter: 11, assets: [], kind: 'music', wanted: 50 }), { number: 50, counter: 51 });
  assert.throws(() => C.nextNumber({ counter: 11, assets: ASSETS, kind: 'music', wanted: 52 }), /already used/);
  assert.throws(() => C.nextNumber({ counter: 11, assets: [], kind: 'music', wanted: 3 }), /must be/);
});

test('the catalogue view shows numbers and defaults, never storage paths', () => {
  const v = C.catalogueView({ studio: ETN, assets: ASSETS });
  assert.deepEqual(v.voice_defaults, { male: 5, female: 4, default: 'female' });
  assert.equal(v.voices.find((x) => x.number === 4).default_for, 'female');
  assert.deepEqual(v.music.map((m) => m.number), [1, 2, 3, 4, 50, 51]);
  assert.equal(v.music_default, 50);
  assert.ok(!JSON.stringify(v).includes('storagePath') && !JSON.stringify(v).includes('studio/o/'));
});

test('every voice a sample set lists has its file under public/ (and only real voices are listed)', () => {
  for (const [set, nums] of Object.entries(C.VOICE_SAMPLE_SETS)) {
    assert.match(set, C.SAMPLE_SET_RE);
    for (const n of nums) {
      assert.ok(C.ALL_VOICES.some((v) => v.number === n), `${set}: voice ${n} does not exist`);
      const url = C.sampleUrlFor(C.ALL_VOICES.find((v) => v.number === n), set);
      assert.equal(url, `/studio/voices/sets/${set}/v${n}.mp3`);
      assert.ok(fs.existsSync(new URL(`../../../public${url}`, import.meta.url)), url);
    }
  }
});
