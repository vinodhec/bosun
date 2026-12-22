/**
 * Marketing guards: the join between the connections (marketingOps / marketingAds / marketingPosts /
 * marketingWhatsapp) and the autopilot's money and words (marketingLedger, marketingRun#checkClaims).
 *
 * The connections take their checks as injected functions, so they never import the ledger. This
 * file is the one place that builds the real ones from a `db`:
 *
 *   makeMarketingGuards(db, { now }) -> { budgetGuard, contentGuard, recordActual, dailyAllowance }
 *   guardedHands(db, { fetch, getToken, now, log }) -> { ads, createPost, sendWhatsapp }
 *
 * Tests can still pass fakes straight to the connections; nothing here is a global.
 *
 * ── Today's ad allowance ──────────────────────────────────────────────────────────────────────
 * The ledger's `adsLeftTodayPaise` is what is left for ads today AFTER everything counted today,
 * including the ad spend this watch has already written. The watch compares today's TOTAL ad spend
 * with the allowance, so using that figure would take today's ad spend off twice. Here the
 * allowance is the day's gross figure: the ledger's own formula run as if today's recorded ad spend
 * (our one `actual` entry for the day) were not there yet. Other money counted today (tickets,
 * offline, any other ads entry) still comes off. So:
 *
 *   allowancePaise = adsLeftTodayPaise(cap, counted - adsToday, today - adsToday, day, daysInMonth)
 *
 * and "spend so far today <= allowancePaise" means today's ads stay inside today's share.
 *
 * ── Budget rule (budgetGuard) ─────────────────────────────────────────────────────────────────
 * The planned daily ad spend is the sum of the daily budgets of the org's active ad sets (as the
 * ads module records them, readActiveBudgets). For turning an ad on, or raising a daily budget,
 * take that sum after the change. Allow only when both hold:
 *   1. month: sum x days left in the IST month (today included) <= cap - (counted - adsToday);
 *      that is, running at that rate until month end fits in what the month still has;
 *   2. day:   sum <= today's ad allowance (above).
 * With the ledger's even spread, rule 2 already implies rule 1. Rule 1 is kept as its own line so a
 * change to the spread can never let the month through, and so the refusal names the month.
 * A lowered budget, a pause, a raise on a paused ad set (checked again when it is turned on) and a
 * change that does not raise the planned sum are always allowed. Anything else unknown is refused.
 * `resume` (the watch turning several paused ad sets back on the next IST day) is checked like
 * `activate`, with the sum of their budgets: so a day's overspend, which the ledger has counted by
 * then, shrinks the new day's allowance and can keep the ads off.
 * All amounts are integer paise.
 *
 * ── Actual spend (recordActual) ───────────────────────────────────────────────────────────────
 * Each 2-hourly reading writes marketing_ads_spend (storeSpend, as before) and then the ledger:
 * kind `ads`, state `actual`, opId `ads-actual:{YYYY-MM-DD}` (IST day; the ledger keys entries by
 * org). A later reading with a new figure replaces the day's amount; the same figure is a no-op.
 * The opId the watch passes (one per 2-hour slot) is NOT used, since that would add each reading.
 */
import {
  LEDGER_COL, adsLeftTodayPaise, commit, countedPaise, entryDocId, isPaise, istParts, ledgerPosition,
} from './marketingLedger.js';
import { autopilotConfig, checkClaims } from './marketingRun.js';
import { loadOrg } from './marketingOps.js';
import { makeAdsClient, readActiveBudgets, storeSpend } from './marketingAds.js';
import { createMarketingPost } from './marketingPosts.js';
import { sendWhatsappTemplate } from './marketingWhatsapp.js';

/** One ledger opId per org per IST day for the day's real ad spend. */
export const adsActualOpId = (date) => `ads-actual:${date}`;

const yes = (reason = '') => ({ ok: true, reason });
const no = (reason) => ({ ok: false, reason });

/**
 * Today's gross ad allowance and the month room, from the ledger (read only).
 * @returns {Promise<{ allowancePaise, monthRoomPaise, adsTodayPaise, daysLeft, date, position }>}
 */
export async function adsAllowance(db, { org, orgId, nowMs = Date.now() }) {
  const position = await ledgerPosition(db, { org, orgId, nowMs });
  const p = istParts(nowMs);
  const snap = await db.collection(LEDGER_COL).doc(entryDocId(orgId, adsActualOpId(p.date))).get();
  const e = snap.exists ? snap.data() : null;
  const adsTodayPaise = e && e.kind === 'ads' && e.date === p.date ? countedPaise(e) : 0;
  const countedBefore = Math.max(0, position.countedPaise - adsTodayPaise);
  const otherToday = Math.max(0, position.todayPaise - adsTodayPaise);
  const allowancePaise = adsLeftTodayPaise({
    monthCapPaise: position.monthCapPaise, countedPaise: countedBefore, todayPaise: otherToday, day: p.day, daysInMonth: p.daysInMonth,
  });
  return {
    allowancePaise,
    monthRoomPaise: Math.max(0, position.monthCapPaise - countedBefore),
    adsTodayPaise,
    daysLeft: Math.max(1, p.daysInMonth - p.day + 1),
    date: p.date,
    position,
  };
}

/** contentGuard: every text through checkClaims with the org's allow-list. */
export function makeContentGuard(db) {
  return async function contentGuard({ orgId, kind, texts } = {}) {
    if (!Array.isArray(texts)) return no('texts must be a list');
    const org = await loadOrg(db, orgId);
    if (!org) return no('organisation not found');
    const allowed = autopilotConfig(org).allowedClaims;
    const hits = [];
    texts.forEach((t, i) => {
      for (const h of checkClaims(String(t ?? ''), allowed).hits) hits.push(`${h.kind} "${h.text}" (text ${i + 1})`);
    });
    if (!hits.length) return yes();
    return no(`${kind || 'text'} has a new claim, price or offer: ${hits.join(', ')}. If it is true, add the phrase to marketing.autopilot.allowedClaims.`);
  };
}

/** budgetGuard: the rule in the file header. */
export function makeBudgetGuard(db, { now = Date.now } = {}) {
  return async function budgetGuard({ orgId, kind, amountPaise, previousPaise, detail } = {}) {
    if (kind === 'pause' || kind === 'budget_lower') return yes('lowering is always allowed');
    if (!isPaise(amountPaise)) return no('amountPaise must be a whole number of paise');
    if (kind === 'budget_raise' && isPaise(previousPaise) && amountPaise <= previousPaise) return yes('not a raise');
    if (kind !== 'activate' && kind !== 'budget_raise' && kind !== 'resume') return no(`unknown budget change "${kind}"`);
    // `resume` turns several ad sets back on at once (the watch's next-day resume): amountPaise is
    // the sum of their daily budgets, detail.adSetIds the ad sets.
    const ids = kind === 'resume'
      ? (Array.isArray(detail?.adSetIds) ? [...new Set(detail.adSetIds.map(String).filter(Boolean))] : [])
      : (detail?.adSetId ? [String(detail.adSetId)] : []);
    if (!ids.length) return no(`${kind === 'resume' ? 'adSetIds are' : 'adSetId is'} missing, so the planned total cannot be worked out`);
    const org = await loadOrg(db, orgId);
    if (!org) return no('organisation not found');

    const active = await readActiveBudgets(db, orgId);
    const mine = active.adsets[ids[0]];
    if (kind === 'budget_raise' && !mine?.active) return yes('ad set is paused; checked again when it is turned on');
    const alreadyOn = ids.reduce((s, id) => s + (active.adsets[id]?.active ? active.adsets[id].dailyBudgetPaise : 0), 0);
    const newTotal = active.totalPaise - alreadyOn + amountPaise;
    if (newTotal <= active.totalPaise) return yes('planned daily total does not go up');

    const a = await adsAllowance(db, { org, orgId, nowMs: now() });
    if (newTotal * a.daysLeft > a.monthRoomPaise) {
      return no(`month cap: ${newTotal} paise a day for ${a.daysLeft} days is ${newTotal * a.daysLeft} paise; the month has ${a.monthRoomPaise} paise left`);
    }
    if (newTotal > a.allowancePaise) {
      return no(`today's ad allowance is ${a.allowancePaise} paise; the planned daily total would be ${newTotal} paise`);
    }
    return yes(`planned daily total ${newTotal} of ${a.allowancePaise} paise allowed today`);
  };
}

/** recordActual: marketing_ads_spend as before, then one ledger `actual` per org per IST day. */
export function makeRecordActual(db, { now = Date.now } = {}) {
  const store = storeSpend(db);
  return async function recordActual(args = {}) {
    const { orgId, spendPaise, byCampaign } = args;
    const atMs = Number.isFinite(args.atMs) ? args.atMs : now();
    const p = istParts(atMs);
    if (args.date && args.date !== p.date) throw new Error(`date ${args.date} is not the IST day of atMs (${p.date})`);
    if (!isPaise(spendPaise)) throw new Error('spendPaise must be a whole number of paise');
    await store({ orgId, date: p.date, spendPaise, byCampaign, atMs });
    const org = await loadOrg(db, orgId);
    if (!org) throw new Error('organisation not found');
    const r = await commit(db, {
      org, orgId, opId: adsActualOpId(p.date), kind: 'ads', amountPaise: spendPaise, state: 'actual', atMs,
      note: `Meta ads spend for ${p.date} (${args.source || 'meta_insights'})`, by: 'ads-watch',
    });
    if (!r.ok) throw new Error(`ledger refused: ${r.refused || ''} ${r.reason || ''}`.trim());
    return r;
  };
}

/** dailyAllowance: today's gross ad allowance in paise, or null (the watch then fails closed). */
export function makeDailyAllowance(db, { now = Date.now } = {}) {
  return async function dailyAllowance({ orgId, atMs } = {}) {
    const org = await loadOrg(db, orgId);
    if (!org) return null;
    return (await adsAllowance(db, { org, orgId, nowMs: Number.isFinite(atMs) ? atMs : now() })).allowancePaise;
  };
}

/** All four, for setAdsWatchHooks and the clients. */
export function makeMarketingGuards(db, deps = {}) {
  return {
    budgetGuard: makeBudgetGuard(db, deps),
    contentGuard: makeContentGuard(db, deps),
    recordActual: makeRecordActual(db, deps),
    dailyAllowance: makeDailyAllowance(db, deps),
  };
}

/**
 * The three hands with the real guards in. Use this wherever ads, posts or WhatsApp are driven for
 * real. `guards` can be passed to swap in fakes.
 */
export function guardedHands(db, { fetch, getToken, now = Date.now, log, guards } = {}) {
  const g = guards || makeMarketingGuards(db, { now });
  return {
    guards: g,
    ads: makeAdsClient({ db, fetch, getToken, budgetGuard: g.budgetGuard, contentGuard: g.contentGuard, now, log }),
    createPost: (orgId, input) => createMarketingPost(db, orgId, input, { contentGuard: g.contentGuard, now, log }),
    sendWhatsapp: (orgId, input) => sendWhatsappTemplate(db, orgId, input, { fetch, contentGuard: g.contentGuard, now, log }),
  };
}
