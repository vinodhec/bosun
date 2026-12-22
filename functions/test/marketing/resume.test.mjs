// The ads watch's pause memory and next-day resume, the ad account time zone rule, and the
// autopilot's ceiling field (utils/marketingAds.js#watchOrg, marketingGuards.js, marketingRun.js).
// Ledger figures (cap Rs 2,000 a day, December has 31 days, so a month cap of 6,200,000 paise;
// 5,000,000 counted before 22 Dec):
//   22 Dec, 10 days left: allowance 1,200,000 / 10 = 120,000 paise.
//   23 Dec, 9 days left, after an overspend of S on the 22nd: allowance (1,200,000 - S) / 9.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADS_STATE, ADS_VERSION, makeAdsClient, readAdsPauseStatus, watchOrg } from '../../utils/marketingAds.js';
import { guardedHands, makeBudgetGuard, makeMarketingGuards } from '../../utils/marketingGuards.js';
import { checkConnections } from '../../utils/marketingConnections.js';
import { autopilotConfig, buildThinkPrompt } from '../../utils/marketingRun.js';
import { OPS } from '../../utils/marketingOps.js';
import * as L from '../../utils/marketingLedger.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { orgDb, NOW, form } from './helpers.mjs';

const G = `https://graph.facebook.com/${ADS_VERSION}`;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const D2 = NOW + DAY - 4 * HOUR; // 23 Dec 07:30 IST, the first watch of the next day in these tests
const writes = (f) => f.calls.filter((c) => c.method === 'POST');
const posted = (f) => writes(f).map((w) => `${w.url.split('/').pop()}=${form(w).status}`);
const ads = (over = {}) => ({ ads: { mode: 'live', adAccountId: '1234', pageId: '777', maxDailyBudgetPaise: 200000, ...over } });

/**
 * Graph fake. `g` is live and can change between watches: spend (rupees string), timezone, and per
 * ad set { status, budget, campaign }.
 */
function graph(g) {
  return fakeFetch([
    { method: 'POST', match: /\/(c1|c2|s1|s2|a1)$/, reply: () => json(200, { success: true }) },
    { match: `${G}/act_1234/campaigns?`, reply: () => json(200, { data: [{ id: 'c1', status: 'ACTIVE' }, { id: 'c2', status: 'ACTIVE' }] }) },
    { match: `${G}/act_1234/insights?`, reply: () => json(200, { data: [{ campaign_id: 'c1', spend: g.spend, impressions: '1', clicks: '0', date_start: '2026-12-22' }] }) },
    { match: `${G}/act_1234?`, reply: () => json(200, { id: 'act_1234', account_status: 1, currency: 'INR', spend_cap: '90000000', amount_spent: '0', timezone_name: g.timezone }) },
    { match: `${G}/a1?`, reply: () => json(200, { id: 'a1', status: 'PAUSED', adset_id: 's1', campaign_id: 'c1' }) },
    ...['s1', 's2'].map((id) => ({ match: `${G}/${id}?`, reply: () => json(200, { id, status: g.adsets[id].status, daily_budget: String(g.adsets[id].budget), campaign_id: g.adsets[id].campaign }) })),
  ]);
}

/** A live org with the real ledger guards, ad sets on in Meta and in the ads state. */
async function setup({ budgets = { s1: 100000 }, connections = ads(), timezone = 'Asia/Kolkata' } = {}) {
  const db = await orgDb(connections, { marketing: { autopilot: { capPerDayPaise: 200000 } } });
  const org = (await db.collection('organisations').doc('org1').get()).data();
  assert.equal((await L.commit(db, { org, orgId: 'org1', opId: 'stall-1', kind: 'offline', amountPaise: 5000000, atMs: Date.parse('2026-12-01T06:00:00Z') })).ok, true);
  const camp = { s1: 'c1', s2: 'c2' };
  const g = { spend: '0.00', timezone, adsets: {} };
  const adsets = {};
  for (const [id, b] of Object.entries(budgets)) {
    g.adsets[id] = { status: 'ACTIVE', budget: b, campaign: camp[id] };
    adsets[id] = { campaignId: camp[id], dailyBudgetPaise: b, active: true, history: [{ at: NOW - 2 * DAY, paise: b }] };
  }
  const total = Object.values(budgets).reduce((s, b) => s + b, 0);
  await db.collection(ADS_STATE).doc('org1').set({ adsets, totalHistory: [{ at: NOW - 2 * DAY, paise: total }] });
  const f = graph(g);
  let t = NOW;
  const now = () => t;
  const at = (ms) => { t = ms; };
  const guards = makeMarketingGuards(db, { now });
  const client = makeAdsClient({ db, fetch: f, getToken: async () => 'T', budgetGuard: guards.budgetGuard, contentGuard: guards.contentGuard, now });
  const watch = () => watchOrg('org1', { db, client, recordActual: guards.recordActual, dailyAllowance: guards.dailyAllowance, now });
  return { db, f, g, at, client, watch, state: () => db.raw(ADS_STATE, 'org1') };
}

test('resume: an overspend pauses and is remembered; a second pause the same day keeps the list', async () => {
  const s = await setup({ budgets: { s1: 100000, s2: 15000 } });
  s.g.spend = '1500.00'; // 150,000 > 120,000
  const r = await s.watch();
  assert.equal(r.action, 'paused'); assert.equal(r.why, 'over_daily_allowance');
  assert.deepEqual(posted(s.f), ['c1=PAUSED', 'c2=PAUSED']);
  const w = s.state().watchPause;
  assert.equal(w.reason, 'over_daily_allowance'); assert.equal(w.date, '2026-12-22'); assert.equal(w.resumable, true);
  assert.deepEqual(w.adSetIds, ['s1', 's2']); assert.deepEqual(w.budgetsPaise, { s1: 100000, s2: 15000 });
  assert.match(w.statusText, /spend Rs 1500 passed today's allowance of Rs 1200/);
  assert.equal(s.state().adsets.s1.active, false);
  // Two hours later the spend has crept up and the watch pauses again: nothing is on now, but the list stays.
  s.g.spend = '1520.00'; s.at(NOW + 2 * HOUR);
  assert.equal((await s.watch()).why, 'over_daily_allowance');
  assert.deepEqual(s.state().watchPause.adSetIds, ['s1', 's2']);
  assert.equal((await readAdsPauseStatus(s.db, 'org1')).paused, true);
});

test('resume: the next IST day turns the same ad sets back on through the client when they fit, once', async () => {
  const s = await setup();
  s.g.spend = '1500.00';
  await s.watch();
  const pauses = writes(s.f).length;
  // 23 Dec: (1,200,000 - 150,000) / 9 = 116,666 paise allowed; 100,000 planned fits.
  s.g.spend = '0.00'; s.at(D2);
  const r = await s.watch();
  assert.equal(r.action, 'resumed'); assert.deepEqual(r.resumed, ['s1']); assert.equal(r.allowancePaise, 116666);
  assert.deepEqual(posted(s.f).slice(pauses), ['c1=ACTIVE', 's1=ACTIVE']);
  const st = s.state();
  assert.equal(st.adsets.s1.active, true); assert.equal(st.totalHistory.at(-1).paise, 100000);
  assert.equal(st.watchPause.resumedDate, '2026-12-23'); assert.equal(st.watchPause.statusCode, 'resumed');
  assert.match(st.watchPause.statusText, /ads turned back on 2026-12-23: 1 ad set, Rs 1000 a day/);
  const op = s.db.raw(OPS, 'org1__watch-resume:2026-12-23');
  assert.equal(op.kind, 'ads.resume'); assert.equal(op.status, 'done');
  // Later the same day: no second resume, even after a new pause and a pause on purpose in between.
  s.at(D2 + 2 * HOUR);
  assert.equal((await s.watch()).action, 'none');
  s.g.spend = '1300.00'; s.at(D2 + 4 * HOUR); // 130,000 > 116,666: paused again on the 23rd
  assert.equal((await s.watch()).why, 'over_daily_allowance');
  const n = writes(s.f).length;
  s.g.spend = '1300.00'; s.at(D2 + 6 * HOUR);
  await s.watch();
  assert.ok(!posted(s.f).slice(n).some((p) => p.endsWith('=ACTIVE')), 'never turned on again the same day');
  assert.equal(s.state().watchPause.date, '2026-12-23');
  assert.equal((await readAdsPauseStatus(s.db, 'org1')).paused, true);
});

test('resume: when the remembered total no longer fits, the ads stay off and the status says why', async () => {
  const s = await setup({ budgets: { s1: 115000 } });
  s.g.spend = '2000.00'; // 200,000 on the 22nd: allowance on the 23rd is 1,000,000 / 9 = 111,111
  await s.watch();
  const pauses = writes(s.f).length;
  s.g.spend = '0.00'; s.at(D2);
  const r = await s.watch();
  assert.equal(r.action, 'none'); assert.equal(r.resume, 'not_fitting');
  const text = "ads paused: yesterday's overspend left Rs 1111.11 a day, the planned total is Rs 1150";
  assert.equal(r.adsStatus, text);
  assert.equal(writes(s.f).length, pauses, 'nothing turned on');
  assert.equal(s.state().adsets.s1.active, false);
  const status = await readAdsPauseStatus(s.db, 'org1');
  assert.equal(status.paused, true); assert.equal(status.statusText, text);
  // The autopilot's next wake sees it, and so does the connection status.
  assert.match(buildThinkPrompt({ date: '2026-12-23', slotLabel: '13:00', goals: [], numbers: null, openItems: [], planned: {}, ledger: { monthCapPaise: 1, countedPaise: 0, adsLeftTodayPaise: 0 }, assignees: [{ key: 'v', name: 'V' }], adsStatus: status }), /Meta ads: ads paused: yesterday's overspend left Rs 1111\.11 a day/);
  const conn = await checkConnections('org1', { db: s.db, fetch: s.f, publishTokens: { get: async () => ({}) }, adsClient: s.client, now: () => D2 });
  assert.equal(conn.meta_ads.adsStatus.statusText, text);
  // One try a day: later the same day nothing is tried again.
  s.at(D2 + 2 * HOUR);
  assert.equal((await s.watch()).resume, undefined);
  assert.equal(s.state().watchPause.lastTryDate, '2026-12-23');
  // The next day it is tried again: (1,000,000 - 0) / 8 = 125,000 now fits 115,000.
  s.at(D2 + DAY);
  assert.equal((await s.watch()).action, 'resumed');
});

test('resume: a kill-switch pause (or any reason but the allowance) is never turned back on', async () => {
  const s = await setup();
  s.g.spend = '1500.00';
  await s.watch(); // over the allowance on the 22nd ...
  await s.db.collection('organisations').doc('org1').set({ marketingConnections: { killSwitch: true } }, { merge: true });
  s.at(NOW + 2 * HOUR);
  assert.equal((await s.watch()).why, 'kill_switch'); // ... then the kill switch, the same day
  const w = s.state().watchPause;
  assert.equal(w.reason, 'kill_switch'); assert.equal(w.resumable, false);
  await s.db.collection('organisations').doc('org1').set({ marketingConnections: { killSwitch: false } }, { merge: true });
  const n = writes(s.f).length;
  s.g.spend = '0.00'; s.at(D2);
  const r = await s.watch();
  assert.equal(r.action, 'none'); assert.equal(writes(s.f).length, n);
  assert.match((await readAdsPauseStatus(s.db, 'org1')).statusText, /kill_switch.*until a person turns them back on/);

  // Unknown allowance: same rule.
  const u = await setup({ connections: ads() });
  await u.db.collection(ADS_STATE).doc('org1').set({ watchPause: { reason: 'allowance_unknown', date: '2026-12-21', resumable: false, adSetIds: ['s1'] } }, { merge: true });
  u.at(D2);
  assert.equal((await u.watch()).action, 'none');
  assert.ok(!posted(u.f).some((p) => p.endsWith('=ACTIVE')));
});

test('resume: ad sets paused on purpose (by the autopilot here, or a person in Ads Manager) stay off', async () => {
  const s = await setup({ budgets: { s1: 50000, s2: 40000 } });
  s.g.spend = '1500.00';
  await s.watch();
  // The autopilot pauses s1 on purpose after the watch's pause.
  assert.equal((await s.client.pauseOne('org1', { opId: 'autopilot-pause-s1', id: 's1' })).status, 'done');
  assert.deepEqual(s.state().watchPause.adSetIds, ['s2']); assert.deepEqual(s.state().watchPause.heldBack, ['s1']);
  const n = writes(s.f).length;
  s.g.spend = '0.00'; s.at(D2);
  const r = await s.watch();
  assert.deepEqual(r.resumed, ['s2']);
  assert.deepEqual(posted(s.f).slice(n), ['c2=ACTIVE', 's2=ACTIVE']);
  assert.equal(s.state().adsets.s1.active, false);

  // A person paused the ad set itself in Ads Manager: Meta says PAUSED, so it is left off.
  const p = await setup({ budgets: { s1: 50000, s2: 40000 } });
  p.g.spend = '1500.00';
  await p.watch();
  p.g.adsets.s1.status = 'PAUSED';
  const m = writes(p.f).length;
  p.g.spend = '0.00'; p.at(D2);
  assert.deepEqual((await p.watch()).resumed, ['s2']);
  assert.deepEqual(posted(p.f).slice(m), ['c2=ACTIVE', 's2=ACTIVE']);
});

test('resume: dry mode remembers nothing it did not send and never resumes', async () => {
  const s = await setup({ connections: ads({ mode: 'dry' }) });
  s.g.spend = '1500.00';
  const r = await s.watch();
  assert.equal(r.pause, 'dry');
  assert.equal(s.state().watchPause, undefined);
  assert.equal(writes(s.f).length, 0);
});

test('time zone: an ad account not on Asia/Kolkata refuses live calls and is not ready for live; dry still runs', async () => {
  const s = await setup({ timezone: 'America/Los_Angeles' });
  const a = await s.client.activate('org1', { opId: 'act-1', adId: 'a1' });
  assert.equal(a.status, 'refused'); assert.equal(a.code, 'WRONG_TIMEZONE'); assert.match(a.reason, /America\/Los_Angeles.*Asia\/Kolkata/);
  assert.equal((await s.client.createCampaign('org1', { opId: 'c-1', name: 'x' })).code, 'WRONG_TIMEZONE');
  assert.equal(writes(s.f).length, 0);
  // Pausing still works.
  assert.equal((await s.client.pauseOne('org1', { opId: 'p-1', id: 'c1' })).status, 'done');
  // The watch in live pauses for it, and that pause is not one it turns back on.
  const w = await s.watch();
  assert.equal(w.why, 'account_timezone_not_ist'); assert.equal(s.state().watchPause.resumable, false);
  // Connection status: live -> error, not ready.
  const tokens = { get: async () => ({}) };
  const live = await checkConnections('org1', { db: s.db, fetch: s.f, publishTokens: tokens, adsClient: s.client, now: () => NOW });
  assert.equal(live.meta_ads.status, 'error'); assert.match(live.meta_ads.detail, /not ready for live/); assert.equal(live.meta_ads.readyForLive, false);
  // An unknown time zone counts as wrong (the safe side).
  s.g.timezone = undefined;
  assert.match((await s.client.readAccount('org1')).timezoneProblem, /unknown/);

  // Dry: the would-be calls still run and the connection is connected, flagged not ready for live.
  const d = await setup({ timezone: 'America/Los_Angeles', connections: ads({ mode: 'dry' }) });
  assert.equal((await d.client.createCampaign('org1', { opId: 'c-1', name: 'x' })).status, 'dry');
  const dw = await d.watch();
  assert.equal(dw.action, 'none'); assert.equal(dw.timezone, 'America/Los_Angeles');
  const dry = await checkConnections('org1', { db: d.db, fetch: d.f, publishTokens: tokens, adsClient: d.client, now: () => NOW });
  assert.equal(dry.meta_ads.status, 'connected'); assert.equal(dry.meta_ads.readyForLive, false); assert.match(dry.meta_ads.detail, /not ready for live/);

  // Asia/Kolkata: ready, and the time zone is read once and reused for the day.
  const k = await setup();
  const ok = await checkConnections('org1', { db: k.db, fetch: k.f, publishTokens: tokens, adsClient: k.client, now: () => NOW });
  assert.equal(ok.meta_ads.readyForLive, true);
  const reads = () => k.f.calls.filter((c) => c.url.startsWith(`${G}/act_1234?`)).length;
  const before = reads();
  await k.client.pauseOne('org1', { opId: 'p-1', id: 'c1' });
  assert.equal((await k.client.activate('org1', { opId: 'act-1', adId: 'a1' })).status, 'done');
  assert.equal(reads(), before, 'cached time zone used');
});

test('budget guard: `resume` checks the sum of the ad sets against the day and the month', async () => {
  const s = await setup({ budgets: { s1: 70000, s2: 60000 } });
  await s.db.collection(ADS_STATE).doc('org1').set({ adsets: { s1: { dailyBudgetPaise: 70000, active: false }, s2: { dailyBudgetPaise: 60000, active: false } } }, { merge: true });
  const g = makeBudgetGuard(s.db, { now: () => NOW });
  const both = await g({ orgId: 'org1', kind: 'resume', amountPaise: 130000, detail: { adSetIds: ['s1', 's2'] } });
  assert.equal(both.ok, false); assert.match(both.reason, /130000 paise a day/, 'the two budgets are added up');
  assert.equal((await g({ orgId: 'org1', kind: 'resume', amountPaise: 70000, detail: { adSetIds: ['s1'] } })).ok, true);
  assert.equal((await g({ orgId: 'org1', kind: 'resume', amountPaise: 70000 })).ok, false, 'no ad sets named');
});

test('autopilot: its ceiling is the AI-cost ceiling, separate from the ledger money cap', () => {
  const cfg = autopilotConfig({ marketing: { capPaise: 250000, autopilot: { capPerDayPaise: 100000 } } });
  assert.equal(cfg.aiCeilingPaise, 250000);
  assert.equal(cfg.capPaise, undefined, 'no second money cap on the autopilot config');
  assert.equal(L.ledgerConfig({ marketing: { capPaise: 250000, autopilot: { capPerDayPaise: 100000 } } }).capPerDayPaise, 100000, 'the ledger reads only its own cap');
  assert.equal(autopilotConfig({}).aiCeilingPaise, 300000);
});
