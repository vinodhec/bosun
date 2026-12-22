// Flat marketing plan (founder 22 Dec 2026): from fromDate (IST) marketing AI calls are recorded and
// still count toward the monthly ceiling, but the wallet is not debited. Orgs without the setting
// keep per-call billing exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import { flatMarketingPlan } from '../../shared/billing.js';
import { settleMarketing, handleMarketing } from '../../handlers/marketingAgent.js';

const PLAN = { type: 'flat', monthlyFeePaise: 1670000, fromDate: '2027-01-01' };
const BEFORE = Date.parse('2026-12-31T18:29:00Z'); // 31 Dec 23:59 IST
const ON = Date.parse('2026-12-31T18:30:00Z'); // 1 Jan 00:00 IST
// About Rs 9 at the current multipliers: enough to cross the Rs 0.01 accrual line and debit.
const SPEND = { bosunKeyCostUsd: 0.05, byokCostUsd: 0, calls: [{ model: 'x' }] };

function setup(orgExtra = {}) {
  const db = fakeDb();
  db.collection('organisations').doc('o').set({ balance: 5000, marketing: { enabled: true }, ...orgExtra });
  return db;
}

test('flatMarketingPlan: none, before fromDate, on fromDate (IST), bad settings', () => {
  assert.equal(flatMarketingPlan({}, ON), null);
  assert.equal(flatMarketingPlan({ marketingPlan: PLAN }, BEFORE), null);
  assert.deepEqual(flatMarketingPlan({ marketingPlan: PLAN }, ON), { type: 'flat', fromDate: '2027-01-01', monthlyFeePaise: 1670000 });
  assert.equal(flatMarketingPlan({ marketingPlan: { ...PLAN, type: 'per_call' } }, ON), null);
  assert.equal(flatMarketingPlan({ marketingPlan: { ...PLAN, fromDate: '1 Jan 2027' } }, ON), null);
});

test('no plan: the call is billed to the wallet as before', async () => {
  const db = setup();
  const out = await settleMarketing(db, { orgId: 'o', action: 'chat', key: 'c1.t1', spend: SPEND, nowMs: ON });
  assert.ok(out.pricePaise > 0);
  assert.equal(out.chargedPaise, out.pricePaise);
  assert.equal(out.included, false);
  const log = db.raw('usage_meter_log', 'o:marketing_agent:chat:c1.t1');
  assert.ok(log.debitInr > 0);
  assert.equal(log.included, undefined);
  assert.ok(db.raw('organisations', 'o').balance < 5000);
  assert.equal((await db.collection('transactions').where('orgId', '==', 'o').get()).docs.length, 1);
  const usage = db.raw('marketing_usage', 'o__202701');
  assert.ok(usage.billedPaise);
  assert.equal(usage.includedPaise, undefined);
});

test('flat plan before fromDate: still billed per call', async () => {
  const db = setup({ marketingPlan: PLAN });
  const out = await settleMarketing(db, { orgId: 'o', action: 'chat', key: 'c1.t1', spend: SPEND, nowMs: BEFORE });
  assert.equal(out.included, false);
  assert.equal(out.chargedPaise, out.pricePaise);
  assert.ok(db.raw('usage_meter_log', 'o:marketing_agent:chat:c1.t1').debitInr > 0);
  assert.ok(db.raw('organisations', 'o').balance < 5000);
  assert.ok(db.raw('marketing_usage', 'o__202612').billedPaise);
});

test('flat plan on or after fromDate: recorded as included, no debit, no wallet change', async () => {
  const db = setup({ marketingPlan: PLAN });
  const out = await settleMarketing(db, { orgId: 'o', action: 'chat', key: 'c1.t1', spend: SPEND, nowMs: ON });
  assert.equal(out.included, true);
  assert.equal(out.chargedPaise, 0);
  const log = db.raw('usage_meter_log', 'o:marketing_agent:chat:c1.t1');
  assert.equal(log.debitInr, 0);
  assert.equal(log.included, true);
  assert.equal(log.includedPaise, out.pricePaise);
  const org = db.raw('organisations', 'o');
  assert.equal(org.balance, 5000);
  assert.equal(org.marketingAccrualPaise, undefined);
  assert.equal((await db.collection('transactions').where('orgId', '==', 'o').get()).docs.length, 0);
  const usage = db.raw('marketing_usage', 'o__202701');
  assert.ok(usage.includedPaise);
  assert.equal(usage.billedPaise, undefined);
  // Same key again: idempotent.
  assert.equal((await settleMarketing(db, { orgId: 'o', action: 'chat', key: 'c1.t1', spend: SPEND, nowMs: ON })).alreadyBilled, true);
});

test('flat plan in force: the monthly ceiling still stops AI calls', async () => {
  const db = setup({ marketingPlan: { ...PLAN, fromDate: '2020-01-01' }, marketing: { enabled: true, capPaise: 300000 } });
  const month = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');
  db.collection('marketing_usage').doc(`o__${month}`).set({ includedPaise: 300000 });
  const r = await handleMarketing({ db, body: { orgId: 'o', action: 'chat', chatId: 'c', turnId: 't', message: 'hi' } });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'MONTHLY_CAP');
  assert.equal(r.json.status.state, 'stopped');
});
