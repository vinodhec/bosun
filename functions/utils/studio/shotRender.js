/**
 * News shot renderer: a Node + ffmpeg port of the hand-made ETN shot builder (build2.py, 15 Dec 2026).
 * Every layout number below is build2's; only the inputs are per org (logo, labels, follow line,
 * palette, music) and per shot (headline, sentences, pictures).
 *
 *   1080×1920 at 25 fps. Segments = the headline, the body sentences and (if the org has one) the
 *   spoken follow line. ONE TTS take of all of them, cut at its pauses into segments that stay back
 *   to back (no gaps), after a 1.0 s lead. Subtitles: 4-word chunks, word times weighted by
 *   (letters + 1.5) and pinned to detected pauses after commas. Frames are painted with
 *   @napi-rs/canvas (Skia shapes Tamil; the static ffmpeg has no drawtext) and piped as raw RGBA.
 *   Audio: voice + music at 0.5 ducked by sidechaincompress, faded over the last 1.5 s, AAC 192k.
 *
 * Pure parts (pause detection, cuts, word timing, chunks) are exported for tests; renderShot() runs
 * the whole thing and needs ffmpeg.
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { famFor, roundRect, fontsReady } from './fonts.js';

export const W = 1080;
export const H = 1920;
export const FPS = 25;
export const LEAD = 1.0;
export const TAIL = 1.6;
const WX = 40, WY = 215, WW = 1000, WH = 780;
const SUB_W = W - 100, SUB_H = 330;

// ── text → segments ──────────────────────────────────────────────────────────────────────────

/** Body text → sentences (split after . ! ? । and at line breaks). */
export function splitSentences(body) {
  return String(body || '')
    .split(/\n+/)
    .flatMap((p) => p.split(/(?<=[.!?।])(?<!(?<![\u0B80-\u0BFFA-Za-z])(?:ரூ|Rs|INR)\.)\s+/iu)) // not after ரூ. / Rs.
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** [headline, ...sentences, followLine?] and how many of them get subtitles (not the follow line). */
export function buildSegments({ headline, sentences, followLine = '' }) {
  const segs = [String(headline).trim(), ...sentences];
  const subtitled = segs.length;
  if (followLine && String(followLine).trim()) segs.push(String(followLine).trim());
  return { segs, subtitled };
}

// ── audio analysis (build2: envelope < 0.02 on 30 ms windows, pauses > 0.12 s) ──────────────────

export function pcmToFloat(pcm) {
  const n = Math.floor(pcm.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

export function envelope(x, sr, win = 0.03) {
  const n = Math.max(1, Math.round(win * sr));
  const out = new Float32Array(Math.max(0, Math.floor((x.length - n) / n) + 1));
  for (let k = 0, w = 0; k + n <= x.length; k += n, w += 1) {
    let m = 0;
    for (let i = k; i < k + n; i += 1) { const v = Math.abs(x[i]); if (v > m) m = v; }
    out[w] = m;
  }
  return out;
}

/** Quiet runs longer than minSec, away from the edges: [{ s, e }] in seconds from the start of x. */
export function findPauses(env, { win = 0.03, thr = 0.02, minSec = 0.12 } = {}) {
  const out = [];
  let k = 0;
  while (k < env.length) {
    if (env[k] < thr) {
      let j = k;
      while (j < env.length && env[j] < thr) j += 1;
      if ((j - k) * win > minSec && k > 3 && j < env.length - 3) out.push({ s: k * win, e: j * win });
      k = j;
    } else k += 1;
  }
  return out;
}

/** First and last sample above thr, in seconds; null for silence. */
export function voiceBounds(x, sr, thr = 0.02, from = 0, to = x.length) {
  let a = -1, b = -1;
  for (let i = from; i < to; i += 1) if (Math.abs(x[i]) > thr) { a = i; break; }
  if (a < 0) return null;
  for (let i = to - 1; i >= a; i -= 1) if (Math.abs(x[i]) > thr) { b = i; break; }
  return { s: (a - from) / sr, e: (b - from) / sr };
}

const wordsOf = (s) => String(s).split(' ').filter(Boolean);
const textWeight = (s) => wordsOf(s).reduce((a, w) => a + [...w].length + 1.5, 0);

/**
 * Where to cut one take into segments. All the boundaries are placed together (shortest path over the
 * pauses, in order): each segment's length should match its share of the text, and sentence ends
 * take the longer pauses. A boundary with no pause to take sits where the text length predicts it, so
 * the cuts always rise and stay inside the take, however many short sentences there are.
 * Returns NS+1 times, 0 … duration.
 */
export function segmentCuts(x, sr, segs) {
  const dur = x.length / sr;
  if (segs.length < 2) return [0, dur];
  const vb = voiceBounds(x, sr) || { s: 0, e: dur };
  const span = vb.e - vb.s;
  const pauses = findPauses(envelope(x, sr)).filter((p) => p.s > vb.s && p.e < vb.e);
  const wts = segs.map(textWeight);
  const total = wts.reduce((a, b) => a + b, 0) || 1;
  // Speech time per unit of text once the likely sentence pauses (the longest NS-1) are taken out.
  const gaps = pauses.map((p) => p.e - p.s).sort((a, b) => b - a).slice(0, segs.length - 1).reduce((a, b) => a + b, 0);
  const rate = Math.max(span - gaps, span * 0.5) / total;
  const misfit = (i, from, to) => { // segment i spoken from..to, against its share of the text
    const want = wts[i] * rate;
    return ((to - from - want) / (0.3 + 0.12 * want)) ** 2;
  };
  let layer = [{ s: vb.s, e: vb.s, mid: vb.s, cost: 0, prev: null }];
  let cum = 0;
  for (let i = 1; i < segs.length; i += 1) {
    cum += wts[i - 1];
    const pred = vb.s + (cum / total) * span;
    const next = [];
    for (const c of [...pauses, { s: pred, e: pred, guess: true }]) {
      let best = null;
      for (const q of layer) {
        if (c.s <= q.e) continue;
        const cost = q.cost + misfit(i - 1, q.e, c.s);
        if (!best || cost < best.cost) best = { cost, q };
      }
      if (best) next.push({ s: c.s, e: c.e, mid: (c.s + c.e) / 2, prev: best.q, cost: best.cost + (c.guess ? 6 : -6 * Math.min(c.e - c.s, 1)) });
    }
    layer = next;
  }
  let end = null;
  for (const q of layer) {
    const cost = q.cost + misfit(segs.length - 1, q.e, vb.e);
    if (!end || cost < end.cost) end = { cost, q };
  }
  const cuts = [dur];
  for (let q = end.q; q.prev; q = q.prev) cuts.unshift(q.mid);
  return [0, ...cuts];
}

/**
 * Timeline after the lead: T[i] segment starts, SP[i] spoken span (trimmed), voiceEnd, and the
 * pauses inside each segment (absolute seconds) for word anchoring.
 */
export function timeline(x, sr, cuts) {
  const T = [], SP = [], P = [];
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    const a = Math.round(cuts[i] * sr), b = Math.min(x.length, Math.round(cuts[i + 1] * sr));
    const t0 = LEAD + cuts[i];
    T.push(t0);
    const vb = voiceBounds(x, sr, 0.02, a, b) || { s: 0, e: (b - a) / sr };
    SP.push([t0 + vb.s, t0 + vb.e]);
    P.push(findPauses(envelope(x.subarray(a, b), sr)).map((p) => [t0 + p.s, t0 + p.e]));
  }
  return { T, SP, P, voiceEnd: LEAD + x.length / sr };
}

const interp = (c, fr, tm) => {
  if (c <= fr[0]) return tm[0];
  for (let i = 1; i < fr.length; i += 1) {
    if (c <= fr[i]) return fr[i] === fr[i - 1] ? tm[i] : tm[i - 1] + ((c - fr[i - 1]) / (fr[i] - fr[i - 1])) * (tm[i] - tm[i - 1]);
  }
  return tm[tm.length - 1];
};

/** build2 word_times(): per subtitled segment, [{ w, s, e }]. */
export function wordTimes(segs, subtitled, SP, P) {
  const out = [];
  for (let i = 0; i < subtitled; i += 1) {
    const ws = wordsOf(segs[i]);
    if (!ws.length) { out.push([]); continue; }
    const [a, b] = SP[i];
    const wt = ws.map((w) => [...w].length + 1.5);
    const sum = wt.reduce((x, y) => x + y, 0);
    const cum = [0];
    for (const v of wt) cum.push(cum[cum.length - 1] + v / sum);
    const anc = [[0, a]];
    const used = new Set();
    for (let k = 0; k < ws.length - 1; k += 1) {
      if (/[,;.]$/.test(ws[k])) {
        const pred = a + cum[k + 1] * (b - a);
        let best = null;
        P[i].forEach((p, n) => {
          if (used.has(n) || Math.abs(p[0] - pred) >= 2.5 || p[0] <= anc[anc.length - 1][1]) return;
          const d = Math.abs(p[0] - pred);
          if (!best || d < best.d) best = { d, n };
        });
        if (best) { used.add(best.n); anc.push([cum[k + 1], P[i][best.n][0]]); }
      }
    }
    anc.push([1, b]);
    const fr = anc.map((x) => x[0]), tm = anc.map((x) => x[1]);
    out.push(ws.map((w, k) => ({ w, s: interp(cum[k], fr, tm), e: interp(cum[k + 1], fr, tm) })));
  }
  return out;
}

/** 4-word subtitle chunks across all subtitled segments. */
export function chunks(wt) {
  const ch = [];
  for (const ws of wt) for (let k = 0; k < ws.length; k += 4) ch.push(ws.slice(k, k + 4));
  return ch.filter((c) => c.length);
}

/** Which chunk and word are on screen at t (build2: from 0.05 s early to 0.45 s after). */
export function subtitleAt(CH, t) {
  let ci = -1;
  for (let i = 0; i < CH.length; i += 1) if (CH[i][0].s - 0.05 <= t && t < CH[i][CH[i].length - 1].e + 0.45) ci = i;
  if (ci < 0) return null;
  let act = 0;
  CH[ci].forEach((x, j) => { if (t >= x.s) act = j; });
  return { ci, act };
}

/** Picture switch points: pictures change at segment starts (build2 bounds), 0.2 s early. */
export function pictureBounds(T, k) {
  const nb = Math.max(1, T.length - 1);
  const b = [0];
  for (let j = 1; j < k; j += 1) b.push(T[Math.min(T.length - 1, Math.round((j * nb) / k))] - 0.2);
  return b;
}

// ── dates ────────────────────────────────────────────────────────────────────────────────────

const TA_MONTHS = ['ஜனவரி', 'பிப்ரவரி', 'மார்ச்', 'ஏப்ரல்', 'மே', 'ஜூன்', 'ஜூலை', 'ஆகஸ்ட்', 'செப்டம்பர்', 'அக்டோபர்', 'நவம்பர்', 'டிசம்பர்'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "15 டிசம்பர் 2026" (IST) for Tamil, "15 December 2026" otherwise. */
export function dateLabel(ms, language = 'ta') {
  const d = new Date(ms + 5.5 * 3600 * 1000);
  const m = (language === 'ta' ? TA_MONTHS : EN_MONTHS)[d.getUTCMonth()];
  return `${d.getUTCDate()} ${m} ${d.getUTCFullYear()}`;
}

// ── painting ─────────────────────────────────────────────────────────────────────────────────

const rgb = (c) => (Array.isArray(c) ? `rgb(${c.join(',')})` : c);
const font = (sz, text) => `bold ${sz}px ${famFor(text)}`;
const GOLD = '#f4be28', YEL = '#ffde28', WHITE = '#ffffff';

function rr(ctx, [x1, y1, x2, y2], r, fill, outline, w) {
  roundRect(ctx, x1, y1, x2 - x1, y2 - y1, r);
  if (fill) { ctx.fillStyle = rgb(fill); ctx.fill(); }
  if (outline && w) { ctx.lineWidth = w; ctx.strokeStyle = rgb(outline); ctx.stroke(); }
}

function grad(ctx, w, h, c1, c2) {
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, c1);
  g.addColorStop(1, c2);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

/** PIL anchor 'mm' / 'ma' / 'la' → canvas. */
function text(ctx, s, x, y, { sz, fill, anchor = 'mm', stroke = 0, strokeFill = '#460000' }) {
  ctx.font = font(sz, s);
  ctx.textAlign = anchor[0] === 'm' ? 'center' : 'left';
  ctx.textBaseline = anchor[1] === 'm' ? 'middle' : 'top';
  if (stroke) { ctx.lineJoin = 'round'; ctx.lineWidth = stroke * 2; ctx.strokeStyle = strokeFill; ctx.strokeText(s, x, y); }
  ctx.fillStyle = rgb(fill);
  ctx.fillText(s, x, y);
}

function fitSize(ctx, lines, start, maxW, min = 40) {
  let sz = start;
  for (; sz > min; sz -= 2) {
    if (Math.max(...lines.map((l) => { ctx.font = font(sz, l); return ctx.measureText(l).width; })) <= maxW) break;
  }
  return sz;
}

/** Circular logo with a gold ring (size/12), or the org's initials when there is no logo. */
function logoCanvas(logo, size, palette, initials) {
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.save();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  ctx.clip();
  if (logo) {
    const s = Math.min(logo.width, logo.height);
    ctx.drawImage(logo, (logo.width - s) / 2, (logo.height - s) / 2, s, s, 0, 0, size, size);
  } else {
    ctx.fillStyle = palette.accent;
    ctx.fillRect(0, 0, size, size);
    text(ctx, initials, size / 2, size / 2, { sz: Math.round(size * 0.38), fill: WHITE });
  }
  ctx.restore();
  ctx.beginPath();
  const rw = Math.max(2, Math.round(size / 12));
  ctx.arc(size / 2, size / 2, size / 2 - rw / 2, 0, Math.PI * 2);
  ctx.lineWidth = rw;
  ctx.strokeStyle = palette.gold || GOLD;
  ctx.stroke();
  return c;
}

/** A picture prepared at 1.25× the window: cover when its shape is close, else blurred backdrop + fit. */
function preparePicture(img, w, h) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  const ar = img.width / img.height, war = w / h;
  if (Math.abs(ar / war - 1) < 0.2) {
    const s = Math.max(w / img.width, h / img.height);
    const sw = w / s, sh = h / s;
    ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, w, h);
    return c;
  }
  // build2 shot_main(): blurred, darkened cover behind the whole picture at full width.
  const small = createCanvas(Math.max(8, Math.round(w / 24)), Math.max(8, Math.round(h / 24)));
  const sctx = small.getContext('2d');
  const s0 = Math.max(small.width / img.width, small.height / img.height);
  sctx.drawImage(img, (img.width - small.width / s0) / 2, (img.height - small.height / s0) / 2, small.width / s0, small.height / s0, 0, 0, small.width, small.height);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(small, 0, 0, w, h);
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.fillRect(0, 0, w, h);
  const s = Math.min(w / img.width, h / img.height);
  const fw = img.width * s, fh = img.height * s;
  ctx.drawImage(img, (w - fw) / 2, (h - fh) / 2, fw, fh);
  return c;
}

function placeholderPicture(w, h, palette, logo) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  grad(ctx, w, h, palette.dark, palette.accent);
  if (logo) { ctx.globalAlpha = 0.35; ctx.drawImage(logo, (w - logo.width) / 2, (h - logo.height) / 2); ctx.globalAlpha = 1; }
  return c;
}

/**
 * Everything that is drawn once, plus paint(t) for one frame.
 * @param {object} o
 *   headlineLines [l1, l2?], label?, pill, date, ticker, breaking, palette, brand {name, followLines[], followButton, sectionLabel, breakingLabel},
 *   pictures [Image], backgroundImage?, logo? Image, initials, CH, T, total, endStart
 */
export function makePainter(o) {
  const P = o.palette;
  const frame = createCanvas(W, H);
  const ctx = frame.getContext('2d');

  // chrome + band + subtitle box + label (build2 chrome/band/labelpill)
  const base = createCanvas(W, H);
  const b = base.getContext('2d');
  if (o.backgroundImage) {
    const bi = o.backgroundImage;
    const s = Math.max(W / bi.width, H / bi.height);
    b.drawImage(bi, (bi.width - W / s) / 2, (bi.height - H / s) / 2, W / s, H / s, 0, 0, W, H);
    b.globalAlpha = 0.6;
    grad(b, W, H, P.top, P.bottom);
    b.globalAlpha = 1;
  } else grad(b, W, H, P.top, P.bottom);
  b.lineWidth = 6; b.strokeStyle = P.gold || GOLD; b.strokeRect(13, 13, W - 26, H - 26);
  b.lineWidth = 2; b.strokeStyle = 'rgb(150,110,30)'; b.strokeRect(25, 25, W - 50, H - 50);
  rr(b, [215, 48, 720, 138], 14, P.accent, P.gold, 5);
  const top = o.breaking ? (o.brand.breakingLabel || 'BREAKING NEWS') : (o.brand.sectionLabel || 'NEWS');
  text(b, top, 467, 93, { sz: fitSize(b, [top], o.breaking ? 44 : 56, 470), fill: WHITE });
  rr(b, [755, 52, 1040, 134], 41, WHITE, P.gold, 4);
  if (o.pill) text(b, o.pill, 897, 93, { sz: fitSize(b, [o.pill], 50, 255, 26), fill: P.accent });
  const logo150 = logoCanvas(o.logo, 150, P, o.initials);
  b.drawImage(logo150, 36, 30);
  // headline band at y 1015, 270 tall
  const by = 1015, bh = 270;
  b.fillStyle = P.accent; b.fillRect(40, by, W - 80, bh);
  b.fillStyle = P.gold || GOLD; b.fillRect(40, by, W - 80, 10); b.fillRect(40, by + bh - 10, W - 80, 10);
  b.fillStyle = P.yellow || YEL; b.fillRect(40, by + 10, 24, bh - 20);
  const hl = o.headlineLines.filter(Boolean);
  const hsz = fitSize(b, hl, 88, W - 160);
  const cy = by + bh / 2;
  if (hl.length > 1) {
    text(b, hl[0], W / 2 + 10, cy - hsz - 6, { sz: hsz, fill: WHITE, anchor: 'ma', stroke: 3 });
    text(b, hl[1], W / 2 + 10, cy + 2, { sz: hsz, fill: P.yellow || YEL, anchor: 'ma', stroke: 3 });
  } else text(b, hl[0], W / 2 + 10, cy, { sz: hsz, fill: WHITE, stroke: 3 });
  rr(b, [40, 1298, 1040, 1748], 18, WHITE, P.gold, 4);
  if (o.label) {
    b.font = font(42, o.label);
    const lw = Math.min(900, Math.round(b.measureText(o.label).width) + 70);
    rr(b, [50, 1315, 50 + lw, 1391], 12, P.dark, P.gold, 3);
    text(b, o.label, 50 + lw / 2, 1353, { sz: fitSize(b, [o.label], 42, lw - 40, 24), fill: WHITE });
  }

  // pictures, prepared once at 1.25× the window
  const pw = Math.round(WW * 1.25), ph = Math.round(WH * 1.25);
  const logoBig = logoCanvas(o.logo, 420, P, o.initials);
  const shots = o.pictures.length
    ? o.pictures.map((im) => preparePicture(im, pw, ph))
    : [o.backgroundImage ? preparePicture(o.backgroundImage, pw, ph) : placeholderPicture(pw, ph, P, logoBig)];
  const bounds = pictureBounds(o.T, shots.length);
  const ends = [...bounds.slice(1), o.total];

  // date badge
  const badge = createCanvas(W, 80);
  let badgeW = 0;
  if (o.date) {
    const bc = badge.getContext('2d');
    bc.font = font(40, o.date);
    badgeW = Math.round(bc.measureText(o.date).width) + 50;
    rr(bc, [3, 3, 3 + badgeW, 69], 12, P.gold || GOLD, 'rgb(110,8,14)', 3);
    text(bc, o.date, 3 + badgeW / 2, 36, { sz: 40, fill: 'rgb(90,6,10)' });
  }

  // ticker strip
  ctx.font = font(46, o.ticker);
  const tw = Math.max(200, Math.round(ctx.measureText(o.ticker).width) + 10);
  const strip = createCanvas(tw * 2, 96);
  const sc = strip.getContext('2d');
  sc.fillStyle = P.ticker; sc.fillRect(0, 0, tw * 2, 96);
  for (let k = 0; k < 2; k += 1) text(sc, o.ticker, k * tw, 48, { sz: 46, fill: WHITE, anchor: 'lm' });

  // subtitles, cached per (chunk, active word)
  const subCache = new Map();
  const subImg = (ci, act) => {
    const key = `${ci}:${act}`;
    if (subCache.has(key)) return subCache.get(key);
    const words = o.CH[ci].map((x) => x.w);
    const c = createCanvas(SUB_W, SUB_H);
    const s = c.getContext('2d');
    s.font = font(66, words.join(' '));
    const lines = [[]];
    words.forEach((_, k) => {
      const cand = [...lines[lines.length - 1], k].map((j) => words[j]).join(' ');
      if (s.measureText(cand).width > W - 140 + 12 && lines[lines.length - 1].length) lines.push([k]); // 12 px slack: PIL measured the variable font a touch narrower
      else lines[lines.length - 1].push(k);
    });
    const lh = 104, y0 = (SUB_H - lh * lines.length) / 2;
    const sp = s.measureText(' ').width;
    lines.forEach((l, li) => {
      let x = (SUB_W - s.measureText(l.map((j) => words[j]).join(' ')).width) / 2;
      for (const j of l) {
        text(s, words[j], x, y0 + li * lh, { sz: 66, fill: j === act ? 'rgb(190,10,20)' : 'rgb(30,30,30)', anchor: 'la' });
        s.font = font(66, words[j]);
        x += s.measureText(words[j]).width + sp;
      }
    });
    if (subCache.size > 400) subCache.clear();
    subCache.set(key, c);
    return c;
  };

  // end card (logo grows 3% over 3 s, so drawn per frame on top of a fixed base)
  const endBase = createCanvas(W, H);
  const e = endBase.getContext('2d');
  grad(e, W, H, P.dark, P.accent);
  e.lineWidth = 6; e.strokeStyle = P.gold || GOLD; e.strokeRect(13, 13, W - 26, H - 26);
  const fl = (o.brand.followLines || []).filter(Boolean);
  if (fl[0]) text(e, fl[0], W / 2, 1060, { sz: fitSize(e, [fl[0]], 78, W - 120), fill: WHITE, anchor: 'ma', stroke: 3 });
  if (fl[1]) text(e, fl[1], W / 2, 1170, { sz: fitSize(e, [fl[1]], 78, W - 120), fill: P.yellow || YEL, anchor: 'ma', stroke: 3 });
  rr(e, [250, 1330, 830, 1450], 60, P.accent, P.gold, 6);
  const btn = o.brand.followButton || 'FOLLOW';
  text(e, btn, 540, 1390, { sz: fitSize(e, [btn], 60, 520, 30), fill: WHITE });
  if (o.brand.name) text(e, o.brand.name, W / 2, 1540, { sz: fitSize(e, [o.brand.name], 42, W - 120, 24), fill: 'rgb(255,235,200)', anchor: 'ma' });
  const logo640 = logoCanvas(o.logo, 660, P, o.initials);

  const windowAt = (si, t) => {
    const s = bounds[si], en = ends[si];
    const zoom = 1 + 0.1 * Math.min(Math.max((t - s) / Math.max(0.01, en - s), 0), 1);
    const img = shots[si];
    const cw = img.width / zoom, ch = img.height / zoom;
    ctx.drawImage(img, (img.width - cw) / 2, (img.height - ch) / 2, cw, ch, WX, WY, WW, WH);
  };

  function paint(t) {
    ctx.globalAlpha = 1;
    ctx.drawImage(base, 0, 0);
    let si = 0;
    for (let j = 0; j < shots.length; j += 1) if (t >= bounds[j]) si = j;
    if (si > 0 && t - bounds[si] < 0.4) {
      windowAt(si - 1, t);
      ctx.globalAlpha = (t - bounds[si]) / 0.4;
      windowAt(si, t);
      ctx.globalAlpha = 1;
    } else windowAt(si, t);
    ctx.lineWidth = 6; ctx.strokeStyle = P.gold || GOLD; ctx.strokeRect(WX, WY, WW, WH);
    if (badgeW) ctx.drawImage(badge, 0, 0, badgeW + 6, 72, WX + 15, WY + 15, badgeW + 6, 72);
    if (o.breaking && Math.floor(t * 1.5) % 2 === 0) { ctx.fillStyle = WHITE; ctx.beginPath(); ctx.arc(236, 93, 8, 0, Math.PI * 2); ctx.fill(); }
    const sub = subtitleAt(o.CH, t);
    if (sub) ctx.drawImage(subImg(sub.ci, sub.act), 50, 1395);
    ctx.fillStyle = P.gold || GOLD; ctx.fillRect(40, 1742, Math.round((1000 * t) / o.total), 8);
    const off = Math.floor(t * 150) % tw;
    ctx.drawImage(strip, off, 0, W - 80, 96, 40, 1765, W - 80, 96);
    ctx.fillStyle = P.gold || GOLD; ctx.fillRect(40, 1765, W - 80, 3); ctx.fillRect(40, 1858, W - 80, 3);
    if (t >= o.endStart) {
      const te = t - o.endStart;
      ctx.globalAlpha = Math.min(te / 0.4, 1);
      ctx.drawImage(endBase, 0, 0);
      const sz = Math.round(640 * (1 + (0.03 * Math.min(te, 3)) / 3));
      ctx.drawImage(logo640, (W - sz) / 2, 330, sz, sz);
      ctx.globalAlpha = 1;
    }
    if (t < 0.4) { ctx.fillStyle = `rgba(0,0,0,${1 - t / 0.4})`; ctx.fillRect(0, 0, W, H); }
    return ctx;
  }
  return { paint, canvas: frame };
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────────────────────

function run(args, { input = null, timeoutMs = 480_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', reject);
    p.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.trim()}`)); });
    if (input) input(p.stdin).catch((e) => { p.kill('SIGKILL'); reject(e); });
  });
}

function wavBuffer(samples, sr) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return buf;
}

/** build2 audio: voice + music (0.5, ducked under the voice, looped to length), fade out 1.5 s, AAC 192k. */
export async function mixAudio({ voice, sr, total, musicPath, dir }) {
  const padded = new Float32Array(Math.ceil(total * sr));
  padded.set(voice.subarray(0, Math.min(voice.length, padded.length - Math.round(LEAD * sr))), Math.round(LEAD * sr));
  const wav = path.join(dir, 'voice.wav');
  await fs.writeFile(wav, wavBuffer(padded, sr));
  const out = path.join(dir, 'audio.m4a');
  const fo = `afade=t=out:st=${(total - 1.5).toFixed(3)}:d=1.5`;
  if (musicPath) {
    const flt = `[0:a]aresample=44100,asplit=2[v1][v2];[1:a]aresample=44100,atrim=0:${total.toFixed(3)},asetpts=N/SR/TB,volume=0.5[m];`
      + `[m][v2]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[md];[v1][md]amix=inputs=2:duration=first:normalize=0,${fo}[a]`;
    await run(['-i', wav, '-stream_loop', '-1', '-i', musicPath, '-filter_complex', flt, '-map', '[a]', '-t', total.toFixed(3), '-c:a', 'aac', '-b:a', '192k', out]);
  } else {
    await run(['-i', wav, '-af', `aresample=44100,${fo}`, '-t', total.toFixed(3), '-c:a', 'aac', '-b:a', '192k', out]);
  }
  return out;
}

/**
 * Render one shot to `outPath`. Returns { durationSec, frames, segments, chunks }.
 * @param {object} o
 *   pcm Buffer (s16le mono), sampleRate, segs, spokenSegs? (segs as read out), subtitled, headlineLines, label, pill, date, ticker,
 *   breaking, palette, brand, pictures [Buffer], backgroundImage Buffer?, logo Buffer?, initials,
 *   musicPath?, dir (scratch), outPath, preset ('veryfast'), crf (20)
 */
export async function renderShot(o) {
  if (!fontsReady()) throw new Error('fonts not loaded');
  const sr = o.sampleRate || 24000;
  const x = pcmToFloat(o.pcm);
  const cuts = segmentCuts(x, sr, o.spokenSegs || o.segs); // cut by what was said
  const { T, SP, P, voiceEnd } = timeline(x, sr, cuts);
  const CH = chunks(wordTimes(o.segs, o.subtitled, SP, P));
  const total = voiceEnd + TAIL;
  const endStart = o.subtitled < o.segs.length ? T[T.length - 1] - 0.3 : voiceEnd - 0.3;
  const load = async (b) => { try { return b ? await loadImage(b) : null; } catch { return null; } };
  const pictures = (await Promise.all((o.pictures || []).map(load))).filter(Boolean);
  const painter = makePainter({
    ...o, pictures, backgroundImage: await load(o.backgroundImage), logo: await load(o.logo),
    CH, T, total, endStart,
  });
  const audio = await mixAudio({ voice: x, sr, total, musicPath: o.musicPath || null, dir: o.dir });
  const N = Math.floor(total * FPS);
  await run([
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(FPS), '-i', '-', '-i', audio,
    '-c:v', 'libx264', '-preset', o.preset || 'veryfast', '-crf', String(o.crf ?? 20), '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-shortest', '-movflags', '+faststart', o.outPath,
  ], {
    input: async (stdin) => {
      for (let fi = 0; fi < N; fi += 1) {
        const ctx = painter.paint(fi / FPS);
        const px = ctx.getImageData(0, 0, W, H).data;
        if (!stdin.write(Buffer.from(px.buffer, px.byteOffset, px.byteLength))) await new Promise((r) => stdin.once('drain', r));
      }
      stdin.end();
    },
  });
  return { durationSec: Math.round(total * 10) / 10, frames: N, segments: T.length, chunks: CH.length, voiceSec: voiceEnd - LEAD };
}

/** A poster frame (JPEG) from the finished video at `atSec`. */
export async function posterFrame(videoPath, outPath, atSec = 2) {
  await run(['-ss', String(atSec), '-i', videoPath, '-frames:v', '1', '-q:v', '4', outPath], { timeoutMs: 60_000 });
  return outPath;
}
