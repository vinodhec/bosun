/**
 * Marketing connections: the shared safety layer under the marketing agent's hands (posting, Meta
 * ads, WhatsApp). Safety lives here, in code, not in the model:
 *
 *   - a mode per org and per hand: `off` (the default; every call refuses), `dry` (the would-be call
 *     is logged and nothing is sent) or `live`;
 *   - a kill switch per org: every write refuses (pausing ads is the one write that still runs);
 *   - every operation carries an `opId` and is written to the ops log; a repeat of a finished
 *     operation returns the first result and sends nothing;
 *   - the budget and claims checks are INJECTED functions (`budgetGuard`, `contentGuard`), so this
 *     code never depends on the autopilot's ledger or claims checker. With no guard supplied, `live`
 *     refuses; `dry` runs and says so in the log.
 *
 * Org config (written by the operator or the backend only; organisations writes are denied to
 * browsers in firestore.rules):
 *
 *   organisations/{orgId}.marketingConnections = {
 *     killSwitch: bool,                     also honoured: organisations/{orgId}.marketing.killSwitch
 *     killReason: string,
 *     posting:  { mode },
 *     ads:      { mode, adAccountId, pageId, maxDailyBudgetPaise, dailyAllowancePaise,
 *                 specialAdCategories, specialAdCategoryCountry },
 *     whatsapp: { mode, sendUrl, dailyCap },
 *   }
 *
 * Collections (server only, default deny):
 *   marketing_ops/{orgId}__{opId}   one row per operation: kind, mode, status, request, result,
 *                                   reason, attempts, a short history of every attempt.
 *
 * Guard interface (both guards; any thrown error counts as a refusal):
 *   budgetGuard({ orgId, opId, kind, amountPaise, previousPaise, detail }) -> { ok, reason? }
 *   contentGuard({ orgId, opId, kind, texts: string[], detail })           -> { ok, reason? }
 */

export const OPS = 'marketing_ops';
export const ORGS = 'organisations';
export const MODES = ['off', 'dry', 'live'];
export const OP_LEASE_MS = 5 * 60 * 1000;
const HISTORY_MAX = 20;

/** A refusal the caller can show as is. `code` is stable; `message` is plain words. */
export class MarketingRefusal extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'MarketingRefusal';
    this.code = code;
    this.detail = detail;
  }
}

export const isValidOpId = (s) => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(s);
export const opDocId = (orgId, opId) => `${orgId}__${opId}`;

/** The org doc's raw data, or null. */
export async function loadOrg(db, orgId) {
  if (typeof orgId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) return null;
  const snap = await db.collection(ORGS).doc(orgId).get();
  return snap.exists ? snap.data() : null;
}

export function connectionsConfig(org) {
  const c = org?.marketingConnections;
  return c && typeof c === 'object' ? c : {};
}

/** `off` unless the org config names `dry` or `live` for this hand. */
export function modeOf(org, hand) {
  const m = connectionsConfig(org)?.[hand]?.mode;
  return MODES.includes(m) ? m : 'off';
}

export function killSwitchOn(org) {
  return connectionsConfig(org).killSwitch === true || org?.marketing?.killSwitch === true;
}

/** IST calendar day, YYYY-MM-DD. */
export function istDateKey(ms = Date.now()) {
  return new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Run a guard. No guard: `live` refuses, `dry` passes with a note. A thrown error refuses.
 * @returns {Promise<{ ok: boolean, reason: string, guarded: boolean }>}
 */
export async function checkGuard(guard, name, mode, args) {
  if (typeof guard !== 'function') {
    if (mode === 'live') return { ok: false, reason: `no ${name} is connected, so live calls are refused`, guarded: false };
    return { ok: true, reason: `no ${name} connected (dry run only)`, guarded: false };
  }
  try {
    const r = await guard(args);
    if (r && r.ok === true) return { ok: true, reason: String(r.reason || ''), guarded: true };
    return { ok: false, reason: String(r?.reason || `${name} said no`), guarded: true };
  } catch (e) {
    return { ok: false, reason: `${name} failed: ${String(e?.message || e).slice(0, 200)}`, guarded: true };
  }
}

/** Drop anything that looks like a secret before a request is written to the log. */
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/token|secret|password|authorization/i.test(k)) continue;
    out[k] = redact(v);
  }
  return out;
}

const trimHistory = (h) => (h.length > HISTORY_MAX ? h.slice(-HISTORY_MAX) : h);

/**
 * Run one operation exactly once per (orgId, opId).
 *
 *   - status `done` already logged: the stored result is returned (`replay: true`), fn is not run;
 *   - another run holds a fresh lease: `{ status: 'in_progress' }`, fn is not run;
 *   - the same opId used for a different kind: refused (a caller bug, never silently merged);
 *   - otherwise fn runs. fn returns `{ status: 'done' | 'dry' | 'refused', result?, reason? }` or
 *     throws (logged as `failed`). Only `done` is final: a `dry`, `refused` or `failed` op can run
 *     again with the same opId (for example after the mode is switched to live).
 *
 * @returns {Promise<{ status, result, reason, replay: boolean, opId }>}
 */
export async function runOp(db, { orgId, opId, kind, mode, request, now = Date.now, log = () => {} }, fn) {
  if (!isValidOpId(opId)) throw new MarketingRefusal('BAD_OP_ID', 'opId is required: letters, digits, _ . : - only, at most 120 characters.');
  const ref = db.collection(OPS).doc(opDocId(orgId, opId));
  const startedAt = now();
  const claim = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const d = s.exists ? s.data() : null;
    if (d && d.kind !== kind) return { conflict: d.kind };
    if (d?.status === 'done') return { replay: d };
    if (d?.status === 'pending' && (d.leaseUntil || 0) > startedAt) return { busy: true };
    const base = {
      orgId, opId, kind, mode, request: redact(request ?? null),
      status: 'pending', leaseUntil: startedAt + OP_LEASE_MS,
      attempts: (d?.attempts || 0) + 1, createdAt: d?.createdAt || startedAt, updatedAt: startedAt,
      result: d?.result ?? null, reason: d?.reason ?? null, history: d?.history || [],
    };
    tx.set(ref, base);
    return { claimed: base };
  });
  if (claim.conflict) {
    throw new MarketingRefusal('OP_ID_REUSED', `opId ${opId} was already used for a ${claim.conflict} operation.`);
  }
  if (claim.replay) {
    return { status: 'done', result: claim.replay.result ?? null, reason: claim.replay.reason ?? null, replay: true, opId };
  }
  if (claim.busy) return { status: 'in_progress', result: null, reason: 'another run of this operation is in progress', replay: false, opId };

  let out;
  try {
    out = (await fn()) || { status: 'done' };
  } catch (e) {
    const reason = String(e?.message || e).slice(0, 500);
    const code = e instanceof MarketingRefusal ? e.code : (e?.code || 'ERROR');
    const status = e instanceof MarketingRefusal ? 'refused' : 'failed';
    await ref.set({
      ...claim.claimed, status, reason, errorCode: code, leaseUntil: 0, updatedAt: now(),
      history: trimHistory([...claim.claimed.history, { at: now(), mode, status, reason }]),
    });
    log('marketing:op', { orgId, opId, kind, mode, status, reason });
    if (e instanceof MarketingRefusal) return { status, result: null, reason, code, replay: false, opId };
    throw e;
  }
  const status = ['done', 'dry', 'refused'].includes(out.status) ? out.status : 'done';
  const result = out.result === undefined ? null : redact(out.result);
  const reason = out.reason ? String(out.reason).slice(0, 500) : null;
  await ref.set({
    ...claim.claimed, status, result, reason, ...(out.code ? { errorCode: out.code } : {}), leaseUntil: 0, updatedAt: now(),
    history: trimHistory([...claim.claimed.history, { at: now(), mode, status, ...(reason ? { reason } : {}) }]),
  });
  log('marketing:op', { orgId, opId, kind, mode, status, ...(reason ? { reason } : {}) });
  return { status, result, reason, ...(out.code ? { code: out.code } : {}), replay: false, opId };
}

/** A refusal as an op outcome (logged as `refused`, never final). */
export const refuse = (code, reason) => ({ status: 'refused', code, reason });
