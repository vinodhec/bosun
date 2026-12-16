/**
 * Media handling for the publishing service. The caller gives public URLs; we copy each file into
 * our own Storage bucket ONCE per post (publish-media/{orgId}/{postId}/…) because:
 *   - Instagram fetches media itself and needs a stable public URL → a download-token URL here
 *     (same pattern as mockStore/reel.js; bypasses storage.rules, unguessable),
 *   - X and YouTube need the bytes, uploaded in chunks → streamed back out of the bucket.
 * Instagram only takes JPEG images, so a PNG/WebP image gets a JPEG copy for Instagram.
 */
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { PlatformError, isRetryableStatus } from './http.js';

export const MAX_BYTES = { image: 20 * 1024 * 1024, video: 1024 * 1024 * 1024 };
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime'];
const EXT_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime' };
const TYPE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov' };

/** Re-chunk a byte stream into Buffers of exactly `size` bytes (the last one may be shorter). */
export async function* chunked(source, size) {
  let parts = [];
  let len = 0;
  for await (const piece of source) {
    let buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
    while (buf.length) {
      const take = Math.min(size - len, buf.length);
      parts.push(buf.subarray(0, take));
      len += take;
      buf = buf.subarray(take);
      if (len === size) { yield Buffer.concat(parts, len); parts = []; len = 0; }
    }
  }
  if (len) yield Buffer.concat(parts, len);
}

/** Refuse URLs that point inside our own network (SSRF): loopback, private, link-local, metadata. */
export function assertFetchableUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new PlatformError('media URL is not a valid URL', { code: 'BAD_URL' }); }
  if (u.protocol !== 'https:') throw new PlatformError('media URL must be https', { code: 'BAD_URL' });
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new PlatformError('media URL host is not public', { code: 'BAD_URL' });
  }
  if (net.isIP(host)) {
    const priv = /^(10\.|127\.|169\.254\.|192\.168\.|0\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)
      || host === '::1' || /^f[cd]/.test(host) || /^fe80/.test(host) || host.startsWith('::ffff:');
    if (priv) throw new PlatformError('media URL host is not public', { code: 'BAD_URL' });
  }
  return u;
}

function resolveContentType(header, url, type) {
  const ct = String(header || '').split(';')[0].trim().toLowerCase();
  const ext = (new URL(url).pathname.split('.').pop() || '').toLowerCase();
  const allowed = type === 'video' ? VIDEO_TYPES : IMAGE_TYPES;
  if (allowed.includes(ct)) return ct;
  const fromExt = EXT_TYPES[ext];
  if ((!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream') && fromExt && allowed.includes(fromExt)) return fromExt;
  const want = type === 'video' ? 'an MP4 or MOV video' : 'a JPEG, PNG, WebP or GIF image';
  throw new PlatformError(`media is "${ct || 'unknown type'}", expected ${want}`, { code: 'BAD_MEDIA_TYPE' });
}

async function fetchFollowingSafely(fetchImpl, url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    assertFetchableUrl(current);
    let res;
    try {
      res = await fetchImpl(current, { redirect: 'manual' });
    } catch (e) {
      throw new PlatformError(`could not download media (${e?.message || e})`, { retryable: true, code: 'MEDIA_DOWNLOAD' });
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location'), current).toString();
      continue;
    }
    if (!res.ok) {
      throw new PlatformError(`could not download media: HTTP ${res.status}`, { status: res.status, retryable: isRetryableStatus(res.status), code: 'MEDIA_DOWNLOAD' });
    }
    return res;
  }
  throw new PlatformError('could not download media: too many redirects', { code: 'MEDIA_DOWNLOAD' });
}

export function downloadUrl(bucketName, path, token) {
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}

/** Write a Buffer or stream to the bucket with a download token. */
async function writeObject(bucket, path, source, contentType, maxBytes) {
  const token = randomUUID();
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > maxBytes) cb(new PlatformError(`media is larger than ${Math.round(maxBytes / 1048576)} MB`, { code: 'TOO_LARGE' }));
      else cb(null, chunk);
    },
  });
  const out = bucket.file(path).createWriteStream({
    resumable: false,
    contentType,
    metadata: { contentType, cacheControl: 'private, max-age=3600', metadata: { firebaseStorageDownloadTokens: token } },
  });
  await pipeline(source, counter, out);
  return { storagePath: path, contentType, bytes, publicUrl: downloadUrl(bucket.name, path, token) };
}

/** Copy one public URL into the bucket. */
export async function copyToStorage({ fetch, bucket, url, type, pathBase }) {
  const res = await fetchFollowingSafely(fetch, url);
  const contentType = resolveContentType(res.headers.get('content-type'), url, type);
  const maxBytes = MAX_BYTES[type];
  const declared = Number(res.headers.get('content-length'));
  if (declared && declared > maxBytes) throw new PlatformError(`media is ${(declared / 1048576).toFixed(1)} MB; the limit is ${maxBytes / 1048576} MB`, { code: 'TOO_LARGE' });
  const body = res.body && typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : Readable.from(res.body || []);
  return writeObject(bucket, `${pathBase}.${TYPE_EXT[contentType]}`, body, contentType, maxBytes);
}

/** JPEG re-encode for Instagram (lazy: the canvas native module only loads when needed). */
export async function toJpeg(buffer) {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const img = await loadImage(buffer);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, img.width, img.height);
  ctx.drawImage(img, 0, 0);
  return canvas.encode('jpeg', 92);
}

async function readAll(stream) {
  const parts = [];
  for await (const c of stream) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(parts);
}

/**
 * Make sure every media item (and the thumbnail) of a post is in our bucket. Idempotent: items that
 * already carry a storagePath are left alone. Returns { media, thumbnail, thumbnailError } to
 * persist on the post.
 *
 * Thumbnails (utils/publish/thumbnail.js): the client's `thumbnail_url` always wins. Without one, a
 * video post bound for YouTube or Instagram gets an auto thumbnail from `thumbs.make` unless the
 * request said `auto_thumbnail: false`. A thumbnail that cannot be made never fails the post; the
 * reason is kept as `thumbnailError`. The video's size and length are recorded on its media item
 * (`thumbs.probe`) so YouTube can tell a Short (whose custom thumbnail must wait for processing).
 * Instagram's Reel cover must be a JPEG, so a PNG/WebP client thumbnail gets a JPEG copy.
 */
export async function ensureMediaCopied({ fetch, bucket, post, convert = toJpeg, thumbs = null }) {
  const base = `publish-media/${post.orgId}/${post.id}`;
  const media = [];
  for (const [i, m] of post.media.entries()) {
    let item = m;
    if (!item.storagePath) item = { ...m, ...(await copyToStorage({ fetch, bucket, url: m.url, type: m.type, pathBase: `${base}/${i}` })) };
    if (item.type === 'image' && post.routing?.instagram?.run && item.contentType !== 'image/jpeg' && !item.igUrl) {
      const jpeg = await convert(await readAll(bucket.file(item.storagePath).createReadStream()));
      const ig = await writeObject(bucket, `${base}/${i}.ig.jpg`, Readable.from([jpeg]), 'image/jpeg', MAX_BYTES.image);
      item = { ...item, igUrl: ig.publicUrl, igBytes: ig.bytes, igStoragePath: ig.storagePath };
    }
    media.push(item);
  }
  let thumbnail = post.thumbnail || null;
  let thumbnailError = null;
  if (post.thumbnailUrl && !thumbnail?.storagePath) {
    thumbnail = { url: post.thumbnailUrl, type: 'image', ...(await copyToStorage({ fetch, bucket, url: post.thumbnailUrl, type: 'image', pathBase: `${base}/thumbnail` })) };
  }
  const vi = media.findIndex((m) => m.type === 'video');
  const wantsCover = !!(post.routing?.youtube?.run || post.routing?.instagram?.run);
  if (vi >= 0 && wantsCover && thumbs) {
    const video = media[vi];
    if (!thumbnail && post.autoThumbnail !== false && thumbs.make) {
      try {
        const t = await thumbs.make(post, video);
        const w = await writeObject(bucket, `${base}/thumbnail.auto.jpg`, Readable.from([t.jpeg]), 'image/jpeg', MAX_BYTES.image);
        thumbnail = { type: 'image', auto: true, width: t.width, height: t.height, offsetSec: t.offsetSec, ...w };
        media[vi] = { ...video, width: t.video.width, height: t.video.height, durationSec: t.durationSec };
      } catch (e) {
        thumbnailError = `auto thumbnail not made: ${String(e?.message || e).slice(0, 200)}`;
      }
    }
    if (!media[vi].width && thumbs.probe) {
      try {
        const p = await thumbs.probe(media[vi]);
        media[vi] = { ...media[vi], width: p.width, height: p.height, durationSec: p.durationSec };
      } catch { /* only used to tell a Short; YouTube then sets the thumbnail at once */ }
    }
  }
  if (thumbnail && post.routing?.instagram?.kind === 'reel' && post.routing.instagram.run && thumbnail.contentType !== 'image/jpeg' && !thumbnail.igUrl) {
    try {
      const jpeg = await convert(await readAll(bucket.file(thumbnail.storagePath).createReadStream()));
      const ig = await writeObject(bucket, `${base}/thumbnail.ig.jpg`, Readable.from([jpeg]), 'image/jpeg', MAX_BYTES.image);
      thumbnail = { ...thumbnail, igUrl: ig.publicUrl, igBytes: ig.bytes, igStoragePath: ig.storagePath };
    } catch (e) {
      thumbnailError = `Instagram cover not made: ${String(e?.message || e).slice(0, 200)}`;
    }
  }
  return { media, thumbnail, thumbnailError };
}

export const openFromBucket = (bucket) => (item) => bucket.file(item.storagePath).createReadStream();
