// Board client: signing, retries (network and 5xx once, never 4xx), stable keys, link_dev tolerance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createBoardClient, boardUrls } from '../../utils/marketingBoard.js';
import { fakeFetch, json } from '../publish/fakes.mjs';

const BASE = 'https://board.test';
const SECRET = 's3cret';
const client = (fetchImpl, extra = {}) => createBoardClient({ baseUrl: BASE, secret: SECRET, orgId: 'org1', fetchImpl, sleep: async () => {}, now: () => 1700000000000, ...extra });
const expectedSig = (payload, ts = '1700000000000') => `sha256=${crypto.createHmac('sha256', SECRET).update(`${ts}.${payload}`).digest('hex')}`;

test('urls are built from the base and a bad base is refused', () => {
  assert.deepEqual(boardUrls('https://x.test/'), { writeUrl: 'https://x.test/api/ingest/work-item', readUrl: 'https://x.test/api/ingest/work-items' });
  assert.throws(() => boardUrls('ftp://x'), /board-base-url-invalid/);
  assert.throws(() => createBoardClient({ baseUrl: BASE, secret: '', orgId: 'o' }), /board-secret-missing/);
});

test('upsertItem signs timestamp.rawBody and sends orgId, op and the externalId', async () => {
  const f = fakeFetch([{ method: 'POST', match: `${BASE}/api/ingest/work-item`, reply: () => json(200, { ok: true, op: 'upsert_item', itemId: 'ext_1', created: true }) }]);
  const r = await client(f).upsertItem({ externalId: 'org1:G1:calls:2026-12-23', goalId: 'G1', title: 'Call owners', steps: ['1. a'], dueAt: 5, proofRequired: true });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  const req = f.calls[0];
  const body = JSON.parse(req.body);
  assert.equal(body.op, 'upsert_item');
  assert.equal(body.orgId, 'org1');
  assert.equal(body.externalId, 'org1:G1:calls:2026-12-23');
  assert.equal(req.headers['x-bosun-timestamp'], '1700000000000');
  assert.equal(req.headers['x-bosun-signature'], expectedSig(req.body));
});

test('a 5xx is retried once, then reported', async () => {
  const f = fakeFetch([{ method: 'POST', match: BASE, reply: () => json(500, { ok: false, error: 'apply_failed' }) }]);
  const r = await client(f).upsertGoal({ goalId: 'G1', title: 'Owners' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.equal(r.attempts, 2);
  assert.equal(f.calls.length, 2);
});

test('a 5xx then success returns the success', async () => {
  const f = fakeFetch([
    { method: 'POST', match: BASE, times: 1, reply: () => json(503, {}) },
    { method: 'POST', match: BASE, reply: () => json(200, { ok: true, goalId: 'G1', created: false }) },
  ]);
  const r = await client(f).upsertGoal({ goalId: 'G1', title: 'Owners' });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});

test('a network error is retried once', async () => {
  let n = 0;
  const f = async () => {
    n += 1;
    if (n === 1) throw new TypeError('fetch failed');
    return json(200, { ok: true, added: true });
  };
  const r = await client(f).addUpdate({ externalId: 'e1', text: 'hi', updateId: 'u1' });
  assert.equal(r.ok, true);
  assert.equal(n, 2);
});

test('two network errors give a clean failure, never a throw', async () => {
  const f = async () => { throw new TypeError('fetch failed'); };
  const r = await client(f).addUpdate({ externalId: 'e1', text: 'hi', updateId: 'u1' });
  assert.equal(r.ok, false);
  assert.match(r.error, /^network/);
  assert.equal(r.attempts, 2);
});

test('a 4xx is never retried', async () => {
  const f = fakeFetch([{ method: 'POST', match: BASE, reply: () => json(404, { ok: false, error: 'unknown_goal' }) }]);
  const r = await client(f).upsertItem({ externalId: 'x', goalId: 'G9', title: 'T' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unknown_goal');
  assert.equal(f.calls.length, 1);
});

test('local checks refuse a write with no stable key, without a request', async () => {
  const f = fakeFetch([]);
  const c = client(f);
  assert.equal((await c.upsertItem({ goalId: 'G1', title: 'T' })).error, 'missing_externalId');
  assert.equal((await c.addUpdate({ externalId: 'e', text: 't' })).error, 'missing_updateId');
  assert.equal((await c.upsertGoal({ goalId: 'bad id', title: 'T' })).error, 'invalid_goalId');
  assert.equal((await c.linkDev({ goalId: 'G0', externalId: 'e', issueNumber: 0 })).error, 'invalid_issueNumber');
  assert.equal(f.calls.length, 0);
});

test('link_dev: unknown_op from a platform without #2232 is reported as unsupported', async () => {
  const f = fakeFetch([{ method: 'POST', match: BASE, reply: () => json(400, { error: 'unknown_op' }) }]);
  const r = await client(f).linkDev({ goalId: 'G0', externalId: 'org1:G0:board', issueNumber: 2228, title: 'Work board' });
  assert.equal(r.ok, false);
  assert.equal(r.unsupported, true);
  assert.equal(JSON.parse(f.calls[0].body).issueNumber, 2228);
});

test('listItemsSince signs the fixed string work-items and returns goals, items and asOf', async () => {
  const f = fakeFetch([{ method: 'GET', match: `${BASE}/api/ingest/work-items?since=123`, reply: () => json(200, { ok: true, since: 123, asOf: 999, goals: [{ goalId: 'G1' }], items: [{ itemId: 'i1' }] }) }]);
  const r = await client(f).listItemsSince(123.7);
  assert.equal(r.ok, true);
  assert.equal(r.asOf, 999);
  assert.equal(r.items.length, 1);
  assert.equal(f.calls[0].headers['x-bosun-signature'], expectedSig('work-items'));
});
