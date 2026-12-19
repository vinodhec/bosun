/**
 * The Studio catalogue: voices, music tracks and backgrounds (images / frames), each with a short
 * stable NUMBER a customer can send through the API ("voice": 3, "music": 51, "background": 2).
 *
 *   voices       numbered in a fixed order, the same in every org. 1–8 are the set OrcaTek heard on
 *                14 Dec 2026; 9+ are further Gemini voices. 2, 3, 6, 7 are the premium (ElevenLabs)
 *                voices, offered only to an org with the `premiumVoices` switch on.
 *   music        built-in 1–4 (our own synthesised beds) + the org's own uploads (e.g. 50, 51).
 *   backgrounds  built-in 1–3 (drawn frames) + the org's own uploaded images.
 *
 * Numbers are per kind and unique within an org. An uploaded item takes the org's next counter
 * value (organisations/{orgId}.studio.counters.{music|background}, never below FIRST_UPLOAD_NUMBER);
 * the counter only moves forward, and a deleted item keeps its number on the soft-deleted asset
 * doc, so a number is never handed out twice. A seeded item may keep a number of its own (e.g. a
 * client's "track 51") if it is free and ≥ FIRST_UPLOAD_NUMBER.
 *
 * Pure: no I/O. The org's uploaded items come in as `assets` (studioAssets docs).
 */

export const ASSETS = 'studioAssets';
export const FIRST_UPLOAD_NUMBER = 11;
export const MAX_NUMBER = 9999;

/**
 * Voices. `engine` picks the speech service (utils/studio/tts.js): 'gemini' = a Gemini TTS prebuilt
 * voice (voiceId = its name), 'elevenlabs' = an ElevenLabs voice (voiceId = its voice id; costs
 * more and needs the ELEVENLABS_API_KEY secret). Number = position; NEVER renumber or reuse: a
 * customer may have the number in their code. Append new voices at the end.
 * Samples: 1–8 are the clips played to OrcaTek on 14 Dec; 9+ come from scripts/studio-voice-samples.mjs.
 *
 * Premium voices (PREMIUM_VOICES): 2, 3, 6 and 7, the ElevenLabs voices (about ₹55 a video to us).
 * Removed for everyone 16 Dec 2026, back 19 Dec 2026 (founder) ONLY for an org with the per-org
 * switch `premiumVoices` (utils/features.js). Without it they are not listed and a request for one
 * is the "no longer offered" field error, exactly as after the removal. Their numbers are never
 * given to another voice. Reels never use them: a premium voice in a reel falls back to the built-in voice of its gender (1 or 5).
 *
 * VOICES is the standard (Gemini) list every org gets; voicesFor(premium) adds the premium ones.
 */
export const PREMIUM_VOICE_NUMBERS = [2, 3, 6, 7];
/** The numbers not offered to an org without `premiumVoices` (the name from the 16 Dec removal). */
export const RETIRED_VOICE_NUMBERS = PREMIUM_VOICE_NUMBERS;
const voiceRow = ([number, name, engine, voiceId, gender, tone]) => ({ number, name, engine, voiceId, gender, tone, sample: `/studio/voices/v${number}.mp3` });
export const PREMIUM_VOICES = [
  [2, 'Harini', 'elevenlabs', 'izSi63MW0URDnszWlZMX', 'female', 'Strong narrator'],
  [3, 'Vanishree', 'elevenlabs', 'OUBMjq0LvBjb07bhwD3H', 'female', 'Friendly, modern'],
  [6, 'Rajan', 'elevenlabs', 'YGQ072NxhyK8tmfTr86d', 'male', 'Strong, clear'],
  [7, 'Chakravarti', 'elevenlabs', 'QQi0BaxoWChvvX4kUPre', 'male', 'Warm narrator'],
].map((r) => ({ ...voiceRow(r), premium: true }));
export const VOICES = [
  [1, 'Kore', 'gemini', 'Kore', 'female', 'Clear, confident'],
  [4, 'Leda', 'gemini', 'Leda', 'female', 'Young, bright'],
  [5, 'Charon', 'gemini', 'Charon', 'male', 'Steady, informative'],
  [8, 'Iapetus', 'gemini', 'Iapetus', 'male', 'Clear, even'],
  [9, 'Zephyr', 'gemini', 'Zephyr', 'female', 'Bright'],
  [10, 'Puck', 'gemini', 'Puck', 'male', 'Upbeat'],
  [11, 'Aoede', 'gemini', 'Aoede', 'female', 'Breezy'],
  [12, 'Fenrir', 'gemini', 'Fenrir', 'male', 'Excitable'],
  [13, 'Autonoe', 'gemini', 'Autonoe', 'female', 'Bright'],
  [14, 'Orus', 'gemini', 'Orus', 'male', 'Firm'],
  [15, 'Despina', 'gemini', 'Despina', 'female', 'Smooth'],
  [16, 'Enceladus', 'gemini', 'Enceladus', 'male', 'Breathy'],
  [17, 'Erinome', 'gemini', 'Erinome', 'female', 'Clear'],
  [18, 'Algieba', 'gemini', 'Algieba', 'male', 'Smooth'],
  [19, 'Achernar', 'gemini', 'Achernar', 'female', 'Soft'],
  [20, 'Rasalgethi', 'gemini', 'Rasalgethi', 'male', 'Informative'],
  [21, 'Gacrux', 'gemini', 'Gacrux', 'female', 'Mature'],
  [22, 'Schedar', 'gemini', 'Schedar', 'male', 'Even'],
  [23, 'Sulafat', 'gemini', 'Sulafat', 'female', 'Warm'],
  [24, 'Achird', 'gemini', 'Achird', 'male', 'Friendly'],
].map(voiceRow);
/** Every voice, standard and premium, by number. */
export const ALL_VOICES = [...VOICES, ...PREMIUM_VOICES].sort((a, b) => a.number - b.number);
/** The voices an org may use: the standard ones, plus the premium ones when its switch is on. */
export const voicesFor = (premium = false) => (premium ? ALL_VOICES : VOICES);

/**
 * Per-org voice samples (founder 19 Dec 2026): an org whose `studio.voiceSampleSet` names a set
 * here hears every listed voice read a line from its own videos (MaadiVeedu: the opening of its
 * Tamil "Post Property" tutorial) instead of the generic news line. The files are
 * public/studio/voices/sets/<set>/v{n}.mp3, made by scripts/studio-voice-sample-set.mjs; a voice
 * not listed (or an unknown set) keeps its generic sample. Set it with scripts/voice-sample-set.mjs.
 */
export const VOICE_SAMPLE_SETS = {
  // The opening of the Tamil "Post Property" tutorial, every voice (made 19 Dec 2026).
  'maadiveedu-post-property': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
};
export const SAMPLE_SET_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The sample a voice plays for an org with sample set `set` (its `studio.voiceSampleSet`). */
export function sampleUrlFor(v, set, sets = VOICE_SAMPLE_SETS) {
  const list = typeof set === 'string' && SAMPLE_SET_RE.test(set) && Object.hasOwn(sets, set) ? sets[set] : null;
  return list && list.includes(v.number) ? `/studio/voices/sets/${set}/v${v.number}.mp3` : v.sample;
}

const index = (list) => ({ byName: new Map(list.map((v) => [v.name.toLowerCase(), v])), byNumber: new Map(list.map((v) => [v.number, v])) });
const STANDARD_INDEX = index(VOICES);
const ALL_INDEX = index(ALL_VOICES);

/** Used when an org has not picked its own defaults (voice numbers; Gemini, the cheaper engine). */
export const BUILTIN_VOICE_DEFAULTS = { male: 5, female: 1, default: 'female' };

/**
 * Built-in music: our own synthesised beds (no licence questions), the m1–m4 OrcaTek heard on
 * 14 Dec. The mp3s ship in functions/assets/studio/music/ (rendering) and public/studio/music/
 * (previews). Looped under the voice when the shot is longer than the bed.
 */
export const BUILTIN_MUSIC = [
  { number: 1, name: 'Breaking news · fast pulse', file: 'm1.mp3', durationSec: 24, builtin: true },
  { number: 2, name: 'Calm bulletin · soft pads', file: 'm2.mp3', durationSec: 24, builtin: true },
  { number: 3, name: 'Serious · slow, low', file: 'm3.mp3', durationSec: 20.6, builtin: true },
  { number: 4, name: 'Positive · light, upbeat', file: 'm4.mp3', durationSec: 22.2, builtin: true },
].map((m) => ({ ...m, url: `/studio/music/${m.file}` }));
/** Unset defaults: a news shot gets the calm bed, a breaking-news shot the fast pulse. */
export const BUILTIN_MUSIC_DEFAULT = 2;
export const BUILTIN_MUSIC_BREAKING_DEFAULT = 1;

/**
 * Built-in backgrounds: drawn frames. `palette` drives the shot frame, the thumbnail title band and
 * the end card. An uploaded image background uses palette 'navy' unless the org picks another.
 */
export const PALETTES = {
  navy: { top: '#0a1634', bottom: '#162c60', accent: '#18346e', dark: '#0c1c42', gold: '#f4be28', yellow: '#ffde28', ticker: '#08122c' },
  red: { top: '#4e080e', bottom: '#820e16', accent: '#c81018', dark: '#6e080e', gold: '#f4be28', yellow: '#ffde28', ticker: '#46060a' },
  charcoal: { top: '#16181d', bottom: '#2a2e36', accent: '#3a3f4a', dark: '#111318', gold: '#e8c46a', yellow: '#ffe27a', ticker: '#0d0f12' },
};
export const BUILTIN_BACKGROUNDS = [
  { number: 1, name: 'Breaking', palette: 'red', breaking: true, builtin: true },
  { number: 2, name: 'News', palette: 'navy', breaking: false, builtin: true },
  { number: 3, name: 'Charcoal', palette: 'charcoal', breaking: false, builtin: true },
];
export const BUILTIN_BACKGROUND_DEFAULT = 2;
export const BUILTIN_BACKGROUND_BREAKING_DEFAULT = 1;

/**
 * A voice by number (3 or "3") or name ("Leda"); null when there is none. Premium voices are found
 * only with `premium: true` (the org's `premiumVoices` switch).
 */
export const findVoice = (v, { premium = false } = {}) => {
  const { byName, byNumber } = premium ? ALL_INDEX : STANDARD_INDEX;
  if (typeof v === 'number') return byNumber.get(v) || null;
  const s = String(v ?? '').trim();
  if (/^\d{1,4}$/.test(s)) return byNumber.get(Number(s)) || null;
  return byName.get(s.toLowerCase()) || null;
};

/** Is `n` (3 or "3") a premium voice number? */
export const isPremiumVoiceNumber = (n) => PREMIUM_VOICE_NUMBERS.includes(Number(n));

/**
 * The voice a listing reel actually speaks with: reels always use a standard voice, so a premium
 * voice (an org default or a number the platform sent) falls back to the built-in voice of its gender (female 1 Kore, male 5 Charon).
 */
export const REEL_FALLBACK_VOICE = 1;
export function reelVoice(v) {
  if (v && !v.premium && v.engine !== 'elevenlabs') return v;
  // Keep the gender: a premium male voice falls back to the built-in male voice (5, Charon).
  return findVoice(v?.gender === 'male' ? BUILTIN_VOICE_DEFAULTS.male : REEL_FALLBACK_VOICE);
}

/**
 * The org's voice defaults as voice numbers ({ male, female, default }), filled from the built-ins.
 * A premium default counts only while the org's `premiumVoices` switch is on (`premium`); after it
 * is switched off the built-in default for that gender is used again.
 */
export function voiceDefaults(studio, { premium = false } = {}) {
  const v = studio?.voices || {};
  const find = (x) => findVoice(x, { premium });
  const male = find(v.male)?.gender === 'male' ? find(v.male).number : BUILTIN_VOICE_DEFAULTS.male;
  const female = find(v.female)?.gender === 'female' ? find(v.female).number : BUILTIN_VOICE_DEFAULTS.female;
  const def = v.default === 'male' || v.default === 'female' ? v.default : BUILTIN_VOICE_DEFAULTS.default;
  return { male, female, default: def };
}

const live = (assets, kind) => (assets || []).filter((a) => a.kind === kind && !a.deletedAtMs);

/** Every music track the org can use: built-ins first, then its uploads, by number. */
export function musicList(assets) {
  return [...BUILTIN_MUSIC, ...live(assets, 'music')].sort((a, b) => a.number - b.number);
}
export function backgroundList(assets) {
  return [...BUILTIN_BACKGROUNDS, ...live(assets, 'background')].sort((a, b) => a.number - b.number);
}

/**
 * The org's default music number, or null for "no music". Two defaults: `default` (news) and
 * `breakingDefault` (a breaking-news shot); a breaking shot without its own falls back to the
 * news default only if the org set one, else to the built-in fast pulse.
 */
export function defaultMusicNumber(studio, assets, { breaking = false } = {}) {
  const m = studio?.music || {};
  const pick = (d) => (d === null || d === 'none' ? null : Number.isInteger(d) && musicList(assets).some((x) => x.number === d) ? d : undefined);
  if (breaking) {
    const b = pick(m.breakingDefault);
    if (b !== undefined) return b;
    return BUILTIN_MUSIC_BREAKING_DEFAULT;
  }
  const d = pick(m.default);
  return d !== undefined ? d : BUILTIN_MUSIC_DEFAULT;
}
export function defaultBackgroundNumber(studio, assets, { breaking = false } = {}) {
  const b = studio?.background || {};
  const ok = (d) => Number.isInteger(d) && backgroundList(assets).some((x) => x.number === d);
  if (breaking) return ok(b.breakingDefault) ? b.breakingDefault : BUILTIN_BACKGROUND_BREAKING_DEFAULT;
  return ok(b.default) ? b.default : BUILTIN_BACKGROUND_DEFAULT;
}

/** A number sent as 3 or "3". Anything else → NaN. */
function asNumber(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
  if (typeof v === 'string' && /^\d{1,4}$/.test(v.trim())) return Number(v.trim());
  return NaN;
}

/**
 * Resolve what a request asked for against the org's catalogue.
 *   voice       "male" | "female" | a voice number | a voice name | absent (org default)
 *   music       a number | "default" | "none" | absent (org default)
 *   background  a number | "default" | absent (org default)
 * Only the fields named in `fields` are resolved (a reel has no background, for one).
 * `premium`: the org's `premiumVoices` switch; without it 2, 3, 6, 7 are "no longer offered".
 * @returns {{ ok: true, voice?, music?, background? } | { ok: false, errors: {field, message}[] }}
 *   voice = { number, name, gender, engine, voiceId }, music = null | catalogue item, background = catalogue item.
 */
export function resolveSelection(body, { studio, assets, fields = ['voice', 'music', 'background'], breaking = false, premium = false } = {}) {
  const errors = [];
  const out = {};
  const b = body || {};
  if (fields.includes('voice')) {
    const d = voiceDefaults(studio, { premium });
    const find = (x) => findVoice(x, { premium });
    const raw = b.voice;
    let v = null;
    if (raw == null || raw === '' || raw === 'default') v = find(d[d.default]);
    else if (raw === 'male' || raw === 'female') v = find(d[raw]);
    else if (Number.isFinite(asNumber(raw))) {
      v = find(asNumber(raw));
      if (!v) errors.push({ field: 'voice', message: `Voice ${raw} ${RETIRED_VOICE_NUMBERS.includes(asNumber(raw)) ? 'is no longer offered' : 'does not exist'}. Use "male", "female" or a voice number (GET /api/v1/catalogue lists them).` });
    } else if (typeof raw === 'string' && find(raw)) v = find(raw);
    else errors.push({ field: 'voice', message: 'voice must be "male", "female" or a voice number (GET /api/v1/catalogue lists them).' });
    if (v) out.voice = { number: v.number, name: v.name, gender: v.gender, engine: v.engine, voiceId: v.voiceId, ...(v.premium ? { premium: true } : {}) };
  }
  if (fields.includes('music')) {
    const raw = b.music;
    const list = musicList(assets);
    if (raw == null || raw === '' || raw === 'default') {
      const n = defaultMusicNumber(studio, assets, { breaking });
      out.music = n == null ? null : list.find((m) => m.number === n);
    } else if (raw === 'none' || raw === false) out.music = null;
    else {
      const n = asNumber(raw);
      const m = Number.isFinite(n) ? list.find((x) => x.number === n) : null;
      if (m) out.music = m;
      else errors.push({ field: 'music', message: Number.isFinite(n) ? `Music ${raw} does not exist in your library. Use a music number, "default" or "none" (GET /api/v1/catalogue lists them).` : 'music must be a music number, "default" or "none".' });
    }
  }
  if (fields.includes('background')) {
    const raw = b.background;
    const list = backgroundList(assets);
    if (raw == null || raw === '' || raw === 'default') {
      const n = defaultBackgroundNumber(studio, assets, { breaking });
      out.background = list.find((m) => m.number === n);
    } else {
      const n = asNumber(raw);
      const m = Number.isFinite(n) ? list.find((x) => x.number === n) : null;
      if (m) out.background = m;
      else errors.push({ field: 'background', message: Number.isFinite(n) ? `Background ${raw} does not exist in your library. Use a background number or "default" (GET /api/v1/catalogue lists them).` : 'background must be a background number or "default".' });
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, ...out };
}

/** The palette for a background item (built-in or uploaded). */
export function paletteFor(bg) {
  return PALETTES[bg?.palette] || PALETTES.navy;
}

/**
 * The next number for an upload of `kind`, given the org's counter and every asset of that kind
 * it ever had (deleted ones included). `wanted` asks for a specific number (seeding).
 */
export function nextNumber({ counter, assets, kind, wanted = null }) {
  const taken = new Set((assets || []).filter((a) => a.kind === kind).map((a) => a.number));
  const builtins = kind === 'music' ? BUILTIN_MUSIC : BUILTIN_BACKGROUNDS;
  for (const b of builtins) taken.add(b.number);
  if (wanted != null) {
    if (!Number.isInteger(wanted) || wanted < FIRST_UPLOAD_NUMBER || wanted > MAX_NUMBER) throw new Error(`number must be ${FIRST_UPLOAD_NUMBER}–${MAX_NUMBER}`);
    if (taken.has(wanted)) throw new Error(`number ${wanted} is already used`);
    return { number: wanted, counter: Math.max(counter || FIRST_UPLOAD_NUMBER, wanted + 1) };
  }
  let n = Math.max(counter || FIRST_UPLOAD_NUMBER, FIRST_UPLOAD_NUMBER, ...[...taken].map((x) => x + 1).filter((x) => x >= FIRST_UPLOAD_NUMBER));
  while (taken.has(n)) n += 1;
  if (n > MAX_NUMBER) throw new Error('no numbers left');
  return { number: n, counter: n + 1 };
}

/**
 * The catalogue as the API and the Studio show it. Never includes storage paths or prices.
 * `premium` (the org's `premiumVoices` switch) adds voices 2, 3, 6, 7 with `premium: true`; without
 * it the view is exactly what it was before premium voices came back.
 */
export function catalogueView({ studio, assets, premium = false }) {
  const d = voiceDefaults(studio, { premium });
  const dm = defaultMusicNumber(studio, assets);
  const dmb = defaultMusicNumber(studio, assets, { breaking: true });
  const db = defaultBackgroundNumber(studio, assets);
  const dbb = defaultBackgroundNumber(studio, assets, { breaking: true });
  return {
    voices: voicesFor(premium).map((v) => ({
      number: v.number, name: v.name, gender: v.gender, tone: v.tone, engine: v.engine, sample_url: sampleUrlFor(v, studio?.voiceSampleSet),
      default_for: d.male === v.number ? 'male' : d.female === v.number ? 'female' : null,
      ...(v.premium ? { premium: true } : {}),
    })),
    voice_defaults: { male: d.male, female: d.female, default: d.default },
    music: musicList(assets).map((m) => ({
      id: m.builtin ? null : m.id || null, number: m.number, name: m.name, builtin: !!m.builtin, duration_sec: m.durationSec ?? null,
      url: m.url || null, default: m.number === dm, breaking_default: m.number === dmb,
    })),
    music_default: dm,
    music_breaking_default: dmb,
    backgrounds: backgroundList(assets).map((b) => ({
      id: b.builtin ? null : b.id || null, number: b.number, name: b.name, builtin: !!b.builtin, palette: b.palette || 'navy',
      url: b.url || null, default: b.number === db, breaking_default: b.number === dbb,
    })),
    background_default: db,
    background_breaking_default: dbb,
  };
}
