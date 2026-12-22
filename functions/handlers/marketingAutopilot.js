/**
 * Marketing autopilot — the scheduled wakes (IST 08:30, 13:00, 18:00 daily).
 *
 * Each wake runs utils/marketingRun.js#runForOrg for every org whose
 * `marketing.autopilot.mode` is 'dry' or 'live'. 'off' (the default, and any org without the
 * field) is never even read. One org's failure never stops the loop. The run itself claims its
 * slot in a transaction, so a redelivered trigger does nothing.
 *
 * Model cost is recorded (usage_meter_log + marketing_usage.includedPaise) and never debited: the
 * marketing fee is flat with AI usage included.
 */
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import { ANTHROPIC_API_KEY } from '../utils/secrets.js';
import { platformNumbers } from './marketingAgent.js';
import { runForOrg } from '../utils/marketingRun.js';

const REGION = 'asia-south1';

/** Run one slot for every org with the autopilot on. `deps` lets a test inject fakes. */
export async function runAutopilotSlot(db, slot, deps = {}) {
  const snap = await db.collection('organisations').where('marketing.autopilot.mode', 'in', ['dry', 'live']).get();
  const out = [];
  for (const orgDoc of snap.docs) {
    const orgId = orgDoc.id;
    try {
      let fetchNumbers = deps.fetchNumbers;
      if (!fetchNumbers) {
        const secretSnap = await db.collection('orgSecrets').doc(orgId).get();
        const secret = secretSnap.exists ? secretSnap.data()?.sourcing?.secret : null;
        const dataUrl = orgDoc.data().marketing?.dataUrl;
        fetchNumbers = dataUrl && secret ? platformNumbers({ orgId, dataUrl, secret }) : null;
      }
      const r = await runForOrg(db, orgId, { slot, deps: { ...deps, fetchNumbers } });
      console.log('marketingAutopilot:run', slot, JSON.stringify(r));
      out.push(r);
    } catch (e) {
      console.error('marketingAutopilot:org', slot, orgId, e?.message || e);
      out.push({ orgId, error: String(e?.message || e).slice(0, 200) });
    }
  }
  return out;
}

const scheduled = (slot, schedule) => onSchedule(
  { region: REGION, schedule, timeZone: 'Asia/Kolkata', timeoutSeconds: 540, memory: '512MiB', secrets: [ANTHROPIC_API_KEY] },
  async () => {
    await runAutopilotSlot(getFirestore(), slot);
  },
);

export const marketingAutopilotMorning = scheduled('0830', '30 8 * * *');
export const marketingAutopilotMidday = scheduled('1300', '0 13 * * *');
export const marketingAutopilotEvening = scheduled('1800', '0 18 * * *');
