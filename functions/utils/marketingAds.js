/**
 * The marketing agent's Meta ads hand: a small Marketing API client with the safety rules in code.
 *
 * Graph / Marketing API v27.0 (current since 4 Nov 2026; developers.facebook.com/docs/marketing-api/
 * marketing-api-changelog). Objects: campaign (act_{id}/campaigns), ad set (act_{id}/adsets),
 * creative (act_{id}/adcreatives), ad (act_{id}/ads); insights (act_{id}/insights).
 *
 * Rules (each has a test in test/marketing/ads.test.mjs):
 *   1. Mode per org, organisations/{id}.marketingConnections.ads.mode: `off` (default) refuses every
 *      call; `dry` logs the would-be write and sends nothing (reads still run: they change nothing);
 *      `live` sends.
 *   2. Kill switch (marketingConnections.killSwitch): every write refuses; pauseOne / pauseAll still
 *      run. engageKillSwitch() sets it and pauses everything in one go.
 *   3. Everything is created PAUSED. Only activate() turns delivery on, and it asks budgetGuard first.
 *   4. Any budget raise asks budgetGuard first. Lowering a budget never needs the guard.
 *   5. Hard ceiling on any ad set's daily budget: marketingConnections.ads.maxDailyBudgetPaise. With no
 *      ceiling set, live budget writes refuse.
 *   6. A budget may rise at most 30% in any 7 days, per ad set and for the org's total active budget:
 *      the new value may not exceed 1.3 x the lowest non-zero value in the last 7 days.
 *   7. Ad text (primary text, headline, description) goes through contentGuard.
 *   8. Every write carries an opId and is logged in marketing_ops; a repeat returns the first result.
 *
 * Money: the ad account is expected to be in INR. The Marketing API takes budgets in the currency's
 * minor unit (paise for INR), so a paise value is sent as is. Insights `spend` comes back in rupees
 * as a decimal string. Account spend_cap and amount_spent are read as minor units: Meta's reference
 * contradicts itself on spend_cap, so this is UNCONFIRMED until a live read is checked.
 *
 * State the rules need (server only): marketing_ads_state/{orgId}
 *   { adsets: { [id]: { campaignId, dailyBudgetPaise, active, history: [{ at, paise }] } },
 *     totalHistory: [{ at, paise }],
 *     account: { timezone, currency, status, checkedAt },      written by every readAccount
 *     watchPause: { reason, date, atMs, adSetIds, budgetsPaise, resumable, lastTryDate,
 *                   resumedDate, statusCode, statusText },     written by the watch (see watchOrg)
 *     updatedAt }
 *
 * Time zone: Meta reports insights in the ad account's time zone ("We report ad insights data in
 * the ad account's timezone", developers.facebook.com/documentation/ads-commerce/marketing-api/
 * insights/best-practices). The ledger and the budget rules use the IST day, so `today` from Meta
 * only matches when the account is set to Asia/Kolkata. Every live write except a pause refuses
 * with WRONG_TIMEZONE when the account's timezone_name is anything else (or unknown). The time
 * zone is read at most once a day per org (cached in `account`); the watch and the connection
 * check read it fresh. Dry mode does not check it.
 *
 * The token: a system-user token (customer's business portfolio, or Bosun's with partner access),
 * stored encrypted at orgSecrets/{orgId}.marketingConnections.metaAds with PUBLISH_TOKEN_KEY.
 */
import { call, PlatformError } from './publish/http.js';
import { encryptJson, decryptJson } from './publish/crypto.js';
import { ORG_SECRETS } from './publish/orgs.js';
import {
  MarketingRefusal, checkGuard, connectionsConfig, istDateKey, killSwitchOn, loadOrg, modeOf, refuse, runOp,
} from './marketingOps.js';
import { ensureTagged, orgSiteUrl } from './marketingLinks.js';

export const ADS_VERSION = 'v27.0';
export const GRAPH = 'https://graph.facebook.com';
export const ADS_STATE = 'marketing_ads_state';
export const ADS_SPEND = 'marketing_ads_spend';
export const WEEKLY_RISE = 0.3;
export const WEEK_MS = 7 * 24 * 3600 * 1000;
const HISTORY_KEEP_MS = 10 * 24 * 3600 * 1000;
/** The only ad account time zone the live rules accept (the IST day is the ledger's day). */
export const ADS_TIMEZONE = 'Asia/Kolkata';
const TZ_FRESH_MS = 24 * 3600 * 1000;
/** Watch pause reasons. Only OVER_ALLOWANCE is ever turned back on by the watch. */
export const PAUSE_OVER_ALLOWANCE = 'over_daily_allowance';
/** Action types counted as a lead in insights. UNCONFIRMED names: check against a live response. */
export const LEAD_ACTIONS = ['lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped'];
/** account_status values (Ad Account reference). */
export const ACCOUNT_STATUS = { 1: 'active', 2: 'disabled', 3: 'unsettled', 7: 'pending_risk_review', 8: 'pending_settlement', 9: 'in_grace_period', 100: 'pending_closure', 101: 'closed' };

const url = (path, params) => `${GRAPH}/${ADS_VERSION}/${path}${params ? `?${new URLSearchParams(params)}` : ''}`;
const tokenAad = (orgId) => `${orgId}/meta_ads/token`;

// ── token store ───────────────────────────────────────────────────────────────────────────────

/** Operator only (a script or the admin API, never a browser). */
export async function saveMetaAdsToken(db, key, orgId, token, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length < 20) throw new MarketingRefusal('BAD_TOKEN', 'token looks wrong');
  await db.collection(ORG_SECRETS).doc(orgId).set({ marketingConnections: { metaAds: { box: encryptJson({ token }, key, tokenAad(orgId)), updatedAt: nowMs } } }, { merge: true });
}

export async function readMetaAdsToken(db, key, orgId) {
  const s = await db.collection(ORG_SECRETS).doc(orgId).get();
  const box = s.exists ? s.data()?.marketingConnections?.metaAds?.box : null;
  if (!box) return null;
  return decryptJson(box, key, tokenAad(orgId))?.token || null;
}

// ── pure rules ────────────────────────────────────────────────────────────────────────────────

export function adsConfig(org) {
  const a = connectionsConfig(org).ads;
  return a && typeof a === 'object' ? a : {};
}

export const actId = (id) => {
  const s = String(id || '').trim();
  if (!/^(act_)?\d{3,30}$/.test(s)) return null;
  return s.startsWith('act_') ? s : `act_${s}`;
};

/**
 * The most a budget may be now under the 30%-in-7-days rule, or null when there is no history
 * (a first budget, bounded only by the ceiling and budgetGuard).
 * history: [{ at, paise }] in time order. The value in effect when the window opened counts too.
 */
export function maxAllowedByWeeklyRise(history, nowMs, rise = WEEKLY_RISE) {
  const start = nowMs - WEEK_MS;
  const h = (history || []).filter((e) => Number.isFinite(e?.paise));
  const inWindow = h.filter((e) => e.at >= start).map((e) => e.paise);
  const before = h.filter((e) => e.at < start).pop();
  const values = [...inWindow, ...(before ? [before.paise] : [])].filter((p) => p > 0);
  if (!values.length) return null;
  return Math.floor(Math.min(...values) * (1 + rise));
}

const pushHistory = (h, at, paise) => [...(h || []).filter((e) => e.at >= at - HISTORY_KEEP_MS), { at, paise }];

/** Sum of insights rows to { spendPaise, impressions, clicks, leads, byCampaign }. */
export function summariseInsights(rows) {
  const out = { spendPaise: 0, impressions: 0, clicks: 0, leads: 0, byCampaign: [] };
  for (const r of rows || []) {
    const actions = Object.fromEntries((r.actions || []).map((a) => [a.action_type, Number(a.value) || 0]));
    const leadKey = LEAD_ACTIONS.find((k) => k in actions);
    const row = {
      campaignId: r.campaign_id || null, campaignName: r.campaign_name || null, date: r.date_start || null,
      spendPaise: Math.round((Number(r.spend) || 0) * 100),
      impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0, leads: leadKey ? actions[leadKey] : 0,
    };
    out.byCampaign.push(row);
    out.spendPaise += row.spendPaise; out.impressions += row.impressions; out.clicks += row.clicks; out.leads += row.leads;
  }
  return out;
}

/** Sum of the daily budgets of the ad sets marked active in an ads state doc, in paise. */
export const activeBudgetTotal = (state) => Object.values(state?.adsets || {}).filter((a) => a?.active).reduce((s, a) => s + (Number(a.dailyBudgetPaise) || 0), 0);

/**
 * The org's planned daily ad spend, read from marketing_ads_state (read only). This is what the
 * client itself counts as "active": the ad sets it turned on and has not paused since.
 * @returns {Promise<{ totalPaise: number, adsets: { [id]: { dailyBudgetPaise: number, active: boolean } } }>}
 */
export async function readActiveBudgets(db, orgId) {
  const s = await db.collection(ADS_STATE).doc(orgId).get();
  const state = s.exists ? s.data() : { adsets: {} };
  const adsets = {};
  for (const [id, a] of Object.entries(state.adsets || {})) adsets[id] = { dailyBudgetPaise: Number(a?.dailyBudgetPaise) || 0, active: !!a?.active };
  return { totalPaise: activeBudgetTotal(state), adsets };
}

/** Paise as plain rupees for status text: 150000 -> "1500", 150050 -> "1500.50". */
export const rupees = (p) => { const n = Number(p) || 0; return n % 100 ? (n / 100).toFixed(2) : String(n / 100); };

/** Why an account time zone blocks live ads, or null when it is fine. */
export function timezoneProblem(tz) {
  if (tz === ADS_TIMEZONE) return null;
  return `the ad account's time zone is ${tz || 'unknown'}; live ads need ${ADS_TIMEZONE}, so that Meta's "today" is the IST day the budget rules use`;
}

/**
 * The watch's pause record and status line, for the autopilot and the connection status (read only).
 * @returns {Promise<null | { paused, reason, date, resumable, statusCode, statusText }>}
 */
export async function readAdsPauseStatus(db, orgId) {
  const s = await db.collection(ADS_STATE).doc(orgId).get();
  const doc = s.exists ? s.data() : {};
  const w = doc.watchPause;
  if (!w || !w.reason) return null;
  // Still paused while not resumed and nothing has been turned on since (by a person or the autopilot).
  return {
    paused: !w.resumedDate && activeBudgetTotal(doc) === 0, reason: w.reason, date: w.date || null, resumable: !!w.resumable,
    statusCode: w.statusCode || null, statusText: w.statusText || null,
  };
}

// ── client ────────────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} deps
 *   db, fetch, now, log
 *   getToken(orgId) -> token | null       (default: none; the handler passes readMetaAdsToken)
 *   budgetGuard, contentGuard               injected (see marketingOps.js for the interface)
 */
export function makeAdsClient({ db, fetch, getToken = async () => null, budgetGuard, contentGuard, now = Date.now, log = () => {} }) {
  async function ctx(orgId) {
    const org = await loadOrg(db, orgId);
    const cfg = adsConfig(org);
    return { org, cfg, mode: modeOf(org, 'ads'), account: actId(cfg.adAccountId) };
  }

  async function tokenFor(orgId) {
    const t = await getToken(orgId);
    if (!t) throw new MarketingRefusal('NO_TOKEN', 'no Meta ads token is stored for this organisation');
    return t;
  }

  const get = async (orgId, path, params, label) => (await call(fetch, url(path, { ...params, access_token: await tokenFor(orgId) }), { label })).data;
  const post = async (orgId, path, form, label) => (await call(fetch, url(path), { method: 'POST', form: { ...form, access_token: await tokenFor(orgId) }, label })).data;

  /** Common gate for writes. Returns a refusal outcome or null. */
  function gate(c, { pause = false } = {}) {
    if (!c.org) return refuse('NO_ORG', 'organisation not found');
    if (c.mode === 'off') return refuse('MODE_OFF', 'Meta ads are off for this organisation (marketingConnections.ads.mode)');
    if (!pause && killSwitchOn(c.org)) return refuse('KILL_SWITCH', 'the marketing kill switch is on for this organisation');
    if (!c.account) return refuse('NO_AD_ACCOUNT', 'marketingConnections.ads.adAccountId is not set');
    return null;
  }

  const dry = (call) => ({ status: 'dry', result: { wouldCall: call } });

  async function readState(orgId) {
    const s = await db.collection(ADS_STATE).doc(orgId).get();
    return s.exists ? s.data() : { adsets: {}, totalHistory: [] };
  }
  async function writeState(orgId, state) {
    // readAccount may have stored a newer time zone reading since `state` was read: keep the newer one.
    const cur = (await db.collection(ADS_STATE).doc(orgId).get()).data();
    const account = Number(cur?.account?.checkedAt) > Number(state.account?.checkedAt || 0) ? cur.account : state.account;
    await db.collection(ADS_STATE).doc(orgId).set({ ...state, ...(account ? { account } : {}), updatedAt: now() });
  }
  const activeTotal = activeBudgetTotal;

  /** Ceiling check: null when fine, else a refusal. */
  function overCeiling(c, paise) {
    const ceiling = Number(c.cfg.maxDailyBudgetPaise);
    if (!Number.isInteger(paise) || paise <= 0) return refuse('BAD_BUDGET', 'daily budget must be a whole number of paise above 0');
    if (!Number.isFinite(ceiling) || ceiling <= 0) {
      return c.mode === 'live' ? refuse('NO_CEILING', 'marketingConnections.ads.maxDailyBudgetPaise is not set, so live budgets are refused') : null;
    }
    if (paise > ceiling) return refuse('OVER_CEILING', `daily budget ${paise} paise is above this organisation's ceiling of ${ceiling} paise`);
    return null;
  }

  /** Live only: refuses unless the ad account is on Asia/Kolkata. Reads the account at most once a day. */
  async function timezoneBlock(orgId) {
    const state = await readState(orgId);
    const a = state.account;
    let tz = a && Number(a.checkedAt) > now() - TZ_FRESH_MS ? a.timezone : undefined;
    if (tz === undefined) tz = (await readAccount(orgId)).timezone;
    const p = timezoneProblem(tz);
    return p ? refuse('WRONG_TIMEZONE', p) : null;
  }

  // ── writes ──

  async function createCampaign(orgId, { opId, name, objective = 'OUTCOME_LEADS', specialAdCategories } = {}) {
    const c = await ctx(orgId);
    // India-only targeting does not need a declared special ad category (special-ad-category page:
    // mandatory for US, Canada and Europe). An org can still opt in through config.
    const cats = Array.isArray(specialAdCategories) ? specialAdCategories : Array.isArray(c.cfg.specialAdCategories) ? c.cfg.specialAdCategories : [];
    const form = {
      name: String(name || '').slice(0, 200), objective, status: 'PAUSED',
      special_ad_categories: JSON.stringify(cats),
      ...(cats.length && c.cfg.specialAdCategoryCountry ? { special_ad_category_country: JSON.stringify([c.cfg.specialAdCategoryCountry]) } : {}),
      // Required from v24.0 when budgets are on ad sets: share nothing between ad sets.
      is_adset_budget_sharing_enabled: 'false',
    };
    return runOp(db, { orgId, opId, kind: 'ads.campaign.create', mode: c.mode, request: form, now, log }, async () => {
      const g = gate(c); if (g) return g;
      if (!form.name) return refuse('BAD_INPUT', 'name is required');
      if (c.mode === 'dry') return dry({ path: `${c.account}/campaigns`, form });
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      const d = await post(orgId, `${c.account}/campaigns`, form, 'Meta campaign');
      if (!d?.id) throw new PlatformError('Meta campaign: no id returned');
      return { status: 'done', result: { campaignId: String(d.id), status: 'PAUSED' } };
    });
  }

  async function createAdSet(orgId, input = {}) {
    const { opId, campaignId, name, dailyBudgetPaise, optimizationGoal = 'LEAD_GENERATION', billingEvent = 'IMPRESSIONS', bidStrategy = 'LOWEST_COST_WITHOUT_CAP', targeting, startTime, endTime, promotedObject, destinationType } = input;
    const c = await ctx(orgId);
    const form = {
      name: String(name || '').slice(0, 200), campaign_id: campaignId, daily_budget: dailyBudgetPaise, status: 'PAUSED',
      optimization_goal: optimizationGoal, billing_event: billingEvent, bid_strategy: bidStrategy,
      targeting: JSON.stringify(targeting || {}),
      ...(startTime ? { start_time: startTime } : {}), ...(endTime ? { end_time: endTime } : {}),
      ...(promotedObject || c.cfg.pageId ? { promoted_object: JSON.stringify(promotedObject || { page_id: c.cfg.pageId }) } : {}),
      ...(destinationType ? { destination_type: destinationType } : {}),
    };
    return runOp(db, { orgId, opId, kind: 'ads.adset.create', mode: c.mode, request: form, now, log }, async () => {
      const g = gate(c) || overCeiling(c, dailyBudgetPaise); if (g) return g;
      if (!campaignId || !form.name || !targeting) return refuse('BAD_INPUT', 'campaignId, name and targeting are required');
      if (c.mode === 'dry') return dry({ path: `${c.account}/adsets`, form });
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      const d = await post(orgId, `${c.account}/adsets`, form, 'Meta ad set');
      if (!d?.id) throw new PlatformError('Meta ad set: no id returned');
      const id = String(d.id);
      const state = await readState(orgId);
      state.adsets = { ...(state.adsets || {}), [id]: { campaignId, dailyBudgetPaise, active: false, history: pushHistory([], now(), dailyBudgetPaise) } };
      await writeState(orgId, state);
      return { status: 'done', result: { adSetId: id, status: 'PAUSED', dailyBudgetPaise } };
    });
  }

  async function createCreative(orgId, { opId, goalId = '', name, message, headline = '', description = '', link: rawLink, imageUrl, imageHash, callToAction = 'LEARN_MORE' } = {}) {
    const c = await ctx(orgId);
    const link = ensureTagged(rawLink, { siteUrl: orgSiteUrl(c.org), channel: 'meta_ad', goalId, campaign: name || 'ad', content: opId });
    const linkData = {
      link, message: String(message || ''), ...(headline ? { name: headline } : {}), ...(description ? { description } : {}),
      ...(imageHash ? { image_hash: imageHash } : imageUrl ? { picture: imageUrl } : {}),
      call_to_action: { type: callToAction, value: { link } },
    };
    const spec = { page_id: c.cfg.pageId, ...(c.cfg.instagramUserId ? { instagram_user_id: c.cfg.instagramUserId } : {}), link_data: linkData };
    const form = { name: String(name || '').slice(0, 200), object_story_spec: JSON.stringify(spec) };
    return runOp(db, { orgId, opId, kind: 'ads.creative.create', mode: c.mode, request: { name: form.name, spec }, now, log }, async () => {
      const g = gate(c); if (g) return g;
      if (!c.cfg.pageId) return refuse('NO_PAGE', 'marketingConnections.ads.pageId is not set');
      if (!link || !linkData.message) return refuse('BAD_INPUT', 'link and message are required');
      const cg = await checkGuard(contentGuard, 'contentGuard', c.mode, { orgId, opId, kind: 'ad', texts: [linkData.message, headline, description].filter(Boolean), detail: { link } });
      if (!cg.ok) return refuse('CONTENT_REFUSED', cg.reason);
      if (c.mode === 'dry') return { ...dry({ path: `${c.account}/adcreatives`, form }), reason: cg.guarded ? null : cg.reason };
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      const d = await post(orgId, `${c.account}/adcreatives`, form, 'Meta creative');
      if (!d?.id) throw new PlatformError('Meta creative: no id returned');
      return { status: 'done', result: { creativeId: String(d.id) } };
    });
  }

  async function createAd(orgId, { opId, adSetId, creativeId, name } = {}) {
    const c = await ctx(orgId);
    const form = { name: String(name || '').slice(0, 200), adset_id: adSetId, creative: JSON.stringify({ creative_id: creativeId }), status: 'PAUSED' };
    return runOp(db, { orgId, opId, kind: 'ads.ad.create', mode: c.mode, request: form, now, log }, async () => {
      const g = gate(c); if (g) return g;
      if (!adSetId || !creativeId || !form.name) return refuse('BAD_INPUT', 'adSetId, creativeId and name are required');
      if (c.mode === 'dry') return dry({ path: `${c.account}/ads`, form });
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      const d = await post(orgId, `${c.account}/ads`, form, 'Meta ad');
      if (!d?.id) throw new PlatformError('Meta ad: no id returned');
      return { status: 'done', result: { adId: String(d.id), status: 'PAUSED' } };
    });
  }

  /** Turn one ad on, with its ad set and campaign. The only call that starts spending. */
  async function activate(orgId, { opId, adId } = {}) {
    const c = await ctx(orgId);
    return runOp(db, { orgId, opId, kind: 'ads.activate', mode: c.mode, request: { adId }, now, log }, async () => {
      const g = gate(c); if (g) return g;
      if (!adId) return refuse('BAD_INPUT', 'adId is required');
      const ad = await get(orgId, String(adId), { fields: 'id,status,adset_id,campaign_id' }, 'Meta ad');
      const adset = await get(orgId, String(ad.adset_id), { fields: 'id,status,daily_budget,campaign_id' }, 'Meta ad set');
      const budget = Number(adset.daily_budget) || 0;
      const ceil = overCeiling(c, budget); if (ceil) return ceil;
      const state = await readState(orgId);
      const known = state.adsets?.[adset.id] || { campaignId: ad.campaign_id, history: [] };
      const wasActive = adset.status === 'ACTIVE' && known.active;
      const total = activeTotal(state);
      const newTotal = wasActive ? total : total + budget;
      const maxTotal = maxAllowedByWeeklyRise(state.totalHistory, now());
      if (!wasActive && maxTotal !== null && newTotal > maxTotal) {
        return refuse('WEEKLY_RISE', `turning this on takes the daily total to ${newTotal} paise; the most allowed this week is ${maxTotal} paise (30% over the lowest in 7 days)`);
      }
      const bg = await checkGuard(budgetGuard, 'budgetGuard', c.mode, { orgId, opId, kind: 'activate', amountPaise: budget, previousPaise: total, detail: { adId, adSetId: adset.id, campaignId: ad.campaign_id } });
      if (!bg.ok) return refuse('BUDGET_REFUSED', bg.reason);
      const calls = [ad.campaign_id, adset.id, ad.id].map((id) => ({ path: String(id), form: { status: 'ACTIVE' } }));
      if (c.mode === 'dry') return { status: 'dry', reason: bg.guarded ? null : bg.reason, result: { wouldCall: calls, dailyBudgetPaise: budget } };
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      for (const x of calls) await post(orgId, x.path, x.form, 'Meta activate');
      state.adsets = { ...(state.adsets || {}), [adset.id]: { ...known, campaignId: ad.campaign_id, dailyBudgetPaise: budget, active: true, history: pushHistory(known.history, now(), budget) } };
      state.totalHistory = pushHistory(state.totalHistory, now(), activeTotal(state));
      await writeState(orgId, state);
      return { status: 'done', result: { adId: String(ad.id), adSetId: String(adset.id), campaignId: String(ad.campaign_id), dailyBudgetPaise: budget } };
    });
  }

  async function setDailyBudget(orgId, { opId, adSetId, dailyBudgetPaise } = {}) {
    const c = await ctx(orgId);
    return runOp(db, { orgId, opId, kind: 'ads.budget.set', mode: c.mode, request: { adSetId, dailyBudgetPaise }, now, log }, async () => {
      const g = gate(c) || overCeiling(c, dailyBudgetPaise); if (g) return g;
      if (!adSetId) return refuse('BAD_INPUT', 'adSetId is required');
      const live = await get(orgId, String(adSetId), { fields: 'id,status,daily_budget,campaign_id' }, 'Meta ad set');
      const current = Number(live.daily_budget) || 0;
      const state = await readState(orgId);
      const known = state.adsets?.[adSetId] || { campaignId: live.campaign_id, active: live.status === 'ACTIVE', history: [] };
      // What Meta says now is the truth: record it if our history disagrees (a change in Ads Manager).
      let history = known.history || [];
      if (history.at(-1)?.paise !== current) history = pushHistory(history, now() - 1, current);
      if (dailyBudgetPaise > current) {
        const max = maxAllowedByWeeklyRise(history, now());
        if (max !== null && dailyBudgetPaise > max) {
          return refuse('WEEKLY_RISE', `ad set budget may be at most ${max} paise this week (30% over the lowest in 7 days); asked ${dailyBudgetPaise}`);
        }
        if (known.active) {
          const total = activeTotal(state);
          const newTotal = total - (known.dailyBudgetPaise || 0) + dailyBudgetPaise;
          const maxTotal = maxAllowedByWeeklyRise(state.totalHistory, now());
          if (maxTotal !== null && newTotal > maxTotal) return refuse('WEEKLY_RISE', `the daily total would be ${newTotal} paise; the most allowed this week is ${maxTotal} paise`);
        }
        const bg = await checkGuard(budgetGuard, 'budgetGuard', c.mode, { orgId, opId, kind: 'budget_raise', amountPaise: dailyBudgetPaise, previousPaise: current, detail: { adSetId } });
        if (!bg.ok) return refuse('BUDGET_REFUSED', bg.reason);
      }
      if (c.mode === 'dry') return dry({ path: String(adSetId), form: { daily_budget: dailyBudgetPaise }, previousPaise: current });
      const tz = await timezoneBlock(orgId); if (tz) return tz;
      await post(orgId, String(adSetId), { daily_budget: dailyBudgetPaise }, 'Meta ad set budget');
      state.adsets = { ...(state.adsets || {}), [adSetId]: { ...known, dailyBudgetPaise, history: pushHistory(history, now(), dailyBudgetPaise) } };
      if (known.active) state.totalHistory = pushHistory(state.totalHistory, now(), activeTotal(state));
      await writeState(orgId, state);
      return { status: 'done', result: { adSetId, previousPaise: current, dailyBudgetPaise } };
    });
  }

  /**
   * Turn paused ad sets (and their campaigns) back on as one change: the watch's next-day resume.
   * The same checks as activate, on the total: ceiling per ad set, the 30% weekly rise, the budget
   * guard (kind `resume`), and `maxTotalPaise` when given. Ad sets that are paused on Meta itself
   * (a person paused them in Ads Manager) or already active are left out. Ads are not touched: the
   * watch's pause only paused campaigns, so the ads are as they were.
   */
  async function resumeAdSets(orgId, { opId, adSetIds, maxTotalPaise, reason = '' } = {}) {
    const c = await ctx(orgId);
    const ids = [...new Set((Array.isArray(adSetIds) ? adSetIds : []).map(String))];
    return runOp(db, { orgId, opId, kind: 'ads.resume', mode: c.mode, request: { adSetIds: ids, maxTotalPaise: maxTotalPaise ?? null, reason }, now, log }, async () => {
      const g = gate(c); if (g) return g;
      if (!ids.length) return refuse('BAD_INPUT', 'adSetIds is empty');
      const state = await readState(orgId);
      const take = [];
      const skipped = [];
      for (const id of ids) {
        if (state.adsets?.[id]?.active) { skipped.push({ id, why: 'already active' }); continue; }
        const live = await get(orgId, id, { fields: 'id,status,daily_budget,campaign_id' }, 'Meta ad set');
        if (live.status !== 'ACTIVE') { skipped.push({ id, why: `ad set is ${String(live.status || 'unknown').toLowerCase()} on Meta` }); continue; }
        const budget = Number(live.daily_budget) || 0;
        const ceil = overCeiling(c, budget); if (ceil) return ceil;
        take.push({ id, campaignId: String(live.campaign_id || state.adsets?.[id]?.campaignId || ''), budget });
      }
      const plannedPaise = take.reduce((s, x) => s + x.budget, 0);
      if (!take.length) return { status: 'refused', code: 'NOTHING_TO_RESUME', reason: 'no ad set left to turn back on', result: { plannedPaise, skipped } };
      const total = activeTotal(state);
      const newTotal = total + plannedPaise;
      const out = (code, why) => ({ status: 'refused', code, reason: why, result: { plannedPaise, newTotalPaise: newTotal, skipped } });
      if (Number.isFinite(maxTotalPaise) && newTotal > maxTotalPaise) {
        return out('OVER_ALLOWANCE', `the planned daily total would be ${newTotal} paise; today's ad allowance is ${maxTotalPaise} paise`);
      }
      const maxTotal = maxAllowedByWeeklyRise(state.totalHistory, now());
      if (maxTotal !== null && newTotal > maxTotal) return out('WEEKLY_RISE', `the daily total would be ${newTotal} paise; the most allowed this week is ${maxTotal} paise`);
      const bg = await checkGuard(budgetGuard, 'budgetGuard', c.mode, { orgId, opId, kind: 'resume', amountPaise: plannedPaise, previousPaise: total, detail: { adSetIds: take.map((x) => x.id) } });
      if (!bg.ok) return out('BUDGET_REFUSED', bg.reason);
      const campaigns = [...new Set(take.map((x) => x.campaignId).filter(Boolean))];
      const calls = [...campaigns, ...take.map((x) => x.id)].map((id) => ({ path: id, form: { status: 'ACTIVE' } }));
      if (c.mode === 'dry') return { status: 'dry', reason: bg.guarded ? null : bg.reason, result: { wouldCall: calls, plannedPaise, skipped } };
      const tz = await timezoneBlock(orgId); if (tz) return { ...tz, result: { plannedPaise, skipped } };
      for (const x of calls) await post(orgId, x.path, x.form, 'Meta resume');
      for (const x of take) {
        const known = state.adsets?.[x.id] || { history: [] };
        state.adsets = { ...(state.adsets || {}), [x.id]: { ...known, campaignId: x.campaignId, dailyBudgetPaise: x.budget, active: true, history: pushHistory(known.history, now(), x.budget) } };
      }
      state.totalHistory = pushHistory(state.totalHistory, now(), activeTotal(state));
      await writeState(orgId, state);
      return { status: 'done', result: { resumed: take.map((x) => x.id), campaigns, plannedPaise, totalPaise: activeTotal(state), skipped } };
    });
  }

  /** Pause one campaign, ad set or ad. Runs under the kill switch. */
  async function pauseOne(orgId, { opId, id } = {}) {
    const c = await ctx(orgId);
    return runOp(db, { orgId, opId, kind: 'ads.pause', mode: c.mode, request: { id }, now, log }, async () => {
      const g = gate(c, { pause: true }); if (g) return g;
      if (!id) return refuse('BAD_INPUT', 'id is required');
      if (c.mode === 'dry') return dry({ path: String(id), form: { status: 'PAUSED' } });
      await post(orgId, String(id), { status: 'PAUSED' }, 'Meta pause');
      const state = await readState(orgId);
      let changed = false;
      for (const [k, a] of Object.entries(state.adsets || {})) {
        if ((k === String(id) || a.campaignId === String(id)) && a.active) { a.active = false; changed = true; }
      }
      if (changed) state.totalHistory = pushHistory(state.totalHistory, now(), activeTotal(state));
      // A pause on purpose (a person or the autopilot) wins over the watch: that ad set is never
      // turned back on by the watch's next-day resume.
      const w = state.watchPause;
      if (w && Array.isArray(w.adSetIds)) {
        const hit = (sid) => sid === String(id) || state.adsets?.[sid]?.campaignId === String(id);
        const held = w.adSetIds.filter(hit);
        if (held.length) {
          state.watchPause = { ...w, adSetIds: w.adSetIds.filter((sid) => !hit(sid)), heldBack: [...new Set([...(w.heldBack || []), ...held])] };
          changed = true;
        }
      }
      if (changed) await writeState(orgId, state);
      return { status: 'done', result: { paused: [String(id)] } };
    });
  }

  /** Pause every delivering campaign in the org's ad account. Runs under the kill switch. */
  async function pauseAll(orgId, { opId, reason = '' } = {}) {
    const c = await ctx(orgId);
    return runOp(db, { orgId, opId, kind: 'ads.pause_all', mode: c.mode, request: { reason }, now, log }, async () => {
      const g = gate(c, { pause: true }); if (g) return g;
      const ids = [];
      let page = await get(orgId, `${c.account}/campaigns`, { fields: 'id,name,status,effective_status', limit: '200' }, 'Meta campaigns');
      for (let i = 0; page && i < 20; i++) {
        for (const x of page.data || []) if (x.status === 'ACTIVE') ids.push(String(x.id));
        const next = page.paging?.next;
        page = next ? (await call(fetch, next, { label: 'Meta campaigns' })).data : null;
      }
      if (c.mode === 'dry') return { status: 'dry', result: { wouldPause: ids, reason } };
      const failed = [];
      for (const id of ids) {
        try { await post(orgId, id, { status: 'PAUSED' }, 'Meta pause'); } catch (e) { failed.push({ id, error: String(e?.message || e).slice(0, 200) }); }
      }
      const state = await readState(orgId);
      for (const a of Object.values(state.adsets || {})) a.active = false;
      state.totalHistory = pushHistory(state.totalHistory, now(), 0);
      await writeState(orgId, state);
      if (failed.length) throw new PlatformError(`pause all: ${failed.length} of ${ids.length} campaigns did not pause (${failed.map((f) => f.id).join(', ')})`);
      return { status: 'done', result: { paused: ids, reason } };
    });
  }

  // ── reads (no opId; run in dry and live) ──

  async function readInsights(orgId, { datePreset = 'today', since, until } = {}) {
    const c = await ctx(orgId);
    if (!c.org || c.mode === 'off') throw new MarketingRefusal('MODE_OFF', 'Meta ads are off for this organisation');
    if (!c.account) throw new MarketingRefusal('NO_AD_ACCOUNT', 'marketingConnections.ads.adAccountId is not set');
    const params = {
      level: 'campaign', time_increment: '1', limit: '500',
      fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions,date_start,date_stop',
      ...(since && until ? { time_range: JSON.stringify({ since, until }) } : { date_preset: datePreset }),
    };
    const rows = [];
    let page = await get(orgId, `${c.account}/insights`, params, 'Meta insights');
    for (let i = 0; page && i < 20; i++) {
      rows.push(...(page.data || []));
      const next = page.paging?.next;
      page = next ? (await call(fetch, next, { label: 'Meta insights' })).data : null;
    }
    return summariseInsights(rows);
  }

  async function readAccount(orgId) {
    const c = await ctx(orgId);
    if (!c.account) throw new MarketingRefusal('NO_AD_ACCOUNT', 'marketingConnections.ads.adAccountId is not set');
    const d = await get(orgId, c.account, { fields: 'id,name,account_status,currency,spend_cap,amount_spent,timezone_name' }, 'Meta ad account');
    const spendCapPaise = Number(d.spend_cap) || 0;
    const amountSpentPaise = Number(d.amount_spent) || 0;
    const out = {
      id: d.id, name: d.name || null, currency: d.currency || null, timezone: d.timezone_name || null,
      status: ACCOUNT_STATUS[d.account_status] || `unknown_${d.account_status}`,
      spendCapPaise, amountSpentPaise,
      capReached: spendCapPaise > 0 && amountSpentPaise >= spendCapPaise,
    };
    out.timezoneProblem = timezoneProblem(out.timezone);
    // Remember the time zone, so live writes need not read the account every time.
    await db.collection(ADS_STATE).doc(orgId).set({ account: { timezone: out.timezone, currency: out.currency, status: out.status, checkedAt: now() } }, { merge: true });
    return out;
  }

  /** Set the org's kill switch and pause everything. */
  async function engageKillSwitch(orgId, { reason = 'kill switch', by = 'system' } = {}) {
    await db.collection('organisations').doc(orgId).set({ marketingConnections: { killSwitch: true, killReason: String(reason).slice(0, 300), killedAt: now(), killedBy: by } }, { merge: true });
    return pauseAll(orgId, { opId: `kill:${now()}`, reason });
  }

  return { createCampaign, createAdSet, createCreative, createAd, activate, setDailyBudget, resumeAdSets, pauseOne, pauseAll, readInsights, readAccount, engageKillSwitch };
}

// ── the watch ─────────────────────────────────────────────────────────────────────────────────

/** Two-hour slot key in IST, so one watch run per slot per org. */
export function watchSlot(ms) {
  const ist = new Date(ms + 5.5 * 3600 * 1000);
  return `${ist.toISOString().slice(0, 10)}T${String(Math.floor(ist.getUTCHours() / 2) * 2).padStart(2, '0')}`;
}

/** Default recordActual: one doc per org per day. The autopilot ledger can replace it. */
export const storeSpend = (db) => async ({ orgId, date, spendPaise, byCampaign, atMs }) => {
  await db.collection(ADS_SPEND).doc(`${orgId}__${date}`).set({ orgId, date, spendPaise, byCampaign, checkedAt: atMs }, { merge: true });
};

async function readWatchPause(db, orgId) {
  const snap = await db.collection(ADS_STATE).doc(orgId).get();
  const doc = snap.exists ? snap.data() : {};
  return { doc, w: doc.watchPause || null };
}
/** Replace the watch's pause record whole (a merge would keep fields of an older record). */
async function writeWatchPause(db, orgId, w, nowMs) {
  const { doc } = await readWatchPause(db, orgId);
  await db.collection(ADS_STATE).doc(orgId).set({ ...doc, watchPause: w, updatedAt: nowMs });
}

/**
 * Remember a pause the watch made. Only a pause that was really sent (`done`) is remembered.
 * "Over today's allowance" keeps the ad sets that were on, so the next IST day can turn them back
 * on; a repeat pause the same day adds to the list instead of wiping it (by then nothing is on).
 * Any other reason replaces the record and is never turned back on by the watch.
 */
async function rememberPause(db, orgId, { why, date, atMs, before, pause, spendPaise, allowancePaise }) {
  if (pause?.status !== 'done') return null;
  const { w: prior } = await readWatchPause(db, orgId);
  const activeNow = Object.entries(before?.adsets || {}).filter(([, a]) => a.active);
  const budgetsNow = Object.fromEntries(activeNow.map(([id, a]) => [id, a.dailyBudgetPaise]));
  let w;
  if (why === PAUSE_OVER_ALLOWANCE) {
    const carry = prior && prior.reason === PAUSE_OVER_ALLOWANCE && prior.resumable && !prior.resumedDate ? prior : null;
    w = {
      reason: why, date, atMs, resumable: true,
      adSetIds: [...new Set([...(carry?.adSetIds || []), ...activeNow.map(([id]) => id)])],
      budgetsPaise: { ...(carry?.budgetsPaise || {}), ...budgetsNow },
      heldBack: carry?.heldBack || [], lastTryDate: carry?.lastTryDate || null, resumedDate: null,
      statusCode: 'paused_over_allowance',
      statusText: `ads paused on ${date}: spend Rs ${rupees(spendPaise)} passed today's allowance of Rs ${rupees(allowancePaise)}; the watch turns them back on the next IST day if they fit`,
    };
  } else {
    w = {
      reason: why, date, atMs, resumable: false, adSetIds: activeNow.map(([id]) => id), budgetsPaise: budgetsNow,
      heldBack: [], lastTryDate: null, resumedDate: null, statusCode: `paused_${why}`,
      statusText: `ads paused on ${date} by the watch (${why}); they stay off until a person turns them back on`,
    };
  }
  await writeWatchPause(db, orgId, w, atMs);
  return w;
}

/**
 * Next-day resume after an "over today's allowance" pause. Runs only when the caller found nothing
 * wrong this watch (allowance known, spend inside it, account active, spending limit not reached,
 * time zone right, kill switch off) and the mode is live. At most one try per IST day; the try is
 * written down before the call, so a crash can never lead to a second resume the same day.
 */
async function maybeResume(db, orgId, { client, date, atMs, allowancePaise, log }) {
  const { w } = await readWatchPause(db, orgId);
  if (!w || w.reason !== PAUSE_OVER_ALLOWANCE || !w.resumable || w.resumedDate) return null;
  if (!(String(w.date) < date) || w.lastTryDate === date) return null;
  const tried = { ...w, lastTryDate: date };
  const ids = Array.isArray(w.adSetIds) ? w.adSetIds : [];
  if (!ids.length) {
    await writeWatchPause(db, orgId, { ...tried, resumable: false, statusCode: 'nothing_to_resume', statusText: 'ads stay paused: every ad set the watch paused was later paused on purpose' }, atMs);
    return { resume: 'nothing_to_resume' };
  }
  await writeWatchPause(db, orgId, tried, atMs);
  const r = await client.resumeAdSets(orgId, { opId: `watch-resume:${date}`, adSetIds: ids, maxTotalPaise: allowancePaise, reason: `over-allowance pause of ${w.date}` });
  let next;
  if (r.status === 'done') {
    const n = r.result?.resumed?.length || 0;
    next = { ...tried, resumedDate: date, resumedAdSetIds: r.result?.resumed || [], statusCode: 'resumed', statusText: `ads turned back on ${date}: ${n} ad set${n === 1 ? '' : 's'}, Rs ${rupees(r.result?.plannedPaise)} a day` };
  } else if (r.code === 'OVER_ALLOWANCE' || (r.code === 'BUDGET_REFUSED' && Number(r.result?.newTotalPaise) > allowancePaise)) {
    next = { ...tried, statusCode: 'not_fitting', statusText: `ads paused: yesterday's overspend left Rs ${rupees(allowancePaise)} a day, the planned total is Rs ${rupees(r.result?.newTotalPaise)}` };
  } else {
    next = { ...tried, statusCode: 'resume_refused', statusText: `ads paused: turning them back on was refused (${r.code || r.status}): ${String(r.reason || '').slice(0, 200)}` };
  }
  await writeWatchPause(db, orgId, next, atMs);
  log('marketing:ads-resume', { orgId, date, status: r.status, code: r.code || null, statusCode: next.statusCode });
  return { resume: next.statusCode, adsStatus: next.statusText, ...(r.status === 'done' ? { resumed: next.resumedAdSetIds } : {}) };
}

/**
 * One org's watch: read today's actual spend, hand it to recordActual, then pause everything when
 * the kill switch is on, the day's allowance is passed, the allowance is unknown (fails closed),
 * the account's spending limit is reached, the account is not active, or (live only) the ad
 * account's time zone is not Asia/Kolkata. Every pause the watch sends is remembered in
 * marketing_ads_state.watchPause with its reason. When nothing is wrong, an "over today's
 * allowance" pause from an earlier IST day is turned back on if it fits (maybeResume).
 *
 * Meta may spend over a daily budget on a single day (developer docs: up to 25%; Meta's help
 * centre is reported to say up to 75%, held to 7 times the daily budget over a calendar week).
 * So a day over the allowance is expected now and then; the pause stops it, and the resume the
 * next day goes through the same budget guard, which by then counts the overspend.
 *
 * @param {object} deps  { db, client, recordActual, dailyAllowance?({ orgId, date, atMs }) -> paise|null, now, log }
 */
export async function watchOrg(orgId, { db, client, recordActual, dailyAllowance, now = Date.now, log = () => {} }) {
  const org = await loadOrg(db, orgId);
  const mode = modeOf(org, 'ads');
  if (!org || mode === 'off') return { orgId, skipped: 'off' };
  const date = istDateKey(now());
  const slot = watchSlot(now());
  if (killSwitchOn(org)) {
    const before = await readActiveBudgets(db, orgId);
    const p = await client.pauseAll(orgId, { opId: `watch:${slot}:kill`, reason: 'kill switch is on' });
    await rememberPause(db, orgId, { why: 'kill_switch', date, atMs: now(), before, pause: p });
    return { orgId, date, action: 'paused', why: 'kill_switch', pause: p.status };
  }
  const ins = await client.readInsights(orgId, { datePreset: 'today' });
  let recorded = 'none';
  if (typeof recordActual === 'function') {
    try {
      await recordActual({ orgId, date, spendPaise: ins.spendPaise, byCampaign: ins.byCampaign, source: 'meta_insights', atMs: now(), opId: `actual:${slot}` });
      recorded = 'ok';
    } catch (e) {
      recorded = `failed: ${String(e?.message || e).slice(0, 200)}`;
      log('marketing:ads-record-failed', { orgId, error: recorded });
    }
  }
  let allowance = null;
  if (typeof dailyAllowance === 'function') {
    try { allowance = await dailyAllowance({ orgId, date, atMs: now() }); } catch (e) { log('marketing:ads-allowance-failed', { orgId, error: String(e?.message || e) }); }
  }
  if (!Number.isFinite(allowance)) allowance = Number.isFinite(adsConfig(org).dailyAllowancePaise) ? adsConfig(org).dailyAllowancePaise : null;
  const acct = await client.readAccount(orgId);

  let why = null;
  if (allowance === null) why = 'allowance_unknown';
  else if (ins.spendPaise > allowance) why = PAUSE_OVER_ALLOWANCE;
  else if (acct.capReached) why = 'account_spend_cap_reached';
  else if (acct.status !== 'active') why = `account_${acct.status}`;
  else if (mode === 'live' && acct.timezoneProblem) why = 'account_timezone_not_ist';

  const out = { orgId, date, spendPaise: ins.spendPaise, allowancePaise: allowance, spendCapPaise: acct.spendCapPaise, amountSpentPaise: acct.amountSpentPaise, timezone: acct.timezone, recorded };
  if (!why) {
    if (mode !== 'live') return { ...out, action: 'none' };
    const r = await maybeResume(db, orgId, { client, date, atMs: now(), allowancePaise: allowance, log });
    return { ...out, action: r?.resume === 'resumed' ? 'resumed' : 'none', ...(r || {}) };
  }
  const before = await readActiveBudgets(db, orgId);
  const p = await client.pauseAll(orgId, { opId: `watch:${slot}:${why}`, reason: why });
  await rememberPause(db, orgId, { why, date, atMs: now(), before, pause: p, spendPaise: ins.spendPaise, allowancePaise: allowance });
  log('marketing:ads-paused', { orgId, why, spendPaise: ins.spendPaise, allowancePaise: allowance, mode, status: p.status });
  return { ...out, action: 'paused', why, pause: p.status };
}
