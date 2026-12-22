// Goal store: the seed is valid, seeding never overwrites, board sync bookkeeping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import * as G from '../../utils/marketingGoals.js';

test('the MaadiVeedu seed has G0 to G4 and passes the checks', () => {
  assert.deepEqual(G.MAADIVEEDU_GOALS.map((g) => g.goalId), ['G0', 'G1', 'G2', 'G3', 'G4']);
  for (const g of G.MAADIVEEDU_GOALS) assert.deepEqual(G.goalProblems(g), [], g.goalId);
  assert.ok(G.goalProblems({ goalId: 'bad id', title: '', measure: 'x', order: 1, targets: [{ by: 'soon', value: 1 }] }).length >= 3);
});

test('toBoardGoal flattens to the board shape with a single target string', () => {
  const b = G.toBoardGoal(G.MAADIVEEDU_GOALS[1]);
  assert.deepEqual(Object.keys(b).sort(), ['goalId', 'order', 'status', 'target', 'title']);
  assert.equal(typeof b.target, 'string');
  assert.ok(b.target.length > 0 && b.target.length <= 500);
  assert.equal(G.nextTarget(G.MAADIVEEDU_GOALS[1], '2027-04-01').by, '2027-06-30');
  assert.equal(G.nextTarget(G.MAADIVEEDU_GOALS[1], '2028-01-01'), null);
});

test('seedGoals adds the missing ones only and never overwrites', async () => {
  const db = fakeDb();
  assert.deepEqual((await G.seedGoals(db, 'o', G.MAADIVEEDU_GOALS)).added, ['G0', 'G1', 'G2', 'G3', 'G4']);
  await G.setGoalStatus(db, 'o', 'G4', 'done');
  assert.deepEqual((await G.seedGoals(db, 'o', G.MAADIVEEDU_GOALS)).added, []);
  assert.equal(db.raw(G.GOALS_COL, 'o__G4').status, 'done');
  assert.equal(db.raw(G.GOALS_COL, 'o__G4').orgId, 'o');
  const open = await G.listGoals(db, 'o', { status: 'open' });
  assert.deepEqual(open.map((g) => g.goalId), ['G0', 'G1', 'G2', 'G3']);
  assert.equal((await G.listGoals(db, 'other')).length, 0);
});

test('goals needing a board sync: new or changed since the last sync', async () => {
  const db = fakeDb();
  await G.seedGoals(db, 'o', G.MAADIVEEDU_GOALS);
  let all = await G.listGoals(db, 'o');
  assert.equal(G.goalsNeedingSync(all).length, 5);
  for (const g of all) await G.markGoalSynced(db, 'o', g.goalId, Date.now() + 1000);
  all = await G.listGoals(db, 'o');
  assert.equal(G.goalsNeedingSync(all).length, 0);
});
