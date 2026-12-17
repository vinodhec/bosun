/**
 * processShotJob — renders a news shot queued by POST /api/v1/shots (utils/studio/api.js), the same
 * Firestore-triggered pattern as processReelJob: claim, render, upload, bill once, record. All the
 * logic is in utils/studio/shots.js (processShot), tested with fakes; this file only binds the
 * platform (Firestore, Storage, Gemini/ElevenLabs, the picture model, the meter, the publishing pipeline).
 *
 * Secrets: ELEVENLABS_API_KEY (voices 2, 3, 6, 7) must exist before the first deploy:
 *   printf '%s' "$(cat ~/.config/elevenlabs_key)" | firebase functions:secrets:set ELEVENLABS_API_KEY --data-file=-
 */
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { settleMetered } from '../utils/meter.js';
import { synthesize } from '../utils/studio/tts.js';
import { renderShot, posterFrame } from '../utils/studio/shotRender.js';
import { processShot, SHOTS, WORKER } from '../utils/studio/shots.js';
import { generateShotImage } from '../utils/studio/shotImage.js';
import { bucketStorage, studioBucketName } from '../utils/studio/storage.js';
import { createPost } from '../utils/publish/service.js';
import { ELEVENLABS_API_KEY } from '../utils/secrets.js';

export const processShotJob = onDocumentCreated(
  {
    document: `${SHOTS}/{shotId}`, region: 'asia-south1', timeoutSeconds: 540,
    memory: `${WORKER.gib}GiB`, cpu: WORKER.vcpu, maxInstances: 5, retry: false, secrets: [ELEVENLABS_API_KEY],
  },
  async (event) => {
    if (!event.data) return;
    const db = getFirestore();
    const r = await processShot({
      db,
      storage: bucketStorage(getStorage().bucket(studioBucketName())),
      fetch: globalThis.fetch,
      synth: (o) => synthesize({ ...o, elevenKey: ELEVENLABS_API_KEY.value() }),
      generateImage: (o) => generateShotImage(o), // Nano Banana 3 on Vertex (runtime service account), when a shot has no picture
      render: renderShot,
      poster: posterFrame,
      settle: settleMetered,
      createPost,
      now: Date.now,
    }, event.data.id);
    if (r && r.ok === false) console.error('processShotJob failed', { shotId: event.data.id, error: r.error });
  },
);
