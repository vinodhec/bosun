// Guards: the connections joined to the ledger and the claims checker (utils/marketingGuards.js).
// The ledger figures used below, for 22 Dec 2026 11:30 IST (day 22 of 31, so 10 days left):
//   cap 2,000 rupees a day -> month cap 6,200,000 paise; 5,000,000 counted before today
//   -> 1,200,000 left at the start of today -> today's ad allowance 120,000 paise.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adsActualOpId, adsAllowance, guardedHands, makeBudgetGuard, makeContentGuard, makeDailyAllowance, makeMarketingGuards, makeRecordActual,
} from '../../utils/marketingGuards.js';
import { ADS_SPEND, ADS_STATE, ADS_VERSION, makeAdsClient, readActiveBudgets, saveMetaAdsToken, watchOrg } from '../../utils/marketingAds.js';
import { runAdsWatch, setAdsWatchHooks } from '../../handlers/marketingAds.js';
import * as L from '../../utils/marketingLedger.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { orgDb, NOW, KEY } from './helpers.mjs';

const G = `https://graph.facebook.com/${ADS_VERSION}`;
const HOUR = 3600 * 1000;
const ads = (over = {}) => ({ ads: { mode: 'live', adAccountId: '1234', pageId: '777', maxDailyBudgetPaise: 200000, ...over } });
const autopilot = (over = {}) => ({ marketing: { autopilot: { capPerDayPaise: 200000, ...over } } });
const writes = (f) => f.calls.filter((c) => c.method === 'POST');

/** An org whose month already has `before` paise counted (offline, 1 Dec) and `ticketToday` today. */
async function ledgerOrg({ before = 5000000, ticketToday = 0, connections = ads(), autopilotOver = {} } = {}) {
  const db = await orgDb(connections, autopilot(autopilotOver));
  const org = (await db.collection('organisations').doc('org1').get()).data();
  if (before) assert.equal((await L.commit(db, { org, orgId: 'org1', opId: 'stall-1', kind: 'offline', amountPaise: before, atMs: Date.parse('2026-12-01T06:00:00Z') })).ok, true);
  if (ticketToday) assert.equal((await L.commit(db, { org, orgId: 'org1', opId: 'ticket-1', kind: 'ticket', amountPaise: ticketToday, atMs: NOW - HOUR })).ok, true);
  return db;
}

async function activeAdsets(db, adsets) {
  await db.collection(ADS_STATE).doc('org1').set({ adsets, totalHistory: [] });
}

/** Graph fake for the watch: insights with a spend that can change, the account, pause all. */
function graph(spendRef) {
  return fakeFetch([
    { method: 'POST', match: /\/c1$/, reply: () => json(200, { success: true }) },
    { match: `${G}/act_1234/campaigns?`, reply: () => json(200, { data: [{ id: 'c1', status: 'ACTIVE' }] }) },
    { match: `${G}/act_1234/insights?`, reply: () => json(200, { data: [{ campaign_id: 'c1', spend: spendRef.spend, impressions: '1', clicks: '0', date_start: '2026-12-22' }] }) },
    { match: `${G}/act_1234?`, reply: () => json(200, { id: 'act_1234', account_status: 1, currency: 'INR', spend_cap: '0', amount_spent: '0', timezone_name: 'Asia/Kolkata' }) },
    { match: `${G}/a2?`, reply: () => json(200, { id: 'a2', status: 'PAUSED', adset_id: 's2', campaign_id: 'c1' }) },
    { match: `${G}/s2?`, reply: () => json(200, { id: 's2', status: 'PAUSED', daily_budget: String(spendRef.budget || 0), campaign_id: 'c1' }) },
  ]);
}

// ── contentGuard ──

test('content: a new price or offer is refused, with the kinds and words in the reason', async () => {
  const db = await orgDb({});
  const g = makeContentGuard(db);
  const r = await g({ orgId: 'org1', kind: 'ad', texts: ['Homes near Perundurai', 'Flat 10% off, free registration'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /discount "10% off"/);
  assert.match(r.reason, /offer "free"/);
  assert.match(r.reason, /text 2/);
  assert.equal((await g({ orgId: 'org1', kind: 'post', texts: ['Plots from Rs 9 lakhs'] })).ok, false);
});

test('content: plain text and the base phrases pass; an org allow-list phrase passes only for that org', async () => {
  const plain = await orgDb({});
  assert.equal((await makeContentGuard(plain)({ orgId: 'org1', texts: ['Homes near Perundurai', 'Zero brokerage, visit this Sunday'] })).ok, true);
  const text = ['RERA approved layout near the bypass'];
  assert.equal((await makeContentGuard(plain)({ orgId: 'org1', texts: text })).ok, false, 'not on the list: refused');
  const listed = await orgDb({}, autopilot({ allowedClaims: ['RERA approved'] }));
  assert.equal((await makeContentGuard(listed)({ orgId: 'org1', texts: text })).ok, true);
  assert.equal((await makeContentGuard(listed)({ orgId: 'org1', texts: 'not a list' })).ok, false);
  assert.equal((await makeContentGuard(listed)({ orgId: 'nope', texts: ['hi'] })).ok, false);
});

// ── budgetGuard ──

test('budget: turning an ad on is allowed while the planned daily total fits today\'s allowance', async () => {
  const db = await ledgerOrg();
  await activeAdsets(db, { s1: { dailyBudgetPaise: 50000, active: true }, s2: { dailyBudgetPaise: 60000, active: false } });
  assert.equal((await readActiveBudgets(db, 'org1')).totalPaise, 50000);
  const g = makeBudgetGuard(db, { now: () => NOW });
  const r = await g({ orgId: 'org1', kind: 'activate', amountPaise: 70000, previousPaise: 50000, detail: { adSetId: 's2' } });
  assert.equal(r.ok, true, r.reason); // 50,000 + 70,000 = 120,000, exactly the allowance
});

test('budget: refused over today\'s allowance (other money counted today comes off)', async () => {
  // A 100,000 ticket today: allowance 120,000 - 100,000 = 20,000. The month still has 1,100,000.
  const db = await ledgerOrg({ ticketToday: 100000 });
  await activeAdsets(db, {});
  const g = makeBudgetGuard(db, { now: () => NOW });
  const r = await g({ orgId: 'org1', kind: 'activate', amountPaise: 50000, previousPaise: 0, detail: { adSetId: 's2' } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /today's ad allowance is 20000 paise; the planned daily total would be 50000/);
});

test('budget: refused when running the new total to month end would pass the month cap', async () => {
  const db = await ledgerOrg();
  await activeAdsets(db, { s1: { dailyBudgetPaise: 100000, active: true } });
  const g = makeBudgetGuard(db, { now: () => NOW });
  // raise s1 from 100,000 to 130,000: 130,000 x 10 days = 1,300,000 > 1,200,000 left
  const r = await g({ orgId: 'org1', kind: 'budget_raise', amountPaise: 130000, previousPaise: 100000, detail: { adSetId: 's1' } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /month cap: 130000 paise a day for 10 days is 1300000 paise; the month has 1200000 paise left/);
});

test('budget: lowering, pausing, and raising a paused ad set are always allowed; bad input refused', async () => {
  const db = await ledgerOrg({ before: 6200000 }); // month used up
  await activeAdsets(db, { s1: { dailyBudgetPaise: 100000, active: true }, s3: { dailyBudgetPaise: 10000, active: false } });
  const g = makeBudgetGuard(db, { now: () => NOW });
  assert.equal((await g({ orgId: 'org1', kind: 'budget_raise', amountPaise: 40000, previousPaise: 100000, detail: { adSetId: 's1' } })).ok, true);
  assert.equal((await g({ orgId: 'org1', kind: 'budget_lower', amountPaise: 0, detail: { adSetId: 's1' } })).ok, true);
  assert.equal((await g({ orgId: 'org1', kind: 'pause', detail: { adSetId: 's1' } })).ok, true);
  assert.equal((await g({ orgId: 'org1', kind: 'budget_raise', amountPaise: 20000, previousPaise: 10000, detail: { adSetId: 's3' } })).ok, true);
  assert.equal((await g({ orgId: 'org1', kind: 'activate', amountPaise: 10000, detail: { adSetId: 's3' } })).ok, false, 'turning it on is checked');
  assert.equal((await g({ orgId: 'org1', kind: 'activate', amountPaise: 100.5, detail: { adSetId: 's3' } })).ok, false, 'paise only');
  assert.equal((await g({ orgId: 'org1', kind: 'activate', amountPaise: 100 })).ok, false, 'no adSetId');
  assert.equal((await g({ orgId: 'org1', kind: 'something', amountPaise: 100, detail: { adSetId: 's1' } })).ok, false, 'unknown kind');
});

test('budget: the real ads client refuses an activation the ledger cannot pay for, and sends nothing', async () => {
  const db = await ledgerOrg({ ticketToday: 100000 });
  const ref = { spend: '0', budget: 50000 };
  const f = graph(ref);
  const { ads: client } = guardedHands(db, { fetch: f, getToken: async () => 'T', now: () => NOW });
  const r = await client.activate('org1', { opId: 'act-1', adId: 'a2' });
  assert.equal(r.status, 'refused'); assert.equal(r.code, 'BUDGET_REFUSED');
  assert.equal(writes(f).length, 0);
});

// ── recordActual and the watch ──

test('actual spend: several readings in a day leave one ledger figure, the latest', async () => {
  const db = await ledgerOrg({ before: 0 });
  const rec = makeRecordActual(db, { now: () => NOW });
  for (const [h, paise] of [[0, 20000], [2, 35000], [4, 35000], [6, 41000]]) {
    await rec({ orgId: 'org1', date: '2026-12-22', spendPaise: paise, byCampaign: [], atMs: NOW + h * HOUR, opId: `actual:slot${h}` });
  }
  const month = db.raw(L.LEDGER_MONTHS_COL, 'org1__202612');
  assert.equal(month.byKind.ads, 41000);
  assert.equal(month.byDay['2026-12-22'], 41000);
  assert.equal(month.countedPaise, 41000);
  const entry = db.raw(L.LEDGER_COL, L.entryDocId('org1', adsActualOpId('2026-12-22')));
  assert.equal(entry.state, 'actual'); assert.equal(entry.kind, 'ads'); assert.equal(entry.amountPaise, 41000);
  assert.equal(db.raw(ADS_SPEND, 'org1__2026-12-22').spendPaise, 41000, 'marketing_ads_spend still written');
  // next IST day is a new entry
  await rec({ orgId: 'org1', spendPaise: 5000, byCampaign: [], atMs: NOW + 24 * HOUR });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'org1__202612').byKind.ads, 46000);
  await assert.rejects(() => rec({ orgId: 'org1', spendPaise: 10.5, atMs: NOW }), /paise/);
});

test('allowance: today\'s recorded ad spend is not taken off twice', async () => {
  const db = await ledgerOrg();
  const org = (await db.collection('organisations').doc('org1').get()).data();
  const allowance = makeDailyAllowance(db, { now: () => NOW });
  assert.equal(await allowance({ orgId: 'org1', date: '2026-12-22' }), 120000);
  await makeRecordActual(db)({ orgId: 'org1', date: '2026-12-22', spendPaise: 100000, byCampaign: [], atMs: NOW });
  // The ledger's own "left for ads today" is now net of the 100,000 already spent ...
  assert.equal((await L.ledgerPosition(db, { org, orgId: 'org1', nowMs: NOW })).adsLeftTodayPaise, 20000);
  // ... but the watch compares the day's TOTAL spend, so the allowance it gets is the day's gross share.
  assert.equal(await allowance({ orgId: 'org1', date: '2026-12-22', atMs: NOW }), 120000);
  const a = await adsAllowance(db, { org, orgId: 'org1', nowMs: NOW });
  assert.equal(a.adsTodayPaise, 100000); assert.equal(a.monthRoomPaise, 1200000); assert.equal(a.daysLeft, 10);
  // Spending past the share does not move the gross figure (no clamp to zero hides the overshoot).
  await makeRecordActual(db)({ orgId: 'org1', spendPaise: 150000, byCampaign: [], atMs: NOW + HOUR });
  assert.equal(await allowance({ orgId: 'org1', atMs: NOW + HOUR }), 120000);
  // Other money spent today still comes off.
  await L.commit(db, { org, orgId: 'org1', opId: 'ticket-today', kind: 'ticket', amountPaise: 30000, atMs: NOW });
  assert.equal(await allowance({ orgId: 'org1', atMs: NOW + HOUR }), 90000);
});

test('watch with the real hooks: spend inside the ledger share runs on; no double subtraction', async () => {
  const db = await ledgerOrg();
  const ref = { spend: '1000.00' }; // 100,000 paise, under 120,000
  const f = graph(ref);
  const guards = makeMarketingGuards(db, { now: () => NOW });
  const client = makeAdsClient({ db, fetch: f, getToken: async () => 'T', budgetGuard: guards.budgetGuard, contentGuard: guards.contentGuard, now: () => NOW });
  const r = await watchOrg('org1', { db, client, recordActual: guards.recordActual, dailyAllowance: guards.dailyAllowance, now: () => NOW });
  assert.equal(r.recorded, 'ok');
  assert.equal(r.allowancePaise, 120000, 'gross share, not 120,000 - 100,000');
  assert.equal(r.action, 'none');
  assert.equal(writes(f).length, 0);
});

test('watch with the real hooks: pauses once real spend passes the ledger allowance, across readings', async () => {
  const db = await ledgerOrg();
  const ref = { spend: '600.00' };
  const f = graph(ref);
  await saveMetaAdsToken(db, KEY, 'org1', 'EAAB-system-user-token-for-tests');
  setAdsWatchHooks(makeMarketingGuards(db, { now: () => NOW }));
  try {
    let t = NOW;
    const first = await runAdsWatch({ db, fetch: f, key: KEY, now: () => t });
    assert.equal(first[0].action, 'none');
    ref.spend = '1300.00'; t = NOW + 2 * HOUR; // 130,000 > 120,000
    const second = await runAdsWatch({ db, fetch: f, key: KEY, now: () => t });
    assert.equal(second[0].action, 'paused'); assert.equal(second[0].why, 'over_daily_allowance');
    assert.equal(second[0].allowancePaise, 120000);
    assert.deepEqual(writes(f).map((w) => w.url.split('/').pop()), ['c1']);
    // the ledger holds the day's latest figure once
    assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'org1__202612').byKind.ads, 130000);
  } finally {
    setAdsWatchHooks({ recordActual: null, dailyAllowance: null, budgetGuard: null, contentGuard: null });
  }
});

test('hands: posts and WhatsApp get the real content guard', async () => {
  const db = await orgDb({ posting: { mode: 'dry' }, whatsapp: { mode: 'dry', dailyCap: 5, sendUrl: 'https://example.com/wa' } });
  const h = guardedHands(db, { fetch: async () => { throw new Error('no network in tests'); }, now: () => NOW });
  const bad = await h.createPost('org1', { opId: 'p1', platforms: ['instagram'], caption: 'Guaranteed returns on every plot', mediaUrl: 'https://example.com/a.jpg' });
  assert.equal(bad.code, 'CONTENT_REFUSED'); assert.match(bad.reason, /promise "Guaranteed"/);
  const ok = await h.createPost('org1', { opId: 'p2', platforms: ['instagram'], caption: 'Homes near Perundurai', mediaUrl: 'https://example.com/a.jpg' });
  assert.equal(ok.status, 'dry'); assert.equal(ok.reason, null, 'guarded, so no "no guard" note');
  const wa = await h.sendWhatsapp('org1', { opId: 'w1', templateName: 'new_listing', parameters: ['Plots at 50% off'], phone: '+919800000000' });
  assert.equal(wa.code, 'CONTENT_REFUSED');
});
