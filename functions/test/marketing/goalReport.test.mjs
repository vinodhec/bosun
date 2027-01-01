// Owners and buyers against the frozen baseline, on every run report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import { baselineOf, buildGoalReport, splitWeek } from '../../utils/marketingGoalReport.js';
import { MAADIVEEDU_GOALS } from '../../utils/marketingGoals.js';
import { runForOrg } from '../../utils/marketingRun.js';
import { platformNumbers } from '../../handlers/marketingAgent.js';

const city = (owners, buyers) => {
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const split = (i) => Object.fromEntries([...new Set([...Object.keys(owners[i]), ...Object.keys(buyers[i])])]
    .map((k) => [k, { selfPostingOwners: owners[i][k] || 0, genuineBuyers: buyers[i][k] || 0 }]));
  return { selfPostingOwners: sum(owners[0]), genuineBuyers: sum(buyers[0]), bySource: split(0), byCampaign: split(1) };
};
// [bySource, byCampaign]
const weekly = (lastOwners = 10) => ({
  weeks: [
    { from: '2027-01-04', to: '2027-01-10', complete: false, cities: {
      Chennai: city([{ poster: 2, unknown: 3 }, { 'mk-g1-owner-posters': 2, unknown: 3 }], [{ 'chatgpt.com': 4, unknown: 5 }, { unknown: 9 }]),
      other: city([{ unknown: 1 }, { unknown: 1 }], [{ facebook: 2, notify: 1 }, { 'mk-g2-erode': 2, unknown: 1 }]),
    } },
    { from: '2026-12-28', to: '2027-01-03', complete: true, cities: { other: city([{ unknown: lastOwners }, { unknown: lastOwners }], [{ unknown: 70 }, { unknown: 70 }]) } },
  ],
  caveats: ['small'],
});
const G1_LIVE = { goalId: 'G1', baseline: { value: 11.5, text: '11.5 a week (4 weeks to 27 Dec 2026); 17.5 over 8 weeks. Real growth only above 18' } };
const G2_LIVE = { goalId: 'G2', baseline: { value: 64, text: '64 a week (4 weeks to 27 Dec 2026); 63 over 8 weeks' } };
const build = (o = {}) => buildGoalReport({ weekly: weekly(), goals: [G1_LIVE, G2_LIVE], seedGoals: MAADIVEEDU_GOALS, date: '2027-01-05', ...o });

test('baselineOf: the stored goal first, its text next, the seed only for the same baseline', () => {
  const [, s1, s2] = MAADIVEEDU_GOALS;
  assert.deepEqual(baselineOf(G1_LIVE), { value: 11.5, longValue: 17.5, realAbove: 18, unknown: null, sources: {} });
  assert.equal(baselineOf(G1_LIVE, s1).unknown, 11.5);
  assert.deepEqual(baselineOf(G2_LIVE, s2), { value: 64, longValue: 63, realAbove: null, unknown: 36, sources: { 'chatgpt.com': 25 } });
  assert.equal(baselineOf({ baseline: { value: 70 } }, s2).unknown, null);
  assert.equal(baselineOf({ baseline: { value: 11.5, realAbove: 20, text: 'growth only above 18' } }).realAbove, 20);
});

test('tagged is ours only; ChatGPT and site alerts are other; the parts add up over all cities', () => {
  const r = build();
  const [o, b] = r.goals;
  const pick = ({ total, tagged, unknown, other }) => [total, tagged, unknown, other];
  assert.deepEqual(pick(o.thisWeek), [6, 2, 4, 0]);
  assert.deepEqual(pick(b.thisWeek), [12, 2, 5, 5]);
  assert.deepEqual(b.thisWeek.sources, [{ source: 'chatgpt.com', count: 4 }, { source: 'facebook', count: 2 }, { source: 'notify', count: 1 }]);
  assert.deepEqual([o.change, b.change], [-1.5, 6]);
  assert.match(r.lines[0], /^Owners \(G1\), this week from 4 Jan, day 2 of 7: 6 total = 2 tagged \+ 4 unknown \+ 0 other tags\. Last full week: 10 total .* 1\.5 below baseline\. Baseline 11\.5 a week \(8-week average 17\.5, all unknown\)\. Real growth only above 18: not yet\.$/);
  assert.match(r.lines[1], /Baseline 64 a week \(8-week average 63, 36 unknown, chatgpt\.com 25\)\.$/);
});

test('a link of ours that lost its source is counted once, as ours', () => {
  const w = { cities: { a: city([{ unknown: 3 }, { 'mk-g1-x': 2, unknown: 1 }], [{}, {}]) } };
  const { total, tagged, unknown, other } = splitWeek(w, 'selfPostingOwners');
  assert.deepEqual([total, tagged, unknown, other], [3, 2, 1, 0]);
});

test('owner growth is real only above 18, not at it', () => {
  assert.equal(build({ weekly: weekly(18) }).goals[0].realGrowth.lastWeek, false);
  assert.match(build({ weekly: weekly(18) }).lines[0], /not yet/);
  assert.match(build({ weekly: weekly(19) }).lines[0], /yes, last full week/);
});

test('missing numbers are said to be missing, never shown as zero', () => {
  for (const o of [{ error: 'numbers-http-500' }, { weekly: null }, { weekly: { weeks: [] } }, { weekly: { weeks: [{ from: '2027-01-04', to: '2027-01-10', cities: { a: {} } }] } }, { date: '2027-02-01' }]) {
    const r = build(o);
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /not available this run/);
  }
  assert.throws(() => splitWeek({ cities: {} }, 'genuineBuyers'));
  assert.match(build({ goals: [], seedGoals: [] }).lines[0], /Baseline: not on file\.$/);
});

const NOW = Date.parse('2027-01-05T03:00:00Z');
async function wake({ fetchNumbers, uid = 'u', mode = 'live' }) {
  const db = fakeDb();
  db.collection('organisations').doc('o').set({ balance: 5000, marketing: { dataUrl: 'https://cust.test/x', autopilot: { mode, goalSeed: 'maadiveedu', assignees: [{ key: 'v', name: 'V', uid }] } } });
  const ok = async () => ({ ok: true, status: 200 });
  const board = { upsertGoal: ok, upsertItem: ok, addUpdate: ok, linkDev: ok, listItemsSince: async () => ({ ok: true, items: [], goals: [], asOf: NOW }) };
  let prompt = '';
  const think = async (a) => { prompt = a.prompt; return { text: JSON.stringify({ tasks: [], note: 'n'.repeat(300) }) }; };
  await runForOrg(db, 'o', { slot: '0830', deps: { secrets: {}, keys: {}, nowMs: NOW, board, think, fetchNumbers } });
  const rec = (await db.collection('marketing_runs').doc('o__2027-01-05__0830').get()).data();
  const dec = (await db.collection('marketing_decisions').where('orgId', '==', 'o').get()).docs[0].data();
  return { rec, dec, prompt };
}

test('a run puts both lines, uncut, on its record, its decision-log entry and the planner prompt', async () => {
  const asked = [];
  const { rec, dec, prompt } = await wake({ fetchNumbers: async (a) => { asked.push(a); return a.report === 'weekly' ? weekly() : {}; } });
  assert.deepEqual(asked[1], { report: 'weekly', weeks: 2 });
  assert.equal(rec.status, 'done');
  assert.equal(rec.goalReport.goals[0].thisWeek.tagged, 2);
  assert.equal(rec.goalReport.lines.length, 2);
  for (const l of rec.goalReport.lines) { assert.ok(dec.text.includes(l)); assert.ok(prompt.includes(l)); }
  assert.ok(dec.text.endsWith('n'.repeat(300)));
});

test('a weekly read that fails, and a run that never starts, still report it', async () => {
  const failed = await wake({ fetchNumbers: async (a) => { if (a.report === 'weekly') throw new Error('numbers-http-500'); return {}; } });
  assert.equal(failed.rec.status, 'done-with-errors');
  assert.match(failed.dec.text, /not available this run \(numbers-http-500\)/);
  const stopped = await wake({ uid: null, fetchNumbers: async () => weekly() });
  assert.equal(stopped.rec.status, 'not-configured');
  assert.match(stopped.dec.text, /not available this run \(the run stopped/);
});

test('platformNumbers sends weeks only when asked', async (t) => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_u, o) => { bodies.push(JSON.parse(o.body)); return { ok: true, json: async () => ({}) }; });
  const f = platformNumbers({ orgId: 'o', dataUrl: 'https://cust.test/x', secret: 's' });
  await f({ report: 'weekly', weeks: 2 });
  await f({ report: 'overview', days: 7, town: '' });
  assert.equal(bodies[0].weeks, 2);
  assert.equal('weeks' in bodies[1], false);
});
