/**
 * Billing — CANONICAL source of truth. CRITICAL: never fork this logic.
 * Imported by both the web app (/src/utils/billing.js) and Cloud Functions
 * (/functions/utils/billing.js).
 *
 * Charge formula for a COMPLETED task:
 *   actual_cost_inr = actual_cost_usd * rate
 *   final_charge    = max( ceil(actual_cost_inr * 2.5), 75 )   // whole rupees
 *
 * Rules:
 *   - Never charge a FAILED task.
 *   - Round UP to whole rupees (no fractional paise; favours the business).
 *   - Minimum charge is ₹75 even if the real cost rounds lower.
 */
import { usdToInr, DEFAULT_USD_TO_INR } from './currency.js';

/** GST rate Anthropic charges Indian customers on top of raw API cost. */
export const ANTHROPIC_GST_RATE = 0.18;

// ── OUTPUT GST (the tax we charge customers on OUR invoices) ──────────────────
// Distinct from ANTHROPIC_GST_RATE (an input cost). Applied when a wallet top-up is
// invoiced: a prepaid WEBSITE SOFTWARE PRODUCT (credits) @ 18% GST.
// GST is EXCLUSIVE (added on top of the wallet-credit amount): a top-up crediting ₹X
// to the wallet is invoiced ₹X taxable + 18% GST, so the customer pays ₹X×1.18. B2B
// customers reclaim the GST via input-tax credit, so the add-on is net-neutral to them.
//
// SERVICE, under a SAC (not HSN goods). Electronically-delivered software is a SUPPLY OF
// SERVICE under GST — CGST Act Schedule II 5(d), and TCS v. State of AP (2004) (software is
// "goods" only on physical media). So we bill SAC 998315 (SaaS / hosting & IT-infrastructure
// / platform access), framing the supply as prepaid access to an AUTOMATED platform rather
// than bespoke IT consultancy. GST 18%.
//   NOTE — income tax is INDEPENDENT of the SAC label: the business can still file presumptive
//   Sec 44AD (~6% of digital turnover, since receipts are ~all digital) rather than the
//   professional 44ADA (50%), because 44AD/44ADA turns on the SUBSTANCE (a productised,
//   automated, self-serve platform = business, not a proprietor's personal professional hours).
//   The SAC on the invoice does not force 44ADA. Keep the ITR-4 nature-of-business code on the
//   business side (14004/14005), NOT "software consultancy" (14002). (Analysis 2026-07-11.)
export const OUTPUT_GST_RATE = 0.18;
export const INVOICE_SAC_CODE = '998315'; // SaaS / platform access (service, not HSN goods)

// Platform fee charged ON TOP of a wallet top-up: the customer pays the credit + this fee, but
// only the credit lands in the wallet (the fee is platform revenue). It's a taxable supply on the
// SAME invoice as the credit, so GST is computed ONCE on the combined (credit + fee) taxable base.
export const PLATFORM_FEE_RATE = 0.10;
/** This org's top-up fee rate: `organisations/{id}.platformFeeRate` (0–1) when set, else the default.
 *  OrcaTek is 0.05 (founder 16 Dec 2026); MaadiVeedu and the rest keep the 10% default. */
export function platformFeeRateFor(org) {
  const r = org?.platformFeeRate;
  return typeof r === 'number' && Number.isFinite(r) && r >= 0 && r <= 1 ? r : PLATFORM_FEE_RATE;
}
export function platformFeeInr(creditInr, rate = PLATFORM_FEE_RATE) {
  return Math.round(Number(creditInr || 0) * rate);
}

/**
 * Split a taxable amount (INR) into GST components for a tax invoice. Intra-state (supplier
 * and buyer in the same state) → CGST + SGST, half the rate each; inter-state → IGST at the
 * full rate. Amounts are rounded to 2 decimals (paise); CGST+SGST are forced to sum to the
 * total tax exactly so rounding never drifts. `total` = taxable + tax.
 */
export function gstBreakdown(taxableInr, { intraState = true, rate = OUTPUT_GST_RATE } = {}) {
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const taxable = round2(taxableInr);
  const tax = round2(taxable * rate);
  let cgst = 0, sgst = 0, igst = 0;
  if (intraState) {
    cgst = round2(taxable * (rate / 2));
    sgst = round2(tax - cgst); // absorb any rounding remainder into SGST so cgst+sgst === tax
  } else {
    igst = tax;
  }
  return { taxable, rate, cgst, sgst, igst, tax, total: round2(taxable + tax) };
}

/** Minimum charge for any completed fix (INR). */
export const MIN_CHARGE_INR = 75;
/**
 * Hard ceiling on what a single fix can cost the customer (INR). The bracketed cost-plus
 * price is clamped to this no matter how high COGS runs, so the customer is never surprised
 * by a four-figure bill. Tune here and nowhere else.
 */
export const MAX_CHARGE_INR = 690;
/** Markup multiplier applied to actual API cost. (2× base + 25% = 2.5×) */
export const MARKUP_MULTIPLIER = 2.5;

/**
 * Per-step charge ceiling for a "plan a feature" BUILD step (INR). A feature is built as one
 * warm managed-agent session in which each step is billed on its OWN incremental COGS — capped
 * here per step, and by FEATURE_BUILD_CAP_INR across the whole feature. Follow-up "added"
 * changes (after the feature is complete) still bill the bracketed cost-plus with this per-step
 * cap. Set just under the standalone-fix MAX_CHARGE_INR.
 */
export const MAX_FEATURE_STEP_CHARGE_INR = 600;

/**
 * Feature build pricing (2026-07-06, replacing per-step brackets for PLANNED steps): each build
 * step is a FLAT multiple of its own incremental COGS — simpler to explain than brackets and a
 * genuine price cut on the multi-step totals customers were complaining about — clamped per step
 * (MAX_FEATURE_STEP_CHARGE_INR) and by a hard PER-FEATURE ceiling across all planned build steps.
 * 3× ⇒ 66.7% gross margin uncapped; the customer promise is "building the plan never costs more
 * than FEATURE_BUILD_CAP_INR".
 *
 * The cap covers the ORIGINAL plan's build steps only: the planning charge (priceForPlanning)
 * and post-completion "added" changes are new scope and bill outside it. The cap is safe against
 * runaways because per-step maxBudgetUsd bounds a 5-step batch's worst-case COGS at ~₹1,590 —
 * essentially break-even at the cap, never a deep loss. Tune both here and nowhere else.
 */
export const FEATURE_STEP_MULTIPLIER = 3;
export const FEATURE_BUILD_CAP_INR = 1599;

/**
 * Charge (INR) for one PLANNED feature build step: FEATURE_STEP_MULTIPLIER × the step's own
 * incremental COGS (inflated by Anthropic GST), rounded UP, clamped per-step, then clamped to
 * the feature's remaining headroom under FEATURE_BUILD_CAP_INR (`billedSoFarInr` = what the
 * feature's earlier build steps already charged). Once the feature hits the cap, later steps
 * charge ₹0. The caller must consume headroom (billedSoFarInr += result) in the SAME Firestore
 * transaction that fixes the price, so concurrent steps can't both see full headroom.
 */
export function priceForFeatureStep(costUsd, { rate = DEFAULT_USD_TO_INR, billedSoFarInr = 0 } = {}) {
  const effectiveUsd = Math.max(0, Number(costUsd) || 0) * (1 + ANTHROPIC_GST_RATE);
  const raw = Math.ceil(usdToInr(effectiveUsd, rate) * FEATURE_STEP_MULTIPLIER);
  const perStep = Math.min(raw, MAX_FEATURE_STEP_CHARGE_INR);
  const headroom = Math.max(0, FEATURE_BUILD_CAP_INR - Math.max(0, Number(billedSoFarInr) || 0));
  return Math.min(perStep, headroom);
}

/**
 * Safety valve: the most build steps one warm session will run before the build hands off to a
 * fresh continuation session. Bounds a single session's length (and the quality drift that comes
 * with very long unattended sessions). Features with more steps build across ceil(n/valve) sessions,
 * each continuing on the same feature branch. Tune here; lower it if telemetry shows late-step drift.
 */
export const FEATURE_MAX_STEPS_PER_SESSION = 5;

/**
 * Cost-plus pricing — the production pricing rule.
 *
 * FLAT 3× on actual COGS (owner decision 2026-07-16: the markup must never exceed 3× on
 * anything — the earlier 3.5×/4× low-end brackets are retired). The bracket MACHINERY is kept
 * so a curve can come back by adding rows, but with one row it degenerates to a flat multiple.
 *
 * Worked examples:
 *   ₹10  → ₹30
 *   ₹100 → ₹300
 *   ₹200 → ₹600
 *   ₹300 → ₹900 → clamped to MAX_CHARGE_INR
 *
 * Output is rounded UP to whole rupees (favours business) and clamped to MAX_CHARGE_INR so
 * the customer never sees a runaway bill. No floor — small costs stay small. The hard COGS
 * cap is also enforced separately by the poller (maxBudgetUsd / maxSeconds).
 */
export const PRICING_BRACKETS = [
  { upToInr: Infinity,  multiplier: 3 },
];

/**
 * Bracketed price from actual COGS (INR). Rounded UP to whole rupees, clamped to `capInr`
 * (defaults to the standalone-fix MAX_CHARGE_INR; feature build steps pass MAX_FEATURE_STEP_CHARGE_INR).
 */
export function priceFromCostInr(costInr, { capInr = MAX_CHARGE_INR } = {}) {
  const c = Math.max(0, Number(costInr) || 0);
  let price = 0;
  let remaining = c;
  let prevCap = 0;
  for (const { upToInr, multiplier } of PRICING_BRACKETS) {
    const slice = Math.min(remaining, upToInr - prevCap);
    if (slice <= 0) break;
    price += slice * multiplier;
    remaining -= slice;
    prevCap = upToInr;
    if (remaining <= 0) break;
  }
  return Math.min(Math.ceil(price), capInr);
}

/**
 * Bracketed price from actual COGS (USD). Inflates by Anthropic GST before converting to INR.
 * `capInr` clamps the result (default MAX_CHARGE_INR; feature build steps pass MAX_FEATURE_STEP_CHARGE_INR).
 */
export function priceFromCostUsd(costUsd, { rate = DEFAULT_USD_TO_INR, capInr = MAX_CHARGE_INR } = {}) {
  const effectiveUsd = (Number(costUsd) || 0) * (1 + ANTHROPIC_GST_RATE);
  return priceFromCostInr(usdToInr(effectiveUsd, rate), { capInr });
}

/**
 * CI / deploy infrastructure cost (Firebase-hosted repos only). Such repos build + deploy
 * through their own GitHub Action on every test-site deploy. We meter this PER ACTUAL RUN —
 * each auto-preview, manual preview, undo, merge-to-testing, and go-live debits the org at COST
 * (no markup, no GST — it's flat infra, not effort) the moment the run is triggered. Vercel
 * repos deploy via Vercel's own Git integration and are NOT charged this.
 */
export const CI_COST_USD_PER_RUN = 0.10;

/** Cost (INR) of one CI/deploy run — at cost, rounded up to whole rupees. */
export function ciRunInr({ rate = DEFAULT_USD_TO_INR, runs = 1 } = {}) {
  return Math.ceil(usdToInr(CI_COST_USD_PER_RUN * runs, rate));
}

/**
 * Feature planning (breakdown) charge. A "feature" is one larger request the owner makes; a
 * single Sonnet call breaks it into an ordered list of fix-sized steps. UNLIKE a fix — whose
 * price is the bracketed cost-plus on the run's COGS (priceFromCostUsd, applied in
 * finalize.js) — the breakdown is billed at a flat MULTIPLE of its OWN actual cost and debited
 * immediately, the moment the owner breaks the feature down. Each resulting step then runs and
 * is charged exactly like a standalone fix; nothing about the tiers or the fix charge math
 * changes. Re-planning is just a fresh breakdown, charged again the same way.
 */
export const PLANNING_MULTIPLIER = 2;

/**
 * Charge (INR) for one feature breakdown — PLANNING_MULTIPLIER × the planning call's actual
 * COGS. Rounded UP to whole rupees (favours the business). No floor and no cap: planning is
 * cheap, so the charge tracks the real cost closely rather than snapping to a tier.
 */
export function priceForPlanning(costUsd, { rate = DEFAULT_USD_TO_INR } = {}) {
  const effectiveUsd = Math.max(0, Number(costUsd) || 0) * (1 + ANTHROPIC_GST_RATE);
  return Math.ceil(usdToInr(effectiveUsd, rate) * PLANNING_MULTIPLIER);
}

/**
 * "Design a screen" phase pricing. The FIRST mock is the priced deliverable (a complete, on-brand
 * screen the owner approves), so it carries a high markup; a REFINE ("Ask for changes") is cheap
 * iteration, charged a small multiple of its own incremental cost so owners can tweak freely.
 * Both are a flat multiple of actual COGS (inflated by Anthropic GST), rounded UP to whole rupees,
 * no floor/cap. Tune the multipliers here and nowhere else.
 *   initial: DESIGN_INITIAL_MULTIPLIER × COGS  (≈ ₹384 for a ~$0.63 design)
 *   refine : DESIGN_REFINE_MULTIPLIER  × COGS
 */
export const DESIGN_INITIAL_MULTIPLIER = 5.5;
export const DESIGN_REFINE_MULTIPLIER = 2;
export function priceForDesign(costUsd, { rate = DEFAULT_USD_TO_INR, isRefine = false } = {}) {
  const effectiveUsd = Math.max(0, Number(costUsd) || 0) * (1 + ANTHROPIC_GST_RATE);
  const mult = isRefine ? DESIGN_REFINE_MULTIPLIER : DESIGN_INITIAL_MULTIPLIER;
  return Math.ceil(usdToInr(effectiveUsd, rate) * mult);
}

/**
 * "Size up the competition" phase pricing. A comparison is a research deliverable: the agent reads
 * the owner's own site (code-aware) and the competitors, then writes a two-sided scorecard + scoped
 * actions. Like design/planning it's billed a flat multiple of its OWN actual COGS (inflated by
 * Anthropic GST), charged when the report is ready. The FIRST report carries the higher markup; a
 * "look again" refine is cheap iteration on its incremental cost. No floor/cap — it's a cheap call.
 * Tune the multipliers here and nowhere else.
 */
export const COMPARE_INITIAL_MULTIPLIER = 3.5;
export const COMPARE_REFINE_MULTIPLIER = 1.5;
export function priceForCompare(costUsd, { rate = DEFAULT_USD_TO_INR, isRefine = false } = {}) {
  const effectiveUsd = Math.max(0, Number(costUsd) || 0) * (1 + ANTHROPIC_GST_RATE);
  const mult = isRefine ? COMPARE_REFINE_MULTIPLIER : COMPARE_INITIAL_MULTIPLIER;
  return Math.ceil(usdToInr(effectiveUsd, rate) * mult);
}

/**
 * "Chat & build" pricing (the assistant tab). ONE warm session clarifies with the owner — asking for
 * a screenshot / page link / Jam recording / Figma link so it never explores blind — then, once the
 * owner approves, builds the change and opens a PR in the SAME session. The whole session is one
 * deliverable, so there is ONE charge at build completion, on the session's TOTAL actual COGS (the
 * clarify turns are part of that cost, by design). No per-turn charge: clarify + optional preview are
 * never billed on their own, and a chat the owner abandons before approving a build is never charged.
 *
 * Pricing uses the SAME slabbed cost-plus brackets as a fix / added feature-step (PRICING_BRACKETS —
 * 3.5× the first ₹50, 4× the next ₹50, 3× above), NOT a flat multiple — just clamped to a higher
 * ceiling (CHATBOT_BUDGET_INR, since a chat can build a bigger change than a one-off fix).
 *
 * Two budget rails, both against the customer CHARGE:
 *   - CHATBOT_BUDGET_INR (hard)  the charge ceiling; the poller terminates the session on the COGS
 *                                that reaches it (see chatChargeEstimateInr().hardHit), so a run can
 *                                never bill past it.
 *   - CHATBOT_SOFT_INR   (soft)  once the running charge estimate crosses this, the handler stops
 *                                accepting new owner turns (headroom left to finish the build).
 * Tune the rails here and nowhere else; the slab curve is PRICING_BRACKETS.
 */
export const CHATBOT_BUDGET_INR = 1500;
export const CHATBOT_SOFT_INR = 1300;
export function priceForChat(costUsd, { rate = DEFAULT_USD_TO_INR } = {}) {
  return priceFromCostUsd(costUsd, { rate, capInr: CHATBOT_BUDGET_INR });
}

/**
 * Running CHARGE estimate for an in-flight chat, used only for the soft/hard rails (not billed).
 * Same slabbed brackets as priceForChat, but reports the UNCAPPED figure too so callers can tell
 * "at the soft rail" (stop new turns) and "at the hard cap" (terminate the session) apart.
 */
export function chatChargeEstimateInr(costUsd, { rate = DEFAULT_USD_TO_INR } = {}) {
  const raw = priceFromCostUsd(costUsd, { rate, capInr: Infinity });
  return { raw, capped: Math.min(raw, CHATBOT_BUDGET_INR), softHit: raw >= CHATBOT_SOFT_INR, hardHit: raw >= CHATBOT_BUDGET_INR };
}

/**
 * Canonical charge for a completed task.
 * @param {number} actualCostUsd  cost reported by the agent run
 * @param {{rate?: number}} [opts]
 * @returns {{actualCostUsd:number, rate:number, actualCostInr:number, rawCharge:number, finalCharge:number, hitFloor:boolean}}
 */
export function computeCharge(actualCostUsd, { rate = DEFAULT_USD_TO_INR, applyFloor = true } = {}) {
  const usd = Number(actualCostUsd) || 0;
  const actualCostInr = usdToInr(usd, rate);
  const rawCharge = actualCostInr * MARKUP_MULTIPLIER;
  const ceilCharge = Math.ceil(rawCharge);
  // The ₹75 minimum applies to normal rounds. Fair revisions pass applyFloor=false.
  const finalCharge = applyFloor ? Math.max(ceilCharge, MIN_CHARGE_INR) : ceilCharge;
  return {
    actualCostUsd: usd,
    rate,
    actualCostInr,
    rawCharge,
    finalCharge,
    hitFloor: applyFloor && finalCharge === MIN_CHARGE_INR && ceilCharge < MIN_CHARGE_INR,
  };
}

/**
 * Highest charge possible for a given hard budget cap. Use this to keep the UI's
 * displayed estimate honest — if you promise "₹75–₹X", set the agent's
 * max_budget_usd so maxChargeForBudget(budget) <= X.
 */
export function maxChargeForBudget(maxBudgetUsd, { rate = DEFAULT_USD_TO_INR } = {}) {
  return computeCharge(maxBudgetUsd, { rate }).finalCharge;
}

/**
 * Estimate range shown to the user before a run. Lower bound is always the floor.
 * @returns {{min:number, max:number}} in INR
 */
export function estimateRange(maxBudgetUsd, { rate = DEFAULT_USD_TO_INR } = {}) {
  return { min: MIN_CHARGE_INR, max: maxChargeForBudget(maxBudgetUsd, { rate }) };
}

/**
 * Complexity tiers — SINGLE SOURCE OF TRUTH for pricing.
 *
 * `priceInr` is the FIXED price the customer pays for a fix of this tier — charged once,
 * on approval, regardless of the run's actual token cost. We (not the buyer) absorb token
 * volatility, spread across volume and re-priced here when needed. A non-technical owner
 * gets one quotable number, not a figure that wiggles with cache hits.
 *
 * `maxBudgetUsd` is the hard spend cap enforced by the poller (Managed Agents have no
 * native cap). It is chosen so our COGS at the cap stays comfortably below `priceInr`:
 *   simple : price ₹149, cap $0.45 (~₹37 COGS)  → ~75% margin at the cap
 *   medium : price ₹375, cap $1.50 (~₹125 COGS) → ~67% margin at the cap
 *   complex: price ₹749, cap $3.00 (~₹249 COGS) → ~67% margin at the cap
 *
 * `maxSeconds` is a SECOND, independent cap: the max active runtime per round. It exists
 * because the dollar cap can't be trusted alone — Anthropic's `session.usage` can report
 * $0 for minutes while the agent actually burns tokens, so the per-poll cost check stays
 * blind and a "simple" run can blow 7× past its budget before the cost finally lands. Active
 * runtime is always reported, so a tight per-tier time cap reliably bounds the worst case.
 * Set with headroom over real completion times (simple ~2m, medium ~4m, complex ~11m seen):
 *   simple : 300s (5m)   medium : 600s (10m)   complex : 900s (15m)
 * (medium bumped 480→600s on 2026-07-11: a real medium fix was killed at 8m09s — 9s from done —
 *  and booked as a total loss. The $ budget cap ($3) stays the runaway governor; an outlier that
 *  runs long is margin-positive to finish, and if it still fails reconcileFailedCosts books it right.)
 * `minInr`/`maxInr` are retained for the legacy estimate UI; with fixed pricing the
 * estimate IS `priceInr`.
 *
 * NOTE: these prices are starting hypotheses to validate in the concierge phase, not
 * final — tune them here and nowhere else.
 */
// TEMP (2026-05-30): simple/medium `maxBudgetUsd` DOUBLED (0.45→0.90, 1.50→3.00) as interim
// headroom — after the per-model price fix a real simple Sonnet fix (~$0.63) was already above
// the old $0.45 cap. `maxSeconds` is unchanged (it's the real runaway governor; the $ cap fires
// late due to lazy usage reporting). RECALIBRATE all caps from observed P95 in the AGENT_USAGE
// logs in ~2 days, then drop this note. Complex left as-is.
export const COMPLEXITY_TIERS = {
  simple:  { maxBudgetUsd: 0.90, maxSeconds: 300, priceInr: 149, minInr: 149, maxInr: 149 },
  medium:  { maxBudgetUsd: 3.00, maxSeconds: 600, priceInr: 375, minInr: 375, maxInr: 375 },
  complex: { maxBudgetUsd: 3.00, maxSeconds: 900, priceInr: 749, minInr: 749, maxInr: 749 },
};

/** Resolve a complexity label to its tier, defaulting to `medium` if unknown. */
export function tierFor(complexity) {
  return COMPLEXITY_TIERS[complexity] || COMPLEXITY_TIERS.medium;
}

/**
 * "Plan a feature" pricing — a SEPARATE task type from the fix pipeline. The customer
 * describes a feature, we break it into tasks, and on approval we publish them as cards to
 * the org's task board. There's no agent run and no token volatility here, so it's a single
 * low FLAT price charged once, on a successful publish (never on the free preview, never if
 * publishing fails). Tune here and nowhere else.
 *
 * NOTE: a starting hypothesis to validate in the concierge phase, not final.
 */
export const PLAN_PRICE_INR = 99;

/** The fixed price (INR) a successful "Plan a feature" publish costs the customer. */
export function priceForPlan() {
  return PLAN_PRICE_INR;
}

/** The fixed price (INR) a completed fix of this complexity costs the customer. */
export function priceForComplexity(complexity) {
  return tierFor(complexity).priceInr;
}

/**
 * Free-iteration policy for "Request changes" (approve-before-charge model).
 * The customer pays the flat tier price ONCE, on approval. Getting that one fix right is
 * free — but capped, so it can't be abused — and genuinely NEW scope always pays again.
 *   - `unresolved` (didn't work / not what I meant): FREE, up to MAX_FREE_REVISIONS rounds.
 *   - `new_scope`   (something new): adds another tier price to what's owed.
 */
export const MAX_FREE_REVISIONS = 1;
export const REVISION_REASONS = ['unresolved', 'new_scope'];

/** Is this revision reason a free re-fix (our shortfall) vs new, chargeable scope? */
export function isFreeRevision(reason) {
  return reason === 'unresolved';
}

/**
 * Minimum balance required to START a fix of this complexity — the true maximum
 * we could ever charge for it under the bracketed cost-plus model. Gate on this so
 * we never run work we can't bill.
 */
export function requiredBalanceFor(complexity, opts) {
  // "Plan a feature" is a flat-priced task type with no agent run — its required balance is
  // simply the flat publish price, not a COGS-derived ceiling.
  if (complexity === 'plan') return priceForPlan();
  return priceFromCostUsd(tierFor(complexity).maxBudgetUsd, opts);
}

/**
 * Revision policy. A round has a `kind`:
 *   'initial'    — first request for a problem
 *   'unresolved' — same problem still not fixed (we fell short)
 *   'new_scope'  — a new or expanded request
 *
 * Every round is charged at actual × 2.5. The ₹75 MINIMUM applies to 'initial' and
 * 'new_scope'. A fair revision ('unresolved', our shortfall) is charged at actual × 2.5
 * with NO floor — the customer covers the real cost of the re-fix but isn't hit with
 * the minimum again.
 */
export function appliesFloor(kind) {
  return kind !== 'unresolved';
}

/** Final charge (INR) for a round of the given kind. Server-authoritative. */
export function chargeForRound(actualCostUsd, kind, { rate = DEFAULT_USD_TO_INR } = {}) {
  return computeCharge(actualCostUsd, { rate, applyFloor: appliesFloor(kind) }).finalCharge;
}

/** Can the user START a task? They must hold at least the minimum charge. */
export function canAfford(balanceInr) {
  return (Number(balanceInr) || 0) >= MIN_CHARGE_INR;
}

/**
 * ── The wallet gate on NEW agent work (operator decision 2026-09-04) ───────────────────────────
 * An org whose wallet has gone NEGATIVE cannot START new agent work — no chat, no fix, no feature
 * plan or build step, no design, no comparison. The fix pipeline historically let an org run
 * negative and left the operator to reconcile; that was fine while a round was one small charge,
 * but every builder lane now starts a session that costs real COGS before anything is billable, so
 * an unpaid wallet just deepens a debt the owner never agreed to. Same principle (and the same
 * `billingPaused` waiver) as the nightly planner's gate in handlers/planDailyTasks.js.
 *
 * What it does NOT block: reading, approving, deploying, or paying for work ALREADY done — the
 * balance must never stand between us and a charge we have earned.
 */
// The STOP LINE (founder 2026-11-28: "dont allow bosun negative balance, stop all the services as soon
// it went below 0. nothing works"). Work is billed AFTER it runs, so a gate at ₹0 lets the last run
// (and the guard's ₹~600 day charge, billed at midnight IST) push the wallet negative — that is how
// MaadiVeedu reached −₹626 on 2026-11-27. Everything therefore stops while the balance is below this
// line, which is larger than the biggest single charge, so the wallet never crosses ₹0. No waivers:
// billingPaused makes a service FREE, it never lets it run below the line.
export const WALLET_STOP_BELOW_INR = 700;

/** This org's stop line: `organisations/{id}.walletStopBelowInr` (whole rupees, ≥ 0) when set, else
 *  ₹700. Set it only above the org's biggest single charge (OrcaTek: ₹50 against ₹36 a video,
 *  founder 16 Dec 2026), so the rule above still holds: the wallet never crosses ₹0. */
export function walletStopLineInr(org) {
  const v = org?.walletStopBelowInr;
  return Number.isInteger(v) && v >= 0 ? v : WALLET_STOP_BELOW_INR;
}

export function blocksNewWork(balanceInr, stopBelowInr = WALLET_STOP_BELOW_INR) {
  return (Number(balanceInr) || 0) < stopBelowInr;
}

export function lowBalanceMessage(stopBelowInr = WALLET_STOP_BELOW_INR) {
  return `Your balance is below ₹${stopBelowInr} — top up to start something new.`;
}

/** The one customer-facing sentence for that gate (plain words — no billing jargon). */
export const NEGATIVE_BALANCE_MESSAGE =
  `Your balance is below ₹${WALLET_STOP_BELOW_INR} — top up to start something new.`;

/** Low-balance threshold (INR) for the dashboard warning banner. */
export const LOW_BALANCE_INR = 500;
export function isLowBalance(balanceInr) {
  return (Number(balanceInr) || 0) < LOW_BALANCE_INR;
}

/**
 * Sourced-listing relay pricing — a SEPARATE metered lane from the fix/feature pipelines. A
 * scheduled job (runSourcingJobs) fetches property listings via Apify, relays each NEW one to the
 * customer org's webhook, and bills the org wallet a small per-listing fee. There's no agent run
 * and no token COGS — the only cost is the Apify fetch — so this does NOT go through the cost-plus
 * brackets, the complexity tiers, or finalize.js. Money is charged on successful (2xx) relay of a
 * UNIQUE listing (deduped forever), never on raw SERP count.
 *
 * COST-PLUS with a fixed target margin (repriced 2026-07-08 from MEASURED Apify COGS). The
 * per-listing price = our real per-listing cost baseline + a fixed net margin, with a small random
 * jitter so the debit still reads like a real variable cost. Measured COGS: Apify Google-SERP
 * ~₹0.05–0.10/listing; optional Facebook-post enrichment ~₹0.47/enriched post. The baseline covers
 * SERP + one enrichment, so the ₹1.82 net margin holds even for ENRICHED leads (and runs higher on
 * the many that are never enriched). Tune the baseline / margin / jitter here and nowhere else.
 */
// Per-property Gemini cost: the sourcing pipeline spends a Gemini call or two on each property (the
// bilingual query builder — utils/queryGen.js, still flash-lite — plus the relevance/extraction gate,
// utils/classifyListing.js). ~2 paise/property of real COGS + 18% India GST (≈2.36 paise) rounded up
// to a clean 3 paise. Folded into the variable cost and PASSED ON AT COST: the baseline flows 1:1 into
// the price, so the customer pays this flat 3 paise with no markup on it.
//
// REPRICED 2026-07-16 (owner-approved): classifyListing moved from flash-lite to gemini-2.5-flash,
// because flash-lite was reading "Flat 15% OFF" in a truncated SERP snippet as propertyType "Flat" at
// confidence 1.0 and relaying saree ads as property leads (measured 4/5 and 5/5 on the real snippets
// of prod SP-001519/SP-001520; flash rejects 5/5, and a genuine 2BHK still passes). The gate only ever
// sees the ~145-char Google snippet, so it needs the better model; queryGen stays on flash-lite.
// Flash classify (~3.7 paise, GST-incl.) + flash-lite queryGen (~1 paise) ≈ 5 paise, measured against
// the real prompt sizes. Still PASSED ON AT COST — this 2-paise rise flows 1:1 into the price.
export const SOURCED_GEMINI_COST_INR = 0.05;   // 5 paise/property (flash classify + flash-lite queryGen, GST-incl.)
export const SOURCED_COST_BASELINE_INR = 0.55 + SOURCED_GEMINI_COST_INR; // measured VARIABLE cost/property: Apify (SERP ~0.08 + FB enrichment ~0.47) + Gemini (GST-incl.)
export const SOURCED_TARGET_MARGIN_INR = 2.04; // margin over the variable cost — centres each lead at ₹2.64 (repriced
                                               // 2026-07-15: the vet-before-enrich + batch-enrichment optimisation cut
                                               // the org's own Apify bill to ~₹0.9–1.1/lead, so the org's ALL-IN cost
                                               // (Bosun charge + their Apify) lands ≈₹3.5/lead). NOTE: the $29/mo Apify
                                               // base is a SEPARATE fixed cost (covers ~4,600 enriched props/mo) — not
                                               // in here.
                                               // 2026-07-16 (owner-approved): +12 paise here, on top of the +2 paise the
                                               // flash-classify cost passes through above = +14 paise on the lead price
                                               // (₹2.50 → ₹2.64 centre). Split deliberately: the 2 paise is real COGS and
                                               // rides the at-cost baseline, the 12 paise is margin. Folding all 14 into
                                               // SOURCED_GEMINI_COST_INR would have overstated a MEASURED cost and broken
                                               // the "baseline = measured variable cost" contract this file rests on.
                                               // Still FLAT — one price for every lead, no tiers. See CLAUDE.md money rules.
export const SOURCED_PRICE_JITTER_INR = 0.10;  // ± random spread around (baseline + margin) → ₹2.54–₹2.74
export const SOURCED_UNIT_MIN_INR = SOURCED_COST_BASELINE_INR + SOURCED_TARGET_MARGIN_INR - SOURCED_PRICE_JITTER_INR; // ₹2.54
export const SOURCED_UNIT_MAX_INR = SOURCED_COST_BASELINE_INR + SOURCED_TARGET_MARGIN_INR + SOURCED_PRICE_JITTER_INR; // ₹2.74

/**
 * One listing's price: uniform in [MIN, MAX] with 2-decimal (paise) precision. `rng` is injectable
 * so tests are deterministic; production passes the default Math.random.
 */
export function randomSourcedUnitPrice(rng = Math.random) {
  const span = SOURCED_UNIT_MAX_INR - SOURCED_UNIT_MIN_INR;
  const v = SOURCED_UNIT_MIN_INR + (typeof rng === 'function' ? rng() : Math.random()) * span;
  return Math.round(v * 100) / 100;
}

// A BUYER lead's flat unit price — set by the owner on 2026-09-01, when the group lane made buyer
// leads a real product. Priced apart from the seller band on purpose: a seller lead is one of ~360
// a day and ₹2.64 covers it, but a buyer lead is scarce demand (~10/day) whose lane costs Bosun its
// own Gemini classify spend — at the seller price the lane ran at break-even for Bosun. FLAT, no
// jitter: the seller band's jitter exists to read as variable cost across hundreds of rows; a
// deliberate premium price should look deliberate.
//
// RAISED to ₹12.40 on 2026-09-03. This is a SCARCITY price, deliberately NOT cost-plus, and the
// distinction matters because the obvious reading of the number is wrong. Bosun's own COGS on a
// buyer lead is the Gemini classify and nothing else — ~25-34 calls at ~7 paise = ₹1.82-2.42 — so
// ₹12.40 is ~5-7x cost against the house 3x rule (PRICING_BRACKETS). What justifies it is not cost
// but supply: the demand cron relays ~12 buyer leads a day against ~360 seller listings, and one
// owner actively looking to buy is worth many times another row of inventory to the org that gets
// it. Priced by the owner, on that judgement.
//
// The lane's Apify spend (apify~facebook-groups-scraper at $2.60/1,000 posts, ~₹150/day, ~35-50
// posts per relayed lead) is the CUSTOMER ORG's cost, not Bosun's — the Apify account is theirs.
// It sets the org's own all-in economics (~₹21-25 per buyer lead once this charge is added) but it
// is NOT Bosun COGS and must never be folded into this constant. Unlike the fix pipeline this lane
// has no cost-plus machinery — the unit price IS the whole pricing model — so a rate change is
// this constant, and only this constant.
export const SOURCED_BUYER_UNIT_INR = 12.4;

// Builder PROJECTS — the field-visit lane. Two ways a project reaches the platform's
// `/api/ingest/sourced-project`, both billed at this one flat unit, once per project (the receiver
// dedupes on RERA no / url, and Bosun's own projectSeen never relays the same registration twice):
//   1. the TN RERA register crawl (runProjectSourcingJobs): a verified builder, exact site
//      coordinates, registration no, no phone — Bosun's fetch cost is a few paise per project;
//   2. a Facebook by-catch COPY — an 'offering' post the classifier flagged `isProject`, relayed a
//      second time on top of the ordinary supply relay.
// ₹9 (owner decision 2026-10-10 late; was ₹5 for an hour) — above an owner lead, under the
// buyer unit (no phone, needs a visit to convert). Owner decision 2026-10-10.
export const SOURCED_PROJECT_UNIT_INR = 9;

/** Charge for a batch of relayed RERA projects: flat units, rounded up once to whole rupees. */
export function priceForProjectBatch(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const unitPrices = Array.from({ length: n }, () => SOURCED_PROJECT_UNIT_INR);
  return { amountInr: Math.ceil(unitPrices.reduce((a, p) => a + p, 0)), unitPrices };
}

/**
 * Charge (INR) for a batch of successfully-relayed listings: `buyerCount` of them at the flat
 * SOURCED_BUYER_UNIT_INR, the rest as independent random draws from the seller band; summed, then
 * rounded UP ONCE to whole rupees (the wallet is whole-rupee; rounding up favours the business).
 * Returns `{ amountInr, unitPrices }` so the ledger can record the per-listing detail (keeps the
 * "variable cost" auditable, not just the total) — buyer units listed first, matching nothing but
 * the count (the ledger stores no per-lead identity at this level).
 */
export function priceForSourcedBatch(uniqueCount, { rng = Math.random, buyerCount = 0, projectCount = 0 } = {}) {
  const n = Math.max(0, Math.floor(Number(uniqueCount) || 0));
  const b = Math.min(n, Math.max(0, Math.floor(Number(buyerCount) || 0)));
  // Project copies are ADDITIONAL relays (the same post also went down the supply lane), so they are
  // not taken out of `n` — they add their own flat units on top.
  const pc = Math.max(0, Math.floor(Number(projectCount) || 0));
  const unitPrices = [
    ...Array.from({ length: b }, () => SOURCED_BUYER_UNIT_INR),
    ...Array.from({ length: n - b }, () => randomSourcedUnitPrice(rng)),
    ...Array.from({ length: pc }, () => SOURCED_PROJECT_UNIT_INR),
  ];
  const amountInr = Math.ceil(unitPrices.reduce((a, p) => a + p, 0));
  return { amountInr, unitPrices };
}

/**
 * ── Self-post message composition ───────────────────────────────────────────────────────────────
 *
 * A SEPARATE metered service from the sourced-lead relay above: MaadiVeedu calls us to compose the
 * WhatsApp message an admin sends a property owner (Gemini writes it in the owner's own language,
 * quoting their own post and the exact fields still missing). The relay price is untouched by this —
 * see `priceForSourcedBatch`. Charged per COMPOSE, so a 2nd/3rd nudge (different wording) bills again.
 *
 * WHY PAISE, NOT RUPEES: the wallet is whole-rupee everywhere (`priceForSourcedBatch` ceils a batch,
 * `adminDeductCredits` rounds). Ceiling ₹0.25 per compose would bill ₹1 — a 4× overcharge. So the
 * price is held in paise and accrued on the org; whole rupees are debited as the accrual crosses ₹1
 * and the remainder carries forward. Same "sum, then round once" discipline the batch price uses,
 * applied across time instead of across a batch. Nothing is lost and nothing is over-billed.
 */
export const SELFPOST_COMPOSE_PRICE_PAISE = 25; // ₹0.25 per composed message

/**
 * Fold one compose into an org's running paise accrual.
 *
 * Returns `{ debitInr, accrualPaise }` — the whole rupees to debit NOW (0 for 3 of every 4 composes)
 * and the remainder to store back. Caller MUST persist `accrualPaise` in the same transaction as the
 * debit, or the carry is lost and the customer is under- or over-billed.
 *
 *   accrual 0   + 25 → debit ₹0, carry 25
 *   accrual 75  + 25 → debit ₹1, carry 0
 *   accrual 90  + 25 → debit ₹1, carry 15
 */
export function accrueComposeCharge(currentAccrualPaise = 0, pricePaise = SELFPOST_COMPOSE_PRICE_PAISE) {
  const total = Math.max(0, Math.round(Number(currentAccrualPaise) || 0)) + Math.max(0, Math.round(Number(pricePaise) || 0));
  const debitInr = Math.floor(total / 100);
  return { debitInr, accrualPaise: total % 100 };
}

/**
 * ── Auto-post usage (sourcing self-serve) ───────────────────────────────────────────────────────
 * The customer's platform auto-publishes a sourced listing end-to-end (Bosun sourced it, classified
 * it, and its agent identity posts it) with zero admin minutes — and reports one usage EVENT per
 * published listing to the usageMeter endpoint. The event carries no price by design: this constant
 * is the single place the rate lives. Priced per successful post only — evaluations, skips and
 * owner-tap guest publishes are never events.
 *
 * Same paise-accrual discipline as compose (see WHY PAISE above): held on the org as
 * `autopostAccrualPaise`, whole rupees debited as the accrual crosses ₹1 via `accrueComposeCharge`
 * (the accrual math is price-agnostic — pass this price in).
 */
export const AUTOPOST_USAGE_PRICE_PAISE = 50; // ₹0.50 per auto-posted listing

/**
 * ── WhatsApp outreach (metered via usageMeter) ─────────────────────────────────────────────────
 * The customer's platform runs the outreach bot AND bears the channel's hard costs directly — the
 * WABA sits on their Gupshup wallet (Meta delivery fees) and reply composition runs on their
 * Vertex billing. Bosun's fee is therefore a FLAT per-message service charge, one price for every
 * outbound message (first-contact template, bot replies, alerts alike). Repriced 2026-08-02 from
 * the original ₹1.65/msg + ₹3/accepted model, which assumed Bosun would own the WABA and bear
 * Meta's costs — it doesn't, so the accepted-posting success fee is gone and the per-message rate
 * reflects pure service margin. Events reported via usageMeter, durable + idempotent on their side
 * (whatsapp_meter_log) and on ours (usage_meter_log). Accrued on the org as `waAccrualPaise`.
 */
export const WA_MESSAGE_DELIVERED_PRICE_PAISE = 25; // ₹0.25 flat per outbound WhatsApp message

/**
 * ── Nightly admin work-queue planner (daily_plan) ──────────────────────────────────────────────
 * FLAT per plan-day (operator decision 2026-07-18: flat beats per-task — the task count is
 * generated by the planner itself, so metering per task invites disputes; the meter event still
 * carries taskCount for reporting). One event per org per IST date, idempotencyKey = dateKey,
 * settled directly by planDailyTasks on the platform's ingest ack (registered in usageMeter too so
 * a ledger replay/backfill prices identically). Accrued on the org as `plannerAccrualPaise`.
 *
 * PRICED AT ₹300/plan-day (operator decision 2026-09-08, repriced from the ₹200 set 2026-08-05,
 * which itself ended the ₹10 adoption hold of 2026-08-03). The line has kept growing since it was
 * last priced — demand-first ranking, the 40-task floor, the inline call card, the owner
 * scoreboard, phone-hunt and buyer lanes — and it is what decides where five admins spend their
 * day. On the per-seat candidate model ₹300/day is ₹60/admin-day at the customer's current 5
 * seats; taken flat, because flat is what the whole line is priced on (see above) and a flat price
 * doesn't move when the customer's roster churns. COGS ≈ ₹0.25–0.30/night (5 Flash briefings +
 * function runtime; the heavy work-state/demand/reconcile compute runs on the customer's own
 * infra), so this line is margin, not cost recovery.
 *
 * REPRICING IS A DEPLOY SET, NOT A COMMIT. Each function bundles its own copy of this file, so a
 * new price only reaches the functions redeployed after it — including TRANSITIVE importers.
 * The 2026-09-08 reprice redeployed planDailyTasks/sourcingPlanNow/usageMeter and missed
 * adminPlanNow (adminSourcing.js → planDailyTasks.js → here), which billed the old ₹200 for the
 * hand-triggered plan of 2026-09-12 (corrected in the ledger by hand). After changing any price:
 *   node scripts/stale-functions.mjs shared/billing.js   → prints the exact --only list to deploy.
 */
export const DAILY_PLAN_PRICE_PAISE = 37500; // ₹375 per plan-day, flat (₹300 → ₹375 on 2026-10-10 for the package pitch lane; ₹200 → ₹300 on 2026-09-08)

/**
 * ── Package pitch lane (package_pitch_card / package_pitch_conversion) ─────────────────────────────
 * Operator decision 2026-10-10. The planner's 💼 Package cards (a Free seller with buyers waiting
 * locked, ranked, with coach notes) are billed PER CARD on top of the plan-day, settled by
 * planDailyTasks right after the plan-day charge (idempotent per dateKey). A CONVERSION — the pitched
 * seller pays (plan or ₹ single), reported by the platform's capture hook through usageMeter with the
 * payment id as the idempotency key — is billed per event. Neither figure is shown anywhere on the
 * customer's platform; the platform only says "from a pitch".
 */
export const PACKAGE_PITCH_CARD_PRICE_PAISE = 1200; // ₹12 per package card planned
export const PACKAGE_PITCH_CONVERSION_PRICE_PAISE = 12000; // ₹120 per pitched seller who paid

/**
 * ── EOD WhatsApp team summary (eod_summary) ────────────────────────────────────────────────────
 * FLAT per summary-day (operator decision 2026-08-03): every evening at 18:30 IST the eodSummary
 * job asks the platform to WhatsApp the day's team scoreboard (calls done, deals, buyers-waiting,
 * per-admin breakdown) to the configured staff numbers. One event per org per IST date,
 * idempotencyKey = dateKey, settled in-process on the platform's ack — charged only when the
 * platform reports sent > 0, so a day with no plans or a failed delivery is free. Accrued on the
 * org as `eodSummaryAccrualPaise`. COGS ≈ the outbound WhatsApp messages themselves (platform's
 * Gupshup wallet) + one function invocation; Bosun's fee is the aggregation + delivery service.
 */
export const EOD_SUMMARY_PRICE_PAISE = 1000; // ₹10 per summary-day, flat (operator repriced from ₹5 before launch, 2026-08-03)

/**
 * ── Phone-hunt DM composition (dm_compose) ─────────────────────────────────────────────────────
 * FLAT per lead per IST day (operator decision 2026-08-12). The platform's phone-hunt lane works
 * sourced leads that carry NO phone number — nobody can call them, so a human opens the original
 * Facebook post and either finds the number or DMs the seller. This line composes that DM: the
 * property in the seller's own language, and the ask (their number, or the complete-your-listing
 * link the platform appends byte-exact afterwards).
 *
 * Settled IN-PROCESS on a successful compose, exactly like eod_summary — a degraded response
 * (`composed: false`) charges nothing, because the platform then sends its own canned template and
 * Bosun did no work worth billing. idempotencyKey = `${leadId}:${dateKey}`, so a hunter who
 * re-copies the same message, or reloads the lane, is billed once for that lead that day.
 *
 * Deliberately NOT priced on the platform side: per the no-price rule the platform reports what
 * happened and never what it costs. Here the fee is the composition service itself, unlike
 * wa_message_delivered where composition rides free inside the per-message rate. COGS ≈ one Flash
 * call (~₹0.02), so this is margin on a service that turns an uncallable lead into a conversation.
 * Accrued on the org as `dmComposeAccrualPaise`.
 */
export const DM_COMPOSE_PRICE_PAISE = 100; // ₹1 per composed DM, flat, once per lead per IST day

/**
 * ── Billing pause (testing / goodwill) ─────────────────────────────────────────────────────────
 * An org may pause specific metered service lines while a new capability is validated on a testing
 * environment. A paused settle still writes its idempotency log row (so re-runs stay no-ops) but
 * WAIVES the debit — no balance change, no transactions row — and records `waived:true` +
 * `waivedPaise` so the operator can reconcile (add credits back / start charging) with an exact
 * number later. The pause is per SERVICE, so live lines (e.g. sourcing relay) keep charging while
 * only the new lines (daily_plan, whatsapp_*, session/conversion) are waived.
 *
 * Shape: `organisations/{orgId}.billingPaused` = array of service kinds (e.g.
 * ['daily_plan','wa_message_delivered']). Absent/empty ⇒ nothing paused.
 */
export function isServicePaused(org, service) {
  const paused = org && org.billingPaused;
  return Array.isArray(paused) && paused.includes(service);
}

/**
 * ── Ops watch (ops_watch_day) ──────────────────────────────────────────────────────────────────
 * The cost guard + flow monitor that runs on the customer's ops host (MaadiVeedu: mv-guard, since
 * 2026-10-24): Algolia/Vercel/bot cost signals every 5 min with auto-block within a written policy,
 * hourly spend checks, twice-daily critical-flow walks, a daily summary. The runner reports ONE
 * `ops_watch_day` event per IST day through usageMeter (idempotencyKey = YYYY-MM-DD). Priced
 * banded-flat ₹450/500/550 (operator decision 2026-10-23), drawn DETERMINISTICALLY from the date so a
 * replay of the same day always prices the same — the runner never sends an amount. Accrued on the
 * org as `opsWatchAccrualPaise`.
 */
// Band ₹495–₹550 in whole rupees (operator decision 2026-10-25; was the three-step 450/500/550 for the
// first line, 2026-10-24, which stays as settled). Whole rupees so the ledger row reads like a day rate.
// +₹50/day from 2026-10-26 (log-triggered flow walk added): ₹545–₹600. Days before that keep ₹495–₹550,
// so a replay of 2026-10-25 still prices the same.
export const OPS_WATCH_DAY_MIN_PRICE_PAISE = 54500;
export const OPS_WATCH_DAY_MAX_PRICE_PAISE = 60000;
export const OPS_WATCH_DAY_BAND_FROM = '2026-10-26';
const OPS_WATCH_DAY_PRIOR_BAND = [49500, 55000];
export function opsWatchDayPricePaise(dateKey) {
  // Hash of the day → one rupee value in [MIN, MAX]; the same function the runner uses to predict its line.
  const [min, max] = String(dateKey || '') >= OPS_WATCH_DAY_BAND_FROM
    ? [OPS_WATCH_DAY_MIN_PRICE_PAISE, OPS_WATCH_DAY_MAX_PRICE_PAISE]
    : OPS_WATCH_DAY_PRIOR_BAND;
  let h = 0;
  const s = `ops_watch_day:${String(dateKey || '')}`;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h ^ s.charCodeAt(i), 16777619)) >>> 0; // FNV-1a
  h ^= h >>> 16; h = Math.imul(h, 0x45d9f3b) >>> 0; h = (h ^ (h >>> 16)) >>> 0; // mix, so neighbouring dates do not step by ₹1
  const steps = (max - min) / 100 + 1; // 56 rupee values
  return min + (h % steps) * 100;
}

/**
 * ── Conversion popups (conversion_popup) ───────────────────────────────────────────────────────
 * Every popup the agent OPENS on the customer's portal (login popup / number-capture overlay) is a
 * billable conversion action — deterministic or LLM alike, per the operator's per-action principle.
 * Priced RANDOMLY per popup within [MIN, MAX] paise (operator decision 2026-07-19), settled once
 * per day by the nightly session-intelligence run from the action-ledger rollup. The price exists
 * ONLY here — the customer platform's events never carry a cost, and no MaadiVeedu surface shows
 * one. Accrued on the org as `popupAccrualPaise`.
 */
export const CONVERSION_POPUP_MIN_PAISE = 25;
export const CONVERSION_POPUP_MAX_PAISE = 35; // recentred 40–50 → 25–35, avg 30p (operator decision 2026-07-20)

/**
 * ── Weekly SEO report (seo_weekly_report) ──────────────────────────────────────────────────────
 * The Monday SEO agent (handlers/seoWeeklyReport.js) pulls Search Console data, computes the
 * week-over-week tables deterministically, has Flash write the narrative, delivers to the
 * platform's /api/ingest/seo-report, and settles on the 2xx ack — the daily_plan discipline.
 * Priced RANDOMLY per report within [MIN, MAX] paise (operator decision 2026-07-19, same
 * banded-flat principle as conversion popups); the drawn price is recorded on the meter-log row
 * and the seoRuns audit doc. One event per org per report week, idempotencyKey = periodKey.
 * Accrued on the org as `seoReportAccrualPaise`. The REPLAY price exists only for usageMeter's
 * SERVICE_DEFS (a ledger replay after a successful run dedupes to a no-op anyway).
 */
// HELD AT ₹50 (operator decision 2026-08-03): a flat token price per report, BELOW COGS, until the
// operator says otherwise. The customer hasn't yet worked a report — the action items, the
// accountability score and the rank tracker only pay for themselves once someone acts on them — so
// the service earns its real price on adoption, not on delivery. Measured COGS on the week-of
// 2026-07-20 run: Apify $1.4055 (three sweeps — 95 deep queries × 5 pages + 86 locality × 1 page,
// ~$0.0025/page) ≈ ₹124, plus one Flash narrative + function runtime ≈ ₹2. So ≈ ₹126/report, i.e.
// each report at ₹50 LOSES ~₹76. Restore trigger: the owner acting on action items week over week
// (the accountability score in seoRuns going non-null with improved items). The dormant band below
// is the real price to restore to — banded-flat, ~72% margin at the measured COGS.
export const SEO_REPORT_HOLD_PRICE_PAISE = 5000; // ₹50 flat — the LIVE price (temp; see above)
export const SEO_REPORT_MIN_PRICE_PAISE = 45000; // ₹450 — DORMANT restore band
export const SEO_REPORT_MAX_PRICE_PAISE = 55000; // ₹550 — DORMANT restore band
export const SEO_REPORT_REPLAY_PRICE_PAISE = SEO_REPORT_HOLD_PRICE_PAISE; // usageMeter replays price identically

/**
 * One report's price in paise. Flat while the hold is on; restore the banded draw (uniform in
 * [MIN, MAX]) by returning the commented-out expression below.
 */
export function randomSeoReportPricePaise(rng = Math.random) {
  return SEO_REPORT_HOLD_PRICE_PAISE;
  // return (
  //   SEO_REPORT_MIN_PRICE_PAISE +
  //   Math.floor(rng() * (SEO_REPORT_MAX_PRICE_PAISE - SEO_REPORT_MIN_PRICE_PAISE + 1))
  // );
}

/** Total paise for N popups, each drawn uniformly in [MIN, MAX]. */
export function pricePopupBatch(count, rng = Math.random) {
  let total = 0;
  for (let i = 0; i < count; i++) {
    total += CONVERSION_POPUP_MIN_PAISE +
      Math.floor(rng() * (CONVERSION_POPUP_MAX_PAISE - CONVERSION_POPUP_MIN_PAISE + 1));
  }
  return total;
}

/**
 * Outcome pricing (operator decision 2026-07-19): a popup that CONVERTED (the visitor signed in or
 * left their number) is worth 75 paise, not the base 25–35. Shows are billed as they happen at the
 * random base rate (average 30p), and a conversion — which can land hours after its show was
 * billed — adds a flat TOP-UP of (75 − 30) = 45p, so converted popups settle at 75p in expectation
 * while unconverted ones keep the base band. Same delta-billing discipline: each conversion tops up
 * exactly once. (TOPUP is computed from the band midpoint below, so it tracks any band change.)
 *
 * EXCEPTION — login_gate (the tools hard wall): charged ONCE per visitor, base band only
 * (operator decision 2026-07-19). Its re-shows arrive as 'reshown' events (never priced) and its
 * conversions are excluded from the top-up in the settle.
 */
export const CONVERSION_POPUP_CONVERTED_PAISE = 75;
export const CONVERSION_POPUP_TOPUP_PAISE =
  CONVERSION_POPUP_CONVERTED_PAISE -
  Math.round((CONVERSION_POPUP_MIN_PAISE + CONVERSION_POPUP_MAX_PAISE) / 2);

/**
 * ── Blog audience classification (blog_classify) ───────────────────────────────────────────────
 * The nightly blogIntelligence agent (handlers/blogIntelligence.js) reads each newly-published post
 * and decides who it's written FOR (buyer / seller / investor / neutral) so the platform's conversion
 * cards target the right reader. One Gemini Flash call per blog (thinkingBudget:0, ~750 in / ~50 out
 * tokens on a ≤1600-char excerpt). Was record-only until now; PRICED per operator decision
 * (2026-07-20): a flat per-blog fee, one-time per post.
 *
 * Cost basis (for margin visibility, not the price): ~3.4 paise/blog GST-incl at Flash rates
 * ($0.30/1M in, $2.50/1M out), rounded to a ~4 paise average to cover longer posts. The PRICE is a
 * flat 50 paise per blog (operator-set 2026-07-20) — a per-post value fee for the audience-targeting
 * the classification unlocks, comfortably above a 3× cost floor, not a thin cost-plus.
 *
 * Settled in-process by blogIntelligence PER DELIVERED BATCH on the platform's engagement-pack ack
 * — amount = BLOG_CLASSIFY_PRICE_PAISE × (blogs in that batch) — held in paise and accrued on the
 * org as `blogClassifyAccrualPaise`, whole rupees debited as the accrual crosses ₹1 (the same "sum,
 * then round once" discipline compose/auto_post/daily_plan use). idempotencyKey = the batch's
 * packRunId, so a retry, a timeout-interrupted run, or a repeat same-day backfill each bill only
 * their new batches and never double-charge a settled one. Registered in usageMeter too so a ledger
 * replay/backfill prices identically (the shared per-packRunId log row makes a replay a no-op).
 */
export const BLOG_CLASSIFY_COST_PAISE = 4;    // measured avg Gemini Flash cost per blog (GST-incl.), for margin only
export const BLOG_CLASSIFY_PRICE_PAISE = 50;  // flat 50 paise/blog (operator-set 2026-07-20)

/**
 * ── Lead call-brief (on-demand) ─────────────────────────────────────────────────────────────────
 * An admin about to phone a website-captured lead taps "Prep call": Bosun reads the lead's session
 * context (searches, viewed listings, capture reason, live inventory) and Gemini Flash writes a
 * call brief — summary, action items, and how to capture. Priced at 3× the measured Gemini cost
 * (operator directive 2026-07-20 "3x of our cost"). Settled in-process per generation, accrued on
 * the org as `leadBriefAccrualPaise`; idempotencyKey = leadId, so re-opening a cached brief is a
 * charged:0 no-op and only a REGENERATE (force) bills again.
 */
// Measured: ~300 output + ~600 input tokens on Gemini 2.5 Flash ≈ ₹0.10, GST-incl. + context
// variance ≈ 15 paise. Priced at EXACTLY 3× that (operator directive 2026-07-20 "average cost × 3x").
export const LEAD_BRIEF_COST_PAISE = 15;   // measured avg Gemini Flash cost per brief (GST-incl.)
export const LEAD_BRIEF_PRICE_PAISE = 45;  // 3× cost

/**
 * ── Website assistant (assistant_message) ──────────────────────────────────────────────────────
 * The customer's PUBLIC website carries a Bosun-powered chat assistant: a visitor (or a signed-in
 * owner) types in Tamil, English or Tanglish and the assistant searches live listings, captures an
 * enquiry, files a buyer requirement when nothing matches, drafts a listing, and — for signed-in
 * owners — reads back their own listings, leads and plan. The brain (Gemini Flash + tool loop,
 * utils/assistant.js) runs on Bosun; the platform executes the tools against its own data and
 * renders the reply. Metered PER ASSISTANT REPLY: one user message that ends in a delivered reply is
 * one unit, however many tool hops it took. A degraded turn (model failure, fallback text) is FREE —
 * the same "bill for a message we wrote, not an attempt" rule as sourcingCompose.
 *
 * COST, MEASURED (scripts/validate-assistant.mjs --live, 2026-09-04): a message is two Flash calls
 * (tool pick + answer) at ~1.5k input / ~50 output tokens each on a fresh conversation ≈ $0.0012 ≈
 * 12 paise GST-incl., rising toward ~25 paise as the history fills (MAX_HISTORY_CONTENTS, trimmed
 * to 24 entries on 2026-09-05 so a long chat cannot climb past that). Call it 20 paise.
 *
 * PRICED AT ₹0.50 PER REPLY (operator decision 2026-09-05, down from the ₹1 it launched at): 2.5×
 * cost, the same rate as an auto-posted listing and twice the WhatsApp message line — a chat reply
 * is the same kind of work as a composed WhatsApp message and must not be four times its price.
 * Per-org override via `pricing.assistant_message` (priceForService). Settled in-process on the
 * final reply, accrued on the org as `assistantAccrualPaise`; idempotencyKey =
 * `${conversationId}:${turn}`, so a retried delivery of the same turn is a charged:0 no-op.
 *
 * PLUS A SUCCESS FEE ON OUTCOMES (assistant_outcome, ₹5 flat): charged once per CAPTURE the
 * assistant makes — an enquiry sent to an owner, a buyer requirement filed, a listing drafted —
 * and only when the platform reports the capture as NEW (`captured:true` on the tool result; a
 * repeat enquiry from the same visitor is not a second capture). The owner pays most when the chat
 * did something for the business, which is the part of the bill that is easy to defend; it also
 * lets the per-reply rate stay low without the lane depending on chatter. idempotencyKey =
 * `${conversationId}:${turn}:${tool}`. Accrued on the org as `assistantOutcomeAccrualPaise`.
 *
 * A NEW MEMBER ACCOUNT is its own unit at the same ₹5 (operator decision 2026-09-08), charged ON
 * TOP of whatever else the turn captured. One chat that creates the account, sends an enquiry and
 * drafts a listing bills ₹15. Turning a stranger into a member is a distinct outcome and is priced
 * as one, even though it happens inside the capture tools (all three call the platform's
 * `ensureAccount`), and even though the same turn usually also bills an enquiry.
 *
 * Its idempotencyKey is scoped to the CONVERSATION — `${conversationId}:account`, not the turn.
 * An account is created once per visitor, so the fee can land at most once per chat whichever tool
 * reports it and however many times a delivery is retried. Signalled by `accountCreated:true` on
 * the tool result; a visitor who already has an account reports false and is never re-charged.
 *
 * The per-reply line is unconditional: every delivered reply is ₹0.50 whether or not the turn
 * converted. The outcome fee is a BONUS on top, never a replacement.
 */
export const ASSISTANT_MESSAGE_COST_PAISE = 20;   // measured avg Gemini Flash cost per reply (GST-incl., 24-entry history)
export const ASSISTANT_MESSAGE_PRICE_PAISE = 50;  // ₹0.50 per delivered assistant reply (2.5× cost; was ₹1.00 at launch)
export const ASSISTANT_OUTCOME_PRICE_PAISE = 500; // ₹5 per NEW capture (enquiry / requirement / listing draft)
/**
 * ── Staff coach (staff_assessment / staff_chat) — the customer's ADMIN training page ─────────────
 * The platform hosts the training content itself (static, free to read). Bosun is used for the two
 * parts that need judgement, each metered per use (handlers/staffCoach.js):
 *   - staff_assessment: grading the written "what would you say" answers of one assessment attempt
 *     against the module's model answers — ONE unit per attempt (idempotency = the attempt id).
 *   - staff_chat: "Ask MaadiVeedu Admin" — a staff member asks about plans, scripts and tasks; the
 *     reply is grounded in the training text the platform sends. ONE unit per CONVERSATION (the first
 *     delivered reply settles it; later replies in it are free, capped per conversation per day).
 * Cost: one Gemini Flash call per grade (~₹0.3) / per reply (~₹0.2). Priced by the operator
 * (2026-10-03): ₹10 per assessment attempt, ₹5 per chat conversation. Per-org override via
 * `pricing.staff_assessment` / `pricing.staff_chat` (priceForService).
 */
export const STAFF_ASSESSMENT_PRICE_PAISE = 1000; // ₹10 per graded assessment attempt
export const STAFF_CHAT_PRICE_PAISE = 500; // ₹5 per staff chat conversation
export const STAFF_CHAT_MAX_REPLIES = 20; // replies per conversation per day
/**
 * staff_training_day (operator 2026-10-07): a superadmin assigns a person a TRAINING DAY on the
 * platform's /admin/training page (which modules to study, test and ask about that day). Billed ₹300
 * per person per day, ON ASSIGNMENT (whether or not they open it), idempotent on `${uid}:${dateKey}`
 * so re-assigning the same person the same day never double-bills. It is ADDITIONAL: the ₹10 per
 * graded attempt and ₹5 per chat conversation above still apply on a training day.
 */
export const STAFF_TRAINING_DAY_PRICE_PAISE = 30000; // ₹300 per person per training day

/**
 * ── Listing reels (reel_photo / reel_animated) — made from inside the website assistant ──────────
 * A visitor asks Ask MaadiVeedu for a video of a listing and Bosun makes a 9:16 reel for WhatsApp
 * status / Instagram: the listing's own photos with a slow Ken-Burns move, captions, a voice-over in
 * the visitor's language, and an "Ask MaadiVeedu" end card with a QR to the listing — so every
 * shared reel advertises the assistant (utils/reel.js, handlers/reelJobs.js).
 *
 *   reel_photo    — the photos-only reel. Any visitor. COGS ≈ ₹1–2 (one flash-lite script call,
 *                   ~20 s of Gemini TTS, ~60 s of function CPU, a few MB of storage).
 *   reel_animated — the same reel opening on a Veo 3.1 Lite image-to-video hero shot made FROM the
 *                   cover photo (6 s × $0.05/s ≈ ₹27, plus the odd retry). Signed-in members only:
 *                   the sign-in is the hook that pulls people into the assistant. COGS ≈ ₹30–40.
 *                   If Veo refuses the image the job DEGRADES to a photo reel and bills reel_photo.
 *
 * Both settle in-process by the reel worker on a DELIVERED video (a job that fails bills nothing),
 * idempotent on the job id, accrued on the org as `reelPhotoAccrualPaise` /
 * `reelAnimatedAccrualPaise`; a reel already made for the same listing + style in the last 24 h is
 * handed back without a new job or charge.
 *
 * PRICED AT ₹55 / ₹90 (operator decision 2026-09-05, replacing the ₹15 / ₹149 the demo launched
 * with): the owner chose two round numbers close together so the product reads as "a video for
 * under ₹100" rather than a cheap tier and a dear one. Against COGS that is ~27× on the photo reel
 * (its cost is a voice line and a minute of CPU) and ~2.6× on the animated one — below the house 3×,
 * knowingly: the animated line is the showcase, and a Veo refusal degrades the job to a photo reel
 * billed at ₹55, which more than covers the wasted Veo attempt. Per-org override via
 * `pricing.reel_photo` / `pricing.reel_animated` (priceForService).
 */
export const REEL_PHOTO_PRICE_PAISE = 5500;    // ₹55 per delivered photo reel (was ₹15 at demo launch)
export const REEL_ANIMATED_PRICE_PAISE = 9000;  // ₹90 per delivered animated reel (was ₹149 at demo launch)

/**
 * ── Buyer background check (buyer_check / buyer_check_deep) ──────────────────────────────────────
 * Every buyer in the customer's buyer bank — sourced from a Facebook group, an enquiry on a listing,
 * a requirement filed on the portal — is checked for agent activity (handlers/buyerChecks.js,
 * utils/buyerCheck.js): our own sourcing history, the buyer's portal behaviour, a Google search on
 * the phone and name, the Facebook profile. A verdict (buyer / possible agent / agent) with the
 * evidence goes back to the platform's buyer bank and its timeline; "unclear" (nothing found) is
 * FREE and the buyer goes on watch.
 *
 *   buyer_check      — ₹12 per verdict WITH evidence. Sonnet 5.5 judges (COGS ≈ ₹5).
 *   buyer_check_deep — ₹36 when the standard check has evidence but cannot decide: Opus 5.5
 *                      re-judges the same evidence (COGS ≈ ₹10–14). REPLACES the ₹12 for that
 *                      check — one check settles exactly one of the two lines, never both.
 *
 * Priced by the owner (2026-10-18) on the value of catching an agent, like the ₹12.40 buyer lead,
 * not cost-plus; ₹36 happens to be 3× both the standard check and Opus COGS, so the house rule still
 * holds. Re-checks (behaviour trip ≤ 1/30 days, 90-day badge renewal, admin "check again") are
 * ordinary buyer_check units; the 14-day OVERRIDE REVIEW is free — it audits the admin, not the
 * buyer. Idempotent on `${buyerKey}:${checkNo}`. Apify (Google / profile scrapes) stays on the
 * customer org's account, exactly as the sourcing lane — never fold it into the unit price.
 */
export const BUYER_CHECK_PRICE_PAISE = 1200;       // ₹12 per verdict with evidence (Sonnet 5.5)
export const BUYER_CHECK_DEEP_PRICE_PAISE = 3600;  // ₹36 when Opus 5.5 has to re-judge a torn check (replaces the ₹12)

/**
 * ── Defect tracking (defect_triage / defect_fix / defect_regression_test / defect_sla_report) ───
 * The customer's own staff raise defects from THEIR admin console; Bosun files them into the org's
 * GitHub repo, dedupes them, enriches them with evidence, and meters the lifecycle. A separate lane
 * from the managed-agent fix pipeline (COMPLEXITY_TIERS): there the agent does the work and the
 * price must cover token COGS, here the customer's OWN pipeline does the fixing and Bosun's marginal
 * cost is one cheap classify call. That is why a per-org price exists at all — see priceForService.
 *
 * The four lines, and why each settles where it does:
 *   defect_triage        — per report that PASSES the dedupe gate and gets a spec + evidence pack.
 *                          A duplicate costs the customer NOTHING: the gate's whole value is that
 *                          it stops work, so billing for it would invert the incentive.
 *   defect_fix           — the headline line, settled on the REPORTER'S OWN confirmation that the
 *                          thing that annoyed them stopped happening. Deliberately not "PR opened"
 *                          (bills fixes that didn't work) and not "report filed" (prices the act of
 *                          reporting a bug, which teaches staff to stay quiet). A bounced fix
 *                          re-enters the queue free — the MAX_FREE_REVISIONS discipline.
 *   defect_regression_test — opt-in per org: a merged Playwright test pinning the acceptance
 *                          criteria, so the same defect cannot come back.
 *   defect_sla_report    — the weekly accountability pack (time-to-fix, reopen rate, unconfirmed
 *                          tickets), on the seo_weekly_report rails.
 *
 * All four are DEFAULTS. The live price for any org is whatever priceForService resolves — these
 * constants are only the fallback for an org that has set no override.
 */
export const DEFECT_TRIAGE_PRICE_PAISE = 1000;           // ₹10 per non-duplicate report triaged
export const DEFECT_FIX_PRICE_PAISE = 10000;             // ₹100 per reporter-confirmed fix
export const DEFECT_REGRESSION_TEST_PRICE_PAISE = 4000;  // ₹40 per merged regression test
export const DEFECT_SLA_REPORT_PRICE_PAISE = 5000;       // ₹50 per weekly defect SLA report

/**
 * ── Per-org price override ─────────────────────────────────────────────────────────────────────
 * Resolve the live unit price (paise) for a metered service line on ONE org, falling back to the
 * module constant when that org has set no override.
 *
 * Until now every price here was global: one constant, every customer. That held while the
 * customer base was one platform, but a service whose COGS depends on WHOSE pipeline does the work
 * cannot be priced globally — a defect fixed by the customer's own Claude Code pipeline costs Bosun
 * a classify call, while the same defect routed to the managed agent costs real tokens. The
 * override exists for that, and for genuine commercial terms (a pilot rate, a volume rate).
 *
 * Shape: `organisations/{orgId}.pricing` = { [service]: <paise, integer ≥ 0> }, e.g.
 *   { defect_fix: 10000, defect_triage: 0 }
 * A 0 is HONOURED (a deliberately free line, distinct from `billingPaused` which waives a priced
 * line and records `waivedPaise` for later reconciliation). Anything not a non-negative integer —
 * a string from a bad admin write, a float, a negative — is ignored in favour of the constant, so a
 * malformed override can never make a line free or negative by accident.
 *
 * INVARIANT (shared with every meter line): the price is resolved on OUR side, from OUR data. It
 * never travels on the wire and no customer surface displays one. The customer reports what
 * happened; Bosun alone decides what it costs.
 */
export function priceForService(org, service, fallbackPaise) {
  const override = org && org.pricing ? org.pricing[service] : undefined;
  if (Number.isInteger(override) && override >= 0) return override;
  return fallbackPaise;
}

/**
 * ── Chat & code (console_minute) ───────────────────────────────────────────────────────────────
 * The live-preview lane: the customer chats, an agent edits a worktree of THEIR repo on Bosun's
 * console box, and the change shows in a preview within seconds. The box is the cost — one dev
 * server holds it for the whole session, turns or no turns — so the unit is TIME, not work:
 *   console_minute — ₹13 per minute (₹780/hour) from session start, billed minute by minute while the session
 *                    is live. Minute 1 is billed at start (the ₹13 minimum); minute k when the
 *                    session reaches k−1 minutes of age. A session that dies with the box bills
 *                    only the minutes it actually served, and Bosun ends a session the moment the
 *                    org cannot pay the next minute.
 * DEFAULT. An org's `pricing.console_minute` overrides (priceForService). Operator-set 2026-09-04.
 */
export const CONSOLE_MINUTE_PRICE_PAISE = 1300;  // ₹13 per session-minute (₹780/hour, operator-set 2026-09-04), flat; minimum one minute

/**
 * ── AI calls (voice_ai_call) ───────────────────────────────────────────────────────────────────
 * Meera, the platform's AI caller, rings sellers and buyers with a Gemini Live session on the line
 * (Bosun's Vertex project). The platform reports ONE event per finished call carrying the Gemini
 * token usage by modality; the price is computed from it here — cost-plus, no flat rate:
 *   cost  = tokens × Google's Vertex Live API list rates (USD per million, checked 2026-10-25) × ₹/USD
 *   price = cost × 1.5 while that card type is in TRAINING (event `training: true`), × 2.4 once LIVE
 *   (owner decision 2026-10-25). The phone line is the customer's own (Plivo), never billed here.
 * Mirrored in the platform's web/src/lib/voiceAgent/billing.ts — keep in lockstep.
 *
 *   voice_minute — the OLD flat ₹30 per started minute, retired 2026-10-25; kept so a ledger replay
 *                  prices an old row as it was billed.
 */
export const VOICE_MINUTE_PRICE_PAISE = 3000;
export const VOICE_AI_USD_PER_MILLION = { audioIn: 3, textIn: 0.5, audioOut: 12, textOut: 2 };
export const VOICE_AI_INR_PER_USD = 84;
export const VOICE_AI_TRAINING_MULTIPLIER = 1.5;
export const VOICE_AI_LIVE_MULTIPLIER = 2.4;

/** Google's cost of one call in paise, from its token usage (rounded up). */
export function voiceAiCostPaise(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const n = (k) => Math.max(0, Math.round(Number(u[k]) || 0));
  const usd =
    (n('audioIn') * VOICE_AI_USD_PER_MILLION.audioIn + n('textIn') * VOICE_AI_USD_PER_MILLION.textIn + n('audioOut') * VOICE_AI_USD_PER_MILLION.audioOut + n('textOut') * VOICE_AI_USD_PER_MILLION.textOut) /
    1_000_000;
  return Math.ceil(usd * VOICE_AI_INR_PER_USD * 100);
}

/** What the customer pays for one call, in paise. */
export function voiceAiCallPricePaise(usage, training) {
  return Math.ceil(voiceAiCostPaise(usage) * (training ? VOICE_AI_TRAINING_MULTIPLIER : VOICE_AI_LIVE_MULTIPLIER));
}

/**
 * ── Marketing agent (marketing_agent) ──────────────────────────────────────────────────────────
 * The digital-marketing agent a customer's staff talk to (MaadiVeedu: Vignesh, 2026-11-26). It
 * drafts only — it never posts, sends or spends. Priced COST-PLUS per AI call, operator rule
 * 2026-11-26:
 *   - Fable (and any other model on BOSUN's key): Bosun pays the provider → charge 2 × the API cost
 *     plus the GST Anthropic bills us once on that cost: 2x + x*GST (owner, 2026-11-26).
 *   - The customer's OWN Gemini / ChatGPT key (BYOK): the customer pays the provider directly →
 *     Bosun charges 1 × the same amount again ("if ChatGPT charges 100, Bosun charges another 100").
 * Capped per calendar month (IST) on what Bosun CHARGES, not on raw cost: at 80% the agent drops to
 * the weekly plan + the code-built task list (no chat, no drafts); at 100% every AI call stops until
 * the month rolls over. Numbers computed in code keep arriving either way — they cost nothing here.
 * The customer UI shows the cap and a percentage only — never the multipliers.
 */
export const MARKETING_BOSUN_KEY_MULTIPLIER = 2;
export const MARKETING_BYOK_MULTIPLIER = 1;
export const MARKETING_MONTHLY_CAP_PAISE = 300000; // ₹3,000 a month, all-in
export const MARKETING_DEGRADE_AT = 0.8;

/** Charge (paise, rounded UP) for one marketing AI event. `bosunKeyCostUsd` = spend on Bosun's keys, `byokCostUsd` = spend on the customer's own keys. */
export function marketingChargePaise({ bosunKeyCostUsd = 0, byokCostUsd = 0 } = {}, { rate = DEFAULT_USD_TO_INR } = {}) {
  const bosun = Math.max(0, Number(bosunKeyCostUsd) || 0) * (MARKETING_BOSUN_KEY_MULTIPLIER + ANTHROPIC_GST_RATE); // 2x + x*GST (owner, 2026-11-26): cost twice, plus GST once on the cost
  const byok = Math.max(0, Number(byokCostUsd) || 0) * MARKETING_BYOK_MULTIPLIER;
  return Math.ceil(usdToInr(bosun + byok, rate) * 100);
}

/** Where the month stands against the cap: 'ok' → everything runs, 'degraded' (≥80%) → weekly plan only, 'stopped' (≥100%) → no AI calls. */
export function marketingCapState(billedPaise, capPaise = MARKETING_MONTHLY_CAP_PAISE) {
  const cap = Math.max(1, Number(capPaise) || MARKETING_MONTHLY_CAP_PAISE);
  const used = Math.max(0, Number(billedPaise) || 0);
  const fraction = used / cap;
  const state = fraction >= 1 ? 'stopped' : fraction >= MARKETING_DEGRADE_AT ? 'degraded' : 'ok';
  return { state, fraction, percent: Math.min(100, Math.floor(fraction * 100)) };
}

/**
 * Flat marketing plan (founder 22 Dec 2026): `org.marketingPlan = { type: 'flat', monthlyFeePaise,
 * fromDate: 'YYYY-MM-DD' }` — a fixed monthly fee with AI usage included. Returns the plan when it
 * is in force on the IST date of `ms`, else null. While it is in force marketing AI calls are
 * recorded and still count toward the monthly ceiling (a safety stop), but are never debited per
 * call. An org without the setting keeps per-call billing.
 */
export function flatMarketingPlan(org, ms = Date.now()) {
  const p = org && org.marketingPlan;
  if (!p || p.type !== 'flat') return null;
  const from = String(p.fromDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return null;
  const today = new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  if (today < from) return null;
  const fee = Number(p.monthlyFeePaise);
  return { type: 'flat', fromDate: from, monthlyFeePaise: Number.isInteger(fee) && fee > 0 ? fee : 0 };
}

/** Which marketing actions may spend AI money in each cap state. */
export function marketingActionAllowed(state, action) {
  if (state === 'stopped') return false;
  if (state === 'degraded') return action === 'weekly_plan';
  return true;
}

/**
 * ── News shots (news_shot) — POST /api/v1/shots, the customer API ─────────────────────────────
 * One rendered 1080×1920 news video (docs/CUSTOMER_API.md). Priced COST-PLUS per shot with the
 * marketing-agent rule (owner, 2026-11-26 / 2026-12-16): Bosun pays the providers, the customer
 * pays the cost twice plus GST once on the cost → cost × (2 + 0.18), rounded UP to the paisa.
 * Cost = the metered parts of THIS shot, each from its own measured quantity:
 *   tts     — Gemini TTS: input text tokens (~chars/4) at $0.50/M + audio out at 25 tokens/s at
 *             $10/M (Vertex list, gemini-2.5-flash-preview-tts, checked 2026-12-16);
 *             ElevenLabs: $0.30 per 1,000 characters (Creator-plan overage, checked 2026-12-16).
 *   image   — pictures Bosun GENERATES for the shot: when a shot has no usable picture the worker
 *             makes one with Nano Banana 3 (utils/studio/shotImage.js, founder 17 Dec 2026), at
 *             SHOT_GENERATED_IMAGE_USD a picture (the working figure used for this model on Vertex
 *             since 11 Dec 2026). A picture that failed is not counted.
 *   render  — Cloud Functions gen2 compute for the render worker: vCPU-seconds × $0.000024 +
 *             GiB-seconds × $0.0000025 (Tier 1 list), measured wall-clock × the worker's size.
 * A failed render bills nothing. Customer UI shows the per-shot charge, never the multiplier.
 */
export const SHOT_MULTIPLIER = 2;
export const SHOT_GEMINI_TTS_USD = { inPerMillion: 0.5, outPerMillion: 10, outTokensPerSec: 25 };
export const SHOT_ELEVENLABS_USD_PER_1K_CHARS = 0.3;
export const SHOT_RENDER_USD = { perVcpuSec: 0.000024, perGibSec: 0.0000025 };
export const SHOT_GENERATED_IMAGE_USD = 0.04;

/** USD cost of the pictures Bosun generated for one shot (0 when it used the customer's own). */
export function shotImageCostUsd({ count = 0 } = {}) {
  return Math.max(0, Math.floor(Number(count) || 0)) * SHOT_GENERATED_IMAGE_USD;
}

/** USD cost of one TTS take: `engine` 'gemini' | 'elevenlabs', `chars` of text sent, `seconds` of audio back. */
export function shotTtsCostUsd({ engine = 'gemini', chars = 0, seconds = 0 } = {}) {
  const c = Math.max(0, Number(chars) || 0);
  if (engine === 'elevenlabs') return (c / 1000) * SHOT_ELEVENLABS_USD_PER_1K_CHARS;
  const s = Math.max(0, Number(seconds) || 0);
  return ((c / 4) * SHOT_GEMINI_TTS_USD.inPerMillion + s * SHOT_GEMINI_TTS_USD.outTokensPerSec * SHOT_GEMINI_TTS_USD.outPerMillion) / 1_000_000;
}

/** USD cost of the render: wall-clock seconds on a worker of `vcpu` CPUs and `gib` GiB. */
export function shotRenderCostUsd({ seconds = 0, vcpu = 2, gib = 4 } = {}) {
  const s = Math.max(0, Number(seconds) || 0);
  return s * (vcpu * SHOT_RENDER_USD.perVcpuSec + gib * SHOT_RENDER_USD.perGibSec);
}

/** What the customer pays for one shot, in paise (rounded UP): (tts + generated images + render) × (2 + GST). */
export function shotChargePaise({ ttsCostUsd = 0, imageCostUsd = 0, renderCostUsd = 0 } = {}, { rate = DEFAULT_USD_TO_INR } = {}) {
  const cost = [ttsCostUsd, imageCostUsd, renderCostUsd].reduce((a, v) => a + Math.max(0, Number(v) || 0), 0);
  return Math.ceil(usdToInr(cost * (SHOT_MULTIPLIER + ANTHROPIC_GST_RATE), rate) * 100);
}
