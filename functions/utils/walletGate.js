import { HttpsError } from 'firebase-functions/v2/https';
import { blocksNewWork } from './billing.js';

// The wallet gate on NEW agent work. An org in the red cannot START anything that spends COGS —
// chat & build, a fix, a feature plan or build step, a design, a comparison. See the rationale on
// `blocksNewWork` in shared/billing.js; the customer wording lives there too.
//
// The waiver is the operator's: an org with 'agent_work' in `billingPaused` is free by decision
// (testing / goodwill), so its balance can never be the reason to withhold the work.
export const AGENT_WORK_SERVICE = 'agent_work';

// Throw if this org can't start new work. Callers that already hold the org doc use this one.
export function assertCanStartWork(org) {
  if (!org) throw new HttpsError('failed-precondition', 'NO_ORG');
  if (blocksNewWork(org.balance)) throw new HttpsError('failed-precondition', 'LOW_BALANCE');
}

// Load the org and assert the same. Returns the org data so a caller can reuse it.
export async function assertOrgCanStartWork(db, orgId) {
  if (!orgId) throw new HttpsError('failed-precondition', 'NO_ORG');
  const snap = await db.collection('organisations').doc(orgId).get();
  if (!snap.exists) throw new HttpsError('failed-precondition', 'NO_ORG');
  const org = snap.data();
  assertCanStartWork(org);
  return org;
}

// ── The same gate for everything ELSE Bosun runs for an org (founder 2026-11-04: "nothing should be
// working if the balance is less than ₹0") ─────────────────────────────────────────────────────────
// Scheduled lanes (sourcing, buyer groups, project register, EOD summary, conversion popups, blog
// classify, weekly/monthly reports, SEO report, buyer-check batches) and the HMAC endpoints that START
// work (compose, on-demand sourcing, lead brief, …) skip an org whose wallet is below ₹0. Waived like
// the agent gate: 'agent_work' or the lane's own service in `billingPaused` keeps that lane running.
// NOT gated: settling usage already delivered (usageMeter, pollSessions finalise) — money we earned.
// 2026-11-28: no waivers any more (founder: "stop all the services … nothing works"). `services` is kept
// in the signature for the log/callers, but a billingPaused entry no longer keeps a lane running.
// eslint-disable-next-line no-unused-vars
export function walletHalts(org, ...services) {
  if (!org) return false;
  return blocksNewWork(org.balance);
}

/** Log line for a skipped org (one shape across every lane, so `walletGate:skip` greps them all). */
export function logWalletSkip(lane, orgId, org) {
  console.log('walletGate:skip', lane, orgId, JSON.stringify({ balance: org?.balance ?? null }));
}

/**
 * For the HMAC endpoints a customer platform calls to START work: answer 402 `LOW_BALANCE` (the same
 * body the assistant and reel endpoints already use) and return true when the org's wallet is below ₹0.
 * Call it AFTER the signature check, so an unauthenticated caller learns nothing about the balance.
 */
export async function refuseIfWalletHalted(db, orgId, res, lane, ...services) {
  const snap = await db.collection('organisations').doc(orgId).get();
  const org = snap.exists ? snap.data() : null;
  if (!walletHalts(org, ...services)) return false;
  logWalletSkip(lane, orgId, org);
  res.status(402).json({ error: 'LOW_BALANCE' });
  return true;
}
