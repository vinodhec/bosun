/**
 * Runs one publish request (publishPosts/{id}) through its platforms.
 *
 *   1. claim a lease on the post (a trigger and the 1-minute worker may both arrive),
 *   2. copy media into our bucket once,
 *   3. run every DUE platform in parallel — each platform's failure is recorded on that platform
 *      only and never blocks the others,
 *   4. recompute the post's status and `nextRunAt` (the worker's query key) and release the lease.
 *
 * Platform job states: queued → processing → published | scheduled | failed; waiting (held until
 * publish_at), retrying (transient failure, backoff), skipped (not applicable). Transient errors
 * (network, 408, 429, 5xx) retry with exponential backoff up to MAX_ATTEMPTS; anything else fails
 * at once with the platform's own message. Progress (uploaded video id, Instagram container id,
 * posted id) is saved as it happens, so a retry never re-posts.
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from './http.js';
import { NotReadyYet } from './instagram.js';

export const POSTS = 'publishPosts';
export const MAX_ATTEMPTS = 5;
export const MAX_WAITS = 30; // Instagram "still processing" re-checks, one a minute
export const LEASE_MS = 9 * 60 * 1000;
export const MEDIA_RETENTION_MS = 7 * 24 * 3600 * 1000; // copied media kept this long after a post is done
export const DISABLED_HOLD_MS = 5 * 60 * 1000; // re-check a switched-off org's queued posts this often
export const TERMINAL = ['published', 'scheduled', 'failed', 'skipped'];
const RUNNABLE = ['queued', 'waiting', 'retrying', 'processing'];

export const backoffMs = (attempt) => Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);

/** Initial platform jobs for a validated post. YouTube uploads at once even when scheduled: it
 * holds the video private and publishes it itself at publishAt. X and Instagram wait for us. */
export function initialPlatforms(post, nowMs) {
  const out = {};
  for (const p of post.targets) {
    const r = post.routing[p];
    if (!r.run) { out[p] = { state: 'skipped', reason: r.reason, attempts: 0 }; continue; }
    const held = post.publishAtMs && p !== 'youtube';
    out[p] = { state: held ? 'waiting' : 'queued', dueAt: held ? post.publishAtMs : nowMs, attempts: 0 };
  }
  return out;
}

export function summarize(platforms) {
  const jobs = Object.values(platforms);
  const pending = jobs.filter((j) => !TERMINAL.includes(j.state));
  const ok = jobs.filter((j) => j.state === 'published' || j.state === 'scheduled').length;
  const failed = jobs.filter((j) => j.state === 'failed').length;
  let status;
  if (pending.length) status = 'in_progress';
  else if (ok && failed) status = 'partially_failed';
  else if (ok) status = 'succeeded';
  else if (failed) status = 'failed';
  else status = 'skipped';
  const due = pending.map((j) => j.nextAttemptAt || j.dueAt || 0);
  return { done: !pending.length, status, nextRunAt: pending.length ? Math.min(...due) : null };
}

const dotted = (p, patch) => Object.fromEntries(Object.entries(patch).map(([k, v]) => [`platforms.${p}.${k}`, v === undefined ? null : v]));

async function claim(db, ref, nowMs, leaseMs) {
  const by = randomUUID();
  const ok = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists) return false;
    const d = s.data();
    if (d.done) return false;
    if (d.lease?.until > nowMs) return false;
    tx.update(ref, { lease: { until: nowMs + leaseMs, by } });
    return true;
  });
  return ok ? by : null;
}

function failAllPending(post, nowMs, err) {
  const patch = {};
  for (const [p, j] of Object.entries(post.platforms)) {
    if (TERMINAL.includes(j.state)) continue;
    const attempts = (j.attempts || 0) + 1;
    const retry = err.retryable && attempts < MAX_ATTEMPTS;
    Object.assign(patch, dotted(p, retry
      // A held (publish_at) job must never be retried before its time.
      ? { state: 'retrying', attempts, nextAttemptAt: Math.max(nowMs + backoffMs(attempts), j.dueAt || 0), error: `media: ${err.message}`, updatedAt: nowMs }
      : { state: 'failed', attempts, nextAttemptAt: null, error: `media: ${err.message}`, updatedAt: nowMs }));
  }
  return patch;
}

/**
 * @param {string} postId
 * @param {object} deps { db, now, tokens, publishers, ensureMedia, open, fetch, sleep, leaseMs, log,
 *                        isEnabled(orgId) }
 * When the org's publishing switch is off, nothing is published and nothing is counted as an
 * attempt: the post is held (nextRunAt pushed DISABLED_HOLD_MS) and resumes when it is turned on.
 */
export async function processPost(postId, deps) {
  const { db, tokens, publishers, ensureMedia, open, fetch, sleep } = deps;
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});
  const ref = db.collection(POSTS).doc(postId);
  const leaseBy = await claim(db, ref, now(), deps.leaseMs || LEASE_MS);
  if (!leaseBy) return { claimed: false };

  try {
    let post = { id: postId, ...(await ref.get()).data() };
    if (deps.isEnabled && !(await deps.isEnabled(post.orgId))) {
      const nextRunAt = now() + DISABLED_HOLD_MS;
      await ref.update({ lease: null, nextRunAt, heldReason: 'publishing is switched off for this organisation', updatedAt: now() });
      log('publish:post-held', { postId, orgId: post.orgId });
      return { claimed: true, held: true, done: false, status: post.status, nextRunAt };
    }
    if (post.heldReason) await ref.update({ heldReason: null });
    const due = (j) => RUNNABLE.includes(j.state) && (j.nextAttemptAt || j.dueAt || 0) <= now();
    const duePlatforms = Object.keys(post.platforms).filter((p) => due(post.platforms[p]));

    // Copy media as soon as anything is pending (not only when due): a scheduled post should find
    // out now, not at publish_at, that the CMS URL is broken or expires.
    const pending = Object.values(post.platforms).some((j) => !TERMINAL.includes(j.state));
    const mediaDue = Object.values(post.platforms).some((j) => due(j) || j.state === 'waiting');
    if (pending && mediaDue && post.mediaState !== 'ready' && post.media.length) {
      try {
        const { media, thumbnail, thumbnailError = null } = await ensureMedia(post);
        await ref.update({ media, thumbnail, thumbnailError, mediaState: 'ready', updatedAt: now() });
        post = { ...post, media, thumbnail, thumbnailError, mediaState: 'ready' };
        if (thumbnailError) log('publish:thumbnail-failed', { postId, error: thumbnailError });
      } catch (e) {
        log('publish:media-failed', { postId, error: e.message });
        await ref.update({ ...failAllPending(post, now(), e), mediaError: e.message, updatedAt: now() });
        duePlatforms.length = 0; // nothing to publish this run; fall through to the summary
      }
    }

    await Promise.allSettled(duePlatforms.map(async (p) => {
      let job = post.platforms[p];
      const save = (patch) => ref.update({ ...dotted(p, patch), updatedAt: now() });
      if (job.state === 'processing' && !job.nextAttemptAt) {
        // The previous run died mid-flight (timeout, OOM). Count it, so a crash that repeats
        // cannot loop forever.
        const attempts = (job.attempts || 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          await save({ state: 'failed', attempts, error: 'publishing was interrupted repeatedly (timeout or crash)', nextAttemptAt: null });
          return;
        }
        job = { ...job, attempts };
        await save({ attempts });
      }
      await save({ state: 'processing', startedAt: now(), nextAttemptAt: null });
      try {
        const { accessToken, account } = await tokens.get(post.orgId, p);
        const r = await publishers[p]({ fetch, post, job, accessToken, account, open, save, sleep, now });
        await save({
          state: r.state || 'published', platformId: r.platformId, url: r.url || null, warning: r.warning || null,
          error: null, nextAttemptAt: null, publishedAt: now(),
        });
        log('publish:platform-done', { postId, platform: p, platformId: r.platformId });
      } catch (e) {
        if (e instanceof NotReadyYet) {
          const waits = (job.waits || 0) + 1;
          await save(waits >= MAX_WAITS
            ? { state: 'failed', waits, error: `${e.message} after ${MAX_WAITS} minutes`, nextAttemptAt: null }
            : { state: 'processing', waits, nextAttemptAt: now() + e.retryInMs });
          return;
        }
        const attempts = (job.attempts || 0) + 1;
        const retryable = e instanceof PlatformError ? e.retryable : true; // unknown bugs: retry, bounded
        const message = String(e?.message || e).slice(0, 500);
        log('publish:platform-error', { postId, platform: p, attempts, retryable, error: message });
        await save(retryable && attempts < MAX_ATTEMPTS
          ? { state: 'retrying', attempts, error: message, nextAttemptAt: now() + backoffMs(attempts) }
          : { state: 'failed', attempts, error: message, nextAttemptAt: null });
      }
    }));

    const fresh = (await ref.get()).data();
    const s = summarize(fresh.platforms);
    await ref.update({ ...s, lease: null, updatedAt: now(), purgeAfter: s.done ? now() + MEDIA_RETENTION_MS : null });
    return { claimed: true, ...s };
  } catch (e) {
    await ref.update({ lease: null }).catch(() => {});
    throw e;
  }
}
