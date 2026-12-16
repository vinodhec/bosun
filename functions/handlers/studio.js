/**
 * The Studio page (src/pages/Studio.jsx): one callable, `studio`, with an `action`. All logic and
 * every check (membership, feature switches, owner/admin-only actions, billing visibility) is in
 * utils/studio/actions.js; this file only binds Firebase. See docs/CUSTOMER_STUDIO.md.
 */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { runStudioAction } from '../utils/studio/actions.js';
import { bucketStorage, studioBucketName } from '../utils/studio/storage.js';
import { PUBLISH_TOKEN_KEY } from '../utils/publish/config.js';
import { loadKey } from '../utils/publish/crypto.js';

const REGION = 'asia-south1';
const CODES = new Set(['invalid-argument', 'failed-precondition', 'permission-denied', 'not-found', 'unauthenticated', 'resource-exhausted', 'already-exists']);

export const studio = onCall({ region: REGION, timeoutSeconds: 60, memory: '512MiB', secrets: [PUBLISH_TOKEN_KEY] }, async (request) => {
  let cachedKey = null;
  const deps = {
    db: getFirestore(),
    storage: bucketStorage(getStorage().bucket(studioBucketName())),
    key: () => cachedKey || (cachedKey = loadKey(process.env.PUBLISH_TOKEN_KEY)),
    env: process.env,
    now: Date.now,
  };
  try {
    return await runStudioAction(deps, request.auth, request.data || {});
  } catch (e) {
    if (CODES.has(e?.code)) throw new HttpsError(e.code, e.message, e.details ?? (e.field ? { field: e.field } : undefined));
    console.error('studio:error', request.data?.action, e?.stack || e);
    throw new HttpsError('internal', 'Something went wrong. Please try again.');
  }
});
