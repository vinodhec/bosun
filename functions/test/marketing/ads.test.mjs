import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeAdsClient, maxAllowedByWeeklyRise, summariseInsights, watchOrg, watchSlot, saveMetaAdsToken, readMetaAdsToken,
  ADS_VERSION, ADS_STATE, ADS_SPEND, storeSpend,
} from '../../utils/marketingAds.js';
import { runAdsWatch, setAdsWatchHooks } from '../../handlers/marketingAds.js';
import { OPS } from '../../utils/marketingOps.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { orgDb, yes, no, clock, form, KEY, NOW } from './helpers.mjs';

const G = `https://graph.facebook.com/${ADS_VERSION}`;
const DAY = 24 * 3600 * 1000;
const ads = (over = {}) => ({ ads: { mode: 'live', adAccountId: '1234', pageId: '777', maxDailyBudgetPaise: 200000, dailyAllowancePaise: 140000, ...over } });
const writes = (f) => f.calls.filter((c) => c.method === 'POST');

/** A small Graph fake: one campaign c1, ad set s1 (budget from `budget`), ad a1. */
function graph({ budget = 100000, adsetStatus = 'PAUSED', campaigns = [{ id: 'c1', status: 'ACTIVE' }], spend = '500.00', account = {} } = {}) {
  return fakeFetch([
    { method: 'POST', match: `${G}/act_1234/campaigns`, reply: () => json(200, { id: 'c1' }) },
    { method: 'POST', match: `${G}/act_1234/adsets`, reply: () => json(200, { id: 's1' }) },
    { method: 'POST', match: `${G}/act_1234/adcreatives`, reply: () => json(200, { id: 'cr1' }) },
    { method: 'POST', match: `${G}/act_1234/ads`, reply: () => json(200, { id: 'a1' }) },
    { method: 'POST', match: /\/(c1|s1|a1|c2)$/, reply: () => json(200, { success: true }) },
    { match: `${G}/a1?`, reply: () => json(200, { id: 'a1', status: 'PAUSED', adset_id: 's1', campaign_id: 'c1' }) },
    { match: `${G}/s1?`, reply: () => json(200, { id: 's1', status: adsetStatus, daily_budget: String(budget), campaign_id: 'c1' }) },
    { match: `${G}/act_1234/campaigns?`, reply: () => json(200, { data: campaigns }) },
    { match: `${G}/act_1234/insights?`, reply: () => json(200, { data: [
      { campaign_id: 'c1', campaign_name: 'Erode 2BHK', spend, impressions: '1000', clicks: '40', actions: [{ action_type: 'lead', value: '3' }, { action_type: 'link_click', value: '40' }], date_start: '2026-12-22' },
    ] }) },
    { match: `${G}/act_1234?`, reply: () => json(200, { id: 'act_1234', name: 'Org ads', account_status: 1, currency: 'INR', spend_cap: '6000000', amount_spent: '100000', timezone_name: 'Asia/Kolkata', ...account }) },
  ]);
}

function client(db, f, extra = {}) {
  return makeAdsClient({ db, fetch: f, getToken: async () => 'TOKEN', budgetGuard: yes, contentGuard: yes, ...extra });
}

test('weekly rise: at most 30% over the lowest non-zero value in 7 days', () => {
  assert.equal(maxAllowedByWeeklyRise([], NOW), null);
  assert.equal(maxAllowedByWeeklyRise([{ at: NOW - DAY, paise: 100000 }], NOW), 130000);
  assert.equal(maxAllowedByWeeklyRise([{ at: NOW - 6 * DAY, paise: 100000 }, { at: NOW - DAY, paise: 125000 }], NOW), 130000);
  // the value in effect when the window opened still counts
  assert.equal(maxAllowedByWeeklyRise([{ at: NOW - 10 * DAY, paise: 80000 }, { at: NOW - DAY, paise: 100000 }], NOW), 104000);
  // after a full week at the new level the base moves up
  assert.equal(maxAllowedByWeeklyRise([{ at: NOW - 20 * DAY, paise: 80000 }, { at: NOW - 8 * DAY, paise: 100000 }], NOW), 130000);
  assert.equal(maxAllowedByWeeklyRise([{ at: NOW - DAY, paise: 0 }], NOW), null, 'zeros are not a base');
});

test('mode off (default): every write refuses and nothing is sent', async () => {
  const db = await orgDb({ ads: { adAccountId: '1234' } });
  const f = graph();
  const c = client(db, f);
  assert.equal((await c.createCampaign('org1', { opId: 'c', name: 'x' })).code, 'MODE_OFF');
  assert.equal((await c.activate('org1', { opId: 'a', adId: 'a1' })).code, 'MODE_OFF');
  assert.equal((await c.pauseAll('org1', { opId: 'p' })).code, 'MODE_OFF');
  assert.equal(f.calls.length, 0);
});

test('dry: logs the would-be write and sends nothing', async () => {
  const db = await orgDb(ads({ mode: 'dry' }));
  const f = graph();
  const r = await client(db, f).createCampaign('org1', { opId: 'c', name: 'Erode leads' });
  assert.equal(r.status, 'dry'); assert.equal(r.result.wouldCall.path, 'act_1234/campaigns');
  assert.equal(writes(f).length, 0);
  assert.equal(db.raw(OPS, 'org1__c').status, 'dry');
});

test('everything is created PAUSED; campaign sends special categories and the budget-sharing flag', async () => {
  const db = await orgDb(ads());
  const f = graph();
  const c = client(db, f);
  assert.equal((await c.createCampaign('org1', { opId: 'c', name: 'Erode leads' })).result.campaignId, 'c1');
  const cf = form(writes(f)[0]);
  assert.equal(cf.status, 'PAUSED'); assert.equal(cf.special_ad_categories, '[]'); assert.equal(cf.is_adset_budget_sharing_enabled, 'false');
  assert.equal(cf.access_token, 'TOKEN');
  await c.createAdSet('org1', { opId: 's', campaignId: 'c1', name: 'Erode 25km', dailyBudgetPaise: 100000, targeting: { geo_locations: { countries: ['IN'] } } });
  assert.equal(form(writes(f)[1]).status, 'PAUSED'); assert.equal(form(writes(f)[1]).daily_budget, '100000');
  await c.createCreative('org1', { opId: 'cr', name: 'cr', message: 'Homes near Perundurai', link: 'https://example.com/p' });
  await c.createAd('org1', { opId: 'ad', adSetId: 's1', creativeId: 'cr1', name: 'ad' });
  assert.equal(form(writes(f)[3]).status, 'PAUSED');
  assert.ok(writes(f).every((w) => form(w).status !== 'ACTIVE'));
});

test('ad set budget above the org ceiling is refused; no ceiling in live is refused', async () => {
  const f = graph();
  const db = await orgDb(ads({ maxDailyBudgetPaise: 150000 }));
  const r = await client(db, f).createAdSet('org1', { opId: 's', campaignId: 'c1', name: 'x', dailyBudgetPaise: 150001, targeting: {} });
  assert.equal(r.code, 'OVER_CEILING');
  const db2 = await orgDb(ads({ maxDailyBudgetPaise: undefined }));
  assert.equal((await client(db2, f).createAdSet('org1', { opId: 's', campaignId: 'c1', name: 'x', dailyBudgetPaise: 1000, targeting: {} })).code, 'NO_CEILING');
  assert.equal(writes(f).length, 0);
});

test('ad text goes through contentGuard; a no stops the creative', async () => {
  const db = await orgDb(ads());
  const f = graph();
  let seen;
  const r = await client(db, f, { contentGuard: async (a) => { seen = a; return { ok: false, reason: 'unverified RERA claim' }; } })
    .createCreative('org1', { opId: 'cr', name: 'cr', message: 'RERA approved', headline: 'Best price', link: 'https://example.com' });
  assert.equal(r.code, 'CONTENT_REFUSED');
  assert.deepEqual(seen.texts, ['RERA approved', 'Best price']);
  assert.equal(writes(f).length, 0);
});

test('activate asks budgetGuard first; a no means nothing goes live', async () => {
  const db = await orgDb(ads());
  const f = graph();
  let asked;
  const r = await client(db, f, { budgetGuard: async (a) => { asked = a; return { ok: false, reason: 'over monthly cap' }; } }).activate('org1', { opId: 'act', adId: 'a1' });
  assert.equal(r.code, 'BUDGET_REFUSED');
  assert.equal(asked.kind, 'activate'); assert.equal(asked.amountPaise, 100000);
  assert.equal(writes(f).length, 0);
});

test('activate in live with no budgetGuard is refused', async () => {
  const db = await orgDb(ads());
  const f = graph();
  const r = await makeAdsClient({ db, fetch: f, getToken: async () => 'T' }).activate('org1', { opId: 'act', adId: 'a1' });
  assert.equal(r.code, 'BUDGET_REFUSED'); assert.equal(writes(f).length, 0);
});

test('activate turns on campaign, ad set and ad, once per opId', async () => {
  const db = await orgDb(ads());
  const f = graph();
  const c = client(db, f);
  const r = await c.activate('org1', { opId: 'act', adId: 'a1' });
  assert.equal(r.status, 'done');
  assert.deepEqual(writes(f).map((w) => w.url.split('/').pop()), ['c1', 's1', 'a1']);
  assert.ok(writes(f).every((w) => form(w).status === 'ACTIVE'));
  const again = await c.activate('org1', { opId: 'act', adId: 'a1' });
  assert.equal(again.replay, true); assert.equal(writes(f).length, 3);
  const st = db.raw(ADS_STATE, 'org1');
  assert.equal(st.adsets.s1.active, true); assert.equal(st.totalHistory.at(-1).paise, 100000);
});

test('activate refuses an ad set whose budget is above the ceiling (set in Ads Manager)', async () => {
  const db = await orgDb(ads({ maxDailyBudgetPaise: 50000 }));
  const f = graph({ budget: 100000 });
  assert.equal((await client(db, f).activate('org1', { opId: 'act', adId: 'a1' })).code, 'OVER_CEILING');
  assert.equal(writes(f).length, 0);
});

test('budget raise: guard first, 30% weekly cap per ad set; lowering needs no guard', async () => {
  const db = await orgDb(ads());
  const now = clock();
  await db.collection(ADS_STATE).doc('org1').set({ adsets: { s1: { campaignId: 'c1', dailyBudgetPaise: 100000, active: true, history: [{ at: NOW - 2 * DAY, paise: 100000 }] } }, totalHistory: [{ at: NOW - 2 * DAY, paise: 100000 }] });
  const f = graph({ budget: 100000, adsetStatus: 'ACTIVE' });
  const guardCalls = [];
  const c = client(db, f, { now, budgetGuard: async (a) => { guardCalls.push(a); return { ok: true }; } });
  assert.equal((await c.setDailyBudget('org1', { opId: 'b1', adSetId: 's1', dailyBudgetPaise: 131000 })).code, 'WEEKLY_RISE');
  const ok = await c.setDailyBudget('org1', { opId: 'b2', adSetId: 's1', dailyBudgetPaise: 130000 });
  assert.equal(ok.status, 'done'); assert.equal(guardCalls.at(-1).kind, 'budget_raise'); assert.equal(guardCalls.at(-1).previousPaise, 100000);
  assert.equal(form(writes(f).at(-1)).daily_budget, '130000');
  const n = guardCalls.length;
  const down = await c.setDailyBudget('org1', { opId: 'b3', adSetId: 's1', dailyBudgetPaise: 90000 });
  assert.equal(down.status, 'done'); assert.equal(guardCalls.length, n, 'lowering does not ask the guard');
});

test('budget raise refused by budgetGuard sends nothing', async () => {
  const db = await orgDb(ads());
  const f = graph({ budget: 100000 });
  const r = await client(db, f, { budgetGuard: no('ledger says no') }).setDailyBudget('org1', { opId: 'b', adSetId: 's1', dailyBudgetPaise: 110000 });
  assert.equal(r.code, 'BUDGET_REFUSED'); assert.equal(writes(f).length, 0);
});

test('org total may not rise more than 30% in a week by switching on more ad sets', async () => {
  const db = await orgDb(ads());
  await db.collection(ADS_STATE).doc('org1').set({ adsets: { s0: { campaignId: 'c0', dailyBudgetPaise: 100000, active: true, history: [] } }, totalHistory: [{ at: NOW - DAY, paise: 100000 }] });
  const f = graph({ budget: 50000 });
  const r = await client(db, f, { now: clock() }).activate('org1', { opId: 'act', adId: 'a1' });
  assert.equal(r.code, 'WEEKLY_RISE'); assert.equal(writes(f).length, 0);
});

test('kill switch: writes refuse, pauseAll and pauseOne still run', async () => {
  const db = await orgDb({ ...ads(), killSwitch: true });
  const f = graph({ campaigns: [{ id: 'c1', status: 'ACTIVE' }, { id: 'c2', status: 'ACTIVE' }, { id: 'c3', status: 'PAUSED' }] });
  const c = client(db, f);
  assert.equal((await c.createCampaign('org1', { opId: 'c', name: 'x' })).code, 'KILL_SWITCH');
  assert.equal((await c.activate('org1', { opId: 'a', adId: 'a1' })).code, 'KILL_SWITCH');
  assert.equal((await c.setDailyBudget('org1', { opId: 'b', adSetId: 's1', dailyBudgetPaise: 1000 })).code, 'KILL_SWITCH');
  const p = await c.pauseAll('org1', { opId: 'p' });
  assert.equal(p.status, 'done'); assert.deepEqual(p.result.paused, ['c1', 'c2']);
  assert.ok(writes(f).every((w) => form(w).status === 'PAUSED'));
  assert.equal((await c.pauseOne('org1', { opId: 'p1', id: 'a1' })).status, 'done');
});

test('engageKillSwitch sets the switch and pauses everything', async () => {
  const db = await orgDb(ads());
  const f = graph();
  const r = await client(db, f).engageKillSwitch('org1', { reason: 'owner asked' });
  assert.equal(r.status, 'done');
  assert.equal(db.raw('organisations', 'org1').marketingConnections.killSwitch, true);
  assert.equal(db.raw('organisations', 'org1').marketingConnections.ads.mode, 'live', 'merge keeps the rest');
});

test('insights: spend in rupees to paise, leads from lead actions', async () => {
  const s = summariseInsights([{ campaign_id: 'c1', spend: '123.45', impressions: '10', clicks: '2', actions: [{ action_type: 'onsite_conversion.lead_grouped', value: '4' }] }, { campaign_id: 'c2', spend: '1', impressions: '1', clicks: '0' }]);
  assert.equal(s.spendPaise, 12445); assert.equal(s.leads, 4); assert.equal(s.byCampaign.length, 2);
  const db = await orgDb(ads());
  const r = await client(db, graph()).readInsights('org1');
  assert.equal(r.spendPaise, 50000); assert.equal(r.leads, 3); assert.equal(r.clicks, 40);
});

test('account read: spend cap and amount spent; cap reached', async () => {
  const db = await orgDb(ads());
  const a = await client(db, graph()).readAccount('org1');
  assert.deepEqual([a.status, a.spendCapPaise, a.amountSpentPaise, a.capReached], ['active', 6000000, 100000, false]);
  const b = await client(db, graph({ account: { amount_spent: '6000000' } })).readAccount('org1');
  assert.equal(b.capReached, true);
});

test('watch: records actual spend, does nothing while under the allowance', async () => {
  const db = await orgDb(ads());
  const f = graph({ spend: '500.00' });
  const rec = [];
  const r = await watchOrg('org1', { db, client: client(db, f), recordActual: async (a) => rec.push(a), now: () => NOW });
  assert.equal(r.action, 'none');
  assert.equal(rec[0].spendPaise, 50000); assert.equal(rec[0].date, '2026-12-22'); assert.equal(rec[0].byCampaign[0].leads, 3);
  assert.equal(writes(f).length, 0);
});

test('watch: over the day allowance pauses everything', async () => {
  const db = await orgDb(ads({ dailyAllowancePaise: 40000 }));
  const f = graph({ spend: '500.00' });
  const r = await watchOrg('org1', { db, client: client(db, f), recordActual: async () => {}, now: () => NOW });
  assert.equal(r.action, 'paused'); assert.equal(r.why, 'over_daily_allowance');
  assert.deepEqual(writes(f).map((w) => w.url.split('/').pop()), ['c1']);
});

test('watch: injected dailyAllowance wins over config; unknown allowance fails closed', async () => {
  const db = await orgDb(ads({ dailyAllowancePaise: undefined }));
  const f = graph({ spend: '500.00' });
  const c = client(db, f);
  const a = await watchOrg('org1', { db, client: c, recordActual: async () => {}, dailyAllowance: async () => 60000, now: () => NOW });
  assert.equal(a.action, 'none');
  const b = await watchOrg('org1', { db, client: c, recordActual: async () => {}, now: () => NOW });
  assert.equal(b.why, 'allowance_unknown');
});

test('watch: account spending limit reached pauses everything', async () => {
  const db = await orgDb(ads());
  const f = graph({ spend: '1.00', account: { amount_spent: '6000000' } });
  const r = await watchOrg('org1', { db, client: client(db, f), recordActual: async () => {}, now: () => NOW });
  assert.equal(r.why, 'account_spend_cap_reached'); assert.equal(writes(f).length, 1);
});

test('watch: kill switch pauses without reading spend; mode off skips; a failing recordActual still pauses', async () => {
  const db = await orgDb({ ...ads(), killSwitch: true });
  const f = graph();
  const r = await watchOrg('org1', { db, client: client(db, f), now: () => NOW });
  assert.equal(r.why, 'kill_switch'); assert.ok(!f.calls.some((c) => c.url.includes('insights')));
  const off = await orgDb({ ads: { adAccountId: '1234' } });
  assert.equal((await watchOrg('org1', { db: off, client: client(off, graph()), now: () => NOW })).skipped, 'off');
  const db3 = await orgDb(ads({ dailyAllowancePaise: 100 }));
  const r3 = await watchOrg('org1', { db: db3, client: client(db3, graph()), recordActual: async () => { throw new Error('ledger down'); }, now: () => NOW });
  assert.equal(r3.action, 'paused'); assert.match(r3.recorded, /ledger down/);
});

test('watch slot is a 2-hour IST slot', () => {
  assert.equal(watchSlot(NOW), '2026-12-22T10');
});

test('handler pass: only orgs with ads on; default recordActual stores the day spend', async () => {
  const db = await orgDb(ads());
  await db.collection('organisations').doc('org2').set({ name: 'Off org' });
  await saveMetaAdsToken(db, KEY, 'org1', 'EAAB-system-user-token-for-tests');
  assert.equal(await readMetaAdsToken(db, KEY, 'org1'), 'EAAB-system-user-token-for-tests');
  assert.doesNotMatch(JSON.stringify(db.raw('orgSecrets', 'org1')), /EAAB/, 'token stored encrypted');
  setAdsWatchHooks({ recordActual: null, dailyAllowance: null });
  const res = await runAdsWatch({ db, fetch: graph(), key: KEY, now: () => NOW });
  assert.equal(res.length, 1); assert.equal(res[0].orgId, 'org1');
  assert.equal(db.raw(ADS_SPEND, 'org1__2026-12-22').spendPaise, 50000);
  assert.equal(typeof storeSpend(db), 'function');
});
