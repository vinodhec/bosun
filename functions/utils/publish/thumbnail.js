/**
 * Auto thumbnails: when a video post comes without `thumbnail_url` we make one, so the client does
 * not have to. It becomes the YouTube custom thumbnail and the Instagram Reel cover (`cover_url`).
 *
 *   1. probe the video (duration, size) with ffmpeg,
 *   2. grab a frame at a sensible offset (about a fifth in, never the first frame), and skip frames
 *      that are nearly black or flat (fade-ins, title cards) by trying a few more offsets,
 *   3. draw the post title on it in the org's Studio style (palette of its default background,
 *      brand name, and the background itself when it is a PNG frame with a transparent middle),
 *      with the bundled Noto Sans Tamil font so Tamil shapes correctly,
 *   4. JPEG, 9:16 (1080×1920) for a vertical video, 16:9 (1280×720) otherwise.
 *
 * ffmpeg reads the video straight from its download URL in our bucket (range requests), so a large
 * video is never copied into the function's memory. `run` (the ffmpeg runner) is injectable for tests.
 */
import ffmpegPath from 'ffmpeg-static';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { famFor, wrapLines, roundRect, drawCover } from '../studio/fonts.js';
import { PALETTES } from '../studio/catalogue.js';

const execFileP = promisify(execFile);

/** Runs ffmpeg; resolves { stderr } even on a non-zero exit (probing with `-i` alone "fails"). */
export async function runFfmpeg(args, { timeoutMs = 120_000 } = {}) {
  try {
    const { stderr } = await execFileP(ffmpegPath, ['-hide_banner', ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' });
    return { ok: true, stderr: String(stderr || '') };
  } catch (e) {
    return { ok: false, stderr: String(e?.stderr || e?.message || e) };
  }
}

/** Duration and display size from ffmpeg's banner. Rotation metadata (phone video) swaps w/h. */
export function parseProbe(stderr) {
  const s = String(stderr || '');
  const d = s.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const v = s.match(/Stream #\S+.*Video:.*?(\d{2,5})x(\d{2,5})/);
  let width = v ? Number(v[1]) : 0;
  let height = v ? Number(v[2]) : 0;
  const rot = s.match(/rotation of (-?\d+(?:\.\d+)?) degrees|rotate\s*:\s*(-?\d+)/);
  const deg = rot ? Math.abs(Number(rot[1] ?? rot[2])) % 180 : 0;
  if (deg === 90) [width, height] = [height, width];
  return { durationSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0, width, height };
}

export async function probeVideo(source, run = runFfmpeg) {
  const { stderr } = await run(['-i', source]);
  const p = parseProbe(stderr);
  if (!p.width || !p.height) throw new Error('could not read the video size');
  return p;
}

/** Offsets to try, best first: ~20 % in (at least 1.5 s), then 40 %, 60 %, then 1 s. */
export function frameOffsets(durationSec) {
  const d = Number(durationSec) || 0;
  if (d <= 0) return [1, 0.5];
  const clamp = (t) => Math.min(Math.max(t, Math.min(1.5, d / 2)), Math.max(0, d - 0.3));
  const out = [clamp(d * 0.2), clamp(d * 0.4), clamp(d * 0.6), Math.min(1, d / 2)];
  return [...new Set(out.map((t) => Math.round(t * 100) / 100))];
}

/** Mean and spread of luma on a small copy of the image: (dark or flat) frames are poor thumbnails. */
export function frameStats(img) {
  const c = createCanvas(32, 32);
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0, 32, 32);
  const px = g.getImageData(0, 0, 32, 32).data;
  let sum = 0; let sq = 0; const n = px.length / 4;
  for (let i = 0; i < px.length; i += 4) {
    const y = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    sum += y; sq += y * y;
  }
  const mean = sum / n;
  return { mean, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
}
export const goodFrame = ({ mean, sd }) => mean >= 28 && mean <= 240 && sd >= 10;

async function grabFrame(source, offsetSec, out, run) {
  const r = await run(['-loglevel', 'error', '-y', '-ss', offsetSec.toFixed(2), '-i', source, '-frames:v', '1', '-q:v', '2', out]);
  try { return await loadImage(await fs.readFile(out)); } catch { throw new Error(`no frame at ${offsetSec}s: ${r.stderr.slice(0, 200)}`); }
}

/** Grab the first good frame from the candidate offsets (or the best of the poor ones). */
export async function pickFrame(source, durationSec, { run = runFfmpeg, dir } = {}) {
  let best = null;
  for (const [i, t] of frameOffsets(durationSec).entries()) {
    let img;
    try { img = await grabFrame(source, t, path.join(dir, `f${i}.png`), run); } catch { continue; }
    const st = frameStats(img);
    if (goodFrame(st)) return { img, offsetSec: t, stats: st };
    if (!best || st.mean * (st.sd + 1) > best.stats.mean * (best.stats.sd + 1)) best = { img, offsetSec: t, stats: st };
  }
  if (!best) throw new Error('could not take a frame from the video');
  return best;
}

/**
 * Draw the thumbnail: frame (cover-fit), optional PNG frame overlay, then a title band in the
 * palette's colours and a small brand pill. Returns a JPEG Buffer.
 * @param {object} p { frame: Image, width, height, title, brandName?, palette?, overlay?: Image }
 */
export function composeThumbnail({ frame, width, height, title, brandName = '', palette = PALETTES.navy, overlay = null }) {
  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  g.fillStyle = palette.top;
  g.fillRect(0, 0, width, height);
  if (frame) drawCover(g, frame, 0, 0, width, height);
  if (overlay) g.drawImage(overlay, 0, 0, width, height);
  const vertical = height > width;
  const pad = Math.round(width * 0.04);
  const text = String(title || '').trim();
  if (text) {
    // Shade the lower part so the band reads on any frame.
    const shadeTop = Math.round(height * (vertical ? 0.55 : 0.45));
    const grad = g.createLinearGradient(0, shadeTop, 0, height);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, 'rgba(0,0,0,0.65)');
    g.fillStyle = grad;
    g.fillRect(0, shadeTop, width, height - shadeTop);

    const maxW = width - pad * 4;
    const maxLines = vertical ? 4 : 2;
    let size = Math.round(width * (vertical ? 0.085 : 0.07));
    let lines;
    for (;;) {
      g.font = `bold ${size}px ${famFor(text)}`;
      lines = wrapLines(g, text, maxW, maxLines);
      const fits = !lines.at(-1)?.endsWith('…') || size <= width * 0.045;
      if (fits) break;
      size -= 4;
    }
    const lh = Math.round(size * 1.38);
    const bandH = lines.length * lh + pad * 1.6;
    const bandY = Math.round(height - bandH - (vertical ? height * 0.12 : pad * 1.2));
    roundRect(g, pad, bandY, width - pad * 2, bandH, Math.round(pad * 0.5));
    g.fillStyle = palette.accent;
    g.fill();
    g.lineWidth = Math.max(4, Math.round(width * 0.006));
    g.strokeStyle = palette.gold;
    g.stroke();
    g.fillStyle = palette.yellow;
    g.fillRect(pad + g.lineWidth, bandY + pad * 0.5, Math.round(pad * 0.35), bandH - pad);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    lines.forEach((l, i) => {
      g.font = `bold ${size}px ${famFor(l)}`;
      g.lineWidth = Math.max(3, Math.round(size * 0.06));
      g.strokeStyle = 'rgba(0,0,0,0.55)';
      const y = bandY + pad * 0.8 + lh * i + lh / 2;
      g.strokeText(l, width / 2 + pad * 0.2, y);
      g.fillStyle = i === 0 ? '#ffffff' : palette.yellow;
      g.fillText(l, width / 2 + pad * 0.2, y);
    });
  }
  const brand = String(brandName || '').trim().slice(0, 40);
  if (brand) {
    const size = Math.round(width * (vertical ? 0.04 : 0.03));
    g.font = `bold ${size}px ${famFor(brand)}`;
    const w = g.measureText(brand).width + size * 1.6;
    const h = size * 1.9;
    roundRect(g, pad, pad, w, h, h / 2);
    g.fillStyle = palette.accent;
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = palette.gold;
    g.stroke();
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(brand, pad + w / 2, pad + h / 2);
  }
  return c.encodeSync('jpeg', 88);
}

/**
 * Make an auto thumbnail for a video.
 * @param {object} p
 * @param {string} p.source   ffmpeg input: the video's download URL (or a local path in tests)
 * @param {string} p.title    the post's title (falls back to the first line of caption/text)
 * @param {object} [p.style]  { palette, brandName, overlay: Buffer|null } from the org's Studio
 * @returns {Promise<{ jpeg: Buffer, width, height, durationSec, offsetSec, video: { width, height } }>}
 */
export async function makeAutoThumbnail({ source, title, style = {}, run = runFfmpeg }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thumb-'));
  try {
    const probe = await probeVideo(source, run);
    const { img, offsetSec } = await pickFrame(source, probe.durationSec, { run, dir });
    const vertical = probe.height > probe.width;
    const [width, height] = vertical ? [1080, 1920] : [1280, 720];
    let overlay = null;
    if (style.overlay) { try { overlay = await loadImage(style.overlay); } catch { overlay = null; } }
    const jpeg = composeThumbnail({ frame: img, width, height, title, brandName: style.brandName, palette: style.palette || PALETTES.navy, overlay });
    return { jpeg, width, height, offsetSec, durationSec: probe.durationSec, video: { width: probe.width, height: probe.height } };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** A Short: vertical (or square) and at most 3 minutes. YouTube decides on its own; this mirrors it. */
export const isShortVideo = (v) => !!v && v.height >= v.width && v.width > 0 && Number(v.durationSec) > 0 && Number(v.durationSec) <= 180;

/** The title to draw: the post title, else the first line of the caption or text. */
export function thumbnailTitle(post) {
  const first = (s) => String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
  return (post.title || first(post.caption) || first(post.text)).replace(/#[\p{L}\p{M}\p{N}_]+/gu, '').trim().slice(0, 140);
}
