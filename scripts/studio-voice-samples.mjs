#!/usr/bin/env node
/**
 * Short MP3 samples for the Studio's Gemini voices (catalogue numbers 9+; 1–8 are the clips played
 * to OrcaTek on 14 Dec and are already in public/studio/voices/). One paid Gemini TTS call per
 * missing sample, same REST path and key file as the ETN shot scripts (~/.config/gemini_key).
 *
 *   node scripts/studio-voice-samples.mjs --dry-run      # list what would be made, no calls
 *   node scripts/studio-voice-samples.mjs                # make the missing ones (at most --max, default 16)
 *   node scripts/studio-voice-samples.mjs --only 9,10    # just these numbers (re-makes them)
 *
 * Writes public/studio/voices/v{n}.mp3 (served by Hosting, the catalogue's sample_url).
 */
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));
const FFMPEG = require('ffmpeg-static');
const { VOICES } = await import(path.join(ROOT, 'functions/utils/studio/catalogue.js'));

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const max = Number(args[args.indexOf('--max') + 1]) || 16;
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',').map(Number)) : null;
const MODEL = 'gemini-2.5-flash-preview-tts';
const TEXT = 'வணக்கம். இன்றைய முக்கியச் செய்திகளைப் பார்ப்போம். சென்னையில் இன்று காலை முதல் மிதமான மழை பெய்து வருகிறது.';
const DIRECTION = 'Read this in a clear, confident, professional Tamil news-reader voice, at a steady broadcast pace: ';

const todo = VOICES.filter((v) => v.engine === 'gemini' && v.number >= 9)
  .filter((v) => (only ? only.has(v.number) : !existsSync(path.join(ROOT, 'public', v.sample))))
  .slice(0, max);
console.log(`${todo.length} sample(s) to make${dry ? ' (dry run, no calls)' : ''}: ${todo.map((v) => `v${v.number} ${v.name}`).join(', ') || 'none'}`);
if (dry || !todo.length) process.exit(0);

const keyFile = path.join(os.homedir(), '.config', 'gemini_key');
if (!existsSync(keyFile)) { console.error(`No Gemini key at ${keyFile}; skipping.`); process.exit(1); }
const KEY = readFileSync(keyFile, 'utf8').trim();
const CALL_CAP = 20; // paid calls in one run, retries included
let calls = 0;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'voice-samples-'));

for (const v of todo) {
  const body = { contents: [{ parts: [{ text: DIRECTION + TEXT }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v.voiceId } } } } };
  let pcm = null;
  for (let attempt = 0; attempt < 2 && !pcm && calls < CALL_CAP; attempt += 1) {
    calls += 1;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY }, body: JSON.stringify(body),
    });
    const d = await res.json().catch(() => ({}));
    const data = d?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (data) pcm = Buffer.from(data, 'base64');
    else console.warn(`v${v.number}: HTTP ${res.status} ${JSON.stringify(d).slice(0, 160)}`);
  }
  if (!pcm) { console.error(`v${v.number} ${v.name}: no audio, skipped`); continue; }
  const raw = path.join(tmp, `v${v.number}.pcm`);
  writeFileSync(raw, pcm);
  const out = path.join(ROOT, 'public', v.sample);
  execFileSync(FFMPEG, ['-loglevel', 'error', '-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', raw, '-af', 'loudnorm=I=-16', '-ar', '44100', '-b:a', '96k', out]);
  console.log(`v${v.number} ${v.name}: ${(pcm.length / 48000).toFixed(1)} s → ${path.relative(ROOT, out)}`);
}
rmSync(tmp, { recursive: true, force: true });
