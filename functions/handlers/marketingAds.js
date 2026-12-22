/**
 * marketingAdsWatch: every 2 hours, for each org whose Meta ads mode is `dry` or `live`, read
 * today's actual spend, hand it to recordActual, and pause all ads when the kill switch is on, the
 * day's allowance is passed or unknown, or the ad account's spending limit is reached.
 * The rules live in utils/marketingAds.js (watchOrg).
 *
 * recordActual, dailyAllowance and the two guards are hooks (setAdsWatchHooks). The scheduled
 * function below sets the real ones from utils/marketingGuards.js: actual spend goes to
 * marketing_ads_spend and to the ledger, and the allowance is the ledger's. runAdsWatch itself
 * keeps using whatever hooks are set, so tests can pass fakes; with no hooks set, actual spend is
 * only stored in marketing_ads_spend and the allowance comes from
 * organisations/{id}.marketingConnections.ads.dailyAllowancePaise.
 */
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore } from 'firebase-admin/firestore';
import { PUBLISH_TOKEN_KEY } from '../utils/publish/config.js';
import { loadKey } from '../utils/publish/crypto.js';
import { makeAdsClient, readMetaAdsToken, storeSpend, watchOrg } from '../utils/marketingAds.js';
import { makeMarketingGuards } from '../utils/marketingGuards.js';

const REGION = 'asia-south1';
const log = (event, data) => console.log(JSON.stringify({ event, ...data }));

const hooks = { recordActual: null, dailyAllowance: null, budgetGuard: null, contentGuard: null };
export function setAdsWatchHooks(h = {}) { Object.assign(hooks, h); }

/** One full pass over every org with ads on. Exported for tests. */
export async function runAdsWatch({ db, fetch, key, now = Date.now }) {
  const snap = await db.collection('organisations').where('marketingConnections.ads.mode', 'in', ['dry', 'live']).get();
  const client = makeAdsClient({
    db, fetch, now, log,
    getToken: (orgId) => readMetaAdsToken(db, key, orgId),
    budgetGuard: hooks.budgetGuard, contentGuard: hooks.contentGuard,
  });
  const results = [];
  for (const d of snap.docs) {
    try {
      const r = await watchOrg(d.id, { db, client, recordActual: hooks.recordActual || storeSpend(db), dailyAllowance: hooks.dailyAllowance, now, log });
      log('marketing:ads-watch', r);
      results.push(r);
    } catch (e) {
      const r = { orgId: d.id, error: String(e?.message || e).slice(0, 300) };
      log('marketing:ads-watch-error', r);
      results.push(r);
    }
  }
  return results;
}

export const marketingAdsWatch = onSchedule(
  { region: REGION, schedule: 'every 2 hours', timeZone: 'Asia/Kolkata', timeoutSeconds: 300, secrets: [PUBLISH_TOKEN_KEY] },
  async () => {
    const db = getFirestore();
    setAdsWatchHooks(makeMarketingGuards(db));
    await runAdsWatch({ db, fetch: globalThis.fetch, key: loadKey(process.env.PUBLISH_TOKEN_KEY) });
  },
);
