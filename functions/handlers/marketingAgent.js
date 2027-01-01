/**
 * Marketing agent — the signed endpoint a customer platform calls, and the money side.
 *
 * The brain is utils/marketingAgent.js. This file does four things around it:
 *   1. Auth: HMAC over the raw body with the org's sourcing secret (it moves money).
 *   2. Gates: the wallet gate, then the monthly cap. At MARKETING_DEGRADE_AT of the cap only the
 *      weekly plan still runs; at the cap every AI call stops until the month rolls over. Reading
 *      and deciding (approve a draft, approve a memory, log a decision) is never gated — it costs
 *      nothing and it is the customer's own data.
 *   3. Numbers: `get_numbers` is a signed call back to the customer platform, which computes the
 *      report in code from its own database.
 *   4. Settle: the real provider cost of the action, priced by marketingChargePaise (the only
 *      place the multipliers live), idempotent on the caller's key, same accrual discipline as the
 *      other lanes. A paused org is waived and logged; waived spend still counts toward the cap,
 *      so a free trial cannot run past it. An org on a flat marketing plan (`marketingPlan`, from its
 *      fromDate in IST) is recorded as `included` and never debited; that spend still counts toward
 *      the cap, which stays as a safety stop on our cost.
 *
 * `handleMarketing` is the whole request minus HTTP, so it can be driven directly in tests.
 */
import { onRequest } from 'firebase-functions/v2/https';
import { ANTHROPIC_API_KEY } from '../utils/secrets.js';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { verifyCustomerSignature, logReject } from '../utils/customerAuth.js';
import { walletHalts, logWalletSkip } from '../utils/walletGate.js';
import { signPayload } from '../utils/sourcing.js';
import {
  marketingChargePaise, marketingCapState, marketingActionAllowed, MARKETING_MONTHLY_CAP_PAISE,
  accrueComposeCharge, isServicePaused, flatMarketingPlan,
} from '../shared/billing.js';
import * as M from '../utils/marketingAgent.js';
import { orgSiteUrl } from '../utils/marketingLinks.js';

const REGION = 'asia-south1';
const SERVICE = 'marketing_agent';
const METER_LOG = 'usage_meter_log';
const USAGE = 'marketing_usage';

/** Actions that call a model. Everything else is free bookkeeping. */
const AI_ACTIONS = new Set(['chat', 'draft', 'weekly_plan', 'distill']);

export const monthKey = (ms = Date.now()) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 7).replace('-', '');
const cleanKey = (s) => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 120);

export async function usageOf(db, orgId, month = monthKey()) {
  const snap = await db.collection(USAGE).doc(`${orgId}__${month}`).get();
  const u = snap.exists ? snap.data() : {};
  return {
    billedPaise: Number(u.billedPaise) || 0, waivedPaise: Number(u.waivedPaise) || 0,
    includedPaise: Number(u.includedPaise) || 0, calls: Number(u.calls) || 0,
  };
}

/** What the customer sees: a percentage of the monthly budget and a state. No rupee breakdown. */
export function publicStatus(usage, capPaise) {
  // Included (flat-plan and autopilot) usage counts toward the ceiling too: it is a safety stop on our cost.
  const s = marketingCapState(usage.billedPaise + usage.waivedPaise + (usage.includedPaise || 0), capPaise);
  return { state: s.state, percent: s.percent, capInr: Math.round(capPaise / 100), month: monthKey() };
}

/** Signed call to the customer platform for one code-computed report. */
export function platformNumbers({ orgId, dataUrl, secret }) {
  return async ({ report, days, town, weeks }) => {
    if (!dataUrl) throw new Error('numbers-not-connected');
    const body = JSON.stringify({ orgId, report, days, town: town || '', ...(weeks ? { weeks } : {}) });
    const { signature, timestamp } = signPayload(secret, body);
    const resp = await fetch(dataUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bosun-signature': signature, 'x-bosun-timestamp': String(timestamp) },
      body,
      signal: AbortSignal.timeout(45000),
    });
    if (!resp.ok) throw new Error(`numbers-http-${resp.status}`);
    return resp.json();
  };
}

/**
 * Charge one action. Idempotent on `key`: a second settle for the same key reads the stored row
 * and charges nothing. Returns what was charged and the month's usage after it.
 */
export async function settleMarketing(db, { orgId, action, key, spend, nowMs = Date.now() }) {
  const pricePaise = marketingChargePaise(spend);
  const month = monthKey(nowMs);
  const logRef = db.collection(METER_LOG).doc(`${orgId}:${SERVICE}:${action}:${key}`);
  const usageRef = db.collection(USAGE).doc(`${orgId}__${month}`);
  const out = { pricePaise, chargedPaise: 0, waived: false, included: false, alreadyBilled: false };
  if (pricePaise <= 0) return out;
  await db.runTransaction(async (tx) => {
    const orgRef = db.collection('organisations').doc(orgId);
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) return;
    if ((await tx.get(logRef)).exists) {
      out.alreadyBilled = true;
      return;
    }
    const org = orgSnap.data();
    const base = {
      orgId, service: SERVICE, action, idempotencyKey: key, qty: 1, pricePaise,
      bosunKeyCostUsd: Number(spend.bosunKeyCostUsd.toFixed(6)), byokCostUsd: Number(spend.byokCostUsd.toFixed(6)),
      calls: spend.calls, createdAt: FieldValue.serverTimestamp(),
    };
    const usageInc = {
      orgId, month, calls: FieldValue.increment(1),
      bosunKeyCostUsd: FieldValue.increment(spend.bosunKeyCostUsd), byokCostUsd: FieldValue.increment(spend.byokCostUsd),
      updatedAt: FieldValue.serverTimestamp(),
    };
    // A flat monthly plan in force: record the call, count it toward the ceiling, debit nothing.
    if (flatMarketingPlan(org, nowMs)) {
      tx.set(logRef, { ...base, debitInr: 0, included: true, includedPaise: pricePaise });
      tx.set(usageRef, { ...usageInc, includedPaise: FieldValue.increment(pricePaise) }, { merge: true });
      out.included = true;
      return;
    }
    if (isServicePaused(org, SERVICE)) {
      tx.set(logRef, { ...base, debitInr: 0, waived: true, waivedPaise: pricePaise });
      tx.set(usageRef, { ...usageInc, waivedPaise: FieldValue.increment(pricePaise) }, { merge: true });
      out.waived = true;
      return;
    }
    const { debitInr, accrualPaise } = accrueComposeCharge(org.marketingAccrualPaise, pricePaise);
    const update = { marketingAccrualPaise: accrualPaise };
    if (debitInr > 0) {
      update.balance = Number(org.balance ?? 0) - debitInr;
      tx.set(db.collection('transactions').doc(), {
        orgId, type: 'debit', kind: SERVICE, amount: debitInr, count: 1,
        description: `Marketing assistant (${action.replace('_', ' ')})`,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    tx.update(orgRef, update);
    tx.set(logRef, { ...base, debitInr });
    tx.set(usageRef, { ...usageInc, billedPaise: FieldValue.increment(pricePaise) }, { merge: true });
    out.chargedPaise = pricePaise;
  });
  return out;
}

/**
 * One authenticated request. `deps.fetchNumbers` overrides the platform call (tests).
 * Returns `{ status, json }`.
 */
export async function handleMarketing({ db, body, deps = {} }) {
  const orgId = String(body.orgId || '');
  const action = String(body.action || '');
  const orgSnap = await db.collection('organisations').doc(orgId).get();
  if (!orgSnap.exists) return { status: 404, json: { error: 'NO_ORG' } };
  const org = orgSnap.data();
  const cfg = org.marketing || {};
  if (!cfg.enabled) return { status: 403, json: { error: 'NOT_ENABLED' } };
  const capPaise = Number(cfg.capPaise) > 0 ? Number(cfg.capPaise) : MARKETING_MONTHLY_CAP_PAISE;
  const by = String(body.staff || '').slice(0, 80);

  // ── Free bookkeeping: reads and human decisions ──
  if (action === 'status') return { status: 200, json: { ok: true, status: publicStatus(await usageOf(db, orgId), capPaise) } };
  if (action === 'drafts') return { status: 200, json: { ok: true, drafts: await M.listDrafts(db, orgId, { status: body.status || null }) } };
  if (action === 'draft_decide') return { status: 200, json: await M.decideDraft(db, orgId, { id: body.id, decision: body.decision, by, note: body.note, finalBody: body.finalBody }) };
  if (action === 'memories') {
    const rows = await M.listMemories(db, orgId, ['proposed', 'approved', 'rejected']);
    return { status: 200, json: { ok: true, memories: rows.map(({ proposedAt, ...m }) => m) } };
  }
  if (action === 'memory_decide') return { status: 200, json: await M.decideMemory(db, orgId, { id: body.id, decision: body.decision, by, shelf: body.shelf }) };
  if (action === 'memory_add') return { status: 200, json: await M.addMemory(db, orgId, { text: body.text, shelf: body.shelf, by }) };
  if (action === 'decisions') {
    const rows = await M.listDecisions(db, orgId);
    return { status: 200, json: { ok: true, decisions: rows.map(({ at, ...d }) => d) } };
  }
  if (action === 'decision_add') return { status: 200, json: await M.addDecision(db, orgId, { text: body.text, by, overrules: body.overrules }) };
  if (action === 'chat_get') return { status: 200, json: { ok: true, ...(await M.getChat(db, orgId, cleanKey(body.chatId))) } };
  if (action === 'plan_get') return { status: 200, json: { ok: true, plan: await M.getPlan(db, orgId) } };

  if (!AI_ACTIONS.has(action)) return { status: 400, json: { error: 'unknown-action' } };

  // ── Gates on anything that spends ──
  if (walletHalts(org, SERVICE)) {
    logWalletSkip('marketingAgent', orgId, org);
    return { status: 402, json: { error: 'LOW_BALANCE' } };
  }
  const before = publicStatus(await usageOf(db, orgId), capPaise);
  if (!marketingActionAllowed(before.state, action)) {
    return { status: 429, json: { error: 'MONTHLY_CAP', status: before } };
  }

  const secretSnap = await db.collection('orgSecrets').doc(orgId).get();
  const secrets = secretSnap.exists ? secretSnap.data() : {};
  const keys = {
    openaiKey: secrets.marketing?.openaiKey || '', openaiModel: secrets.marketing?.openaiModel || '',
    geminiKey: secrets.marketing?.geminiKey || '', geminiModel: secrets.marketing?.geminiModel || '',
  };
  const common = {
    db, orgId, keys, profile: cfg.profile || {}, siteUrl: orgSiteUrl({ marketing: cfg }),
    fetchNumbers: deps.fetchNumbers || platformNumbers({ orgId, dataUrl: cfg.dataUrl, secret: secrets.sourcing?.secret }),
  };

  let result;
  let key;
  if (action === 'chat') {
    const chatId = cleanKey(body.chatId);
    const turnId = cleanKey(body.turnId);
    if (!chatId || !turnId) return { status: 400, json: { error: 'chatId and turnId required' } };
    key = `${chatId}.${turnId}`;
    result = await M.chatTurn({ ...common, chatId, turnId, message: body.message, mode: body.mode === 'deep' ? 'deep' : 'quick', staff: by });
  } else if (action === 'draft') {
    key = cleanKey(body.draftKey);
    if (!key) return { status: 400, json: { error: 'draftKey required' } };
    const ctx = { ...common, spend: M.newSpend(), brief: body.brief || {} };
    const d = await M.createDraft(ctx);
    result = { ...d, spend: ctx.spend };
  } else if (action === 'weekly_plan') {
    result = await M.weeklyPlan(common);
    key = `${result.week}.${cleanKey(body.runKey) || 'auto'}`;
  } else {
    result = await M.distill({ ...common, sinceMs: Number(body.sinceMs) || undefined });
    key = cleanKey(body.runKey) || new Date().toISOString().slice(0, 10);
  }

  // Money is settled on whatever was actually spent, including when the action then errored out.
  const { spend, ...publicResult } = result;
  const billing = await settleMarketing(db, { orgId, action, key, spend });
  console.log('marketingAgent:settle', orgId, action, JSON.stringify({
    pricePaise: billing.pricePaise, charged: billing.chargedPaise, waived: billing.waived, included: billing.included,
    bosunUsd: Number(spend.bosunKeyCostUsd.toFixed(5)), byokUsd: Number(spend.byokCostUsd.toFixed(5)),
  }));
  const after = publicStatus(await usageOf(db, orgId), capPaise);
  if (publicResult.error) return { status: publicResult.error === 'chat-full' ? 409 : 422, json: { error: publicResult.error, status: after } };
  return { status: 200, json: { ok: true, ...publicResult, status: after } };
}

export const marketingAgent = onRequest(
  { region: REGION, timeoutSeconds: 300, memory: '512MiB', cors: false, secrets: [ANTHROPIC_API_KEY] },
  async (req, res) => {
    let orgId = '';
    try {
      if (req.method !== 'POST') {
        res.status(405).json({ error: 'POST only' });
        return;
      }
      const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
      const body = req.body || JSON.parse(rawBody || '{}');
      orgId = String(body.orgId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
      if (!orgId || orgId !== String(body.orgId)) {
        res.status(400).json({ error: 'orgId required' });
        return;
      }
      const db = getFirestore();
      const secretSnap = await db.collection('orgSecrets').doc(orgId).get();
      const secret = secretSnap.exists ? secretSnap.data()?.sourcing?.secret : null;
      const v = verifyCustomerSignature(rawBody, req.get('x-bosun-signature'), req.get('x-bosun-timestamp'), secret);
      if (!v.ok) {
        logReject('marketingAgent', { orgId, status: 401, reason: v.reason });
        res.status(401).json({ error: 'invalid_signature' });
        return;
      }
      const out = await handleMarketing({ db, body });
      res.status(out.status).json(out.json);
    } catch (e) {
      console.error('marketingAgent:err', orgId, e?.message || e);
      res.status(500).json({ error: 'internal' });
    }
  },
);
