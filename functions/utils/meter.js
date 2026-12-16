/**
 * Metered service registry + the ONE settle transaction behind it.
 *
 * Every metered line in Bosun follows the same three rules, and they only stay true if there is a
 * single implementation of them:
 *   1. Price is resolved on OUR side, from the org doc — never carried on the wire, never shown on
 *      a customer surface (see priceForService in shared/billing.js).
 *   2. Sub-rupee prices ACCRUE in paise on the org and debit whole rupees as the accrual crosses
 *      ₹1 — "sum, then round once", so a ₹0.25 line can't round to ₹1 four times.
 *   3. The idempotency log row and the money move in ONE transaction, so a redelivery is a
 *      charged:0 no-op and the accrual carry can never drift from the balance.
 *
 * This module was extracted when the defect lane became the eighth caller of that transaction. It
 * owns the service table (previously inline in handlers/usageMeter.js) so the price, the accrual
 * field and the ledger `kind` for a line are declared in exactly one place; `usageMeter` (the
 * customer-facing HTTP meter) and any in-process settler both go through `settleMetered`.
 */
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import {
  AUTOPOST_USAGE_PRICE_PAISE,
  WA_MESSAGE_DELIVERED_PRICE_PAISE,
  DAILY_PLAN_PRICE_PAISE,
  PACKAGE_PITCH_CARD_PRICE_PAISE,
  PACKAGE_PITCH_CONVERSION_PRICE_PAISE,
  SEO_REPORT_REPLAY_PRICE_PAISE,
  BLOG_CLASSIFY_PRICE_PAISE,
  EOD_SUMMARY_PRICE_PAISE,
  DM_COMPOSE_PRICE_PAISE,
  DEFECT_TRIAGE_PRICE_PAISE,
  DEFECT_FIX_PRICE_PAISE,
  DEFECT_REGRESSION_TEST_PRICE_PAISE,
  DEFECT_SLA_REPORT_PRICE_PAISE,
  ASSISTANT_MESSAGE_PRICE_PAISE,
  ASSISTANT_OUTCOME_PRICE_PAISE,
  STAFF_ASSESSMENT_PRICE_PAISE,
  STAFF_CHAT_PRICE_PAISE,
  STAFF_TRAINING_DAY_PRICE_PAISE,
  CONSOLE_MINUTE_PRICE_PAISE,
  VOICE_MINUTE_PRICE_PAISE,
  voiceAiCallPricePaise,
  REEL_PHOTO_PRICE_PAISE,
  REEL_ANIMATED_PRICE_PAISE,
  BUYER_CHECK_PRICE_PAISE,
  BUYER_CHECK_DEEP_PRICE_PAISE,
  accrueComposeCharge,
  isServicePaused,
  priceForService,
} from '../shared/billing.js';
import { opsWatchDayPricePaise } from '../shared/billing.js';

export const METER_LOG = 'usage_meter_log';

/**
 * Per-service pricing + ledger identity. Unknown services are rejected, not defaulted — a typo must
 * not bill. Each service accrues on its OWN org field (paise) and writes its own transaction kind,
 * so the operator's ledger stays legible per service line.
 *
 * `pricePaise` here is the DEFAULT. An org carrying `pricing[service]` is billed that instead — the
 * price is read from the same org snapshot the debit uses, inside the settle transaction.
 */
export const SERVICE_DEFS = {
  auto_post: {
    pricePaise: AUTOPOST_USAGE_PRICE_PAISE,
    accrualField: 'autopostAccrualPaise',
    kind: 'autopost_usage',
    label: 'Auto-posted listing service',
  },
  wa_message_delivered: {
    pricePaise: WA_MESSAGE_DELIVERED_PRICE_PAISE,
    accrualField: 'waAccrualPaise',
    kind: 'whatsapp_usage',
    label: 'WhatsApp outreach — delivered message',
  },
  daily_plan: {
    pricePaise: DAILY_PLAN_PRICE_PAISE,
    accrualField: 'plannerAccrualPaise',
    kind: 'daily_plan',
    label: 'Nightly admin work-queue plan',
  },
  // Package pitch lane (2026-10-10): per card the planner puts in a caller's plan — settled by
  // planDailyTasks in the same run as the plan-day charge, qty = cards, key = dateKey.
  package_pitch_card: {
    pricePaise: PACKAGE_PITCH_CARD_PRICE_PAISE,
    accrualField: 'packagePitchCardAccrualPaise',
    kind: 'package_pitch_card',
    label: 'Package pitch — card planned',
  },
  // …and per conversion: a pitched seller paid (plan or single buyer). Reported by the platform's
  // payment-capture hook via usageMeter, idempotency key = the payment doc id.
  package_pitch_conversion: {
    pricePaise: PACKAGE_PITCH_CONVERSION_PRICE_PAISE,
    accrualField: 'packagePitchConversionAccrualPaise',
    kind: 'package_pitch_conversion',
    label: 'Package pitch — conversion (seller paid)',
  },
  // Normally settled in-process by seoWeeklyReport at the flat held price; this tracks the same
  // constant so a ledger replay prices identically — after any successful run the shared log row
  // makes such a replay a charged:0 no-op anyway.
  // Ops watch (2026-10-24): one event per IST day from the customer's ops-host runner, priced by
  // the date itself (banded-flat 450/500/550, shared/billing.js) — `priceFor` wins over pricePaise.
  ops_watch_day: {
    pricePaise: 52500,
    priceFor: (idempotencyKey) => opsWatchDayPricePaise(idempotencyKey),
    accrualField: 'opsWatchAccrualPaise',
    kind: 'ops_watch',
    label: 'Ops watch — cost guard, auto-block and flow checks (per day)',
  },
  seo_weekly_report: {
    pricePaise: SEO_REPORT_REPLAY_PRICE_PAISE,
    accrualField: 'seoReportAccrualPaise',
    kind: 'seo_weekly_report',
    label: 'Weekly SEO report',
  },
  // Normally settled in-process by blogIntelligence (amount = price × blogs classified that run,
  // accrued via blogClassifyAccrualPaise). Registered here so a ledger replay/backfill of a single
  // classified blog prices identically; the in-process log row makes a post-settle replay a no-op.
  blog_classify: {
    pricePaise: BLOG_CLASSIFY_PRICE_PAISE,
    accrualField: 'blogClassifyAccrualPaise',
    kind: 'blog_classify',
    label: 'Blog audience classification',
  },
  // Normally settled in-process by eodSummary on the platform's ack (charged only on sent > 0);
  // registered here so a ledger replay/backfill prices identically and dedupes on the same row.
  eod_summary: {
    pricePaise: EOD_SUMMARY_PRICE_PAISE,
    accrualField: 'eodSummaryAccrualPaise',
    kind: 'eod_summary',
    label: 'EOD WhatsApp team summary',
  },
  // Normally settled in-process by dmCompose on a successful composition (a degraded response is
  // free); registered here so a ledger replay prices identically and dedupes on the same row.
  dm_compose: {
    pricePaise: DM_COMPOSE_PRICE_PAISE,
    accrualField: 'dmComposeAccrualPaise',
    kind: 'dm_compose',
    label: 'Phone-hunt DM composed',
  },
  // Settled in-process by assistantChat on every DELIVERED reply (a degraded/fallback reply is free);
  // registered here so a ledger replay prices identically and dedupes on the same row.
  assistant_message: {
    pricePaise: ASSISTANT_MESSAGE_PRICE_PAISE,
    accrualField: 'assistantAccrualPaise',
    kind: 'assistant_message',
    label: 'Website assistant — reply delivered',
  },
  // Settled in-process by assistantChat once per NEW capture the assistant makes in a turn (the
  // platform marks the tool result `captured:true`); a repeat by the same visitor is not a capture.
  assistant_outcome: {
    pricePaise: ASSISTANT_OUTCOME_PRICE_PAISE,
    accrualField: 'assistantOutcomeAccrualPaise',
    kind: 'assistant_outcome',
    label: 'Website assistant — enquiry / requirement / listing captured',
  },
  // Settled in-process by staffCoach (shared/billing.js, "Staff coach").
  staff_assessment: {
    pricePaise: STAFF_ASSESSMENT_PRICE_PAISE,
    accrualField: 'staffAssessmentAccrualPaise',
    kind: 'staff_assessment',
    label: 'Staff training — assessment graded',
  },
  staff_chat: {
    pricePaise: STAFF_CHAT_PRICE_PAISE,
    accrualField: 'staffChatAccrualPaise',
    kind: 'staff_chat',
    label: 'Ask MaadiVeedu Admin — staff chat conversation',
  },
  staff_training_day: {
    pricePaise: STAFF_TRAINING_DAY_PRICE_PAISE,
    accrualField: 'staffTrainingDayAccrualPaise',
    kind: 'staff_training_day',
    label: 'Staff training day assigned (per person per day)',
  },
  // ── Defect tracking ───────────────────────────────────────────────────────────────────────────
  // `defect_triage` is settled in-process by defectIntake, and ONLY when the dedupe gate passes — a
  // duplicate report is never metered, because stopping the work is the gate's entire value. The
  // other three arrive over the HTTP meter from the customer's platform, on the lifecycle events
  // only it can observe: the reporter's own confirmation, a merged regression test, a delivered
  // SLA report.
  defect_triage: {
    pricePaise: DEFECT_TRIAGE_PRICE_PAISE,
    accrualField: 'defectTriageAccrualPaise',
    kind: 'defect_triage',
    label: 'Defect triage — spec + evidence pack',
  },
  defect_fix: {
    pricePaise: DEFECT_FIX_PRICE_PAISE,
    accrualField: 'defectFixAccrualPaise',
    kind: 'defect_fix',
    label: 'Defect fixed — confirmed by reporter',
  },
  defect_regression_test: {
    pricePaise: DEFECT_REGRESSION_TEST_PRICE_PAISE,
    accrualField: 'defectTestAccrualPaise',
    kind: 'defect_regression_test',
    label: 'Regression test — merged',
  },
  defect_sla_report: {
    pricePaise: DEFECT_SLA_REPORT_PRICE_PAISE,
    accrualField: 'defectReportAccrualPaise',
    kind: 'defect_sla_report',
    label: 'Weekly defect SLA report',
  },
  // Listing reels made from inside the website assistant (handlers/reelJobs.js). Settled in-process
  // by the reel worker on a DELIVERED video only — a failed job bills nothing, an animated job that
  // had to fall back to photos bills reel_photo. Idempotent on the job id.
  reel_photo: {
    pricePaise: REEL_PHOTO_PRICE_PAISE,
    accrualField: 'reelPhotoAccrualPaise',
    kind: 'reel_photo',
    label: 'Listing reel — photos + voice-over',
  },
  reel_animated: {
    pricePaise: REEL_ANIMATED_PRICE_PAISE,
    accrualField: 'reelAnimatedAccrualPaise',
    kind: 'reel_animated',
    label: 'Listing reel — animated hero shot',
  },
  // Chat & code: reported by Bosun's OWN console box (handlers/consoleTasks.js#consoleHook), one
  // event per minute a session is live — minute 1 at session start. Time, not work, is the unit.
  console_minute: {
    pricePaise: CONSOLE_MINUTE_PRICE_PAISE,
    accrualField: 'consoleMinuteAccrualPaise',
    kind: 'console_minute',
    label: 'Chat & code — session minute',
  },
  // AI consent calls (the platform's voice agent): one event per started minute of a placed call,
  // reported by the platform on Exotel's terminal status. Idempotent per `<callId>:m<k>`.
  voice_minute: {
    pricePaise: VOICE_MINUTE_PRICE_PAISE,
    accrualField: 'voiceMinuteAccrualPaise',
    kind: 'voice_minute',
    label: 'AI consent call — minute (retired 2026-10-25)',
  },
  // AI calls priced per call from Gemini token usage (shared/billing.js voiceAiCallPricePaise):
  // cost × 1.5 in training, × 2.4 live. The event carries `usage` + `training`; usageMeter computes
  // the price and hands it in as `pricePaiseOverride`, so `pricePaise` here is only the fallback.
  voice_ai_call: {
    pricePaise: 0,
    accrualField: 'voiceAiAccrualPaise',
    kind: 'voice_ai_call',
    label: 'AI call — Gemini usage, cost-plus',
  },
  // News shots (customer API, POST /api/v1/shots): priced per shot from its own metered TTS, image
  // and render cost (shared/billing.js shotChargePaise, cost × (2 + GST)), handed in as
  // pricePaiseOverride by the shot worker; `pricePaise` is only the fallback. Idempotent on the shot id.
  news_shot: {
    pricePaise: 0,
    accrualField: 'newsShotAccrualPaise',
    kind: 'news_shot',
    label: 'News shot video — cost-plus',
  },
  // Buyer background check (handlers/buyerChecks.js). Settled in-process by the batch on a verdict
  // WITH evidence; an "unclear" verdict and the 14-day override review bill nothing. One check
  // settles exactly one of the two lines (deep replaces standard). Idempotent on `${buyerKey}:${checkNo}`.
  buyer_check: {
    pricePaise: BUYER_CHECK_PRICE_PAISE,
    accrualField: 'buyerCheckAccrualPaise',
    kind: 'buyer_check',
    label: 'Buyer background check — verdict with evidence',
  },
  buyer_check_deep: {
    pricePaise: BUYER_CHECK_DEEP_PRICE_PAISE,
    accrualField: 'buyerCheckDeepAccrualPaise',
    kind: 'buyer_check_deep',
    label: 'Buyer background check — deep (Opus re-judged a torn check)',
  },
};

/** The meter-log doc id for one event. Also the idempotency key — one row, one settle, forever. */
export function meterLogId(orgId, service, idempotencyKey) {
  return `${orgId}:${service}:${idempotencyKey}`;
}

/**
 * Settle one metered event: accrue, debit whole rupees on the ₹1 crossing, write the ledger row and
 * the idempotency row — atomically.
 *
 * Returns { charged, duplicate, waived, pricePaise }:
 *   - `duplicate: true` — an identical (org, service, key) already settled. Charged 0. This is the
 *     guarantee working, not an error: it is what makes a retry after a timeout, a redelivery, and
 *     a full historical ledger replay all safe.
 *   - `waived: true`  — the line is paused for this org (testing / goodwill). The log row is still
 *     written (so re-runs stay no-ops) but the debit is skipped and `waivedPaise` recorded, so the
 *     operator can reconcile with an exact number when the line goes live.
 *
 * A missing org is charged 0 rather than throwing: the caller has already done the work, and an
 * exception here would only make them retry into the same wall.
 *
 * @param {object}  p
 * @param {string}  p.orgId
 * @param {string}  p.service          key in SERVICE_DEFS
 * @param {string}  p.idempotencyKey   caller-stable; the same event must always produce the same key
 * @param {number} [p.qty=1]           units this event covers (price × qty)
 * @param {string} [p.description]     ledger line text; defaults to the service label
 * @param {object} [p.extra]           extra fields to record on the log row (audit trail)
 * @param {number} [p.pricePaiseOverride]  a price computed per event (voice_ai_call) — used as is, no
 *                                     org override: it is already cost-plus for THIS event
 */
export async function settleMetered({
  orgId,
  service,
  idempotencyKey,
  qty = 1,
  description = '',
  extra = {},
  pricePaiseOverride = null,
  db = getFirestore(),
}) {
  const def = SERVICE_DEFS[service];
  if (!def) throw new Error(`settleMetered: unknown service ${service}`);
  if (!orgId || !idempotencyKey) throw new Error('settleMetered: orgId and idempotencyKey are required');

  const units = Math.max(1, Math.floor(Number(qty) || 1));
  const logRef = db.collection(METER_LOG).doc(meterLogId(orgId, service, idempotencyKey));

  // Cheap pre-check outside the transaction — the common replay path costs one read, not a write
  // lock on the org doc. The in-transaction re-read below is what actually guarantees correctness.
  if ((await logRef.get()).exists) {
    return { charged: 0, duplicate: true, waived: false, pricePaise: def.pricePaise };
  }

  return db.runTransaction(async (tx) => {
    const orgRef = db.collection('organisations').doc(orgId);
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) return { charged: 0, duplicate: false, waived: false, pricePaise: def.pricePaise };
    const dupe = await tx.get(logRef);
    if (dupe.exists) return { charged: 0, duplicate: true, waived: false, pricePaise: def.pricePaise };

    const org = orgSnap.data();
    // This org's live price — its own override if it carries one, else the module default.
    // A banded line draws its default from the event key (ops_watch_day); the org override still wins.
    const pricePaise =
      Number.isInteger(pricePaiseOverride) && pricePaiseOverride >= 0
        ? pricePaiseOverride
        : priceForService(org, service, def.priceFor ? def.priceFor(idempotencyKey) : def.pricePaise);
    const row = {
      orgId,
      service,
      idempotencyKey,
      qty: units,
      pricePaise,
      createdAt: FieldValue.serverTimestamp(),
      ...extra,
    };

    if (isServicePaused(org, service)) {
      tx.set(logRef, { ...row, debitInr: 0, waived: true, waivedPaise: pricePaise * units });
      return { charged: 0, duplicate: false, waived: true, pricePaise };
    }

    const { debitInr, accrualPaise } = accrueComposeCharge(org[def.accrualField], pricePaise * units);
    const update = { [def.accrualField]: accrualPaise };
    if (debitInr > 0) {
      // Sub-₹1 unit prices settle several events per ledger row — record how many it covered.
      const covered = pricePaise > 0 ? Math.max(1, Math.round((debitInr * 100) / pricePaise)) : units;
      // Org may go negative — same policy as the sourcing batch debit; the operator reconciles.
      update.balance = Number(org.balance ?? 0) - debitInr;
      tx.set(db.collection('transactions').doc(), {
        orgId,
        type: 'debit',
        kind: def.kind,
        amount: debitInr,
        count: covered,
        description: description || `${def.label} (₹${(pricePaise / 100).toFixed(2)} × ${covered})`,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    tx.update(orgRef, update);
    tx.set(logRef, { ...row, debitInr });
    return { charged: debitInr, duplicate: false, waived: false, pricePaise };
  });
}
