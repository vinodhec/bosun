/**
 * Self-onboarding: the shared validator, the operator close-out (resolveRequest) against an in-memory
 * Firestore, and a consistency check that firestore.rules still mirrors the validator's limits.
 * No Firebase, no network. Run:  cd functions && node scripts/validate-onboarding.mjs
 * (Rules themselves are NOT executed here; that needs the emulator, see docs/plans/self-onboarding.md.)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateOnboardingInput, ONBOARDING_LANES, ONBOARDING_LIMITS, ONBOARDING_FIELDS } from '../shared/onboarding.js';
import { resolveRequest, requestSummary } from '../utils/onboardingRequest.js';

const good = { businessName: ' Acme  Traders ', contactName: 'Priya', phone: '+91 98765-43210', city: 'Erode', lanes: ['fix', 'fix', 'sourcing'], notes: '' };

// 1. Validator: happy path normalises.
let r = validateOnboardingInput(good);
assert.equal(r.ok, true);
assert.deepEqual(r.value, { businessName: 'Acme Traders', contactName: 'Priya', phone: '9876543210', city: 'Erode', lanes: ['fix', 'sourcing'], notes: '' });

// 2. Validator: each bad field is reported, and nothing else.
for (const [patch, field] of [
  [{ businessName: 'A' }, 'businessName'], [{ contactName: '' }, 'contactName'], [{ phone: '12345' }, 'phone'],
  [{ phone: '5876543210' }, 'phone'], [{ city: ' ' }, 'city'], [{ lanes: [] }, 'lanes'], [{ lanes: ['hack'] }, 'lanes'],
  [{ lanes: 'fix' }, 'lanes'], [{ notes: 'x'.repeat(501) }, 'notes'], [{ businessName: 'x'.repeat(81) }, 'businessName'],
]) {
  const out = validateOnboardingInput({ ...good, ...patch });
  assert.equal(out.ok, false, field);
  assert.deepEqual(Object.keys(out.errors), [field], field);
}
assert.equal(validateOnboardingInput({}).ok, false);
assert.equal(validateOnboardingInput(undefined).ok, false);
// extra fields in input never reach `value` (no orgId, balance, status smuggling)
assert.deepEqual(Object.keys(validateOnboardingInput({ ...good, orgId: 'o1', balance: 9999, status: 'approved' }).value).sort(),
  ['businessName', 'city', 'contactName', 'lanes', 'notes', 'phone']);

// 3. Rules mirror the validator (limits, lanes, field allow-list, create-only, own-doc-only).
const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
const blk = rules.slice(rules.indexOf('match /onboardingRequests/{uid}'));
const L = ONBOARDING_LIMITS;
for (const f of ONBOARDING_FIELDS) assert.ok(blk.includes(`'${f}'`), `rules missing field ${f}`);
for (const l of ONBOARDING_LANES) assert.ok(blk.includes(`'${l.key}'`), `rules missing lane ${l.key}`);
assert.ok(blk.includes(`lanes.size() <= ${L.lanesMax}`));
for (const [k, lim] of Object.entries({ businessName: L.businessName, contactName: L.contactName, city: L.city })) {
  assert.ok(blk.includes(`${k}.size() >= ${lim.min} && request.resource.data.${k}.size() <= ${lim.max}`), `rules limit ${k}`);
}
assert.ok(blk.includes(`phone.size() >= ${L.phone.min} && request.resource.data.phone.size() <= ${L.phone.max}`));
assert.ok(blk.includes(`notes.size() <= ${L.notes.max}`));
assert.ok(blk.includes('allow read: if isOwner(uid)'));
assert.ok(blk.includes("status == 'pending'"));
assert.ok(/allow update, delete: if false/.test(blk.split('match /{document=**}')[0]));
// the only new client-writable collection: no other rule block in the file grants create/write to clients
assert.equal((rules.match(/allow (create|write)[^;]*if (?!false)/g) || []).length, 1, 'exactly one client-writable rule');

// 4. resolveRequest against an in-memory db.
class FakeDb {
  constructor() { this.store = new Map(); }
  collection(c) { return { doc: (id) => ({ path: `${c}/${id}` }) }; }
  async runTransaction(fn) {
    const ops = [];
    const out = await fn({
      get: async (ref) => { const d = this.store.get(ref.path); return { exists: d !== undefined, data: () => d }; },
      update: (ref, d) => ops.push(() => this.store.set(ref.path, { ...this.store.get(ref.path), ...d })),
    });
    ops.forEach((op) => op());
    return out;
  }
}
const mk = () => {
  const db = new FakeDb();
  db.store.set('onboardingRequests/u1', { ...good, userId: 'u1', email: 'a@b.com', status: 'pending' });
  db.store.set('organisations/o1', { name: 'Acme', balance: 0 });
  return db;
};
const args = { uid: 'u1', by: 'op@x.com', nowFn: () => 'T' };
const fails = async (p, code) => { try { await p; assert.fail('should throw'); } catch (e) { assert.equal(e.code, code); } };

let db = mk();
assert.deepEqual(await resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1' }), { uid: 'u1', status: 'approved', orgId: 'o1' });
const done = db.store.get('onboardingRequests/u1');
assert.equal(done.status, 'approved'); assert.equal(done.orgId, 'o1'); assert.equal(done.resolvedBy, 'op@x.com');
assert.equal(db.store.get('organisations/o1').balance, 0, 'approving never touches the wallet');
assert.equal([...db.store.keys()].filter((k) => !k.startsWith('onboardingRequests/') && !k.startsWith('organisations/')).length, 0, 'no invoices/transactions written');
await fails(resolveRequest(db, { ...args, decision: 'reject' }), 'failed-precondition'); // already resolved
db = mk();
await fails(resolveRequest(db, { ...args, decision: 'approve' }), 'invalid-argument'); // no org
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'nope' }), 'not-found');
await fails(resolveRequest(db, { ...args, uid: 'ghost', decision: 'reject' }), 'not-found');
await fails(resolveRequest(db, { ...args, decision: 'maybe' }), 'invalid-argument');
assert.equal(db.store.get('onboardingRequests/u1').status, 'pending', 'failed attempts leave it pending');
assert.equal((await resolveRequest(db, { ...args, decision: 'reject', note: 'n'.repeat(500) })).status, 'rejected');
assert.equal(db.store.get('onboardingRequests/u1').note.length, 300);

// 5. Operator summary re-validates stored data.
const sum = requestSummary('u1', { ...good, email: 'a@b.com', lanes: ['fix', 'evil'], status: 'pending' });
assert.equal(sum.email, 'a@b.com'); assert.equal(sum.id, 'u1');

console.log('validate-onboarding: all assertions passed');
