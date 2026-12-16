/**
 * Social publishing service, per organisation. An org's CMS calls our API (with one of the org's
 * API keys) to publish one news item to the org's OWN X, Instagram and YouTube accounts.
 *
 *   publishApi          HTTP — /api/publish/**, /api/v1/**, /oauth/**, /publish-admin (Hosting rewrites)
 *   publishPostCreated  Firestore trigger — runs a new post at once
 *   publishWorker       every minute — scheduled (publish_at) posts, retries, Instagram processing
 *   publishMaintenance  daily — refresh Instagram's 60-day token (and keep X/Google alive), purge
 *                       copied media of finished posts after 7 days
 *
 * Not billed, not wallet-gated: this is a separate service line, not an org agent lane. Design and
 * API: docs/ETN_PUBLISH_API.md. Code: utils/publish/*. Orgs are bosun's organisations/{orgId}.
 */
import { onRequest } from 'firebase-functions/v2/https';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { PUBLISH_SECRETS, PLATFORMS } from '../utils/publish/config.js';
import { handle } from '../utils/publish/routes.js';
import { processPost, POSTS } from '../utils/publish/runner.js';
import { runnerDeps, makeTokens } from '../utils/publish/service.js';
import { TOKENS, needsMaintenanceRefresh } from '../utils/publish/tokens.js';

const REGION = 'asia-south1';

const log = (event, data) => console.log(JSON.stringify({ event, ...data }));

function bucket() {
  const name = process.env.PUBLISH_MEDIA_BUCKET
    || `${process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT}.firebasestorage.app`;
  return getStorage().bucket(name);
}

export const publishApi = onRequest(
  { region: REGION, cors: false, timeoutSeconds: 60, memory: '256MiB', secrets: PUBLISH_SECRETS },
  async (req, res) => {
    await handle(req, res, { db: getFirestore(), env: process.env, fetch: globalThis.fetch, now: Date.now, log });
  },
);

const RUN_OPTS = { region: REGION, timeoutSeconds: 540, memory: '2GiB', secrets: PUBLISH_SECRETS };

export const publishPostCreated = onDocumentCreated(
  { ...RUN_OPTS, document: `${POSTS}/{postId}`, retry: false },
  async (event) => {
    const deps = runnerDeps({ db: getFirestore(), bucket: bucket(), fetch: globalThis.fetch, env: process.env, log });
    const r = await processPost(event.params.postId, deps);
    log('publish:post-run', { postId: event.params.postId, trigger: 'created', ...r });
  },
);

export const publishWorker = onSchedule(
  { ...RUN_OPTS, schedule: 'every 1 minutes' },
  async () => {
    const db = getFirestore();
    const due = await db.collection(POSTS).where('nextRunAt', '<=', Date.now()).orderBy('nextRunAt').limit(10).get();
    if (due.empty) return;
    const deps = runnerDeps({ db, bucket: bucket(), fetch: globalThis.fetch, env: process.env, log });
    // Sequential: each post already fans out across its platforms, and a video upload is memory-
    // and bandwidth-heavy. Anything not reached this minute is picked up next minute.
    for (const d of due.docs) {
      try {
        const r = await processPost(d.id, deps);
        log('publish:post-run', { postId: d.id, trigger: 'worker', ...r });
      } catch (e) {
        log('publish:post-run-error', { postId: d.id, error: e?.message || String(e) });
      }
    }
  },
);

export const publishMaintenance = onSchedule(
  { region: REGION, schedule: '10 3 * * *', timeZone: 'Asia/Kolkata', timeoutSeconds: 300, secrets: PUBLISH_SECRETS },
  async () => {
    const db = getFirestore();
    const now = Date.now();
    const tokens = makeTokens({ db, fetch: globalThis.fetch, env: process.env, now: Date.now });
    const snap = await db.collection(TOKENS).get();
    for (const d of snap.docs) {
      const t = d.data();
      if (!PLATFORMS.includes(t.platform) || !needsMaintenanceRefresh(t, now)) continue;
      try {
        await tokens.refresh(t.orgId, t.platform, { force: true });
        log('publish:token-refreshed', { orgId: t.orgId, platform: t.platform });
      } catch (e) {
        log('publish:token-refresh-failed', { orgId: t.orgId, platform: t.platform, error: e?.message || String(e) });
      }
    }

    // Copied media is only needed until every platform has it. Keep a week for debugging.
    // (runner.js sets purgeAfter = done + 7 days; a purged post gets purgeAfter null.)
    const old = await db.collection(POSTS).where('purgeAfter', '<=', now).limit(200).get();
    for (const d of old.docs) {
      const p = d.data();
      await bucket().deleteFiles({ prefix: `publish-media/${p.orgId}/${d.id}/` }).catch((e) => log('publish:purge-failed', { postId: d.id, error: e?.message }));
      await d.ref.update({ purgeAfter: null, mediaPurgedAt: now });
    }
  },
);
