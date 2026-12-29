// The autopilot wake: claim, look, think, validate, limits, act (dry/live), chase, write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import * as R from '../../utils/marketingRun.js';
import { runAutopilotSlot } from '../../handlers/marketingAutopilot.js';

const NOW = Date.parse('2027-01-05T03:00:00Z'); // 08:30 IST, 5 Jan 2027
const DATE = '2027-01-05';
const HOUR = 3600 * 1000;

function fakeBoard({ items = [], asOf = NOW, failOps = {} } = {}) {
  const calls = [];
  const ok = (op, extra = {}) => async (p) => {
    calls.push({ op, ...p });
    if (failOps[op]) return { ok: false, status: failOps[op].status, error: failOps[op].error };
    return { ok: true, status: 200, ...extra };
  };
  return {
    calls,
    upsertGoal: ok('upsert_goal'),
    upsertItem: ok('upsert_item', { created: true }),
    addUpdate: ok('add_update', { added: true }),
    linkDev: ok('link_dev'),
    async listItemsSince(since) {
      calls.push({ op: 'list', since });
      return { ok: true, items, goals: [], asOf };
    },
  };
}

const spend = (usd = 0.01) => ({ bosunKeyCostUsd: usd, byokCostUsd: 0, calls: [{ model: 'fable' }] });
const task = (o = {}) => ({
  goalId: 'G1', slug: 'expired-owner-calls', title: 'Call 20 expired plot owners',
  why: 'Expired owners already trusted us once; a call brings some back to post again.',
  steps: ['Open the list', 'Call each owner', 'Note who agrees'], dueTime: '17:30', minutes: 60, proofRequired: true, ...o,
});
const thinker = (tasks, extra = {}) => {
  const seen = [];
  const fn = async (args) => {
    seen.push(args);
    return { text: typeof tasks === 'string' ? tasks : JSON.stringify({ tasks, note: 'test plan' }), spend: spend(), ...extra };
  };
  fn.seen = seen;
  return fn;
};

function setup(mode = 'live', orgExtra = {}) {
  const db = fakeDb();
  db.collection('organisations').doc('o').set({
    balance: 5000,
    marketing: { enabled: true, dataUrl: 'https://cust.test/api/marketing-data', autopilot: { mode, goalSeed: 'maadiveedu', assignees: [{ key: 'vignesh', name: 'Vignesh', uid: 'uid-v' }] } },
    ...orgExtra,
  });
  return db;
}
const run = (db, slot, deps) => R.runForOrg(db, 'o', { slot, deps: { secrets: {}, keys: {}, nowMs: NOW, ...deps } });

// ── Pure pieces ──

test('checkClaims flags prices, offers, discounts and promises; allow-listed phrases pass', () => {
  assert.equal(R.checkClaims('Call 20 owners whose listings expired').ok, true);
  assert.equal(R.checkClaims('Tell them it is zero brokerage').ok, true);
  for (const bad of ['Only Rs 99 to post', 'Post for ₹149', 'Price 45 lakh', 'Free listing this week', '50% off for owners',
    'Use coupon NEW', 'Guaranteed buyers', 'Verified plots only', 'Trusted by 10,000 owners', 'Best price in Thanjavur', 'Limited time offer', '2,500/- only', 'No.1 site']) {
    assert.equal(R.checkClaims(bad).ok, false, bad);
  }
  assert.equal(R.checkClaims('Listing costs Rs 149', ['Rs 149']).ok, true);
  assert.equal(R.checkClaims('Listing costs Rs 1490', ['Rs 149']).ok, false);
  assert.deepEqual(R.checkClaims('Free and 10% off').hits.map((h) => h.kind).sort(), ['discount', 'offer']);
});

test('validateTask accepts a clean task and fills the stable externalId and due time', () => {
  const ctx = { orgId: 'o', goalIds: new Set(['G1']), assignees: R.DEFAULT_ASSIGNEES, date: DATE, nowMs: NOW, allowedClaims: [] };
  const v = R.validateTask(task(), ctx);
  assert.equal(v.ok, true);
  assert.equal(v.task.externalId, `o:G1:expired-owner-calls:${DATE}`);
  assert.equal(v.task.dueAt, Date.parse('2027-01-05T12:00:00Z'));
  assert.equal(v.task.assignee.name, 'Vignesh');
  assert.deepEqual(v.task.steps, ['1. Open the list', '2. Call each owner', '3. Note who agrees']);
});

test('validateTask drops anything off-shape', () => {
  const ctx = { orgId: 'o', goalIds: new Set(['G1']), assignees: R.DEFAULT_ASSIGNEES, date: DATE, nowMs: NOW, allowedClaims: [] };
  const reason = (o) => R.validateTask(o, ctx).reason;
  assert.equal(reason(null), 'not-an-object');
  assert.equal(reason(task({ goalId: 'G9' })), 'goalId-not-open');
  assert.equal(reason(task({ slug: 'Bad Slug' })), 'slug');
  assert.equal(reason(task({ title: 'x' })), 'title');
  assert.equal(reason(task({ steps: [] })), 'steps-count');
  assert.equal(reason(task({ steps: [1, 2] })), 'steps-text');
  assert.equal(reason(task({ dueTime: '5pm' })), 'dueTime');
  assert.equal(reason(task({ dueTime: '07:00' })), 'due-in-past');
  assert.equal(reason(task({ minutes: 1.5 })), 'minutes');
  assert.equal(reason(task({ minutes: 600 })), 'minutes');
  assert.equal(reason(task({ proofRequired: 'yes' })), 'proofRequired');
  assert.equal(reason(task({ assignee: 'sagul' })), 'assignee');
  assert.equal(reason(task({ price: 1 })), 'unknown-fields:price');
  assert.match(reason(task({ title: 'Offer free listing to owners' })), /^claim:/);
});

test('applyDayLimits: 8 new items and 240 minutes a day per assignee, counting earlier wakes', () => {
  const a = { key: 'vignesh' };
  const mk = (i, minutes) => ({ externalId: `x${i}`, assignee: a, minutes });
  const r1 = R.applyDayLimits(Array.from({ length: 9 }, (_, i) => mk(i, 10)));
  assert.equal(r1.accepted.length, 8);
  assert.equal(r1.refused[0].reason, 'limit:8-new-items-a-day');
  const r2 = R.applyDayLimits([mk(1, 100), mk(2, 100), mk(3, 100)]);
  assert.equal(r2.accepted.length, 2);
  assert.equal(r2.refused[0].reason, 'limit:240-minutes-a-day');
  // An update of an item planned earlier does not count as new and replaces its minutes.
  const r3 = R.applyDayLimits([mk(1, 200)], { x1: { assignee: 'vignesh', minutes: 100 }, x2: { assignee: 'vignesh', minutes: 40 } });
  assert.equal(r3.accepted.length, 1);
  assert.equal(r3.planned.x1.minutes, 200);
  // Another assignee has their own budget.
  const r4 = R.applyDayLimits([{ externalId: 'y', assignee: { key: 'priya' }, minutes: 240 }], { x1: { assignee: 'vignesh', minutes: 240 } });
  assert.equal(r4.accepted.length, 1);
});

test('parsePlanJson tolerates a fence and rejects junk', () => {
  assert.deepEqual(R.parsePlanJson('```json\n{"tasks":[]}\n```'), { tasks: [] });
  assert.equal(R.parsePlanJson('no json here'), null);
  assert.equal(R.parsePlanJson('{"tasks": [}'), null);
});

test('autopilotConfig: off by default, Vignesh by default, board URL from the data URL origin', () => {
  const c = R.autopilotConfig({ marketing: { dataUrl: 'https://cust.test/api/x' } });
  assert.equal(c.mode, 'off');
  assert.equal(c.assignees[0].name, 'Vignesh');
  assert.equal(c.boardBaseUrl, 'https://cust.test');
  assert.equal(R.autopilotConfig({ marketing: { autopilot: { mode: 'yes' } } }).mode, 'off');
});

// ── The wake ──

test('mode off (and no setting at all) does nothing', async () => {
  const db = setup('off');
  const board = fakeBoard();
  assert.equal((await run(db, '0830', { board, think: thinker([task()]) })).skipped, 'mode-off');
  assert.equal(board.calls.length, 0);
  assert.equal(db.raw(R.RUNS_COL, `o__${DATE}__0830`), undefined);
});

test('low wallet balance skips the org', async () => {
  const db = setup('live', { balance: 10 });
  assert.equal((await run(db, '0830', { board: fakeBoard(), think: thinker([task()]) })).skipped, 'low-balance');
});

test('the claim makes a repeated trigger for the same slot and day a no-op', async () => {
  const db = setup('live');
  const board = fakeBoard();
  const think = thinker([task()]);
  const a = await run(db, '0830', { board, think });
  assert.equal(a.status, 'done');
  const b = await run(db, '0830', { board, think });
  assert.equal(b.skipped, 'already-claimed');
  assert.equal(b.opId, `o:0830:${DATE}`);
  assert.equal(think.seen.length, 1);
  assert.equal(board.calls.filter((c) => c.op === 'upsert_item').length, 1);
});

test('live: goals first, then the item with the stable key; minutes stay on our side', async () => {
  const db = setup('live');
  const board = fakeBoard();
  await run(db, '0830', { board, think: thinker([task()]) });
  const ops = board.calls.map((c) => c.op);
  assert.deepEqual(ops, ['list', 'upsert_goal', 'upsert_goal', 'upsert_goal', 'upsert_goal', 'upsert_goal', 'upsert_item']);
  const item = board.calls.find((c) => c.op === 'upsert_item');
  assert.equal(item.externalId, `o:G1:expired-owner-calls:${DATE}`);
  assert.equal(item.assigneeName, 'Vignesh');
  assert.equal(item.assigneeUid, 'uid-v');
  assert.equal(item.minutes, undefined);
  assert.equal(item.steps[0], '1. Open the list');
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.equal(rec.status, 'done');
  assert.equal(rec.mode, 'live');
  assert.equal(rec.opsSent.length, 6);
  assert.equal(rec.wouldSend.length, 0);
  // Goals are marked synced, so the next wake does not resend them.
  const board2 = fakeBoard();
  await run(db, '1300', { board: board2, think: thinker([]), nowMs: NOW + 4.5 * HOUR });
  assert.equal(board2.calls.filter((c) => c.op === 'upsert_goal').length, 0);
});

test('dry: no board writes; the would-be ops are on the run record', async () => {
  const db = setup('dry');
  const board = fakeBoard();
  const r = await run(db, '0830', { board, think: thinker([task()]) });
  assert.equal(r.mode, 'dry');
  assert.deepEqual(board.calls.map((c) => c.op), ['list']);
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.equal(rec.opsSent.length, 0);
  assert.equal(rec.wouldSend.filter((o) => o.op === 'upsert_goal').length, 5);
  const item = rec.wouldSend.find((o) => o.op === 'upsert_item');
  assert.equal(item.externalId, `o:G1:expired-owner-calls:${DATE}`);
  assert.equal(item.minutes, 60);
});

test('invalid tasks are dropped and logged; a non-JSON reply is recorded', async () => {
  const db = setup('live');
  const board = fakeBoard();
  await run(db, '0830', { board, think: thinker([task(), task({ slug: 'free-offer', title: 'Tell owners about the free offer' }), task({ goalId: 'G7', slug: 'x-y-z' }), 'not a task']) });
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.equal(board.calls.filter((c) => c.op === 'upsert_item').length, 1);
  assert.deepEqual(rec.dropped.map((d) => d.reason.split(':')[0]), ['claim', 'goalId-not-open', 'not-an-object']);

  const db2 = setup('live');
  await run(db2, '0830', { board: fakeBoard(), think: thinker('Sorry, I cannot help with that.') });
  assert.equal(db2.raw(R.RUNS_COL, `o__${DATE}__0830`).dropped[0].reason, 'reply-not-json');
});

test('day limits hold across wakes', async () => {
  const db = setup('live');
  const board = fakeBoard();
  const many = Array.from({ length: 6 }, (_, i) => task({ slug: `calls-batch-${i}`, minutes: 20 }));
  await run(db, '0830', { board, think: thinker(many) });
  const more = Array.from({ length: 4 }, (_, i) => task({ slug: `more-calls-${i}`, minutes: 20 }));
  await run(db, '1300', { board, think: thinker(more), nowMs: NOW + 4.5 * HOUR });
  assert.equal(board.calls.filter((c) => c.op === 'upsert_item').length, 8);
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__1300`);
  assert.equal(rec.opsRefused.filter((o) => o.reason === 'limit:8-new-items-a-day').length, 2);
  // A new day starts a fresh budget.
  const next = await run(db, '0830', { board, think: thinker([task({ slug: 'next-day-calls' })]), nowMs: NOW + 24 * HOUR });
  assert.equal(next.planned, 1);
});

test('a board refusal is recorded with its reason and does not use up the day budget', async () => {
  const db = setup('live');
  const board = fakeBoard({ failOps: { upsert_item: { status: 404, error: 'unknown_goal' } } });
  await run(db, '0830', { board, think: thinker([task()]) });
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.deepEqual(rec.opsRefused.map((o) => [o.op, o.reason, o.status]), [['upsert_item', 'unknown_goal', 404]]);
  assert.deepEqual(db.raw(R.STATE_COL, 'o').day.planned.live, {});
});

test('chasing: one reminder a day per past-due item; blocked over 24 h is listed', async () => {
  const items = [
    { itemId: 'late', kind: 'person', title: 'Call owners', status: 'todo', dueAt: NOW - 2 * HOUR, updatedAtMs: NOW - 30 * HOUR, steps: [] },
    { itemId: 'ontime', kind: 'person', title: 'Later', status: 'doing', dueAt: NOW + 10 * HOUR, updatedAtMs: NOW - HOUR },
    { itemId: 'finished', kind: 'person', title: 'Done', status: 'done', dueAt: NOW - 5 * HOUR, updatedAtMs: NOW - HOUR },
    { itemId: 'stuck', kind: 'person', title: 'Meta account', status: 'blocked', blockedReason: 'needs card', dueAt: NOW + HOUR, updatedAtMs: NOW - 30 * HOUR },
    { itemId: 'stuck-new', kind: 'person', title: 'New block', status: 'blocked', updatedAtMs: NOW - HOUR },
  ];
  const db = setup('live');
  const board = fakeBoard({ items });
  await run(db, '0830', { board, think: thinker([]) });
  const chases = board.calls.filter((c) => c.op === 'add_update');
  assert.deepEqual(chases.map((c) => c.itemId), ['late']);
  assert.equal(chases[0].updateId, `bosun-chase-${DATE}`);
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.deepEqual(rec.blocked.map((b) => [b.itemId, b.blockedForHours]), [['stuck', 30]]);

  // Same day, next wake: nothing changed on the board, no second reminder.
  const board2 = fakeBoard({ items: [] });
  await run(db, '1300', { board: board2, think: thinker([]), nowMs: NOW + 4.5 * HOUR });
  assert.equal(board2.calls.filter((c) => c.op === 'add_update').length, 0);
  // Next day: reminded again with that day's key; the other item is now past due too.
  const board3 = fakeBoard({ items: [] });
  await run(db, '0830', { board: board3, think: thinker([]), nowMs: NOW + 24 * HOUR });
  const c3 = board3.calls.filter((c) => c.op === 'add_update');
  assert.deepEqual(c3.map((c) => [c.itemId, c.updateId]), [['late', 'bosun-chase-2027-01-06'], ['ontime', 'bosun-chase-2027-01-06']]);
});

test('cursor: starts at 0, then moves to the board asOf', async () => {
  const db = setup('live');
  const b1 = fakeBoard({ asOf: NOW - 1000 });
  await run(db, '0830', { board: b1, think: thinker([]) });
  assert.equal(b1.calls[0].since, 0);
  assert.equal(db.raw(R.STATE_COL, 'o').cursorMs, NOW - 1000);
  const b2 = fakeBoard({ asOf: NOW + 4 * HOUR });
  await run(db, '1300', { board: b2, think: thinker([]), nowMs: NOW + 4.5 * HOUR });
  assert.equal(b2.calls[0].since, NOW - 1000);
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__1300`);
  assert.deepEqual(rec.cursor, { from: NOW - 1000, to: NOW + 4 * HOUR });
});

test('cost is recorded as included usage, the wallet is not touched; a decision-log record is written', async () => {
  const db = setup('live');
  await run(db, '0830', { board: fakeBoard(), think: thinker([task()]) });
  const log = db.raw('usage_meter_log', `o:${R.SERVICE}:run:o:0830:${DATE}`);
  assert.equal(log.debitInr, 0);
  assert.equal(log.included, true);
  assert.ok(log.pricePaise > 0);
  assert.equal(db.raw('organisations', 'o').balance, 5000);
  assert.equal((await db.collection('transactions').where('orgId', '==', 'o').get()).docs.length, 0);
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.equal(rec.cost.pricePaise, log.pricePaise);
  const decisions = (await db.collection('marketing_decisions').where('orgId', '==', 'o').get()).docs.map((d) => d.data());
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].status, 'record');
  assert.match(decisions[0].text, /Autopilot 08:30 run/);
});

test('at the monthly AI ceiling the planning call is skipped, but chasing still runs', async () => {
  const db = setup('live');
  db.collection('marketing_usage').doc('o__202701').set({ includedPaise: 300000 });
  const think = thinker([task()]);
  const items = [{ itemId: 'late', kind: 'person', title: 'Call', status: 'todo', dueAt: NOW - HOUR, updatedAtMs: NOW - HOUR }];
  const board = fakeBoard({ items });
  await run(db, '0830', { board, think });
  assert.equal(think.seen.length, 0);
  assert.equal(board.calls.filter((c) => c.op === 'add_update').length, 1);
  assert.match(db.raw(R.RUNS_COL, `o__${DATE}__0830`).note, /ceiling/);
});

test('the think call gets the open goals and the default assignee in its prompt', async () => {
  const db = setup('live');
  const think = thinker([]);
  await run(db, '0830', { board: fakeBoard(), think });
  const p = think.seen[0].prompt;
  assert.match(p, /G1 Owners posting themselves/);
  assert.match(p, /vignesh \(Vignesh\)/);
  assert.match(p, /next target 20 a week \(stretch 30\) by 2027-03-31/);
});

test('the scheduled slot runs only orgs in dry or live mode', async () => {
  const db = setup('dry');
  db.collection('organisations').doc('p').set({ balance: 5000, marketing: { autopilot: { mode: 'off' } } });
  db.collection('organisations').doc('q').set({ balance: 5000 });
  const out = await runAutopilotSlot(db, '0830', { board: fakeBoard(), think: thinker([]), secrets: {}, keys: {}, nowMs: NOW, fetchNumbers: async () => ({ ok: true }) });
  assert.deepEqual(out.map((r) => r.orgId), ['o']);
  assert.equal(out[0].status, 'done');
});

// ── Work already on the board ──

// The 9 seeded items and the 5 tasks the first dry run (23 Dec 2026) re-issued, as recorded.
const SEEDED = [
  ['G0', 'open-board-first-tick', 'Open the Work board on your phone and tick this item'],
  ['G0', 'meta-business-partner-pages', 'Meta Business: add Bosun as a partner and connect the Instagram account and Facebook Page'],
  ['G0', 'meta-ad-account-limit', 'Meta ad account: payment card and a Rs 60,000 account spending limit'],
  ['G0', 'whatsapp-business-number', 'WhatsApp Business: a new number and business verification'],
  ['G0', 'whatsapp-templates', 'WhatsApp templates: submit the first message templates for approval'],
  ['G1', 'expired-owner-calls', 'Call the 100 expired plot owners, 20 a day'],
  ['G1', 'rescue-calls-half-done', 'Rescue calls: owners stuck at OTP or a half-done listing'],
  ['G1', 'thanjavur-owner-calls', '10 calls to Thanjavur owners who posted themselves: how did you find us'],
  ['G4', 'tried-to-pay-calls', 'Call the 62 people who tried to pay and did not'],
].map(([goalId, slug, title]) => ({
  itemId: `ext_${slug}`, externalId: `o:${goalId}:${slug}:seed-2026-12-22`, goalId, slug, title, kind: 'person', status: 'todo',
  assigneeName: 'Vignesh', assigneeUid: 'uid-v', dueAt: NOW + 48 * HOUR, updatedAtMs: NOW - 10 * HOUR, steps: [],
}));
const REISSUED = [
  ['G0', 'open-work-board-phone', 'Open the Work board on your phone', 'open-board-first-tick'],
  ['G1', 'rescue-stuck-owners', 'Call owners stuck while posting', 'rescue-calls-half-done'],
  ['G1', 'expired-owner-calls', 'Call today’s batch of expired plot owners', 'expired-owner-calls'],
  ['G4', 'payment-attempt-calls', 'Call a batch of people who could not complete payment', 'tried-to-pay-calls'],
  ['G0', 'connect-meta-business', 'Connect Meta Business assets', 'meta-business-partner-pages'],
];
const FRESH = [
  ['G1', 'temple-notice-board', 'Put up a notice at the Kumbakonam temple office'],
  ['G1', 'coimbatore-broker-visit', 'Visit three plot layout offices in Coimbatore'],
  ['G3', 'chennai-photo-refresh', 'Take new photos of ten Chennai plots'],
  ['G0', 'google-business-profile', 'Google Business Profile: claim the listing for the office'],
];
const itemOps = (board) => board.calls.filter((c) => c.op === 'upsert_item');

test('duplicateOf: every re-issued task of the first dry run maps to its seeded item; new work and the seeds themselves do not', () => {
  const dup = (goalId, slug, title, items = SEEDED) => R.duplicateOf({ goalId, slug, title, externalId: `o:${goalId}:${slug}:${DATE}` }, items)?.slug ?? null;
  for (const [g, slug, title, seed] of REISSUED) assert.equal(dup(g, slug, title), seed, slug);
  for (const [g, slug, title] of FRESH) assert.equal(dup(g, slug, title), null, slug);
  for (const it of SEEDED) assert.equal(dup(it.goalId, it.slug, it.title, SEEDED.filter((x) => x !== it)), null, it.slug);
  // Same title under a new slug; another goal is other work; a developer item is not person work.
  assert.equal(dup('G1', 'phone-round', 'Call the 100 expired plot owners, 20 a day!'), 'expired-owner-calls');
  assert.equal(dup('G2', 'expired-owner-calls', 'Call expired owners'), null);
  assert.equal(dup('G1', 'expired-owner-calls', 'Call expired owners', [{ ...SEEDED[5], kind: 'dev' }]), null);
});

for (const mode of ['dry', 'live']) {
  test(`${mode}: work with an open or blocked item is dropped with a reason; new work goes through`, async () => {
    const db = setup(mode);
    const items = SEEDED.map((it) => (it.slug === 'meta-business-partner-pages' ? { ...it, status: 'blocked', blockedReason: 'no login' } : it));
    const board = fakeBoard({ items });
    const tasks = [...REISSUED, FRESH[0]].map(([goalId, slug, title]) => task({ goalId, slug, title, minutes: 20 }));
    await run(db, '0830', { board, think: thinker(tasks) });
    const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
    const sent = mode === 'live' ? itemOps(board) : rec.wouldSend.filter((o) => o.op === 'upsert_item');
    assert.deepEqual(sent.map((o) => o.externalId), [`o:G1:temple-notice-board:${DATE}`]);
    assert.deepEqual(rec.dropped.map((d) => d.reason), REISSUED.map(([g, , , seed]) => `already-on-board(${seed === 'meta-business-partner-pages' ? 'blocked' : 'todo'}):o:${g}:${seed}:seed-2026-12-22`));
  });
}

test('a finished item does not block the same work; yesterday\'s open item does; today\'s own item is updated unless blocked', async () => {
  const at = (date, status) => ({ ...SEEDED[5], externalId: `o:G1:expired-owner-calls:${date}`, status });
  const go = async (item) => {
    const board = fakeBoard({ items: [item] });
    await run(setup('live'), '0830', { board, think: thinker([task()]) });
    return itemOps(board).map((o) => o.externalId);
  };
  const id = `o:G1:expired-owner-calls:${DATE}`;
  assert.deepEqual(await go(at('2027-01-04', 'done')), [id]);
  assert.deepEqual(await go(at('2027-01-04', 'doing')), []);
  assert.deepEqual(await go(at(DATE, 'todo')), [id]);
  assert.deepEqual(await go(at(DATE, 'blocked')), []);
});

test('the prompt names each open item by id; a note goes to that item only, once, and is claim-checked', async () => {
  const db = setup('live');
  const byHand = { itemId: 'hand1', externalId: null, goalId: 'G1', kind: 'person', title: 'Typed in by hand', status: 'todo', updatedAtMs: 1 };
  const board = fakeBoard({ items: [...SEEDED, byHand] });
  const ref = SEEDED[5].externalId;
  const think = thinker(JSON.stringify({ tasks: [], updates: [
    { item: ref, text: 'Start with the Chennai owners.' }, { item: 'hand1', text: 'The list is attached.' },
    { item: 'o:G1:made-up:x', text: 'Hello there' }, { item: SEEDED[6].externalId, text: 'Tell them it is free' },
  ] }));
  await run(db, '0830', { board, think });
  assert.ok(think.seen[0].prompt.includes(`- id ${ref} [todo] Call the 100 expired plot owners`));
  assert.ok(think.seen[0].prompt.includes('- id hand1 [todo] Typed in by hand'));
  const notes = board.calls.filter((c) => c.op === 'add_update');
  assert.deepEqual(notes.map((n) => [n.itemId, n.updateId]), [['ext_expired-owner-calls', `bosun-note-${DATE}`], ['hand1', `bosun-note-${DATE}`]]);
  assert.equal(itemOps(board).length, 0);
  assert.deepEqual(db.raw(R.RUNS_COL, `o__${DATE}__0830`).dropped.map((d) => d.reason.split(':')[0]), ['update-item-not-open', 'claim']);
});

test('when the board cannot be read, nothing new is planned', async () => {
  const db = setup('live');
  const board = { ...fakeBoard(), listItemsSince: async () => ({ ok: false, status: 500, error: 'read_failed' }) };
  const think = thinker([task()]);
  assert.equal((await run(db, '0830', { board, think })).status, 'done-with-errors');
  assert.equal(think.seen.length, 0);
  assert.equal(itemOps(board).length, 0);
  assert.match(db.raw(R.RUNS_COL, `o__${DATE}__0830`).note, /could not be read/);
});

// ── Config check ──

test('configProblems: needs a board URL (own or from dataUrl) and a uid for every assignee', () => {
  const p = (autopilot, dataUrl) => R.configProblems(R.autopilotConfig({ marketing: { dataUrl, autopilot } }));
  const v = { key: 'vignesh', name: 'Vignesh', uid: 'u' };
  assert.deepEqual(p({ assignees: [v], boardBaseUrl: 'https://cust.test' }), []);
  assert.deepEqual(p({ assignees: [v] }, 'https://cust.test/api/x'), []);
  assert.match(p({ assignees: [v] })[0], /boardBaseUrl missing/);
  assert.deepEqual(p({}, 'https://cust.test/api/x'), ['config: assignee vignesh (Vignesh) has no uid']);
  assert.deepEqual(p({ assignees: [v, { key: 'priya', name: 'Priya' }] }, 'https://cust.test/api/x'), ['config: assignee priya (Priya) has no uid']);
});

test('live without a uid, board URL or secret does not start: no board call, no model call, reasons on the record', async () => {
  const cases = [
    [{ dataUrl: 'https://cust.test/x', autopilot: { mode: 'live', goalSeed: 'maadiveedu' } }, true, /vignesh \(Vignesh\) has no uid/],
    [{ autopilot: { mode: 'live', assignees: [{ key: 'vignesh', name: 'Vignesh', uid: 'u' }] } }, true, /boardBaseUrl missing/],
    [{ dataUrl: 'https://cust.test/x', autopilot: { mode: 'live', assignees: [{ key: 'vignesh', name: 'Vignesh', uid: 'u' }] } }, false, /board-secret-missing/],
  ];
  for (const [marketing, withBoard, why] of cases) {
    const db = setup('live', { marketing });
    const board = fakeBoard();
    const think = thinker([task()]);
    const r = await run(db, '0830', { ...(withBoard ? { board } : {}), think });
    assert.equal(r.status, 'not-configured');
    assert.equal(board.calls.length + think.seen.length, 0);
    const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
    assert.match(rec.errors.join('\n'), why);
    assert.equal(rec.opsSent.length + rec.wouldSend.length, 0);
    const log = (await db.collection('marketing_decisions').where('orgId', '==', 'o').get()).docs[0].data().text;
    assert.match(log, /not started/);
    assert.match(log, why);
  }
});

test('dry with the same gaps still runs and lists them as warnings', async () => {
  const db = setup('dry', { marketing: { dataUrl: 'https://cust.test/x', autopilot: { mode: 'dry', goalSeed: 'maadiveedu' } } });
  const r = await run(db, '0830', { board: fakeBoard(), think: thinker([task()]) });
  assert.equal(r.status, 'done');
  const rec = db.raw(R.RUNS_COL, `o__${DATE}__0830`);
  assert.deepEqual(rec.warnings, ['config: assignee vignesh (Vignesh) has no uid']);
  assert.equal(rec.wouldSend.filter((o) => o.op === 'upsert_item').length, 1);
});

// ── The record always gets written (first live run, 23 Dec 2026) ──

const recOf = (db, slot, date = DATE) => db.raw(R.RUNS_COL, `o__${date}__${slot}`);
const plannedOf = (db) => db.raw(R.STATE_COL, 'o').day.planned.live;
const ID = `o:G1:expired-owner-calls:${DATE}`;
/** Make writes to one collection throw when `when(data)` says so. */
function breakSet(db, coll, when) {
  const real = db.collection.bind(db);
  db.collection = (name) => {
    const c = real(name);
    if (name !== coll) return c;
    return { ...c, doc: (id) => { const ref = c.doc(id); return { ...ref, set: async (data, opts) => { if (when(data)) throw new Error('write refused'); return ref.set(data, opts); } }; } };
  };
}

test('plain: leaves out undefined, keeps everything else storable', () => {
  assert.deepEqual(R.plain({ a: undefined, b: { c: undefined, d: 0 }, e: [1, undefined, [2]], f: null, g: () => 1, h: new URL('https://x.test/') }),
    { b: { d: 0 }, e: [1, null, '[2]'], f: null, h: 'https://x.test/' });
});

test('live: undefined fields in board responses do not break the record', async () => {
  const db = setup('live');
  const items = [{ itemId: 'late', kind: 'person', goalId: 'G4', title: 'Late', status: 'todo', dueAt: NOW - HOUR, updatedAtMs: 1 }];
  const board = fakeBoard({ items });
  board.upsertItem = async () => ({ ok: true, status: 200, itemId: 'ext_1', added: undefined });
  board.addUpdate = async () => ({ ok: false, status: 404, error: undefined });
  const r = await run(db, '0830', { board, think: thinker([task()]) });
  assert.equal(r.status, 'done');
  const rec = recOf(db, '0830');
  assert.equal(rec.status, 'done');
  assert.ok(rec.finishedAtMs);
  assert.deepEqual(rec.opsSent.at(-1), { op: 'upsert_item', key: ID, result: { ok: true, status: 200, itemId: 'ext_1' } });
  assert.equal(rec.opsRefused[0].reason, 'unknown');
  assert.equal(rec.opsRefused[0].itemId, 'late');
});

test('a crash after the first item: the record is failed with the op on it, and the next wake neither repeats the work nor over-fills the day', async () => {
  const db = setup('live');
  const board = fakeBoard();
  let n = 0;
  const upsert = board.upsertItem;
  board.upsertItem = async (p) => { n += 1; if (n === 2) throw new Error('boom'); return upsert(p); };
  const r = await run(db, '0830', { board, think: thinker([task({ minutes: 100 }), task({ slug: 'temple-notice', title: 'Put up a notice at the temple', minutes: 100 })]) });
  assert.equal(r.status, 'failed');
  const rec = recOf(db, '0830');
  assert.equal(rec.status, 'failed');
  assert.match(rec.errors.join(), /boom/);
  assert.deepEqual(rec.opsSent.filter((o) => o.op === 'upsert_item').map((o) => o.key), [ID]);
  assert.match(rec.opsRefused[0].reason, /threw: boom/);
  // Both are held in the plan: the second may have reached the board.
  assert.deepEqual(Object.keys(plannedOf(db)), [ID, `o:G1:temple-notice:${DATE}`]);

  // 13:00: the board shows the first item. A reworded repeat is dropped; new work over 240 minutes is refused.
  const onBoard = { itemId: 'ext_1', externalId: ID, goalId: 'G1', kind: 'person', title: task().title, status: 'todo', dueAt: NOW + 9 * HOUR, updatedAtMs: NOW + 1 };
  const board2 = fakeBoard({ items: [onBoard], asOf: NOW + HOUR });
  await run(db, '1300', { board: board2, nowMs: NOW + 4.5 * HOUR, think: thinker([
    task({ slug: 'call-expired-owners', title: 'Call expired plot owners today' }),
    task({ goalId: 'G3', slug: 'chennai-photo-refresh', title: 'Take new photos of ten Chennai plots', minutes: 60 }),
  ]) });
  assert.equal(itemOps(board2).length, 0);
  const rec2 = recOf(db, '1300');
  assert.equal(rec2.dropped[0].reason, `already-on-board(todo):${ID}`);
  assert.equal(rec2.opsRefused[0].reason, 'limit:240-minutes-a-day');
});

test('the board guard alone is not enough: work already finished, or a repeat too reworded to match, is held only by the plan', async () => {
  const done = { itemId: 'ext_1', externalId: ID, goalId: 'G1', kind: 'person', title: task().title, status: 'done', updatedAtMs: NOW + 1 };
  const reworded = task({ slug: 'phone-round-lapsed', title: 'Ring people with old adverts', minutes: 240 });
  const go = async (db) => {
    const board = fakeBoard({ items: [done] });
    await run(db, '1300', { board, think: thinker([reworded]), nowMs: NOW + 4 * HOUR });
    return itemOps(board).length;
  };
  assert.equal(await go(setup('live')), 1); // no plan saved: the guard lets it through
  const db = setup('live');
  breakSet(db, R.RUNS_COL, (d) => d.finishedAtMs); // the 08:30 record is lost altogether
  await run(db, '0830', { board: fakeBoard(), think: thinker([task()]) });
  assert.equal(await go(db), 0);
});

test('an item is never sent when its place in the plan cannot be saved', async () => {
  const db = setup('live');
  breakSet(db, R.STATE_COL, () => true);
  const board = fakeBoard();
  assert.equal((await run(db, '0830', { board, think: thinker([task()]) })).status, 'failed');
  assert.equal(itemOps(board).length, 0);
  assert.equal(recOf(db, '0830').status, 'failed');
});

test('a timeout keeps the place in the plan; a clear refusal frees it', async () => {
  for (const [status, kept] of [[0, 1], [500, 1], [404, 0]]) {
    const db = setup('live');
    await run(db, '0830', { board: fakeBoard({ failOps: { upsert_item: { status, error: 'x' } } }), think: thinker([task()]) });
    assert.equal(Object.keys(plannedOf(db)).length, kept, String(status));
  }
});

test('when the full record is refused, a bare one is saved as failed with the ops sent', async () => {
  const db = setup('live');
  breakSet(db, R.RUNS_COL, (d) => d.finishedAtMs && !d.partial);
  assert.equal((await run(db, '0830', { board: fakeBoard(), think: thinker([task()]) })).status, 'failed');
  const rec = recOf(db, '0830');
  assert.equal(rec.status, 'failed');
  assert.match(rec.errors.join(), /record: write refused/);
  assert.equal(rec.opsSent.at(-1).key, ID);
});

test('a record left at running is closed by the next wake, keeping its ops; a run that may still be alive is left alone', async () => {
  const db = setup('live');
  const runs = db.collection(R.RUNS_COL);
  const old = { orgId: 'o', status: 'running', opsSent: [{ op: 'upsert_item', key: 'k' }] };
  await runs.doc('o__2027-01-04__1800').set({ ...old, opId: 'o:1800:2027-01-04', claimedAtMs: NOW - 14 * HOUR });
  await runs.doc('fresh').set({ ...old, opId: 'fresh', claimedAtMs: NOW - 60000 });
  await runs.doc('other').set({ ...old, orgId: 'p', opId: 'other', claimedAtMs: NOW - 14 * HOUR });
  await run(db, '0830', { board: fakeBoard(), think: thinker([]) });
  const closed = recOf(db, '1800', '2027-01-04');
  assert.equal(closed.status, 'failed');
  assert.equal(closed.opsSent.length, 1);
  assert.match(closed.errors[0], /never finished/);
  assert.match(recOf(db, '0830').warnings.join(), /1800:2027-01-04 never finished/);
  assert.equal(db.raw(R.RUNS_COL, 'fresh').status, 'running');
  assert.equal(db.raw(R.RUNS_COL, 'other').status, 'running');
});

// ── Due times the person can meet ──

const ist = (s) => Date.parse(`${s}:00+05:30`);

test('meetableDue: 08:30, 13:00 and 18:00, Saturdays and Sundays', () => {
  const due = (at, slot, minutes, dueTime) => new Date(R.meetableDue({ date: at.slice(0, 10), slot, nowMs: ist(at) + 25000, minutes, dueTime }).dueAt + 5.5 * HOUR).toISOString().slice(0, 16);
  // 5 Jan 2027 is a Tuesday.
  assert.equal(due('2027-01-05T08:30', '0830', 60, '17:30'), '2027-01-05T17:30');
  assert.equal(due('2027-01-05T08:30', '0830', 240, '10:00'), '2027-01-05T13:35'); // too tight: 240 + 60 minutes from now
  assert.equal(due('2027-01-05T08:30', '0830', 60, '21:00'), '2027-01-05T18:00');
  assert.equal(due('2027-01-05T13:00', '1300', 60, '16:00'), '2027-01-05T16:00');
  assert.equal(due('2027-01-05T13:00', '1300', 60, '13:30'), '2027-01-05T15:05');
  assert.equal(due('2027-01-05T13:00', '1300', 240, '18:00'), '2027-01-06T18:00'); // 5 hours do not fit
  assert.equal(due('2027-01-05T18:00', '1800', 5, '18:30'), '2027-01-06T18:00');
  assert.equal(due('2027-01-09T18:00', '1800', 25, '18:55'), '2027-01-11T18:00'); // Saturday to Monday
  assert.equal(due('2027-01-10T08:30', '0830', 25, '12:00'), '2027-01-11T18:00'); // Sunday
});

test('the 18:00 wake: today\'s live case (18:30 and 18:55) goes out due the next working day, and counts toward that day', async () => {
  const db = setup('live');
  const at = ist('2026-12-23T18:00') + 25000;
  const board = fakeBoard({ asOf: at });
  const think = thinker([task({ dueTime: '18:30', minutes: 100 }), task({ goalId: 'G3', slug: 'chennai-photos', title: 'Take photos of Chennai plots', dueTime: '18:00', minutes: 100 })]);
  await run(db, '1800', { board, think, nowMs: at });
  assert.deepEqual(itemOps(board).map((o) => o.dueAt), [ist('2026-12-24T18:00'), ist('2026-12-24T18:00')]);
  assert.match(think.seen[0].prompt, /due 2026-12-24 at 18:00 IST/);

  // Next morning 200 of the 240 minutes are taken; the day after, none.
  const more = (o) => thinker([task({ goalId: 'G4', slug: 'layout-office-visit', title: 'Visit three layout offices', minutes: 60, ...o })]);
  const b2 = fakeBoard();
  const t2 = more();
  await run(db, '0830', { board: b2, think: t2, nowMs: ist('2026-12-24T08:30') });
  assert.equal(itemOps(b2).length, 0);
  assert.match(t2.seen[0].prompt, /Planned on an earlier day and still to be done/);
  const b3 = fakeBoard();
  await run(db, '0830', { board: b3, think: more(), nowMs: ist('2026-12-25T08:30') });
  assert.equal(itemOps(b3).length, 1);
  assert.deepEqual(Object.keys(plannedOf(db)), ['o:G4:layout-office-visit:2026-12-25']);
});

test('an evening update of an item planned this morning keeps the due time it had', async () => {
  const db = setup('live');
  const board = fakeBoard();
  await run(db, '0830', { board, think: thinker([task()]) });
  await run(db, '1800', { board, think: thinker([task({ title: 'Call 20 expired plot owners again' })]), nowMs: NOW + 9.5 * HOUR });
  assert.deepEqual(itemOps(board).map((o) => o.dueAt), [ist(`${DATE}T17:30`), ist(`${DATE}T17:30`)]);
});

// ── Escalating a block to the owner ──

const OWNER = { key: 'sagul', name: 'Sagul sir', uid: 'uid-s' };
const REASON = 'Billing & payments opened; blocked by Permissions needed on company-email access (Prepaid ₹3,964.82, no card)';
const T0 = NOW - 78 * HOUR;
const logLine = (at, text, uid = 'uid-v') => ({ at, by: { uid, name: 'x' }, text });
const stuckItem = (o = {}) => ({
  ...SEEDED[2], status: 'blocked', blockedReason: REASON, dueAt: NOW - 50 * HOUR, updatedAtMs: T0,
  updates: [logLine(T0 - HOUR, 'Started'), logLine(T0, `Blocked: ${REASON}`)], ...o,
});
function setupOwner(mode = 'live', escalateTo = OWNER) {
  const db = setup(mode);
  db.docs.get('organisations/o').marketing.autopilot.escalateTo = escalateTo;
  return db;
}
const noteOps = (board) => board.calls.filter((c) => c.op === 'add_update');
/** One wake on `db`: `items` is what changed on the board since the last one. */
async function wake(db, items, { slot = '0830', at = NOW, think = thinker([]), failOps } = {}) {
  const board = fakeBoard({ items, asOf: at, failOps });
  const r = await run(db, slot, { board, think, nowMs: at });
  const date = new Date(at + 5.5 * HOUR).toISOString().slice(0, 10);
  return { board, r, rec: recOf(db, slot, date), items: itemOps(board), notes: noteOps(board) };
}
const lastDecision = async (db) => (await db.collection('marketing_decisions').where('orgId', '==', 'o').get()).docs.at(-1).data().text;

test('autopilotConfig: escalateTo is optional and needs a valid key', () => {
  const c = (escalateTo) => R.autopilotConfig({ marketing: { autopilot: { escalateTo } } }).escalateTo;
  assert.equal(c(undefined), null);
  assert.equal(c({ name: 'Sagul sir', uid: 'uid-s' }), null);
  assert.deepEqual(c(OWNER), OWNER);
  assert.deepEqual(c({ key: 'sagul' }), { key: 'sagul', name: 'sagul', uid: null });
});

test('escalation: a block of over 24 h becomes one task for the owner and one note, amounts in the reason included', async () => {
  const db = setupOwner();
  const { r, rec, items, notes } = await wake(db, [stuckItem()]);
  assert.equal(items.length, 1);
  const t = items[0];
  assert.match(t.externalId, new RegExp(`^o:escalation:unblock-[0-9a-f]{16}:${T0}$`));
  assert.equal(t.goalId, 'G0');
  assert.equal(t.title, 'Unblock Vignesh: Meta ad account: payment card and a Rs 60,000 account spending limit');
  assert.ok(t.why.includes(`"${REASON}"`));
  assert.deepEqual([t.assigneeUid, t.assigneeName, t.dueAt], ['uid-s', 'Sagul sir', ist(`${DATE}T18:00`)]);
  assert.ok(t.steps.length >= 3 && t.steps.every((s, i) => s.startsWith(`${i + 1}. `)));
  assert.deepEqual(notes.map((n) => [n.itemId, n.updateId]), [['ext_meta-ad-account-limit', `bosun-escalated-${T0}`]]);
  assert.match(notes[0].text, /Passed to Sagul sir/);
  assert.deepEqual([r.escalated, r.planned, r.status], [1, 0, 'done']);
  assert.deepEqual(rec.opsSent.slice(-2).map((o) => o.op), ['upsert_item', 'add_update']);
  assert.match(await lastDecision(db), /0 task\(s\) sent.*1 blocked over 24 h, 1 escalated to Sagul sir\./);
  assert.deepEqual(plannedOf(db), {}); // nobody's day limits are used
});

test('escalation: the text stays within the board\'s limits', () => {
  const t = R.escalationTask({ itemId: 'i', goalId: 'G0', title: 'T'.repeat(200), assigneeName: 'N'.repeat(120), blockedReason: 'r'.repeat(1000) },
    { orgId: 'o', to: OWNER, sinceMs: T0, date: DATE, slot: '0830', nowMs: NOW });
  assert.ok(t.title.length <= 200 && t.why.length <= 1000 && t.unblocks.length <= 500 && t.externalId.length <= 200);
  assert.ok(t.steps.every((s) => s.length <= 500));
});

test('escalation: one only across runs, also after the owner finished or dropped it, and after the mirror is lost', async () => {
  for (const status of ['done', 'dropped']) {
    const db = setupOwner();
    const first = (await wake(db, [stuckItem()])).items[0];
    // Our own note bumps the blocked item; the owner closes the task; Vignesh has not unblocked yet.
    const bumped = stuckItem({ updatedAtMs: NOW + 1 });
    const closed = { ...first, itemId: 'ext_owner', kind: 'person', status, updatedAtMs: NOW + HOUR };
    const second = await wake(db, [bumped, closed], { slot: '1300', at: NOW + 4.5 * HOUR });
    assert.equal(second.items.length + second.notes.length, 0);
    // No log on the item and no mirror: the start shifts to the last change, and it is still the same block.
    for (const k of [...db.docs.keys()]) if (k.startsWith(`${R.MIRROR_COL}/`)) db.docs.delete(k);
    const third = await wake(db, [stuckItem({ updates: [], updatedAtMs: NOW + 1 })], { at: NOW + 48 * HOUR });
    assert.equal(third.rec.blocked.length, 1);
    assert.equal(third.items.length + third.notes.length, 0);
  }
});

test('escalation: a mirror written before this change (no log start) does not lead to a second task when the item is read again', async () => {
  for (const start of [T0 + HOUR, T0 - HOUR]) { // the log may say the block began before or after what the mirror had
    const db = setupOwner();
    await wake(db, [stuckItem({ updates: [], updatedAtMs: start })]);
    assert.equal(db.raw(R.STATE_COL, 'o').escalations['ext_meta-ad-account-limit'].sinceMs, start);
    assert.equal((await wake(db, [stuckItem({ updatedAtMs: NOW + 1 })], { slot: '1300', at: NOW + 4.5 * HOUR })).items.length, 0);
  }
});

test('escalation: with state and mirror both lost the key is the same, so the board keeps one task', async () => {
  const a = (await wake(setupOwner(), [stuckItem()])).items[0].externalId;
  const b = (await wake(setupOwner(), [stuckItem({ updatedAtMs: NOW - HOUR })])).items[0].externalId;
  assert.equal(a, b);
});

test('escalation: no escalateTo, or one without a uid, sends nothing and warns once; nothing to pass on, no warning', async () => {
  for (const to of [null, { key: 'sagul', name: 'Sagul sir' }]) {
    const db = setupOwner('live', to);
    const { board, rec, r } = await wake(db, [stuckItem()], { think: thinker([task()]) });
    assert.deepEqual(itemOps(board).map((o) => o.externalId), [ID]);
    assert.equal(noteOps(board).length, 0);
    assert.equal(r.status, 'done');
    assert.equal(rec.warnings.length, 1);
    assert.match(rec.warnings[0], /^escalation: 1 item\(s\) .*escalateTo/);
    assert.deepEqual((await wake(setupOwner('live', to), [stuckItem({ status: 'todo' })])).rec.warnings, []);
  }
});

test('escalation: still goes out when planning fails', async () => {
  const { items, rec } = await wake(setupOwner(), [stuckItem()], { think: async () => { throw new Error('credit balance is too low'); } });
  assert.equal(items.length, 1);
  assert.match(rec.errors.join(), /think: credit balance/);
});

test('escalation: not for the owner\'s own item, a developer item, or a block of under 24 h; not from a stale board', async () => {
  const mine = [stuckItem({ assigneeUid: 'uid-s' }), stuckItem({ itemId: 'dev', kind: 'dev' }),
    stuckItem({ itemId: 'new', updates: [logLine(NOW - 5 * HOUR, 'Blocked: x')] })];
  const { items, notes } = await wake(setupOwner(), mine);
  assert.equal(items.length + notes.length, 0);

  const db = setupOwner();
  await wake(db, [stuckItem({ updates: [logLine(NOW - 23 * HOUR, 'Blocked: x')] })]);
  const board = { ...fakeBoard(), listItemsSince: async () => ({ ok: false, status: 500, error: 'read_failed' }) };
  await run(db, '1300', { board, think: thinker([]), nowMs: NOW + 4.5 * HOUR });
  assert.equal(itemOps(board).length, 0);
  assert.equal((await wake(db, [], { slot: '1800', at: NOW + 9.5 * HOUR })).items.length, 1);
});

test('escalation: a dry run records what it would send, and leaves the live one still to do', async () => {
  const db = setupOwner('dry');
  const { board, rec, r } = await wake(db, [stuckItem()]);
  assert.deepEqual(board.calls.map((c) => c.op), ['list']);
  assert.deepEqual(rec.wouldSend.slice(-2).map((o) => o.op), ['upsert_item', 'add_update']);
  assert.deepEqual([r.escalated, r.planned], [1, 0]);
  assert.match(await lastDecision(db), /1 would be escalated to Sagul sir/);
  db.docs.get('organisations/o').marketing.autopilot.mode = 'live';
  assert.equal((await wake(db, [], { slot: '1300', at: NOW + 4.5 * HOUR })).items.length, 1);
});

test('escalation: a refused task or note is tried again at the next wake, and only the part that failed', async () => {
  const db = setupOwner();
  const no = (op) => ({ [op]: { status: 503, error: 'busy' } });
  const a = await wake(db, [stuckItem()], { failOps: no('upsert_item') });
  assert.equal(a.r.escalated, 0);
  assert.equal(a.notes.length, 0); // no note about a task that is not there
  assert.equal(a.rec.opsRefused[0].reason, 'busy');
  const b = await wake(db, [], { slot: '1300', at: NOW + 4.5 * HOUR, failOps: no('add_update') });
  assert.equal(b.items[0].externalId, a.items[0].externalId);
  const c = await wake(db, [], { slot: '1800', at: NOW + 9.5 * HOUR });
  assert.deepEqual([c.items.length, c.notes.length], [0, 1]);
  const d = await wake(db, [], { at: NOW + 24 * HOUR });
  assert.equal(d.items.length + d.notes.length, 0);
});

test('escalation: unblocked and blocked again is a new task after its own 24 h, whether or not a wake saw it open', async () => {
  for (const seenOpen of [true, false]) {
    const db = setupOwner();
    const first = (await wake(db, [stuckItem()])).items[0].externalId;
    const T1 = NOW + 6 * HOUR;
    const log = [...stuckItem().updates, logLine(NOW + 2 * HOUR, 'Started')];
    if (seenOpen) await wake(db, [stuckItem({ status: 'doing', blockedReason: null, updates: log, updatedAtMs: NOW + 2 * HOUR })], { slot: '1300', at: NOW + 4.5 * HOUR });
    const again = stuckItem({ blockedReason: 'card declined', updates: [...log, logLine(T1, 'Blocked: card declined'), logLine(T1 + HOUR, 'Blocked: card declined twice')], updatedAtMs: T1 + HOUR });
    assert.equal((await wake(db, [again], { slot: '1800', at: NOW + 9.5 * HOUR })).items.length, 0);
    const { items, notes } = await wake(db, [], { slot: '1300', at: NOW + 52.5 * HOUR });
    assert.equal(items.length, 1);
    assert.notEqual(items[0].externalId, first);
    assert.ok(items[0].externalId.endsWith(`:${T1}`));
    assert.deepEqual(notes.map((n) => n.updateId), [`bosun-escalated-${T1}`]);
  }
});

test('escalation: a full day does not stop it, and it uses up nobody\'s day', async () => {
  const db = setupOwner();
  const many = Array.from({ length: 8 }, (_, i) => task({ slug: `calls-batch-${i}`, minutes: 30 }));
  const { items } = await wake(db, [stuckItem()], { think: thinker(many) });
  assert.equal(items.length, 9);
  assert.equal(Object.keys(plannedOf(db)).length, 8);
});

test('the prompt says blocked items are passed on by themselves only when there is someone to pass them to', async () => {
  for (const [to, says] of [[OWNER, true], [null, false]]) {
    const think = thinker([]);
    await wake(setupOwner('live', to), [stuckItem()], { think });
    assert.equal(/passed to Sagul sir by itself after 24 hours/.test(think.seen[0].prompt), says);
    assert.match(think.seen[0].prompt, /blocked or not: it is dropped\. Leave open items alone/);
  }
});
