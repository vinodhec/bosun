/**
 * Request validation + routing for POST /api/publish/v1/posts. Pure: no I/O, so every limit is
 * checked before any platform is called and the caller gets one 400 listing every problem.
 *
 * Routing (docs/ETN_PUBLISH_API.md has the same table):
 *   images (1–10) → X (≤4 images), Instagram (1 = image post, 2–10 = carousel), YouTube skipped
 *   one video     → X video, Instagram Reel, YouTube upload (public, or private + publishAt)
 *   no media      → X text post; Instagram and YouTube skipped
 */
import { PLATFORMS } from './config.js';

export const LIMITS = {
  X_TEXT: 280,
  X_IMAGES: 4,
  IG_CAPTION: 2200,
  IG_HASHTAGS: 30,
  IG_ITEMS: 10,
  FB_MESSAGE: 63206,
  YT_TITLE: 100,
  YT_DESCRIPTION_BYTES: 5000,
  YT_TAGS_TOTAL: 500,
  IDEMPOTENCY_KEY: 200,
  URL: 2048,
};

export const SKIP_REASONS = {
  youtubeNeedsVideo: 'YouTube needs a video',
  instagramNeedsMedia: 'Instagram needs an image or a video',
  facebookNeedsContent: 'Facebook needs text, an image or a video',
};

const URL_RE = /https?:\/\/[^\s]+/giu;
const EMOJI_SEQ_RE = /\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*/gu;

/**
 * Post length the way X counts it (twitter-text v3 weighting): NFC code points; code points in the
 * Latin/Indic ranges (≤ U+10FF, which includes Tamil) and a few punctuation ranges weigh 1, all
 * others 2; every URL weighs 23; an emoji sequence weighs 2.
 */
export function xWeightedLength(text) {
  let s = String(text || '').normalize('NFC');
  let total = 0;
  s = s.replace(URL_RE, () => { total += 23; return ''; });
  s = s.replace(EMOJI_SEQ_RE, () => { total += 2; return ''; });
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    const light = cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037);
    total += light ? 1 : 2;
  }
  return total;
}

export const charLength = (s) => [...String(s || '')].length;
export const utf8Bytes = (s) => Buffer.byteLength(String(s || ''), 'utf8');
export const countHashtags = (s) => (String(s || '').match(/#[\p{L}\p{M}\p{N}_]+/gu) || []).length;

/** YouTube counts a tag containing a space as wrapped in quotes, plus a comma between tags. */
export function youtubeTagsLength(tags) {
  if (!tags.length) return 0;
  return tags.reduce((n, t) => n + charLength(t) + (/\s/.test(t) ? 2 : 0), 0) + (tags.length - 1);
}

function httpsUrl(v) {
  if (typeof v !== 'string' || !v.trim() || v.length > LIMITS.URL) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' ? u.toString() : null;
  } catch { return null; }
}

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : null);

/**
 * @returns {{ ok: true, post: object } | { ok: false, errors: {field:string, message:string}[] }}
 * `post` is normalized: { idempotencyKey, text, caption, title, description, tags, media, thumbnailUrl,
 * autoThumbnail? (only when false),
 * targets, publishAtMs, routing: { x|instagram|youtube|facebook: { run:boolean, reason?, kind? } } }
 */
export function validatePostRequest(body, nowMs = Date.now()) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, errors: [{ field: '', message: 'Body must be a JSON object.' }] };
  }

  const idempotencyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
  if (!idempotencyKey) err('idempotency_key', 'idempotency_key is required (a unique string per news item, e.g. your CMS article id).');
  else if (idempotencyKey.length > LIMITS.IDEMPOTENCY_KEY) err('idempotency_key', `idempotency_key must be at most ${LIMITS.IDEMPOTENCY_KEY} characters.`);

  // targets
  let targets = [];
  if (!Array.isArray(body.targets) || !body.targets.length) err('targets', 'targets must be a non-empty array of "x", "instagram", "youtube", "facebook".');
  else {
    for (const t of body.targets) {
      if (!PLATFORMS.includes(t)) err('targets', `Unknown target "${t}". Use "x", "instagram", "youtube" or "facebook".`);
    }
    targets = PLATFORMS.filter((p) => body.targets.includes(p));
  }

  // text fields
  const fields = {};
  for (const f of ['text', 'caption', 'title', 'description']) {
    const v = str(body[f]);
    if (v === null) err(f, `${f} must be a string.`);
    fields[f] = (v || '').trim();
  }

  let tags = [];
  if (body.tags != null) {
    if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) err('tags', 'tags must be an array of strings.');
    else tags = [...new Set(body.tags.map((t) => t.trim().replace(/^#/, '')).filter(Boolean))];
  }

  // media
  const media = [];
  if (body.media != null && !Array.isArray(body.media)) err('media', 'media must be an array of { url, type }.');
  for (const [i, m] of (Array.isArray(body.media) ? body.media : []).entries()) {
    const url = httpsUrl(m?.url);
    if (!url) err(`media[${i}].url`, 'url must be a public https URL.');
    if (m?.type !== 'image' && m?.type !== 'video') err(`media[${i}].type`, 'type must be "image" or "video".');
    if (url && (m.type === 'image' || m.type === 'video')) media.push({ url, type: m.type });
  }
  const images = media.filter((m) => m.type === 'image');
  const videos = media.filter((m) => m.type === 'video');
  if (images.length && videos.length) err('media', 'Send either images or one video in a post, not both.');
  if (videos.length > 1) err('media', 'Send one video per post.');
  if (images.length > LIMITS.IG_ITEMS) err('media', `At most ${LIMITS.IG_ITEMS} images per post.`);
  const kind = videos.length ? 'video' : images.length ? 'images' : 'none';

  let thumbnailUrl = null;
  if (body.thumbnail_url != null && body.thumbnail_url !== '') {
    thumbnailUrl = httpsUrl(body.thumbnail_url);
    if (!thumbnailUrl) err('thumbnail_url', 'thumbnail_url must be a public https URL.');
    else if (kind !== 'video') err('thumbnail_url', 'thumbnail_url applies only to a video post (it becomes the YouTube thumbnail).');
  }

  // auto_thumbnail (default on): only stored when switched off, so older bodies hash the same.
  let autoThumbnail = true;
  if (body.auto_thumbnail != null) {
    if (typeof body.auto_thumbnail !== 'boolean') err('auto_thumbnail', 'auto_thumbnail must be true or false.');
    else autoThumbnail = body.auto_thumbnail;
  }

  // publish_at
  let publishAtMs = null;
  if (body.publish_at != null && body.publish_at !== '') {
    const s = String(body.publish_at);
    const ms = Date.parse(s);
    if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) || !Number.isFinite(ms)) {
      err('publish_at', 'publish_at must be an ISO 8601 time with a timezone, e.g. 2026-12-20T18:30:00+05:30.');
    } else if (ms < nowMs - 60_000) {
      err('publish_at', 'publish_at is in the past. Leave it out to publish now.');
    } else if (ms > nowMs + 60_000) {
      publishAtMs = ms; // within a minute of now = publish now
    }
  }

  // routing + per-platform limits
  const routing = {};
  if (targets.includes('x')) {
    routing.x = { run: true, kind };
    if (!fields.text && kind === 'none') err('text', 'text is required for X when there is no media.');
    const n = xWeightedLength(fields.text);
    if (n > LIMITS.X_TEXT) err('text', `text is ${n} characters as X counts them (URLs count 23, emoji 2); X allows ${LIMITS.X_TEXT}.`);
    if (images.length > LIMITS.X_IMAGES) err('media', `X takes at most ${LIMITS.X_IMAGES} images; this post has ${images.length}. Send ${LIMITS.X_IMAGES} or fewer, or remove "x" from targets.`);
  }
  if (targets.includes('instagram')) {
    if (kind === 'none') routing.instagram = { run: false, reason: SKIP_REASONS.instagramNeedsMedia };
    else {
      routing.instagram = { run: true, kind: kind === 'video' ? 'reel' : images.length > 1 ? 'carousel' : 'image' };
      const n = charLength(fields.caption);
      if (n > LIMITS.IG_CAPTION) err('caption', `caption is ${n} characters; Instagram allows ${LIMITS.IG_CAPTION}.`);
      const h = countHashtags(fields.caption);
      if (h > LIMITS.IG_HASHTAGS) err('caption', `caption has ${h} hashtags; Instagram allows ${LIMITS.IG_HASHTAGS}.`);
    }
  }
  if (targets.includes('facebook')) {
    // Facebook Page: the caption is the message (falls back to text). Kinds: text, photo, album, video.
    const message = fields.caption || fields.text;
    if (kind === 'none' && !message) routing.facebook = { run: false, reason: SKIP_REASONS.facebookNeedsContent };
    else {
      routing.facebook = { run: true, kind: kind === 'video' ? 'video' : images.length > 1 ? 'album' : images.length ? 'photo' : 'text' };
      const n = charLength(message);
      if (n > LIMITS.FB_MESSAGE) err('caption', `caption is ${n} characters; Facebook allows ${LIMITS.FB_MESSAGE}.`);
    }
  }
  if (targets.includes('youtube')) {
    if (kind !== 'video') routing.youtube = { run: false, reason: SKIP_REASONS.youtubeNeedsVideo };
    else {
      routing.youtube = { run: true, kind: 'video' };
      if (!fields.title) err('title', 'title is required for YouTube.');
      const n = charLength(fields.title);
      if (n > LIMITS.YT_TITLE) err('title', `title is ${n} characters; YouTube allows ${LIMITS.YT_TITLE}.`);
      if (/[<>]/.test(fields.title)) err('title', 'YouTube does not allow < or > in the title.');
      const b = utf8Bytes(fields.description);
      if (b > LIMITS.YT_DESCRIPTION_BYTES) err('description', `description is ${b} bytes; YouTube allows ${LIMITS.YT_DESCRIPTION_BYTES} bytes (a Tamil letter takes 3 bytes, so about 1,650 Tamil letters).`);
      if (/[<>]/.test(fields.description)) err('description', 'YouTube does not allow < or > in the description.');
      const tl = youtubeTagsLength(tags);
      if (tl > LIMITS.YT_TAGS_TOTAL) err('tags', `tags add up to ${tl} characters; YouTube allows ${LIMITS.YT_TAGS_TOTAL} in total.`);
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    post: { idempotencyKey, ...fields, tags, media, thumbnailUrl, ...(autoThumbnail ? {} : { autoThumbnail: false }), targets, publishAtMs, routing },
  };
}
