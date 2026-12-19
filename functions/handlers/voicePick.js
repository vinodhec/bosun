/**
 * PUBLIC guest voice-pick endpoint (no auth), reached by link token only — Hosting rewrites
 * /api/voice-pick/<token> here (firebase.json); the page itself is the SPA route /voices/:token
 * (src/pages/VoicePick.jsx), same origin, so no CORS. All logic is utils/studio/voicePick.js; the
 * operator side is adminVoicePickLink / adminVoicePickLinkRevoke (handlers/admin.js) and
 * scripts/voice-pick-link.mjs. See docs/CUSTOMER_STUDIO.md §11.
 */
import { onRequest } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { handleVoicePick } from '../utils/studio/voicePick.js';

const REGION = 'asia-south1';

export const voicePick = onRequest({ region: REGION, cors: false, timeoutSeconds: 30, memory: '256MiB', maxInstances: 5 }, (req, res) =>
  handleVoicePick({ db: getFirestore(), now: Date.now }, req, res));
