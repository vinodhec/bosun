import test from 'node:test';
import assert from 'node:assert/strict';
import { runOp, checkGuard, modeOf, killSwitchOn, redact, istDateKey, OPS, MarketingRefusal } from '../../utils/marketingOps.js';
import { fakeDb } from '../publish/fakes.mjs';
import { NOW, clock } from './helpers.mjs';

test('mode defaults to off; only dry and live are accepted', () => {
  assert.equal(modeOf(null, 'ads'), 'off');
  assert.equal(modeOf({ marketingConnections: { ads: { mode: 'LIVE' } } }, 'ads'), 'off');
  assert.equal(modeOf({ marketingConnections: { ads: { mode: 'dry' } } }, 'ads'), 'dry');
  assert.equal(modeOf({ marketingConnections: { ads: { mode: 'live' } } }, 'whatsapp'), 'off');
});

test('kill switch reads both places', () => {
  assert.equal(killSwitchOn({}), false);
  assert.equal(killSwitchOn({ marketingConnections: { killSwitch: true } }), true);
  assert.equal(killSwitchOn({ marketing: { killSwitch: true } }), true);
});

test('no guard: live refuses, dry passes with a note; a throwing guard refuses', async () => {
  assert.equal((await checkGuard(undefined, 'budgetGuard', 'live', {})).ok, false);
  const d = await checkGuard(undefined, 'budgetGuard', 'dry', {});
  assert.equal(d.ok, true); assert.equal(d.guarded, false);
  const t = await checkGuard(async () => { throw new Error('ledger down'); }, 'budgetGuard', 'live', {});
  assert.equal(t.ok, false); assert.match(t.reason, /ledger down/);
  assert.equal((await checkGuard(async () => ({ ok: 'yes' }), 'g', 'live', {})).ok, false, 'only ok === true passes');
});

test('runOp: done is final and replays; refused and dry can run again; opId required', async () => {
  const db = fakeDb();
  const now = clock();
  let runs = 0;
  const op = (status) => runOp(db, { orgId: 'org1', opId: 'op-1', kind: 'k', mode: 'live', request: { a: 1, accessToken: 'SECRET' }, now }, async () => { runs += 1; return { status, result: { n: runs } }; });
  assert.equal((await op('refused')).status, 'refused');
  assert.equal((await op('dry')).status, 'dry');
  const first = await op('done');
  assert.equal(first.status, 'done'); assert.deepEqual(first.result, { n: 3 });
  const again = await op('done');
  assert.equal(again.replay, true); assert.deepEqual(again.result, { n: 3 }); assert.equal(runs, 3);
  const row = db.raw(OPS, 'org1__op-1');
  assert.equal(row.attempts, 3); assert.equal(row.history.length, 3);
  assert.equal(row.request.accessToken, undefined, 'tokens never logged');
  await assert.rejects(() => runOp(db, { orgId: 'org1', opId: '', kind: 'k', mode: 'live', now }, async () => ({})), MarketingRefusal);
});

test('runOp: same opId for another kind is refused; a fresh lease blocks a second run', async () => {
  const db = fakeDb();
  const now = clock();
  await runOp(db, { orgId: 'o', opId: 'x', kind: 'a', mode: 'live', now }, async () => ({ status: 'done' }));
  await assert.rejects(() => runOp(db, { orgId: 'o', opId: 'x', kind: 'b', mode: 'live', now }, async () => ({ status: 'done' })), /already used/);
  await db.collection(OPS).doc('o__y').set({ kind: 'a', status: 'pending', leaseUntil: NOW + 60_000 });
  const r = await runOp(db, { orgId: 'o', opId: 'y', kind: 'a', mode: 'live', now }, async () => ({ status: 'done' }));
  assert.equal(r.status, 'in_progress');
});

test('runOp: a thrown error is logged as failed and rethrown; can retry', async () => {
  const db = fakeDb();
  const now = clock();
  await assert.rejects(() => runOp(db, { orgId: 'o', opId: 'z', kind: 'a', mode: 'live', now }, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(db.raw(OPS, 'o__z').status, 'failed');
  assert.equal((await runOp(db, { orgId: 'o', opId: 'z', kind: 'a', mode: 'live', now }, async () => ({ status: 'done' }))).status, 'done');
});

test('redact drops secret-looking keys deeply; IST day key', () => {
  assert.deepEqual(redact({ a: 1, token: 'x', n: { client_secret: 'y', ok: [{ password: 1, b: 2 }] } }), { a: 1, n: { ok: [{ b: 2 }] } });
  assert.equal(istDateKey(Date.parse('2026-12-22T19:00:00Z')), '2026-12-23');
});
