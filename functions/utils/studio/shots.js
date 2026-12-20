/**
 * News shots: POST /api/v1/shots makes a 1080×1920 news video from a headline and body text, in the
 * org's voice, music and frame (numbers from GET /api/v1/catalogue), optionally handed to the
 * publishing pipeline when it is ready. docs/CUSTOMER_API.md is the customer-facing contract.
 *
 *   validateShotRequest()  pure; every problem in one 400 with field details
 *   createShot()           shotJobs/{id} (status queued); idempotent on idempotency_key
 *   processShot()          the worker (handlers/shots.js, Firestore-triggered like reelJobs):
 *                          one TTS take → pictures (one made with Nano Banana 3 when none is usable,
 *                          shotImage.js) → shotRender.renderShot → Storage → meter → media library
 *                          → optional publish post
 *   shotView()             the API shape
 *
 * Billing: cost-plus per shot (shared/billing.js shotChargePaise, a generated picture included), settled through the shared meter
 * (service news_shot, idempotent on the shot id). A failed shot bills nothing.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { resolveSelection, paletteFor } from './catalogue.js';
import { listAssets, recordMedia } from './library.js';
import { BULLETIN_DIRECTION_TA, BULLETIN_DIRECTION_EN, pcmSeconds } from './tts.js';
import { splitSentences, buildSegments, dateLabel } from './shotRender.js';
import { spokenText } from './spoken.js';
import { validatePostRequest } from '../publish/validate.js';
import { shotChargePaise, shotTtsCostUsd, shotRenderCostUsd, shotImageCostUsd } from '../../shared/billing.js';

export const SHOTS = 'shotJobs';
export const SHOT_IDEMPOTENCY = 'shotIdempotency';
export const LIMITS = {
  HEADLINE: 160, HEADLINE_LINE: 40, BODY: 2000, SENTENCES: 12, IMAGES: 6, IMAGE_BYTES: 8 * 1024 * 1024,
  LABEL: 30, CATEGORY: 16, DATE: 30, TICKER: 300, IN_FLIGHT: 10,
};
export const WORKER = { vcpu: 2, gib: 4 }; // handlers/shots.js runs on this size; the render cost uses it
const MUSIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'studio', 'music');
const PLACEHOLDER_VIDEO = 'https://bosun.invalid/shot.mp4';

const httpsUrl = (v) => {
  if (typeof v !== 'string' || !v.trim() || v.length > 2048) return null;
  try { const u = new URL(v.trim()); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
};
const len = (s) => [...String(s || '')].length;

/** The two lines of the headline band: as given, or the headline split at the space nearest the middle. */
export function headlineLines(headline, given = null) {
  if (Array.isArray(given) && given.length) return given.slice(0, 2).map((s) => String(s).trim()).filter(Boolean);
  const h = String(headline).trim();
  if (len(h) <= 22) return [h];
  const words = h.split(/\s+/);
  let best = 1, bestD = Infinity;
  for (let i = 1; i < words.length; i += 1) {
    const d = Math.abs(len(words.slice(0, i).join(' ')) - len(words.slice(i).join(' ')));
    if (d < bestD) { bestD = d; best = i; }
  }
  return words.length > 1 ? [words.slice(0, best).join(' '), words.slice(best).join(' ')] : [h];
}

/**
 * @returns {{ ok: true, shot } | { ok: false, errors: {field, message}[] }}
 * `catalogue` = { studio, assets } of the org (voice/music/background numbers are checked against it).
 */
export function validateShotRequest(body, { studio = {}, assets = [], nowMs = Date.now(), premium = false } = {}) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, errors: [{ field: '', message: 'Body must be a JSON object.' }] };
  const s = (f) => (typeof body[f] === 'string' ? body[f].trim() : body[f] == null ? '' : null);

  const headline = s('headline');
  if (!headline) err('headline', 'headline is required.');
  else if (len(headline) > LIMITS.HEADLINE) err('headline', `headline is ${len(headline)} characters; at most ${LIMITS.HEADLINE}.`);
  let lines = null;
  if (body.headline_lines != null) {
    if (!Array.isArray(body.headline_lines) || !body.headline_lines.length || body.headline_lines.length > 2 || body.headline_lines.some((l) => typeof l !== 'string' || !l.trim())) {
      err('headline_lines', 'headline_lines must be one or two non-empty strings (the two lines of the on-screen headline).');
    } else if (body.headline_lines.some((l) => len(l.trim()) > LIMITS.HEADLINE_LINE)) err('headline_lines', `Each headline line is at most ${LIMITS.HEADLINE_LINE} characters.`);
    else lines = body.headline_lines.map((l) => l.trim());
  }

  const text = s('body');
  let sentences = [];
  if (!text) err('body', 'body is required: the news text that is read out, in sentences.');
  else if (len(text) > LIMITS.BODY) err('body', `body is ${len(text)} characters; at most ${LIMITS.BODY}.`);
  else {
    sentences = splitSentences(text);
    if (sentences.length > LIMITS.SENTENCES) err('body', `body has ${sentences.length} sentences; at most ${LIMITS.SENTENCES}.`);
  }

  const language = body.language == null || body.language === '' ? 'ta' : body.language;
  if (!['ta', 'en'].includes(language)) err('language', 'language must be "ta" (Tamil) or "en" (English).');

  const images = [];
  if (body.images != null) {
    if (!Array.isArray(body.images)) err('images', 'images must be an array of public https URLs.');
    else {
      if (body.images.length > LIMITS.IMAGES) err('images', `At most ${LIMITS.IMAGES} images.`);
      body.images.forEach((u, i) => { const ok = httpsUrl(u); if (!ok) err(`images[${i}]`, 'Must be a public https URL.'); else images.push(ok); });
    }
  }

  // generate_image: make a picture when the shot has no usable one (default on).
  let generateImage = true;
  if (body.generate_image != null) {
    if (typeof body.generate_image !== 'boolean') err('generate_image', 'generate_image must be true or false.');
    else generateImage = body.generate_image;
  }

  let breaking = false;
  if (body.breaking != null) {
    if (typeof body.breaking !== 'boolean') err('breaking', 'breaking must be true or false.');
    else breaking = body.breaking;
  }

  const opt = (f, max, label) => {
    const v = s(f);
    if (v === null) { err(f, `${f} must be a string.`); return ''; }
    if (len(v) > max) err(f, `${label} is at most ${max} characters.`);
    return v;
  };
  const label = opt('label', LIMITS.LABEL, 'label');
  const category = opt('category', LIMITS.CATEGORY, 'category');
  const date = opt('date', LIMITS.DATE, 'date');
  const ticker = opt('ticker', LIMITS.TICKER, 'ticker');

  const idem = s('idempotency_key');
  if (idem === null || len(idem) > 200) err('idempotency_key', 'idempotency_key must be a string of at most 200 characters.');

  // premium: the org's premiumVoices switch (2, 3, 6, 7 render with ElevenLabs only when it is on).
  const sel = resolveSelection(body, { studio, assets, breaking, premium });
  if (!sel.ok) errors.push(...sel.errors);

  // publish: the same fields as POST /api/v1/posts, minus media (the shot is the video).
  let publish = null;
  if (body.publish != null) {
    if (typeof body.publish !== 'object' || Array.isArray(body.publish)) err('publish', 'publish must be an object: { targets, publish_at, text, caption, title, description, tags }.');
    else if (body.publish.media != null) err('publish.media', 'Leave media out: the shot itself is the video.');
    else {
      const req = { ...body.publish, idempotency_key: 'shot', media: [{ type: 'video', url: PLACEHOLDER_VIDEO }] };
      const v = validatePostRequest(req, nowMs);
      if (!v.ok) errors.push(...v.errors.map((e) => ({ field: `publish.${e.field}`, message: e.message })));
      else {
        const { idempotency_key: _i, media: _m, ...rest } = req;
        publish = rest;
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    shot: {
      headline, headlineLines: headlineLines(headline, lines), sentences, language, images, breaking,
      label, category, date: date || dateLabel(nowMs, language), ticker,
      idempotencyKey: idem || null,
      voice: sel.voice, music: sel.music ? pickAsset(sel.music) : null, background: pickAsset(sel.background),
      publish,
      // Stored only when switched off, so a default request hashes as before (idempotency_key replays
      // sent before this field existed still match).
      ...(generateImage ? {} : { generateImage: false }),
    },
  };
}

const pickAsset = (a) => ({
  number: a.number, name: a.name, builtin: !!a.builtin, palette: a.palette || null, file: a.file || null,
  storagePath: a.storagePath || null, breaking: !!a.breaking,
});

/** A request body's fingerprint, so a replayed idempotency_key with a different body is a conflict. */
const bodyHash = (shot) => createHash('sha256').update(JSON.stringify({ ...shot, date: null, idempotencyKey: null })).digest('hex');

/** Store the job. Returns { id, created, conflict }. */
export async function createShot(db, { orgId, keyId, shot, nowMs }) {
  const id = `sht_${createHash('sha256').update(`${orgId}:${nowMs}:${Math.random()}`).digest('hex').slice(0, 16)}`;
  const hash = bodyHash(shot);
  const doc = { orgId, keyId: keyId || null, status: 'queued', attempts: 0, createdAtMs: nowMs, updatedAtMs: nowMs, bodyHash: hash, ...shot };
  if (!shot.idempotencyKey) {
    await db.collection(SHOTS).doc(id).set(doc);
    return { id, created: true };
  }
  const idemRef = db.collection(SHOT_IDEMPOTENCY).doc(createHash('sha256').update(`${orgId}:${shot.idempotencyKey}`).digest('hex'));
  return db.runTransaction(async (tx) => {
    const prior = await tx.get(idemRef);
    if (prior.exists) return { id: prior.data().shotId, created: false, conflict: prior.data().bodyHash !== hash };
    tx.set(db.collection(SHOTS).doc(id), doc);
    tx.set(idemRef, { orgId, shotId: id, bodyHash: hash, createdAtMs: nowMs });
    return { id, created: true };
  });
}

/** Shots of this org still queued or rendering (a cap keeps one key from filling the render queue). */
export async function inFlight(db, orgId) {
  const snap = await db.collection(SHOTS).where('orgId', '==', orgId).where('status', 'in', ['queued', 'rendering']).get();
  return snap.size;
}

export function shotView(id, d) {
  return {
    id,
    status: d.status,
    created_at: new Date(d.createdAtMs).toISOString(),
    headline: d.headline,
    language: d.language,
    breaking: !!d.breaking,
    voice: d.voice ? { number: d.voice.number, name: d.voice.name } : null,
    music: d.music ? { number: d.music.number, name: d.music.name } : null,
    background: d.background ? { number: d.background.number, name: d.background.name } : null,
    video_url: d.videoUrl || null,
    thumbnail_url: d.thumbnailUrl || null,
    duration_sec: d.durationSec ?? null,
    charged_inr: d.chargedPaise != null ? d.chargedPaise / 100 : null,
    // true when the picture in the video was made by AI because the shot had no usable picture.
    generated_image: !!d.generatedImage,
    ...(d.freeTrial ? { free_trial: true } : {}),
    publish: d.publish ? { targets: d.publish.targets, post_id: d.postId || null, error: d.publishError || null } : null,
    error: d.status === 'failed' ? d.error || 'The video could not be made.' : null,
    // Pictures that could not be fetched were skipped, or no picture could be made; tell the customer
    // (internal ones, such as the picture model's own error, stay internal).
    warnings: (d.warnings || []).filter((w) => String(w).startsWith('image ')),
    ...(d.readyAtMs ? { ready_at: new Date(d.readyAtMs).toISOString() } : {}),
  };
}

// ── worker ───────────────────────────────────────────────────────────────────────────────────

async function fetchBytes(fetch, url, { maxBytes = LIMITS.IMAGE_BYTES, timeoutMs = 15_000, types = /^image\// } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!types.test(String(res.headers.get('content-type') || ''))) throw new Error('not an image');
    const n = Number(res.headers.get('content-length') || 0);
    if (n > maxBytes) throw new Error('too big');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('too big');
    return buf;
  } finally { clearTimeout(timer); }
}

const initialsOf = (name) => String(name || 'B').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase() || 'B';

/**
 * Render one queued shot. deps: { db, storage, fetch, synth, generateImage, render, poster, settle, createPost, now, tmpDir }
 * `generateImage({ headline, sentences, language })` → { bytes, mimeType, model } makes the picture when
 * the shot has none that could be used (left out: no picture is made).
 * Never throws for a bad shot: the job ends 'failed' with a plain-words error and nothing is billed.
 */
/** A whole number of paise in [0, range], fixed for a given shot id (so a retried shot is charged the same). */
export function spreadPaise(id, range) {
  if (!(range > 0)) return 0;
  return createHash('sha256').update(`price:${id}`).digest().readUInt32BE(0) % (range + 1);
}

export async function processShot(deps, id) {
  const { db, storage, now } = deps;
  const ref = db.collection(SHOTS).doc(id);
  const claimed = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || s.data().status !== 'queued') return null;
    tx.update(ref, { status: 'rendering', attempts: (s.data().attempts || 0) + 1, startedAtMs: now(), updatedAtMs: now() });
    return s.data();
  });
  if (!claimed) return { skipped: true };
  const job = claimed;
  const started = now();
  const dir = await fs.mkdtemp(path.join(deps.tmpDir || os.tmpdir(), `shot-${id}-`));
  const warnings = [];
  try {
    const org = (await db.collection('organisations').doc(job.orgId).get()).data() || {};
    const brand = org.studio?.brand || {};
    const followSpoken = job.language === 'ta' ? brand.followSpoken : brand.followSpokenEn;
    const { segs, subtitled } = buildSegments({ headline: job.headline, sentences: job.sentences, followLine: followSpoken || '' });

    // 1. one take of the whole bulletin (money written out for the voice; the screen keeps the copy as sent)
    const spokenSegs = segs.map((s) => spokenText(s, job.language));
    const take = await deps.synth({
      voice: job.voice, text: spokenSegs.join(' '),
      direction: job.language === 'ta' ? BULLETIN_DIRECTION_TA : BULLETIN_DIRECTION_EN,
    });
    const voiceSec = pcmSeconds(take);

    // 2. pictures, logo, background frame, music
    const pictures = [];
    for (const u of job.images || []) {
      try { pictures.push(await fetchBytes(deps.fetch, u)); } catch (e) { warnings.push(`image ${u.slice(0, 80)}: ${e.message}`); }
    }
    // No usable picture: make one from the story (unless the customer switched it off). A failure here
    // never fails the shot: the frame is used alone and the customer gets a plain warning.
    let generated = null;
    if (!pictures.length && job.generateImage !== false && deps.generateImage) {
      try {
        const g = await deps.generateImage({ headline: job.headline, sentences: job.sentences, language: job.language });
        const ext = /png/.test(g.mimeType) ? 'png' : /webp/.test(g.mimeType) ? 'webp' : 'jpg';
        const storagePath = `shots/${job.orgId}/${id}/generated.${ext}`;
        const local = path.join(dir, `generated.${ext}`);
        await fs.writeFile(local, g.bytes);
        const { url } = await storage.uploadFile(storagePath, local, g.mimeType || 'image/jpeg');
        pictures.push(g.bytes);
        generated = { url, storagePath, model: g.model || null };
      } catch (e) {
        warnings.push('image generation failed: the video uses the frame alone');
        warnings.push(`picture model: ${String(e?.message || e).slice(0, 200)}`); // internal: not shown to the customer
      }
    }
    let logo = null;
    try {
      if (brand.logoPath) logo = await storage.read(brand.logoPath);
      else if (brand.logoUrl) logo = await fetchBytes(deps.fetch, brand.logoUrl, { maxBytes: 4 * 1024 * 1024 });
    } catch (e) { warnings.push(`logo: ${e.message}`); }
    let backgroundImage = null;
    if (job.background?.storagePath) {
      try { backgroundImage = await storage.read(job.background.storagePath); } catch (e) { warnings.push(`background: ${e.message}`); }
    }
    let musicPath = null;
    if (job.music?.file) musicPath = path.join(MUSIC_DIR, job.music.file);
    else if (job.music?.storagePath) {
      musicPath = path.join(dir, `music${path.extname(job.music.storagePath) || '.mp3'}`);
      await fs.writeFile(musicPath, await storage.read(job.music.storagePath));
    }

    // 3. render
    const outPath = path.join(dir, 'shot.mp4');
    const pal = paletteFor(job.background);
    const r = await deps.render({
      pcm: take.pcm, sampleRate: take.sampleRate, segs, spokenSegs, subtitled,
      headlineLines: job.headlineLines, label: job.label, pill: job.category, date: job.date,
      ticker: job.ticker || [job.headline, ...job.sentences.slice(0, 3)].join(' • ') + ' • ',
      breaking: job.breaking, palette: pal,
      brand: {
        name: brand.name || org.name || '', followLines: brand.followLines || [], followButton: brand.followButton,
        sectionLabel: job.language === 'ta' ? brand.sectionLabel : brand.sectionLabelEn || brand.sectionLabel,
        breakingLabel: brand.breakingLabel,
      },
      pictures, backgroundImage, logo, initials: initialsOf(brand.name || org.name),
      musicPath, dir, outPath,
    });
    const posterPath = path.join(dir, 'poster.jpg');
    let thumbnailUrl = null;
    try { await deps.poster(outPath, posterPath, 2); thumbnailUrl = (await storage.uploadFile(`shots/${job.orgId}/${id}/poster.jpg`, posterPath, 'image/jpeg')).url; } catch (e) { warnings.push(`poster: ${e.message}`); }
    const videoPath = `shots/${job.orgId}/${id}/shot.mp4`;
    const { url: videoUrl } = await storage.uploadFile(videoPath, outPath, 'video/mp4');

    // 4. bill: this shot's own TTS and render cost, × (2 + GST)
    const renderSec = (now() - started) / 1000;
    const ttsCostUsd = shotTtsCostUsd({ engine: take.engine || job.voice?.engine, chars: take.chars ?? segs.join(' ').length, seconds: voiceSec });
    const renderCostUsd = shotRenderCostUsd({ seconds: renderSec, ...WORKER });
    const imageCostUsd = shotImageCostUsd({ count: generated ? 1 : 0 });
    // A fixed per-org price wins (organisations/{id}.pricing.news_shot, paise; OrcaTek ₹36 from 16 Dec 2026);
    // a video with an AI-made picture uses pricing.news_shot_ai_image when set (OrcaTek ₹39, founder
    // 17 Dec 2026), else the plain price. Otherwise cost-plus. The wallet is ex-GST.
    // pricing.news_shot_max (paise) turns the plain price into a range: each video pays an amount between
    // news_shot and news_shot_max, seeded by the shot id so a retry charges the same (OrcaTek ₹36 to ₹39,
    // founder 20 Dec 2026).
    const aiFixed = org.pricing?.news_shot_ai_image;
    const useAi = generated && Number.isInteger(aiFixed) && aiFixed >= 0;
    const fixed = useAi ? aiFixed : org.pricing?.news_shot;
    const maxPaise = org.pricing?.news_shot_max;
    const pricePaise = !(Number.isInteger(fixed) && fixed >= 0)
      ? shotChargePaise({ ttsCostUsd, imageCostUsd, renderCostUsd })
      : !useAi && Number.isInteger(maxPaise) && maxPaise > fixed ? fixed + spreadPaise(id, maxPaise - fixed) : fixed;
    const settled = await deps.settle({
      db, orgId: job.orgId, service: 'news_shot', idempotencyKey: id, qty: 1, pricePaiseOverride: pricePaise,
      description: `News shot video (${job.headline.slice(0, 60)})`,
      extra: { shotId: id, ttsCostUsd, imageCostUsd, renderCostUsd, renderSec: Math.round(renderSec), engine: take.engine || null, generatedImages: generated ? 1 : 0 },
    });
    const chargedPaise = settled?.waived ? 0 : pricePaise;

    const readyAtMs = now();
    await ref.update({
      status: 'ready', videoUrl, thumbnailUrl, storagePath: videoPath, durationSec: r.durationSec, chargedPaise,
      cost: { ttsUsd: ttsCostUsd, imageUsd: imageCostUsd, renderUsd: renderCostUsd, renderSec: Math.round(renderSec) }, warnings, readyAtMs, updatedAtMs: readyAtMs,
      ...(generated ? { generatedImage: generated } : {}),
    });
    await recordMedia(db, {
      orgId: job.orgId, kind: 'shot', title: job.headline, createdAtMs: job.createdAtMs, durationSec: r.durationSec,
      voice: job.voice, music: job.music ? { number: job.music.number, name: job.music.name } : null,
      background: { number: job.background.number, name: job.background.name }, chargedPaise,
      url: videoUrl, thumbnailUrl, storagePath: videoPath, source: { type: 'shot', id },
      tags: { language: job.language, breaking: !!job.breaking, ...(generated ? { generatedImage: true } : {}) },
    }).catch(() => {});

    // 5. optional hand-off to the publishing pipeline
    if (job.publish) {
      try {
        const v = validatePostRequest({ ...job.publish, idempotency_key: `shot:${id}`, media: [{ type: 'video', url: videoUrl }] }, job.createdAtMs);
        if (!v.ok) throw new Error(v.errors.map((e) => e.message).join(' '));
        if (thumbnailUrl && !v.post.thumbnailUrl && v.post.autoThumbnail !== false) v.post.thumbnailUrl = thumbnailUrl;
        const p = await deps.createPost(db, { orgId: job.orgId, post: v.post, nowMs: now() });
        await ref.update({ postId: p.id, updatedAtMs: now() });
      } catch (e) {
        await ref.update({ publishError: String(e.message || e).slice(0, 300), updatedAtMs: now() });
      }
    }
    return { ok: true, videoUrl, chargedPaise };
  } catch (e) {
    const msg = String(e?.message || e);
    const plain = /ElevenLabs|Gemini|TTS/.test(msg) ? 'The voice could not be made. Please try again.' : 'The video could not be made. Please try again.';
    await ref.update({ status: 'failed', error: plain, internalError: msg.slice(0, 500), warnings, updatedAtMs: now() });
    return { ok: false, error: msg };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export { listAssets };
