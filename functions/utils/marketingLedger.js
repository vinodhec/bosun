/**
 * Marketing ledger — one all-in budget per org (plan section 0d, founder 22 Dec 2026: "Everything
 * included 2000 per day").
 *
 * The cap is a daily figure (default Rs 2,000) turned into a month cap: cap x days in the IST
 * calendar month. Against it count four kinds of money: `fee` (the flat marketing fee, accrued once
 * a month from the org's flat plan), `ticket` (developer tickets), `ads` and `offline` (print,
 * stalls, field material). Each entry is `approved` (earmarked, counts nothing yet), `committed`
 * (promised or spent, amount known) or `actual` (the real amount, from a receipt or a statement).
 * Only committed and actual money counts toward the month.
 *
 * Amounts are integer paise. No LLM anywhere in this file: the arithmetic is pure functions, and
 * the only writer that can spend is `commit`, a Firestore transaction that refuses when the month
 * would go over the cap and is idempotent on its `opId`.
 *
 * Storage (server-only):
 *   marketing_ledger/{orgId}__{sha(opId)}          one entry per operation
 *   marketing_ledger_months/{orgId}__{yyyymm}      running totals for the IST month:
 *     { orgId, month, countedPaise, byKind: {fee,ticket,ads,offline}, byDay: { 'YYYY-MM-DD': paise }, feeAccrued }
 *   `byDay` holds non-fee spend by IST day, so "what is left for ads today" needs one read.
 *
 * Ad money is written to the ledger in one place only: the ads watch's daily `actual`
 * (marketingGuards.js#makeRecordActual, opId `ads-actual:{date}`, replaced on each reading). Ad
 * budgets are planned through the budget guard, which reads this ledger and writes nothing; nothing
 * commits an ad budget in advance. Keep it that way: an advance `ads` entry for a day would be
 * counted next to that day's actual, and the same money would come off the month twice.
 */
import crypto from 'node:crypto';

export const LEDGER_COL = 'marketing_ledger';
export const LEDGER_MONTHS_COL = 'marketing_ledger_months';
export const KINDS = ['fee', 'ticket', 'ads', 'offline'];
export const STATES = ['approved', 'committed', 'actual'];
export const DEFAULT_CAP_PER_DAY_PAISE = 200000; // Rs 2,000 a day, all-in

const IST_MS = 5.5 * 3600 * 1000;

// ── Pure arithmetic ───────────────────────────────────────────────────────────────────────────

/** IST calendar facts for an instant. */
export function istParts(ms = Date.now()) {
  const d = new Date(ms + IST_MS);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const date = d.toISOString().slice(0, 10);
  return {
    date, year: y, month: m, day: d.getUTCDate(),
    monthKey: `${y}${String(m).padStart(2, '0')}`,
    daysInMonth: new Date(Date.UTC(y, m, 0)).getUTCDate(),
  };
}

export const isPaise = (n) => Number.isSafeInteger(n) && n >= 0;

/** Month cap = daily cap x days in the IST month of `ms`. */
export function monthCapPaise(capPerDayPaise, ms = Date.now()) {
  if (!isPaise(capPerDayPaise)) throw new Error('cap-not-integer-paise');
  return capPerDayPaise * istParts(ms).daysInMonth;
}

/** What an entry counts toward the month: its amount once committed or actual, nothing while approved. */
export function countedPaise(entry) {
  if (!entry || !['committed', 'actual'].includes(entry.state)) return 0;
  return isPaise(entry.amountPaise) ? entry.amountPaise : 0;
}

/** Sum of counted money over entries (any kind). */
export function monthToDatePaise(entries) {
  return (entries || []).reduce((s, e) => s + countedPaise(e), 0);
}

/**
 * The fee a flat plan accrues for the IST month of `ms`. Zero before the plan's start month; the
 * full monthly fee for a month the plan covers from its first day; days-in-plan pro rata (rounded
 * down to the paisa) for the month the plan starts mid-way.
 */
export function feeForMonthPaise(plan, ms = Date.now()) {
  if (!plan || plan.type !== 'flat' || !isPaise(plan.monthlyFeePaise) || !plan.monthlyFeePaise) return 0;
  const p = istParts(ms);
  const first = `${p.date.slice(0, 7)}-01`;
  const last = `${p.date.slice(0, 7)}-${String(p.daysInMonth).padStart(2, '0')}`;
  const from = String(plan.fromDate || '');
  if (!from || from > last) return 0;
  if (from <= first) return plan.monthlyFeePaise;
  const daysIn = p.daysInMonth - Number(from.slice(8, 10)) + 1;
  return Math.floor((plan.monthlyFeePaise * daysIn) / p.daysInMonth);
}

/**
 * What is left for ads (and offline) today. The month's remaining money is spread evenly over the
 * days left (today included), minus what was already spent today, and never more than what is left
 * in the month. All arguments in paise; returns a non-negative integer.
 *   monthCapPaise   the month cap
 *   countedPaise    month-to-date counted money, all kinds, INCLUDING today's
 *   todayPaise      non-fee money counted today
 *   day, daysInMonth  IST day of month and length
 */
export function adsLeftTodayPaise({ monthCapPaise: cap, countedPaise: counted, todayPaise = 0, day, daysInMonth }) {
  const left = cap - counted;
  if (left <= 0) return 0;
  const daysLeft = Math.max(1, daysInMonth - day + 1);
  const startOfToday = cap - (counted - todayPaise);
  const todayShare = Math.floor(startOfToday / daysLeft) - todayPaise;
  return Math.max(0, Math.min(left, todayShare));
}

/** True when adding `amountPaise` would take the month over the cap. */
export const wouldExceed = ({ monthCapPaise: cap, countedPaise: counted, amountPaise }) => counted + amountPaise > cap;

// ── Storage ───────────────────────────────────────────────────────────────────────────────────

export const entryDocId = (orgId, opId) => `${orgId}__${crypto.createHash('sha256').update(String(opId)).digest('hex').slice(0, 32)}`;
export const monthDocId = (orgId, monthKey) => `${orgId}__${monthKey}`;

/** Ledger settings for an org: daily cap from `marketing.autopilot.capPerDayPaise`, fee from the flat plan. */
export function ledgerConfig(org) {
  const cap = Number(org?.marketing?.autopilot?.capPerDayPaise);
  return {
    capPerDayPaise: isPaise(cap) && cap > 0 ? cap : DEFAULT_CAP_PER_DAY_PAISE,
    plan: org?.marketingPlan?.type === 'flat' ? org.marketingPlan : null,
  };
}

function emptyMonth(orgId, monthKey) {
  return { orgId, month: monthKey, countedPaise: 0, byKind: { fee: 0, ticket: 0, ads: 0, offline: 0 }, byDay: {}, feeAccrued: false };
}

/** Mutates `m` to add the month's fee once (from the flat plan in force on that month's last day). */
function accrueFeeInto(m, plan, ms) {
  if (m.feeAccrued) return 0;
  const fee = feeForMonthPaise(plan, ms);
  m.feeAccrued = true;
  m.feePaise = fee;
  m.countedPaise += fee;
  m.byKind.fee += fee;
  return fee;
}

/**
 * Record or advance one ledger operation. Transactional and idempotent on `opId`.
 *   state 'approved'  earmark only (no cap check, counts nothing)
 *   state 'committed' refuses with { ok:false, refused:'over-cap' } when the month would exceed the cap
 *   state 'actual'    the real amount; replaces what was counted for this opId. Recorded even when it
 *                     takes the month over (it is a fact), flagged `overCap: true`.
 * A repeat with the same opId and the same or an earlier state changes nothing ({ duplicate: true }).
 * `org` supplies the cap and the plan; `atMs` fixes the IST month and day the money belongs to.
 */
export async function commit(db, { org, orgId, opId, kind, amountPaise, state = 'committed', atMs = Date.now(), note = '', by = 'autopilot' }) {
  if (!orgId || !String(opId || '').trim()) return { ok: false, refused: 'bad-input', reason: 'orgId and opId required' };
  if (!KINDS.includes(kind)) return { ok: false, refused: 'bad-input', reason: 'kind' };
  if (!STATES.includes(state)) return { ok: false, refused: 'bad-input', reason: 'state' };
  if (!isPaise(amountPaise)) return { ok: false, refused: 'bad-input', reason: 'amountPaise must be a non-negative integer' };

  const { capPerDayPaise, plan } = ledgerConfig(org);
  const entryRef = db.collection(LEDGER_COL).doc(entryDocId(orgId, opId));

  return db.runTransaction(async (tx) => {
    const entrySnap = await tx.get(entryRef);
    const prior = entrySnap.exists ? entrySnap.data() : null;
    // The money belongs to the month it was first recorded in, so a later "actual" lands in the same month.
    const when = prior ? Number(prior.atMs) : atMs;
    const p = istParts(when);
    const monthRef = db.collection(LEDGER_MONTHS_COL).doc(monthDocId(orgId, p.monthKey));
    const monthSnap = await tx.get(monthRef);

    if (prior) {
      if (prior.kind !== kind) return { ok: false, refused: 'bad-input', reason: 'opId already used for another kind' };
      if (STATES.indexOf(state) <= STATES.indexOf(prior.state) && !(state === 'actual' && prior.state === 'actual' && prior.amountPaise !== amountPaise)) {
        return { ok: true, duplicate: true, entry: prior };
      }
    }

    const m = monthSnap.exists ? { ...emptyMonth(orgId, p.monthKey), ...monthSnap.data() } : emptyMonth(orgId, p.monthKey);
    m.byKind = { fee: 0, ticket: 0, ads: 0, offline: 0, ...m.byKind };
    m.byDay = { ...m.byDay };
    const monthEnd = Date.UTC(p.year, p.month - 1, p.daysInMonth, 12) - IST_MS;
    accrueFeeInto(m, plan, monthEnd);

    const cap = capPerDayPaise * p.daysInMonth;
    const before = countedPaise(prior);
    const after = countedPaise({ state, amountPaise });
    const delta = after - before;
    if (state === 'committed' && wouldExceed({ monthCapPaise: cap, countedPaise: m.countedPaise, amountPaise: delta })) {
      // The fee accrual is still saved, so the month's totals are right for the next reader.
      if (!monthSnap.exists || !monthSnap.data().feeAccrued) tx.set(monthRef, { ...m, monthCapPaise: cap, updatedAtMs: Date.now() });
      return { ok: false, refused: 'over-cap', monthCapPaise: cap, countedPaise: m.countedPaise, amountPaise, leftPaise: Math.max(0, cap - m.countedPaise) };
    }

    m.countedPaise += delta;
    m.byKind[kind] += delta;
    if (kind !== 'fee') m.byDay[p.date] = (Number(m.byDay[p.date]) || 0) + delta;
    const entry = {
      orgId, opId: String(opId), kind, state, amountPaise, atMs: when, month: p.monthKey, date: p.date,
      note: String(note || '').slice(0, 300), by: String(by || '').slice(0, 80),
      history: [...(prior?.history || []), { state, amountPaise, atMs: Date.now() }].slice(-10),
      updatedAtMs: Date.now(),
    };
    tx.set(entryRef, entry);
    tx.set(monthRef, { ...m, monthCapPaise: cap, updatedAtMs: Date.now() });
    return { ok: true, entry, monthCapPaise: cap, countedPaise: m.countedPaise, overCap: m.countedPaise > cap };
  });
}

/**
 * Where the org stands for the IST month of `nowMs` (read-only). The fee is included even if no
 * commit has accrued it yet this month, so the position never looks richer than it is.
 */
export async function ledgerPosition(db, { org, orgId, nowMs = Date.now() }) {
  const { capPerDayPaise } = ledgerConfig(org);
  const p = istParts(nowMs);
  const snap = await db.collection(LEDGER_MONTHS_COL).doc(monthDocId(orgId, p.monthKey)).get();
  const m = snap.exists ? { ...emptyMonth(orgId, p.monthKey), ...snap.data() } : emptyMonth(orgId, p.monthKey);
  m.byKind = { fee: 0, ticket: 0, ads: 0, offline: 0, ...m.byKind };
  const { plan } = ledgerConfig(org);
  const monthEnd = Date.UTC(p.year, p.month - 1, p.daysInMonth, 12) - IST_MS;
  accrueFeeInto(m, plan, monthEnd);
  const cap = capPerDayPaise * p.daysInMonth;
  const todayPaise = Number(m.byDay?.[p.date]) || 0;
  return {
    month: p.monthKey, date: p.date, capPerDayPaise, monthCapPaise: cap,
    countedPaise: m.countedPaise, byKind: m.byKind, todayPaise,
    leftInMonthPaise: Math.max(0, cap - m.countedPaise),
    adsLeftTodayPaise: adsLeftTodayPaise({ monthCapPaise: cap, countedPaise: m.countedPaise, todayPaise, day: p.day, daysInMonth: p.daysInMonth }),
  };
}
