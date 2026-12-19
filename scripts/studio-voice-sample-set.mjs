#!/usr/bin/env node
/**
 * One org's own voice samples: every voice reads the same line from that org's real video, so the
 * client hears each voice as their video would sound (founder 19 Dec 2026, first for MaadiVeedu's
 * Tamil "Post Property" tutorial). Served from public/studio/voices/sets/<set>/v{n}.mp3 when the
 * org's `studio.voiceSampleSet` names the set and the voice is in VOICE_SAMPLE_SETS
 * (functions/utils/studio/catalogue.js); any other voice keeps its generic sample.
 *
 *   node scripts/studio-voice-sample-set.mjs <set> --dry-run            # list what would be made, no calls
 *   node scripts/studio-voice-sample-set.mjs <set>                      # the Gemini voices (missing files only)
 *   node scripts/studio-voice-sample-set.mjs <set> --only 23,24         # just these numbers (re-makes them)
 *   node scripts/studio-voice-sample-set.mjs <set> --premium --project bosun-76bba
 *        # also the ElevenLabs voices (2, 3, 6, 7): reads ELEVENLABS_API_KEY with
 *        # `firebase functions:secrets:access`, checks the remaining credit first, stops at --max-chars (default 1000)
 *
 * Gemini: same model, style line, trimming and loudness as the tutorial voice-over
 * (mv-evidence/tutorials/tools/lib.mjs + voice.mjs: gemini-2.5-flash-preview-tts, 24 kHz, the
 * "warm, clear, friendly ... explaining patiently to a house owner" line, silence trimmed at both
 * ends, loudnorm I=-16 TP=-1.5), key from ~/.config/gemini_key. ElevenLabs: exactly what
 * utils/studio/tts.js sends (eleven_multilingual_v2, its voice settings, language_code 'ta').
 * Every clip is checked (8–25 s, not silent, not clipped) and retried at most twice.
 * Writes 44.1 kHz mono 96 kb/s mp3, like the generic samples. FFMPEG=<path> overrides ffmpeg-static.
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));
const FFMPEG = process.env.FFMPEG || require('ffmpeg-static');
const { ALL_VOICES, VOICE_SAMPLE_SETS } = await import(path.join(ROOT, 'functions/utils/studio/catalogue.js'));
const { ELEVEN_MODEL, ELEVEN_SETTINGS } = await import(path.join(ROOT, 'functions/utils/studio/tts.js'));

/** What each set's clips say. Add a set here and in VOICE_SAMPLE_SETS. */
const SETS = {
  'maadiveedu-post-property': {
    text: 'மாடிவீடுல மனையை விற்பனைக்கு போடுறது எப்படி? பார்க்கலாம். முதல்ல maadiveedu.com திறந்து, மேல இருக்கற Post Property பட்டனை தொடுங்க. உங்க மொபைல் நம்பரை போட்டு, Get OTP தொடுங்க.',
    // The tutorial's style line (lib.mjs STYLE), with "woman" for "man" on the male voices.
    style: (gender) => `Read this in natural spoken Tamil, the everyday Tamil of Tamil Nadu, as a warm, clear, friendly ${gender === 'male' ? 'man' : 'woman'} explaining patiently to a house owner. Calm, unhurried pace, smiling tone: `,
  },
};

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const valueFlags = new Set(['--only', '--project', '--max-chars']);
const set = args.find((a, i) => !a.startsWith('--') && !valueFlags.has(args[i - 1]));
const def = SETS[set];
if (!def) { console.error(`Usage: studio-voice-sample-set.mjs <${Object.keys(SETS).join('|')}> [--dry-run] [--only 1,4] [--premium --project <id>] [--max-chars N]`); process.exit(2); }
const dry = args.includes('--dry-run');
const premium = args.includes('--premium');
const project = opt('--project');
const maxChars = Number(opt('--max-chars')) || 1000;
const only = opt('--only') ? new Set(opt('--only').split(',').map(Number)) : null;
if (premium && !project && !dry) { console.error('--premium needs --project (to read the ElevenLabs key).'); process.exit(2); }

const OUT_DIR = path.join(ROOT, 'public', 'studio', 'voices', 'sets', set);
const outFile = (n) => path.join(OUT_DIR, `v${n}.mp3`);
const todo = ALL_VOICES
  .filter((v) => (v.engine === 'gemini' || (premium && v.engine === 'elevenlabs')))
  .filter((v) => (only ? only.has(v.number) : !existsSync(outFile(v.number))));
console.log(`${set}: ${todo.length} clip(s) to make${dry ? ' (dry run, no calls)' : ''}: ${todo.map((v) => `v${v.number} ${v.name}`).join(', ') || 'none'}`);
const listed = new Set(VOICE_SAMPLE_SETS[set] || []);
const unlisted = todo.filter((v) => !listed.has(v.number)).map((v) => v.number);
if (unlisted.length) console.log(`note: not in VOICE_SAMPLE_SETS['${set}'] yet (served only once added): ${unlisted.join(', ')}`);
if (dry || !todo.length) process.exit(0);

mkdirSync(OUT_DIR, { recursive: true });
const tmp = mkdtempSync(path.join(os.tmpdir(), 'voice-set-'));
const ff = (a) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
const usage = { geminiCalls: 0, elevenCalls: 0, elevenChars: 0 };

const GEMINI_MODEL = 'gemini-2.5-flash-preview-tts'; // utils/studio/tts.js GEMINI_TTS_MODEL, reel.js TTS_MODEL
const GEMINI_CALL_CAP = 60;
let geminiKey = null;
const gKey = () => {
  if (geminiKey) return geminiKey;
  const f = path.join(os.homedir(), '.config', 'gemini_key');
  if (!existsSync(f)) throw new Error(`No Gemini key at ${f}`);
  return (geminiKey = readFileSync(f, 'utf8').trim());
};
async function gemini(v) {
  if (usage.geminiCalls >= GEMINI_CALL_CAP) throw new Error('Gemini call cap reached');
  usage.geminiCalls += 1;
  const body = { contents: [{ parts: [{ text: def.style(v.gender) + def.text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v.voiceId } } } } };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': gKey() }, body: JSON.stringify(body),
  });
  const d = await res.json().catch(() => ({}));
  const part = d?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part) throw new Error(`HTTP ${res.status} ${JSON.stringify(d?.error?.message || d?.candidates?.[0]?.finishReason || '').slice(0, 160)}`);
  const rate = Number((String(part.inlineData.mimeType || '').match(/rate=(\d+)/) || [])[1]) || 24000;
  return { pcm: Buffer.from(part.inlineData.data, 'base64'), rate };
}

let elevenKey = null;
async function elevenReady() {
  const r = spawnSync('firebase', ['functions:secrets:access', 'ELEVENLABS_API_KEY', '--project', project], { encoding: 'utf8' });
  elevenKey = String(r.stdout || '').trim();
  if (r.status !== 0 || !elevenKey) throw new Error('could not read ELEVENLABS_API_KEY');
  const s = await (await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': elevenKey } })).json();
  const left = Number(s.character_limit) - Number(s.character_count);
  console.log(`ElevenLabs ${s.tier}: ${s.character_count} / ${s.character_limit} characters used (${left} left)`);
  if (!(left >= 2000)) throw new Error('less than 2,000 ElevenLabs characters left');
}
async function eleven(v) {
  const t = def.text;
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(v.voiceId)}?output_format=pcm_24000`;
  const call = async (withLang) => {
    // Counted as spent before the call, so a failed call can never take the total past the cap.
    if (usage.elevenChars + t.length > maxChars) throw new Error(`would pass --max-chars ${maxChars}`);
    usage.elevenCalls += 1;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'xi-api-key': elevenKey, 'content-type': 'application/json', accept: 'audio/pcm' },
      body: JSON.stringify({ text: t, model_id: ELEVEN_MODEL, ...(withLang ? { language_code: 'ta' } : {}), voice_settings: ELEVEN_SETTINGS }),
    });
    usage.elevenChars += t.length;
    return res;
  };
  let res = await call(true);
  if (!res.ok && res.status < 500 && res.status !== 401 && res.status !== 429) res = await call(false);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
  return { pcm: Buffer.from(await res.arrayBuffer()), rate: 24000 };
}

/** Is this raw take usable? Clipped = more than 0.05% of samples at full scale. */
function checkPcm({ pcm, rate }) {
  if (!pcm || pcm.length < 2000) return 'empty';
  let full = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) if (Math.abs(pcm.readInt16LE(i)) >= 32700) full += 1;
  if (full / (pcm.length / 2) > 0.0005) return `clipped (${full} samples at full scale)`;
  const sec = pcm.length / (2 * rate);
  if (sec < 8 || sec > 26) return `raw length ${sec.toFixed(1)} s`;
  return null;
}
/** Duration and loudness of the finished mp3. */
function measure(file) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const e = r.stderr || '';
  const dur = (e.match(/Duration: (\d+):(\d+):([\d.]+)/) || []).slice(1).map(Number);
  return {
    sec: dur.length ? dur[0] * 3600 + dur[1] * 60 + dur[2] : 0,
    mean: Number((e.match(/mean_volume: (-?[\d.]+) dB/) || [])[1]),
    max: Number((e.match(/max_volume: (-?[\d.]+) dB/) || [])[1]),
  };
}

const results = [];
if (premium && todo.some((v) => v.engine === 'elevenlabs')) {
  try { await elevenReady(); } catch (e) {
    console.error(`ElevenLabs skipped: ${e.message}`);
    todo.splice(0, todo.length, ...todo.filter((v) => v.engine !== 'elevenlabs'));
  }
}
for (const v of todo) {
  let done = null;
  let why = '';
  for (let attempt = 0; attempt < 3 && !done; attempt += 1) {
    let take;
    try { take = v.engine === 'elevenlabs' ? await eleven(v) : await gemini(v); } catch (e) { why = e.message; if (/cap|max-chars/.test(why)) break; continue; }
    const bad = checkPcm(take);
    if (bad) { why = bad; console.warn(`v${v.number} ${v.name}: take ${attempt + 1} ${bad}`); continue; }
    const raw = path.join(tmp, `v${v.number}.pcm`);
    writeFileSync(raw, take.pcm);
    const out = outFile(v.number);
    ff(['-f', 's16le', '-ar', String(take.rate), '-ac', '1', '-i', raw, '-af',
      'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse,loudnorm=I=-16:TP=-1.5:LRA=11',
      '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k', out]);
    const m = measure(out);
    if (m.sec < 8 || m.sec > 25 || !(m.mean > -35)) { why = `after trim ${m.sec.toFixed(1)} s, mean ${m.mean} dB`; console.warn(`v${v.number}: ${why}`); continue; }
    done = m;
  }
  if (done) console.log(`v${v.number} ${v.name} (${v.engine}): ${done.sec.toFixed(1)} s, mean ${done.mean} dB, peak ${done.max} dB`);
  else console.error(`v${v.number} ${v.name}: FAILED (${why}); keeps the generic sample`);
  results.push({ number: v.number, name: v.name, engine: v.engine, ok: !!done, ...(done ? { sec: +done.sec.toFixed(2) } : { why }) });
}
rmSync(tmp, { recursive: true, force: true });
console.log(JSON.stringify({ usage, results }));
