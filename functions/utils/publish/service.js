/**
 * Firestore side of the publishing API: create a post (idempotent), read it back in the API shape,
 * API keys, OAuth state, and the wiring (tokens + publishers + media) the runner needs.
 *
 * Collections (all backend-only, `allow read, write: if false` in firestore.rules):
 *   publishPosts/{id}             one publish request and its per-platform jobs
 *   publishIdempotency/{sha256}   (orgId, idempotency_key) → post id + body hash
 *   publishApiKeys/{sha256(key)}  API keys, stored hashed; { orgId, keyId, prefix, label, active }
 *   publishRateLimits/{keyId}     per-key one-minute request counter
 *   publishOauthStates/{state}    single-use OAuth state (+ org, PKCE verifier), 10-minute life
 *   publishTokens/{orgId}__{p}    encrypted platform tokens (utils/publish/tokens.js)
 * Every record carries the orgId of bosun's organisations/{orgId}; an org only sees its own.
 */
import { sha256Hex, randomToken, canonicalJson, loadKey, pkcePair } from './crypto.js';
import { redirectUri } from './config.js';
import { POSTS, initialPlatforms, summarize } from './runner.js';
import { makeTokenStore } from './tokens.js';
import { getAppCredentials, getOrg, isPublishEnabled, mirrorAccount } from './orgs.js';
import { PlatformError } from './http.js';
import { ensureMediaCopied, openFromBucket } from './media.js';
import { makeAutoThumbnail, probeVideo, thumbnailTitle } from './thumbnail.js';
import { studioStyle } from '../studio/style.js';
import * as X from './x.js';
import * as YT from './youtube.js';
import * as IG from './instagram.js';
import * as FB from './facebook.js';

export const IDEMPOTENCY = 'publishIdempotency';
export const API_KEYS = 'publishApiKeys';
export const OAUTH_STATES = 'publishOauthStates';
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const PUBLISHERS = { x: X.publishX, instagram: IG.publishInstagram, youtube: YT.publishYouTube, facebook: FB.publishFacebook };

/** Hash of what the caller asked for, so a reused idempotency_key with a different body is caught. */
export function bodyHash(post) {
  const { routing, ...rest } = post;
  return sha256Hex(canonicalJson(rest));
}

/**
 * Create the post, or return the one this idempotency key already made.
 * @returns {{ id, created: boolean, conflict?: boolean }}
 */
export async function createPost(db, { orgId, post, nowMs }) {
  const idemRef = db.collection(IDEMPOTENCY).doc(sha256Hex(`${orgId}:${post.idempotencyKey}`));
  const hash = bodyHash(post);
  return db.runTransaction(async (tx) => {
    const idem = await tx.get(idemRef);
    if (idem.exists) {
      const d = idem.data();
      return { id: d.postId, created: false, conflict: d.bodyHash !== hash };
    }
    const id = `pst_${randomToken(12)}`;
    const platforms = initialPlatforms(post, nowMs);
    const s = summarize(platforms);
    tx.set(db.collection(POSTS).doc(id), {
      orgId, ...post, thumbnail: null, bodyHash: hash,
      mediaState: post.media.length ? 'pending' : 'ready',
      platforms, ...s, lease: null, createdAt: nowMs, updatedAt: nowMs,
    });
    tx.set(idemRef, { orgId, postId: id, bodyHash: hash, createdAt: nowMs });
    return { id, created: true };
  });
}

/** The post an idempotency key already made, if any: { postId, createdAt }. */
export async function findIdempotent(db, orgId, idempotencyKey) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) return null;
  const snap = await db.collection(IDEMPOTENCY).doc(sha256Hex(`${orgId}:${idempotencyKey.trim()}`)).get();
  return snap.exists ? { postId: snap.data().postId, createdAt: snap.data().createdAt } : null;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** The API view of a post. Never includes storage paths or internal fields. */
export function toApi(id, d) {
  const platforms = {};
  for (const p of d.targets || []) {
    const j = d.platforms?.[p] || {};
    platforms[p] = {
      status: j.state || 'queued',
      ...(d.routing?.[p]?.kind ? { format: d.routing[p].kind } : {}),
      post_id: j.platformId || null,
      url: j.url || null,
      error: j.error || null,
      ...(j.reason ? { reason: j.reason } : {}),
      ...(j.warning ? { warning: j.warning } : {}),
      attempts: j.attempts || 0,
      next_attempt_at: j.state === 'retrying' ? iso(j.nextAttemptAt) : null,
      published_at: iso(j.publishedAt),
    };
  }
  return {
    id,
    idempotency_key: d.idempotencyKey,
    status: d.status,
    created_at: iso(d.createdAt),
    updated_at: iso(d.updatedAt),
    publish_at: iso(d.publishAtMs),
    ...(d.heldReason ? { held_reason: d.heldReason } : {}),
    targets: d.targets,
    ...(d.thumbnail?.publicUrl ? { thumbnail: { url: d.thumbnail.publicUrl, source: d.thumbnail.auto ? 'auto' : 'yours' } } : {}),
    ...(d.thumbnailError ? { thumbnail_warning: d.thumbnailError } : {}),
    platforms,
  };
}

export async function getPost(db, id) {
  if (!/^pst_[A-Za-z0-9_-]{8,40}$/.test(id)) return null;
  const snap = await db.collection(POSTS).doc(id).get();
  return snap.exists ? snap.data() : null;
}

export async function listPosts(db, orgId, limit = 20) {
  const snap = await db.collection(POSTS).where('orgId', '==', orgId).orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => toApi(d.id, d.data()));
}

// ── API keys (per org) ────────────────────────────────────────────────────────────────────────
// The full key is returned once at creation; only sha256(key) is stored (as the doc id). `prefix`
// (the first 12 characters) and `keyId` identify a key in lists without revealing it.

export const KEY_PREFIX = 'bpub_';
export const RATE_LIMITS = 'publishRateLimits';
export const RATE_WINDOW_MS = 60 * 1000;

/**
 * One key covers the org's whole customer API: publishing (/api/publish/v1/**) and the Studio API
 * (/api/v1/** - shots, catalogue). Keys made before the Studio keep working unchanged; the `bpub_`
 * prefix is kept so a key in a customer's env never has to be swapped.
 */
export async function createApiKey(db, { orgId, label, rateLimitPerMinute = null, nowMs, createdBy = null }) {
  const key = `${KEY_PREFIX}${randomToken(32)}`;
  const hash = sha256Hex(key);
  const keyId = hash.slice(0, 12);
  const prefix = key.slice(0, 12);
  await db.collection(API_KEYS).doc(hash).set({
    orgId, keyId, prefix, label: label || '', active: true,
    rateLimitPerMinute: rateLimitPerMinute || null, createdAt: nowMs, revokedAt: null,
    ...(createdBy ? { createdBy } : {}),
  });
  return { apiKey: key, keyId, prefix };
}

const keyView = (d) => ({
  key_id: d.keyId, prefix: d.prefix, label: d.label || '', active: !!d.active,
  rate_limit_per_minute: d.rateLimitPerMinute || null,
  created_at: iso(d.createdAt), revoked_at: iso(d.revokedAt), last_used_at: iso(d.lastUsedAt ?? null),
});

/** The org's keys, newest first: prefix and metadata only, never the key or its hash. */
export async function listApiKeys(db, orgId) {
  const snap = await db.collection(API_KEYS).where('orgId', '==', orgId).get();
  return snap.docs.map((d) => d.data()).sort((a, b) => b.createdAt - a.createdAt).map(keyView);
}

/** Revoke one of THIS org's keys. false if the org has no such key. */
export async function revokeApiKey(db, orgId, keyId, nowMs) {
  const snap = await db.collection(API_KEYS).where('keyId', '==', keyId).get();
  const doc = snap.docs.find((d) => d.data().orgId === orgId);
  if (!doc) return false;
  if (doc.data().active) await doc.ref.update({ active: false, revokedAt: nowMs });
  return true;
}

/** An active key → { orgId, keyId, rateLimitPerMinute }; anything else → null. */
export const LAST_USED_EVERY_MS = 10 * 60 * 1000;
export async function resolveApiKey(db, key, nowMs = Date.now()) {
  if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX) || key.length > 200) return null;
  const ref = db.collection(API_KEYS).doc(sha256Hex(key));
  const snap = await ref.get();
  if (!snap.exists || !snap.data().active) return null;
  const d = snap.data();
  // "Last used" for the Studio's key list; at most one write per key per 10 minutes.
  if (!(d.lastUsedAt > nowMs - LAST_USED_EVERY_MS)) await ref.update({ lastUsedAt: nowMs }).catch(() => {});
  return { orgId: d.orgId, keyId: d.keyId, rateLimitPerMinute: d.rateLimitPerMinute || null };
}

/**
 * Fixed one-minute window per key (publishRateLimits/{keyId}). One transaction per request.
 * @returns {{ ok: boolean, limit: number, remaining: number, retryAfterSec: number }}
 */
export async function takeRateLimit(db, { keyId, limit, nowMs }) {
  const ref = db.collection(RATE_LIMITS).doc(keyId);
  const windowStart = nowMs - (nowMs % RATE_WINDOW_MS);
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const cur = s.exists && s.data().windowStart === windowStart ? s.data().count : 0;
    const retryAfterSec = Math.max(1, Math.ceil((windowStart + RATE_WINDOW_MS - nowMs) / 1000));
    if (cur >= limit) return { ok: false, limit, remaining: 0, retryAfterSec };
    tx.set(ref, { keyId, windowStart, count: cur + 1 });
    return { ok: true, limit, remaining: limit - cur - 1, retryAfterSec };
  });
}

// ── OAuth state ───────────────────────────────────────────────────────────────────────────────

export async function saveOauthState(db, { orgId, platform, codeVerifier, nowMs }) {
  const state = randomToken(32);
  await db.collection(OAUTH_STATES).doc(state).set({ orgId, platform, codeVerifier: codeVerifier || null, createdAt: nowMs, expiresAt: nowMs + OAUTH_STATE_TTL_MS });
  return state;
}

/** Single use: read and delete in one transaction. */
export async function consumeOauthState(db, state, nowMs) {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(state)) return null;
  const ref = db.collection(OAUTH_STATES).doc(state);
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return null;
    tx.delete(ref);
    const d = s.data();
    return d.expiresAt > nowMs ? d : null;
  });
}

/**
 * The platform's consent URL for this org's OWN app (credentials it entered), with a fresh
 * single-use state. Used by the operator route (/oauth/{p}/start) and the Studio's Connect button.
 * Throws NOT_CONFIGURED when the org has not entered its app credentials yet.
 */
export async function authorizeUrlFor({ db, key, env, nowMs }, orgId, platform) {
  const creds = await requireAppCredentials(db, key, orgId, platform);
  const redirect = redirectUri(platform, env);
  if (platform === 'x') {
    const { verifier, challenge } = pkcePair();
    const state = await saveOauthState(db, { orgId, platform, codeVerifier: verifier, nowMs });
    return X.authorizeUrl({ clientId: creds.clientId, redirectUri: redirect, state, codeChallenge: challenge });
  }
  const state = await saveOauthState(db, { orgId, platform, nowMs });
  return ({ youtube: YT, facebook: FB }[platform] || IG).authorizeUrl({ clientId: creds.clientId, redirectUri: redirect, state });
}

// ── wiring ────────────────────────────────────────────────────────────────────────────────────

/** The org's app credentials for a platform, or a NOT_CONFIGURED error. */
export async function requireAppCredentials(db, key, orgId, platform) {
  const c = await getAppCredentials(db, key, orgId, platform);
  if (!c) throw new PlatformError(`${platform} app credentials are not configured for this organisation`, { code: 'NOT_CONFIGURED' });
  return c;
}

export function makeRefreshers({ db, fetch, key }) {
  const creds = (orgId, p) => requireAppCredentials(db, key, orgId, p);
  return {
    x: async ({ orgId, refreshToken }) => { const c = await creds(orgId, 'x'); return X.refreshToken({ fetch, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken }); },
    youtube: async ({ orgId, refreshToken }) => { const c = await creds(orgId, 'youtube'); return YT.refreshToken({ fetch, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken }); },
    instagram: ({ accessToken }) => IG.refreshToken({ fetch, accessToken }),
    facebook: () => FB.refreshToken(),
  };
}

export function makeTokens({ db, fetch, env, now = Date.now }) {
  const key = loadKey(env.PUBLISH_TOKEN_KEY);
  return makeTokenStore({
    db, key, now,
    refreshers: makeRefreshers({ db, fetch, key }),
    onStatus: (orgId, platform, st) => mirrorAccount(db, orgId, platform, st, now()),
  });
}

/** Everything processPost needs, for production. */
/**
 * Auto-thumbnail wiring: ffmpeg reads the copied video from its download URL; the style comes from
 * the org's Studio (default background palette, brand name, PNG frame).
 */
export function publishThumbs({ db, bucket }) {
  const readAsset = async (storagePath) => {
    const parts = [];
    for await (const c of bucket.file(storagePath).createReadStream()) parts.push(Buffer.from(c));
    return Buffer.concat(parts);
  };
  return {
    make: async (post, video) => {
      const style = await studioStyle(db, post.orgId, { readAsset }).catch(() => ({}));
      return makeAutoThumbnail({ source: video.publicUrl, title: thumbnailTitle(post), style });
    },
    probe: (video) => probeVideo(video.publicUrl),
  };
}

export function runnerDeps({ db, bucket, fetch, env, now = Date.now, log, thumbs = null }) {
  return {
    db, fetch, now, log,
    tokens: makeTokens({ db, fetch, env, now }),
    publishers: PUBLISHERS,
    ensureMedia: (post) => ensureMediaCopied({ fetch, bucket, post, thumbs: thumbs || publishThumbs({ db, bucket }) }),
    open: openFromBucket(bucket),
    isEnabled: async (orgId) => isPublishEnabled(await getOrg(db, orgId)),
  };
}
