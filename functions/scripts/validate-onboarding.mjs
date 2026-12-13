import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateOnboardingInput, ONBOARDING_LIMITS, ONBOARDING_FIELDS, CONSENT_TEXT, CONSENT_VERSION } from '../shared/onboarding.js';
import {
  resolveRequest, requestSummary, submitRequest, purgeStaleRequests, MAX_OPENING_CREDIT_INR,
} from '../utils/onboardingRequest.js';

const good = {
  businessName: ' Acme  Traders ', contactName: 'Priya', phone: '+91 98765-43210', city: 'Erode',
  gstin: '', billingAddress: '12 Main Road,  Erode 638001', notes: '', consent: true,
};
const GSTIN = '33ACJPT9393A1ZC';

// 1. Validator: happy path normalises (no lanes anywhere).
let r = validateOnboardingInput(good);
assert.equal(r.ok, true);
assert.deepEqual(r.value, { businessName: 'Acme Traders', contactName: 'Priya', phone: '9876543210', city: 'Erode', gstin: '', billingAddress: '12 Main Road, Erode 638001', notes: '' });
assert.equal(validateOnboardingInput({ ...good, gstin: ` ${GSTIN.toLowerCase()} ` }).value.gstin, GSTIN);

// 2. Validator: each bad field is reported, and nothing else.
for (const [patch, field] of [
  [{ businessName: 'A' }, 'businessName'], [{ contactName: '' }, 'contactName'], [{ phone: '12345' }, 'phone'],
  [{ phone: '5876543210' }, 'phone'], [{ city: ' ' }, 'city'], [{ notes: 'x'.repeat(501) }, 'notes'],
  [{ businessName: 'x'.repeat(81) }, 'businessName'], [{ billingAddress: 'short' }, 'billingAddress'],
  [{ billingAddress: 'x'.repeat(301) }, 'billingAddress'], [{ gstin: '33ACJPT9393A1Z' }, 'gstin'],
  [{ gstin: '33ACJPT9393A1ZCC' }, 'gstin'], [{ gstin: 'ABCDEFGHIJKLMNO' }, 'gstin'], [{ consent: false }, 'consent'],
  [{ consent: 'yes' }, 'consent'],
]) {
  const out = validateOnboardingInput({ ...good, ...patch });
  assert.equal(out.ok, false, field);
  assert.deepEqual(Object.keys(out.errors), [field], field);
}
assert.equal(validateOnboardingInput({}).ok, false);
assert.equal(validateOnboardingInput(undefined).ok, false);
assert.equal(ONBOARDING_LIMITS.gstin.len, 15);
// extra fields in input never reach `value` (no orgId, balance, status, lanes smuggling)
assert.deepEqual(Object.keys(validateOnboardingInput({ ...good, orgId: 'o1', balance: 9999, status: 'approved', lanes: ['fix'] }).value).sort(),
  ['billingAddress', 'businessName', 'city', 'contactName', 'gstin', 'notes', 'phone']);
assert.ok(!ONBOARDING_FIELDS.includes('lanes'));
assert.ok(CONSENT_TEXT.length > 50 && CONSENT_VERSION);

// 3. Rules: onboardingRequests is read-own-only, NO client writes; and still exactly zero client-writable blocks.
const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
const blk = rules.slice(rules.indexOf('match /onboardingRequests/{uid}')).split('match /{document=**}')[0];
assert.ok(blk.includes('allow read: if isOwner(uid)'));
assert.ok(/allow create, update, delete: if false/.test(blk));
assert.ok(!/allow (create|write|update)[^;]*if (?!false)/.test(blk), 'no client write on onboardingRequests');
assert.equal((rules.match(/allow (create|write)[^;]*if (?!false)/g) || []).length, 0, 'no client-writable rule in the file');

// 4. In-memory Firestore: submit, resolve (+ opening credit), purge.
class FakeDb {
  constructor() { this.store = new Map(); this.n = 0; }
  collection(c) {
    const doc = (id = `auto${++this.n}`) => ({
      path: `${c}/${id}`, id,
      create: async (d) => { if (this.store.has(`${c}/${id}`)) { const e = new Error('exists'); e.code = 6; throw e; } this.store.set(`${c}/${id}`, d); },
      delete: async () => { this.store.delete(`${c}/${id}`); },
    });
    return {
      doc,
      where: (f, _op, v) => ({ limit: () => ({ get: async () => ({
        docs: [...this.store].filter(([k, d]) => k.startsWith(`${c}/`) && d[f] === v)
          .map(([k, d]) => ({ id: k.split('/')[1], data: () => d, ref: doc(k.split('/')[1]) })),
      }) }) }),
    };
  }
  async runTransaction(fn) {
    const ops = [];
    const snap = (d) => ({ exists: d !== undefined, data: () => d, get: (f) => d?.[f] });
    const out = await fn({
      get: async (ref) => snap(this.store.get(ref.path)),
      update: (ref, d) => ops.push(() => this.store.set(ref.path, { ...this.store.get(ref.path), ...d })),
      set: (ref, d, o) => ops.push(() => this.store.set(ref.path, o?.merge ? { ...this.store.get(ref.path), ...d } : d)),
    });
    ops.forEach((op) => op());
    return out;
  }
}
const T = () => 'T';
const fails = async (p, code) => { try { await p; assert.fail('should throw'); } catch (e) { assert.equal(e.code, code); } };

// 4a. submitRequest: stores only validated fields, one per uid, consent required, bad input rejected.
let db = new FakeDb();
const sub = await submitRequest(db, { uid: 'u1', email: 'a@b.com', input: { ...good, gstin: GSTIN, status: 'approved', orgId: 'o9', balance: 5, lanes: ['fix'] }, nowFn: T });
assert.equal(sub.status, 'pending');
const stored = db.store.get('onboardingRequests/u1');
assert.deepEqual(Object.keys(stored).sort(), ['billingAddress', 'businessName', 'city', 'consentVersion', 'contactName', 'createdAt', 'email', 'gstin', 'phone', 'status', 'userId']);
for (const k of Object.keys(stored)) assert.ok(ONBOARDING_FIELDS.includes(k), k);
assert.equal(stored.status, 'pending'); assert.equal(stored.userId, 'u1'); assert.equal(stored.email, 'a@b.com');
await fails(submitRequest(db, { uid: 'u1', email: 'a@b.com', input: good, nowFn: T }), 'already-exists');
await fails(submitRequest(db, { uid: 'u2', email: 'c@d.com', input: { ...good, consent: false }, nowFn: T }), 'invalid-argument');
await fails(submitRequest(db, { uid: 'u2', email: 'c@d.com', input: { ...good, gstin: 'bad' }, nowFn: T }), 'invalid-argument');
await fails(submitRequest(db, { uid: '', email: 'c@d.com', input: good, nowFn: T }), 'unauthenticated');
await fails(submitRequest(db, { uid: 'u2', email: '', input: good, nowFn: T }), 'failed-precondition');
assert.equal(db.store.has('onboardingRequests/u2'), false, 'rejected submissions write nothing');
assert.equal((await submitRequest(db, { uid: 'u3', email: 'e@f.com', input: good, nowFn: T })).doc.gstin, undefined, 'blank gstin not stored');

// 4b. resolveRequest.
const mk = () => {
  const d = new FakeDb();
  d.store.set('onboardingRequests/u1', { ...good, gstin: GSTIN, userId: 'u1', email: 'a@b.com', status: 'pending' });
  d.store.set('organisations/o1', { name: 'Acme', balance: 0 });
  return d;
};
const args = { uid: 'u1', by: 'op@x.com', nowFn: T };

// approve with no credit: wallet untouched, no invoice, no transaction.
db = mk();
assert.deepEqual(await resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1' }),
  { uid: 'u1', status: 'approved', orgId: 'o1', creditGranted: 0, invoiceStatus: 'none', invoiceNumber: null });
assert.equal(db.store.get('organisations/o1').balance, 0);
assert.equal([...db.store.keys()].filter((k) => k.startsWith('transactions/') || k.startsWith('invoices/')).length, 0);
assert.equal(db.store.get('organisations/o1').billing.gstin, GSTIN, 'billing profile seeded from request');
await fails(resolveRequest(db, { ...args, decision: 'reject' }), 'failed-precondition'); // already resolved

// approve with opening credit: ONE transaction credits the wallet through the shared helper.
db = mk();
const ap = await resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1', creditInr: 1000 });
assert.equal(ap.creditGranted, 1000); assert.equal(ap.invoiceStatus, 'pending'); assert.ok(ap.invoiceNumber);
const req = db.store.get('onboardingRequests/u1');
assert.equal(req.status, 'approved'); assert.equal(req.creditGranted, 1000); assert.equal(req.invoiceStatus, 'pending');
assert.equal(req.resolvedBy, 'op@x.com'); assert.ok(req.invoiceId);
assert.equal(db.store.get('organisations/o1').balance, 1000);
const txns = [...db.store].filter(([k]) => k.startsWith('transactions/')).map(([, v]) => v);
assert.equal(txns.length, 1); assert.equal(txns[0].type, 'credit'); assert.equal(txns[0].amount, 1000);
const invs = [...db.store].filter(([k]) => k.startsWith('invoices/')).map(([, v]) => v);
assert.equal(invs.length, 1); assert.equal(invs[0].paymentStatus, 'unpaid', 'invoice is left for the client to pay');
assert.equal(invs[0].buyer.gstin, GSTIN);
assert.equal(db.store.get('counters/invoices') !== undefined, true);
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1', creditInr: 500 }), 'failed-precondition');
assert.equal(db.store.get('organisations/o1').balance, 1000, 'a second approve cannot credit twice');

// invalid approvals leave everything untouched.
db = mk();
await fails(resolveRequest(db, { ...args, decision: 'approve' }), 'invalid-argument'); // no org
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'nope' }), 'not-found');
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1', creditInr: -5 }), 'invalid-argument');
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1', creditInr: 'abc' }), 'invalid-argument');
await fails(resolveRequest(db, { ...args, decision: 'approve', orgId: 'o1', creditInr: MAX_OPENING_CREDIT_INR + 1 }), 'invalid-argument');
await fails(resolveRequest(db, { ...args, uid: 'ghost', decision: 'reject' }), 'not-found');
await fails(resolveRequest(db, { ...args, decision: 'maybe' }), 'invalid-argument');
assert.equal(db.store.get('onboardingRequests/u1').status, 'pending', 'failed attempts leave it pending');
assert.equal(db.store.get('organisations/o1').balance, 0);
// reject ignores any credit amount.
const rj = await resolveRequest(db, { ...args, decision: 'reject', creditInr: 999, note: 'n'.repeat(500) });
assert.equal(rj.status, 'rejected'); assert.equal(rj.creditGranted, 0);
assert.equal(db.store.get('onboardingRequests/u1').note.length, 300);
assert.equal(db.store.get('organisations/o1').balance, 0);

// 4c. Retention: rejected > 30d after resolve, pending > 60d after create; approved kept.
const NOW = Date.UTC(2027, 0, 1); const D = 86400000;
const ts = (ms) => ({ toMillis: () => ms });
db = new FakeDb();
db.store.set('onboardingRequests/rOld', { status: 'rejected', resolvedAt: ts(NOW - 31 * D) });
db.store.set('onboardingRequests/rNew', { status: 'rejected', resolvedAt: ts(NOW - 29 * D) });
db.store.set('onboardingRequests/pOld', { status: 'pending', createdAt: ts(NOW - 61 * D) });
db.store.set('onboardingRequests/pNew', { status: 'pending', createdAt: ts(NOW - 59 * D) });
db.store.set('onboardingRequests/aOld', { status: 'approved', createdAt: ts(NOW - 400 * D), resolvedAt: ts(NOW - 399 * D) });
assert.deepEqual(await purgeStaleRequests(db, { nowMs: NOW }), { rejected: 1, pending: 1 });
assert.deepEqual([...db.store.keys()].sort(), ['onboardingRequests/aOld', 'onboardingRequests/pNew', 'onboardingRequests/rNew']);

// 5. Operator summary re-validates stored data.
const sum = requestSummary('u1', { ...good, email: 'a@b.com', gstin: 'junk', status: 'pending' });
assert.equal(sum.email, 'a@b.com'); assert.equal(sum.id, 'u1'); assert.equal(sum.lanes, undefined);

console.log('validate-onboarding: all assertions passed');
