// Ledger: pure arithmetic, IST month boundaries, the over-cap refusal, idempotent opIds, fee accrual.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import * as L from '../../utils/marketingLedger.js';

const at = (iso) => Date.parse(iso);
const org = (extra = {}) => ({ marketing: { autopilot: { capPerDayPaise: 200000 } }, ...extra });
const flat = (fromDate) => ({ marketingPlan: { type: 'flat', monthlyFeePaise: 1670000, fromDate } });

test('istParts: 18:29:59Z on 31 Dec is still December in IST, 18:30Z is January', () => {
  const dec = L.istParts(at('2026-12-31T18:29:59.999Z'));
  assert.equal(dec.date, '2026-12-31');
  assert.equal(dec.monthKey, '202612');
  assert.equal(dec.daysInMonth, 31);
  const jan = L.istParts(at('2026-12-31T18:30:00.000Z'));
  assert.equal(jan.date, '2027-01-01');
  assert.equal(jan.monthKey, '202701');
  assert.equal(jan.day, 1);
});

test('istParts: 1 Feb 00:10 IST is still 31 Jan in UTC but February here; February 2027 has 28 days', () => {
  const p = L.istParts(at('2027-01-31T18:40:00Z'));
  assert.equal(p.monthKey, '202702');
  assert.equal(p.daysInMonth, 28);
  assert.equal(L.istParts(at('2028-02-10T00:00:00Z')).daysInMonth, 29);
});

test('month cap is the daily cap times the IST month length', () => {
  assert.equal(L.monthCapPaise(200000, at('2027-01-15T00:00:00Z')), 6200000);
  assert.equal(L.monthCapPaise(200000, at('2027-02-15T00:00:00Z')), 5600000);
  assert.equal(L.monthCapPaise(200000, at('2027-04-30T18:29:00Z')), 6000000);
  assert.equal(L.monthCapPaise(200000, at('2027-04-30T18:30:00Z')), 6200000); // already 1 May in IST
  assert.throws(() => L.monthCapPaise(2000.5), /cap-not-integer-paise/);
});

test('only committed and actual money counts', () => {
  assert.equal(L.countedPaise({ state: 'approved', amountPaise: 500 }), 0);
  assert.equal(L.countedPaise({ state: 'committed', amountPaise: 500 }), 500);
  assert.equal(L.countedPaise({ state: 'actual', amountPaise: 700 }), 700);
  assert.equal(L.countedPaise({ state: 'actual', amountPaise: 7.5 }), 0);
  assert.equal(L.monthToDatePaise([{ state: 'approved', amountPaise: 1 }, { state: 'committed', amountPaise: 2 }, { state: 'actual', amountPaise: 3 }]), 5);
  assert.equal(L.wouldExceed({ monthCapPaise: 10, countedPaise: 8, amountPaise: 2 }), false);
  assert.equal(L.wouldExceed({ monthCapPaise: 10, countedPaise: 8, amountPaise: 3 }), true);
});

test('fee: none before the plan month, full from its first day, pro rata for a mid-month start', () => {
  const plan = { type: 'flat', monthlyFeePaise: 1670000, fromDate: '2027-01-01' };
  assert.equal(L.feeForMonthPaise(plan, at('2026-12-31T18:29:00Z')), 0);
  assert.equal(L.feeForMonthPaise(plan, at('2026-12-31T18:30:00Z')), 1670000);
  assert.equal(L.feeForMonthPaise(plan, at('2027-05-10T00:00:00Z')), 1670000);
  const mid = { ...plan, fromDate: '2027-01-17' }; // 15 of 31 days
  assert.equal(L.feeForMonthPaise(mid, at('2027-01-05T00:00:00Z')), Math.floor((1670000 * 15) / 31));
  assert.equal(L.feeForMonthPaise(null, at('2027-01-05T00:00:00Z')), 0);
  assert.equal(L.feeForMonthPaise({ type: 'per_call' }, at('2027-01-05T00:00:00Z')), 0);
});

test('ads left today spreads what is left over the days left and subtracts today', () => {
  // 31-day month, cap 62,00,000, nothing spent, day 1 → one 31st.
  assert.equal(L.adsLeftTodayPaise({ monthCapPaise: 6200000, countedPaise: 0, day: 1, daysInMonth: 31 }), 200000);
  // Fee 16,70,000 counted, day 1 → (62,00,000 - 16,70,000) / 31.
  assert.equal(L.adsLeftTodayPaise({ monthCapPaise: 6200000, countedPaise: 1670000, day: 1, daysInMonth: 31 }), Math.floor(4530000 / 31));
  // Already spent 1,00,000 today out of a 2,00,000 share.
  assert.equal(L.adsLeftTodayPaise({ monthCapPaise: 6200000, countedPaise: 100000, todayPaise: 100000, day: 1, daysInMonth: 31 }), 100000);
  // Last day gets everything left; a full month gets nothing.
  assert.equal(L.adsLeftTodayPaise({ monthCapPaise: 6200000, countedPaise: 6000000, day: 31, daysInMonth: 31 }), 200000);
  assert.equal(L.adsLeftTodayPaise({ monthCapPaise: 6200000, countedPaise: 6200000, day: 20, daysInMonth: 31 }), 0);
});

test('commit: bad input is refused before any write', async () => {
  const db = fakeDb();
  assert.equal((await L.commit(db, { org: org(), orgId: 'o', opId: '', kind: 'ads', amountPaise: 1 })).refused, 'bad-input');
  assert.equal((await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'coffee', amountPaise: 1 })).refused, 'bad-input');
  assert.equal((await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'ads', amountPaise: 1, state: 'maybe' })).refused, 'bad-input');
  assert.equal((await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'ads', amountPaise: 10.5 })).refused, 'bad-input');
  assert.equal((await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'ads', amountPaise: -1 })).refused, 'bad-input');
});

test('commit: a repeated opId is counted once', async () => {
  const db = fakeDb();
  const args = { org: org(), orgId: 'o', opId: 'ads:2027-01-05:meta', kind: 'ads', amountPaise: 150000, atMs: at('2027-01-05T06:00:00Z') };
  const a = await L.commit(db, args);
  assert.equal(a.ok, true);
  assert.equal(a.countedPaise, 150000);
  const b = await L.commit(db, args);
  assert.equal(b.ok, true);
  assert.equal(b.duplicate, true);
  const m = db.raw(L.LEDGER_MONTHS_COL, L.monthDocId('o', '202701'));
  assert.equal(m.countedPaise, 150000);
  assert.equal(m.byKind.ads, 150000);
  assert.equal(m.byDay['2027-01-05'], 150000);
  // Going back to approved is also a no-op.
  assert.equal((await L.commit(db, { ...args, state: 'approved' })).duplicate, true);
  // Reusing the opId for another kind is refused.
  assert.equal((await L.commit(db, { ...args, kind: 'offline' })).refused, 'bad-input');
});

test('commit: approved counts nothing; committed then actual replaces the amount', async () => {
  const db = fakeDb();
  const base = { org: org(), orgId: 'o', opId: 'print-1', kind: 'offline', atMs: at('2027-01-05T06:00:00Z') };
  await L.commit(db, { ...base, amountPaise: 300000, state: 'approved' });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701').countedPaise, 0);
  await L.commit(db, { ...base, amountPaise: 300000, state: 'committed' });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701').countedPaise, 300000);
  const r = await L.commit(db, { ...base, amountPaise: 280000, state: 'actual' });
  assert.equal(r.ok, true);
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701').countedPaise, 280000);
  // A corrected actual replaces the earlier actual.
  await L.commit(db, { ...base, amountPaise: 290000, state: 'actual' });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701').countedPaise, 290000);
  // The same actual again is a duplicate.
  assert.equal((await L.commit(db, { ...base, amountPaise: 290000, state: 'actual' })).duplicate, true);
});

test('commit: refuses a committed entry that would take the month over the cap', async () => {
  const db = fakeDb();
  const o = org({ marketing: { autopilot: { capPerDayPaise: 1000 } } }); // Rs 10 a day → Rs 310 in January
  const t = at('2027-01-10T06:00:00Z');
  assert.equal((await L.commit(db, { org: o, orgId: 'o', opId: 'a', kind: 'ads', amountPaise: 30000, atMs: t })).ok, true);
  const r = await L.commit(db, { org: o, orgId: 'o', opId: 'b', kind: 'ads', amountPaise: 1001, atMs: t });
  assert.equal(r.ok, false);
  assert.equal(r.refused, 'over-cap');
  assert.equal(r.monthCapPaise, 31000);
  assert.equal(r.leftPaise, 1000);
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701').countedPaise, 30000);
  assert.equal(db.raw(L.LEDGER_COL, L.entryDocId('o', 'b')), undefined);
  // Exactly up to the cap is allowed.
  assert.equal((await L.commit(db, { org: o, orgId: 'o', opId: 'c', kind: 'ads', amountPaise: 1000, atMs: t })).ok, true);
  // An actual is a fact: recorded even over the cap, and flagged.
  const act = await L.commit(db, { org: o, orgId: 'o', opId: 'd', kind: 'offline', amountPaise: 500, state: 'actual', atMs: t });
  assert.equal(act.ok, true);
  assert.equal(act.overCap, true);
});

test('commit: the cap resets at the IST month boundary, not the UTC one', async () => {
  const db = fakeDb();
  const o = org({ marketing: { autopilot: { capPerDayPaise: 1000 } } });
  // 31 Dec 23:59 IST: December is full.
  assert.equal((await L.commit(db, { org: o, orgId: 'o', opId: 'dec', kind: 'ads', amountPaise: 31000, atMs: at('2026-12-31T18:29:00Z') })).ok, true);
  assert.equal((await L.commit(db, { org: o, orgId: 'o', opId: 'dec2', kind: 'ads', amountPaise: 1, atMs: at('2026-12-31T18:29:30Z') })).refused, 'over-cap');
  // One minute later it is 1 Jan in IST (still 31 Dec in UTC): a fresh month.
  const jan = await L.commit(db, { org: o, orgId: 'o', opId: 'jan', kind: 'ads', amountPaise: 1, atMs: at('2026-12-31T18:30:00Z') });
  assert.equal(jan.ok, true);
  assert.equal(jan.entry.month, '202701');
  assert.equal(jan.entry.date, '2027-01-01');
});

test('commit: a later actual lands in the month the entry was first recorded in', async () => {
  const db = fakeDb();
  await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'ads', amountPaise: 100, atMs: at('2026-12-31T10:00:00Z') });
  await L.commit(db, { org: org(), orgId: 'o', opId: 'x', kind: 'ads', amountPaise: 120, state: 'actual', atMs: at('2027-01-03T10:00:00Z') });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202612').countedPaise, 120);
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701'), undefined);
});

test('fee: a flat plan accrues the fee once a month from fromDate, and it counts toward the cap', async () => {
  const db = fakeDb();
  const o = org(flat('2027-01-01'));
  await L.commit(db, { org: o, orgId: 'o', opId: 'dec', kind: 'ads', amountPaise: 100, atMs: at('2026-12-20T06:00:00Z') });
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202612').byKind.fee, 0);
  await L.commit(db, { org: o, orgId: 'o', opId: 'j1', kind: 'ads', amountPaise: 100, atMs: at('2027-01-02T06:00:00Z') });
  await L.commit(db, { org: o, orgId: 'o', opId: 'j2', kind: 'ads', amountPaise: 100, atMs: at('2027-01-03T06:00:00Z') });
  const jan = db.raw(L.LEDGER_MONTHS_COL, 'o__202701');
  assert.equal(jan.byKind.fee, 1670000);
  assert.equal(jan.countedPaise, 1670200);
  // Cap Rs 62,000 minus fee Rs 16,700 leaves Rs 45,300 for the rest.
  const r = await L.commit(db, { org: o, orgId: 'o', opId: 'big', kind: 'ads', amountPaise: 4530000, atMs: at('2027-01-04T06:00:00Z') });
  assert.equal(r.refused, 'over-cap');
  assert.equal(r.leftPaise, 6200000 - 1670200);
});

test('ledgerPosition: includes the fee before any commit and is read-only', async () => {
  const db = fakeDb();
  const pos = await L.ledgerPosition(db, { org: org(flat('2027-01-01')), orgId: 'o', nowMs: at('2027-01-01T03:00:00Z') });
  assert.equal(pos.month, '202701');
  assert.equal(pos.monthCapPaise, 6200000);
  assert.equal(pos.byKind.fee, 1670000);
  assert.equal(pos.leftInMonthPaise, 6200000 - 1670000);
  assert.equal(pos.adsLeftTodayPaise, Math.floor((6200000 - 1670000) / 31));
  assert.equal(db.raw(L.LEDGER_MONTHS_COL, 'o__202701'), undefined);
  const none = await L.ledgerPosition(db, { org: org(), orgId: 'o', nowMs: at('2027-01-01T03:00:00Z') });
  assert.equal(none.byKind.fee, 0);
  assert.equal(none.capPerDayPaise, 200000);
});
