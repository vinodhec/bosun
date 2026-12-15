/**
 * Firestore side of the publishing API: create a post (idempotent), read it back in the API shape,
 * API keys, OAuth state, and the wiring (tokens + publishers + media) the runner needs.
 *
 * Collections (all backend-only, `allow read, write: if false` in firestore.rules):
 *   publishPosts/{id}             one publish request and its per-platform jobs
 *   publishIdempotency/{sha256}   (clientId, idempotency_key) → post id + body hash
 *   publishApiKeys/{sha256(key)}  API keys, stored hashed; { clientId, keyId, label, active }
 *   publishOauthStates/{state}    single-use OAuth state + PKCE verifier, 10-minute life
 *   publishTokens/{client}__{p}   encrypted platform tokens (utils/publish/tokens.js)
 */
import { sha256Hex, randomToken, canonicalJson, loadKey } from './crypto.js';
import { POSTS, initialPlatforms, summarize } from './runner.js';
import { makeTokenStore } from './tokens.js';
import { appCredentials } from './clients.js';
import { ensureMediaCopied, openFromBucket } from './media.js';
import * as X from './x.js';
import * as YT from './youtube.js';
import * as IG from './instagram.js';

export const IDEMPOTENCY = 'publishIdempotency';
export const API_KEYS = 'publishApiKeys';
export const OAUTH_STATES = 'publishOauthStates';
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const PUBLISHERS = { x: X.publishX, instagram: IG.publishInstagram, youtube: YT.publishYouTube };

/** Hash of what the caller asked for, so a reused idempotency_key with a different body is caught. */
export function bodyHash(post) {
  const { routing, ...rest } = post;
  return sha256Hex(canonicalJson(rest));
}

/**
 * Create the post, or return the one this idempotency key already made.
 * @returns {{ id, created: boolean, conflict?: boolean }}
 */
export async function createPost(db, { clientId, post, nowMs }) {
  const idemRef = db.collection(IDEMPOTENCY).doc(sha256Hex(`${clientId}:${post.idempotencyKey}`));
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
      clientId, ...post, thumbnail: null, bodyHash: hash,
      mediaState: post.media.length ? 'pending' : 'ready',
      platforms, ...s, lease: null, createdAt: nowMs, updatedAt: nowMs,
    });
    tx.set(idemRef, { clientId, postId: id, bodyHash: hash, createdAt: nowMs });
    return { id, created: true };
  });
}

/** The post an idempotency key already made, if any: { postId, createdAt }. */
export async function findIdempotent(db, clientId, idempotencyKey) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) return null;
  const snap = await db.collection(IDEMPOTENCY).doc(sha256Hex(`${clientId}:${idempotencyKey.trim()}`)).get();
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
    targets: d.targets,
    platforms,
  };
}

export async function getPost(db, id) {
  if (!/^pst_[A-Za-z0-9_-]{8,40}$/.test(id)) return null;
  const snap = await db.collection(POSTS).doc(id).get();
  return snap.exists ? snap.data() : null;
}

export async function listPosts(db, clientId, limit = 20) {
  const snap = await db.collection(POSTS).where('clientId', '==', clientId).orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => toApi(d.id, d.data()));
}

// ── API keys ──────────────────────────────────────────────────────────────────────────────────

export async function createApiKey(db, { clientId, label, nowMs }) {
  const key = `etnpub_${randomToken(32)}`;
  const hash = sha256Hex(key);
  const keyId = hash.slice(0, 12);
  await db.collection(API_KEYS).doc(hash).set({ clientId, keyId, label: label || '', active: true, createdAt: nowMs });
  return { apiKey: key, keyId };
}

export async function revokeApiKey(db, keyId, nowMs) {
  const snap = await db.collection(API_KEYS).where('keyId', '==', keyId).limit(1).get();
  if (snap.empty) return false;
  await snap.docs[0].ref.update({ active: false, revokedAt: nowMs });
  return true;
}

export async function clientForApiKey(db, key) {
  if (typeof key !== 'string' || !key.startsWith('etnpub_') || key.length > 200) return null;
  const snap = await db.collection(API_KEYS).doc(sha256Hex(key)).get();
  if (!snap.exists || !snap.data().active) return null;
  return snap.data().clientId;
}

// ── OAuth state ───────────────────────────────────────────────────────────────────────────────

export async function saveOauthState(db, { clientId, platform, codeVerifier, nowMs }) {
  const state = randomToken(32);
  await db.collection(OAUTH_STATES).doc(state).set({ clientId, platform, codeVerifier: codeVerifier || null, createdAt: nowMs, expiresAt: nowMs + OAUTH_STATE_TTL_MS });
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

// ── wiring ────────────────────────────────────────────────────────────────────────────────────

export function makeRefreshers({ fetch, env }) {
  const creds = (clientId, p) => {
    const c = appCredentials(clientId, p, env);
    if (!c) throw new Error(`${p} app credentials are not configured for client ${clientId}`);
    return c;
  };
  return {
    x: ({ clientId, refreshToken }) => { const c = creds(clientId, 'x'); return X.refreshToken({ fetch, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken }); },
    youtube: ({ clientId, refreshToken }) => { const c = creds(clientId, 'youtube'); return YT.refreshToken({ fetch, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken }); },
    instagram: ({ accessToken }) => IG.refreshToken({ fetch, accessToken }),
  };
}

export function makeTokens({ db, fetch, env, now }) {
  return makeTokenStore({ db, key: loadKey(env.PUBLISH_TOKEN_KEY), refreshers: makeRefreshers({ fetch, env }), now });
}

/** Everything processPost needs, for production. */
export function runnerDeps({ db, bucket, fetch, env, now = Date.now, log }) {
  return {
    db, fetch, now, log,
    tokens: makeTokens({ db, fetch, env, now }),
    publishers: PUBLISHERS,
    ensureMedia: (post) => ensureMediaCopied({ fetch, bucket, post }),
    open: openFromBucket(bucket),
  };
}
