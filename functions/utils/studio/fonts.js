/**
 * Canvas text for Studio pictures (thumbnails, shot frames). Same bundled Noto fonts and the same
 * rule as utils/reel.js: text is drawn with @napi-rs/canvas (Skia shapes Tamil correctly), never with
 * ffmpeg drawtext (the static ffmpeg build has no harfbuzz) or SVG (misplaced Tamil vowel signs).
 */
import { GlobalFonts } from '@napi-rs/canvas';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'fonts');
if (!GlobalFonts.has('Noto Sans Tamil')) GlobalFonts.registerFromPath(path.join(FONT_DIR, 'NotoSansTamil-Bold.ttf'), 'Noto Sans Tamil');
if (!GlobalFonts.has('Noto Sans')) {
  GlobalFonts.registerFromPath(path.join(FONT_DIR, 'NotoSans-Bold.ttf'), 'Noto Sans');
  GlobalFonts.registerFromPath(path.join(FONT_DIR, 'NotoSans-Regular.ttf'), 'Noto Sans');
}
// The bundled bold Latin under its own name too: where the machine already has a "Noto Sans"
// (a dev box), the bundled files above are skipped and "bold" would fall back to the regular face.
if (!GlobalFonts.has('Bosun Sans Bold')) GlobalFonts.registerFromPath(path.join(FONT_DIR, 'NotoSans-Bold.ttf'), 'Bosun Sans Bold');

export const FAMILY_TA = '"Noto Sans Tamil", "Bosun Sans Bold", "Noto Sans"';
export const FAMILY_EN = '"Bosun Sans Bold", "Noto Sans", "Noto Sans Tamil"';
export const hasTamil = (s) => /[஀-௿]/.test(String(s || ''));
export const famFor = (text) => (hasTamil(text) ? FAMILY_TA : FAMILY_EN);
export const fontsReady = () => GlobalFonts.has('Noto Sans Tamil') && GlobalFonts.has('Noto Sans');

/** Word-wrap by measured width. Returns at most maxLines lines; the last one gets "…" if cut. */
export function wrapLines(ctx, text, maxWidth, maxLines = Infinity) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  let used = 0;
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && ctx.measureText(next).width > maxWidth) {
      lines.push(cur);
      cur = w;
      if (lines.length === maxLines) break;
    } else cur = next;
    used += 1;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  else if (lines.length === maxLines && used < words.length) {
    let last = lines[maxLines - 1];
    while (last.includes(' ') && ctx.measureText(`${last}…`).width > maxWidth) last = last.replace(/\s*\S+$/, '');
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Draw `img` to fill (w × h) at (x, y), cropping the overflow from the centre. */
export function drawCover(ctx, img, x, y, w, h, zoom = 1) {
  const s = Math.max(w / img.width, h / img.height) * zoom;
  const sw = w / s;
  const sh = h / s;
  ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, x, y, w, h);
}
