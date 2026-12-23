// Shared setup for the marketing connection tests: an org with config, guards that say yes or no.
import { randomBytes } from 'node:crypto';
import { fakeDb } from '../publish/fakes.mjs';

export const NOW = Date.parse('2026-12-22T06:00:00Z'); // 11:30 IST
export const KEY = randomBytes(32);
export const yes = async () => ({ ok: true });
export const no = (reason = 'not allowed') => async () => ({ ok: false, reason });
export const form = (req) => Object.fromEntries(new URLSearchParams(req.body || ''));

export function clock(start = NOW) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

/** A db with one org. `connections` is merged into organisations/{id}.marketingConnections. */
export async function orgDb(connections = {}, extra = {}) {
  const db = fakeDb();
  await db.collection('organisations').doc('org1').set(JSON.parse(JSON.stringify({ name: 'Org One', marketingConnections: connections, ...extra }))); // a field given as undefined is absent
  return db;
}
