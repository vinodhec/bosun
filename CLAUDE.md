# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Bosun — a SaaS for non-technical small business owners in India to fix website problems with AI.
Customer describes what's broken → managed Claude Agent edits their GitHub repo and opens a PR →
the org wallet is billed only on success. Customers can also **plan a feature** — a bigger ask
is broken into fix-sized steps that build one at a time (see "The feature pipeline"). Currency is
INR; the canonical billing math lives in `shared/billing.js` (see "Money rules" below).

## Common commands

```bash
# Frontend (Vite + React 19 + Tailwind 4, port 5190)
npm run dev
npm run build           # outputs to dist/ (the Hosting public dir)

# Cloud Functions emulator (auto-runs sync-shared.sh first)
cd functions && npm run serve

# Deploy
npm run build && firebase deploy            # hosting + functions + rules + indexes
cd functions && npm run deploy              # functions only
firebase deploy --only hosting              # SPA only
firebase deploy --only firestore:rules      # rules only
node scripts/stale-functions.mjs shared/billing.js   # functions still bundling an OLD copy of a file — run after any price change, deploy what it lists

# Validate the fix engine against the real Managed Agents API (no Firebase, no UI)
cd functions && ANTHROPIC_API_KEY=... node ../scripts/create-agent.mjs        # one-time
cd functions && node ../scripts/validate-core.mjs --dry                       # payload eyeball
cd functions && ANTHROPIC_API_KEY=... AGENT_ID=... GITHUB_TOKEN=... \
  REPO=... PROBLEM="..." node ../scripts/validate-core.mjs                    # live E2E
```

There is no test runner, linter, or type checker wired up. `vite build` is the only
correctness gate for the frontend; `firebase emulators:start` is the only one for functions.

## The cardinal architectural rule

**The browser can READ a user's own data but can NEVER write money** (balance, cost, charge,
task.billed, transactions). All money-bearing writes go through Cloud Functions using the Admin
SDK (which bypasses security rules). The Firestore rules in `firestore.rules` enforce this with
`allow write: if false` on every collection — clients write nothing directly. Any new collection
must follow the same pattern unless it's strictly user-owned, non-financial data.

Credits live on the **organisation**, not the user. A user is scoped to one org via an `orgId`
custom claim set by the operator; that claim gates org + transaction reads in the rules.

## How the code is organised

```
shared/         Canonical billing + currency. The only place pricing/markup/floors live.
src/            Vite SPA — pages/, components/, hooks/, firebase/ (clients), utils/
functions/      Cloud Functions (gen2, nodejs22, region asia-south1)
  handlers/     One file per callable group (createTask, classifyTask, customerTasks, featureTasks, admin, adminGithub, adminFigma, pollSessions, ensureUser, autoTopUp, publish)
  utils/        Server-side helpers (billing, claudeAgent, vault, github, secrets, routeModel, finalize, classify, agentResult, featurePlan, featureRun, sessionView, figma, walletCredit, autoTopUp, publish/)
  scripts/      Standalone Managed-Agents E2E scripts (no Firebase) — see scripts/README.md
  shared/       GENERATED at predeploy from /shared (gitignored)
scripts/sync-shared.sh   Copies /shared → /functions/shared. Runs before deploy AND emulate.
templates/github-workflows/   deploy-testing.yml + deploy-prod.yml seeded into customer repos
docs/ARCHITECTURE.md          Mermaid sequence diagrams for sign-up, fix, billing, lifecycle
```

The `shared/` ↔ `functions/shared/` split exists because Cloud Functions only bundle their own
folder — never edit `functions/shared/` directly, it's regenerated. Edit `/shared/*.js` and the
predeploy hook (declared in `firebase.json`) copies it across.

## Money rules (do not fork)

All charge math goes through `shared/billing.js`. Key invariants:

- **Bracketed cost-plus pricing (the live path).** A completed round is charged
  `priceFromCostUsd(actualCOGS)` in `utils/finalize.js` — the `PRICING_BRACKETS` markup on the
  run's real token cost (FLAT 3× since 2026-07-16 — the owner capped markup at 3× for
  everything; capped at `MAX_CHARGE_INR` ₹690, no minimum). Nothing is quoted upfront. `COMPLEXITY_TIERS` is still
  consulted, but only for `maxBudgetUsd` (the poller's hard $ cap — Managed Agents have no
  native cap) and `maxSeconds` (an independent runtime cap, kept because `session.usage` can
  read $0 for minutes while tokens burn) plus model routing — **NOT** for the price. The fixed
  `priceInr` tier values (`simple` ₹149 / `medium` ₹375 / `complex` ₹749) and `priceForComplexity`
  are dormant for the auto path.
- **`large`** has no auto price — `createTask` parks it as `needs_quote` for the operator to set
  a flat `priceInr` via `adminQuoteTask`; nothing runs until `confirmQuote`. That operator quote
  is the one place `priceInr` is actually charged.
- **Approve-before-charge is per-ORG.** `org.requireApproval = true` ends a round in
  `pendingReview` and waits for `approveFix`; the DEFAULT (`false`) auto-charges the bracketed
  price the moment the agent finishes (`markRoundReady`). Either way `MAX_FREE_REVISIONS = 1`
  free `unresolved` re-fix (our shortfall, charged ₹0); `new_scope` is charged again. A revision
  appends to `task.rounds` — there is no child task / `parentTaskId` — and runs EITHER by resuming
  the managed-agent session or in a fresh one (see "Warm vs fresh revisions" below).
- **Idempotent + atomic billing.** Billing runs inside Firestore transactions in `finalize.js`
  (called from `pollSessions` / `approveFix`) and gates on the round transition. Failed runs are
  never charged (`markRoundFailure`).
- **Feature charges are NOT bracketed.** Planning is billed `priceForPlanning(cost)` =
  `PLANNING_MULTIPLIER` (2×) the planning call's actual COGS, debited on breakdown. Each PLANNED
  build step is billed `priceForFeatureStep` — a flat `FEATURE_STEP_MULTIPLIER` (3×) on the step's
  own incremental COGS, clamped per step (`MAX_FEATURE_STEP_CHARGE_INR` ₹600) and by a hard
  per-feature ceiling `FEATURE_BUILD_CAP_INR` (₹1599) across the whole plan (headroom tracked on
  `features/{id}.buildChargedInr`, consumed inside the `markRoundReady` transaction). Planning and
  post-completion `added` changes bill OUTSIDE the cap (`added` steps use the normal brackets with
  the ₹600 step cap).
- The `MARKUP_MULTIPLIER` / `computeCharge` (×2.5, ₹75 floor) path is legacy — it still backs the
  `actualCostInr` analytics field and a couple of scripts, but the customer charge is
  `priceFromCostUsd`, never `computeCharge` and never `priceForComplexity`.

## Auto top-up (a per-org credit line)

`org.autoTopUp = { enabled, thresholdInr, amountInr, maxPerMonth, maxUnpaid }` — operator-set via
`adminSetAutoTopUp` (Admin → "Auto top-up"), never client-written. When the balance is below
`thresholdInr`, `autoTopUpOnBalance` (an `onDocumentUpdated` trigger on `organisations/{id}`,
`handlers/autoTopUp.js`) credits `amountInr` IMMEDIATELY and issues the normal SW/ invoice with
`source:'auto_topup'`, `paymentStatus:'unpaid'` — we extend credit, the owner pays the bill later.
Because it watches the org doc, NO debit path needs to know about it.

- **One credit writer.** `utils/walletCredit.js#writeWalletCredit` (balance + `credit` txn + gapless
  invoice) backs both `adminAddCredits` and the trigger — never fork it.
- **Level-triggered, guard-bounded.** It fires whenever `balance < thresholdInr` (so a missed or
  redelivered event self-heals); what stops repeats is `utils/autoTopUp.js#autoTopUpDecision`,
  re-evaluated INSIDE the transaction: at most `maxUnpaid` (default 1) unpaid auto invoices
  (`org.autoTopUpState.unpaid`) and `maxPerMonth` (default 4, IST month) top-ups.
- **Settling.** There is no "mark paid" switch: an auto invoice is settled like every other one by
  RECORDING THE PAYMENT (`adminRecordPayment`, see "Receivables"). `utils/receivables.js` moves
  `autoTopUpState.unpaid` / `unpaidCreditInr` in the same transaction whenever an auto invoice
  crosses paid ⇄ open (undo re-opens it) — which, if the org is still below the line, lets the next
  top-up fire. An advance held on the org can settle the invoice at issue time (`writeWalletCredit`),
  in which case it never counts against `maxUnpaid`.
- `adminMetrics` "Cash collected" subtracts `autoTopUpDueInr` (Σ `unpaidCreditInr`).
- Validate with `cd functions && node scripts/validate-auto-topup.mjs` (pure, in-memory).

## GST reports (the software line's slice of a shared GSTIN)

Bosun invoices under the proprietor's EXISTING trading-business GSTIN (`33ACJPT9393A1ZC`), on a
separate `SW/` invoice series. So Bosun never files a return — it produces the software line's
half, which the CA merges with the trading business. `utils/gstReport.js` builds all five reports
the trading business's package produces (Sale, Purchase, GSTR-1, GSTR-2, GSTR-3B) as pure
functions over rows; `adminGstReport({ kind, from, to })` fetches the rows and returns printable
HTML. Sales come from `invoices`, purchases from `purchases`.

**The purchase side is a treatment problem, not a data problem** (`utils/purchase.js`). The line
buys one thing — Anthropic API credits — and how it is taxed turns on whether our GSTIN was on the
Anthropic account when the bill was raised:

- `rcm` — GSTIN on file, Anthropic charges 0% ("tax to be paid on reverse charge basis"). We owe
  IGST @18% **in cash** and claim the same back as import-of-services ITC. Net ₹0. **The only
  treatment that reaches GSTR-2 / GSTR-3B.**
- `oidar_charged` — GSTIN absent, so Anthropic charged 18% under its OIDAR registration
  (`9924USA29003OSI`). That tax never lands in our GSTR-2B and is **not claimable** — plain cost.
  Recorded and shown on the Purchase Report, deliberately excluded from the return.
- `domestic` / `refunded` — ordinary Indian supplier; and cancelled bills, kept so their absence
  from the return is explained.

`taxableInr` is the rupees **actually debited** on the statement, never a converted estimate — GST
is a rupee tax and the statement is what reconciles. `config/fxRate` is for COGS analytics, not
for tax. `purchases/{id}` follows the cardinal rule and is stricter than most: operator data, so
`allow read: if false` too — reachable only via the admin callables.

## Receivables (payments received against invoices)

An invoice is issued UNPAID the moment credits are added (`adminAddCredits`, or the auto top-up
trigger — both go through `utils/walletCredit.js#writeWalletCredit`); the customer pays
later, often several invoices in one UPI transfer. The operator records the rupee amount when it
lands (Admin → People & workspaces → org → "Record a payment received") and the SYSTEM decides where
it goes: `utils/payments.js#allocatePayment` fills the org's open invoices OLDEST FIRST, and whatever
is left over is held on the org as `advanceInr`, applied automatically to the next invoice issued.
The transaction (`utils/receivables.js#recordPayment` / `deletePayment`) writes `payments/{id}`
(operator-only, `allow read: if false`) and keeps `invoices/{id}.paidInr / dueInr / paymentStatus
('unpaid'|'partial'|'paid') / paidAtMs / payments[]` in step. A duplicate UTR for the same org is
refused. Legacy invoices with no `paidInr` read as fully due. `adminReceivables` is the cross-org
roll-up ("Payments due" at the top of Admin); `scripts/seed-payments.mjs` bulk-records a JSON list
through the same transaction (used once on 2026-10-10 for MaadiVeedu's nine PhonePe receipts).

**Sharing an invoice on WhatsApp.** `adminInvoiceShareLink` / `getMyInvoiceShareLink` mint a
32-hex `shareToken` on the invoice (once, `utils/invoiceShare.js`) and return
`https://bosun-76bba.web.app/i/<token>` plus a ready message; Hosting rewrites `/i/**` to the public
`publicInvoice` HTTP function, which renders the same printable page stamped with the LIVE paid /
balance-due figures (no auth, no-store, noindex). The "WhatsApp" button on every invoice row opens
`wa.me/?text=` with that message. Revoke a link by clearing `shareToken`.

## The fix pipeline (where state lives)

1. `classifyTask` — Haiku call (`utils/classify.js`) returns `{ complexity, reason }`; drives the
   caps + model routing, not a price. We absorb its cost.
2. `createTask` — classifies if no complexity is passed, writes `tasks/{id}`, pulls the org's
   GitHub token from `orgSecrets/{orgId}` (the **vault** — clients have no read access, even via
   rules), starts the Managed Agent session, stores `sessionId`. The wallet is gated at the ZERO
   line only (see "The wallet gate" below) — a positive balance is never *reserved*, so a round may
   still overshoot it and the operator reconciles via top-ups / `adminDeductCredits`.
3. Managed Agent (Anthropic-hosted, NOT our infra) clones the repo via the GitHub MCP server,
   fixes, pushes a branch, opens a PR. Beta header `managed-agents-2026-04-01` is required.
4. `pollSessions` (scheduled) reads `session.usage` + runtime, terminates over-cap sessions,
   parses the final result via `utils/agentResult.js`, then `markRoundReady` either auto-charges
   (default) or flips the task to `pendingReview` (requireApproval orgs).
5. `approveFix` (requireApproval orgs) debits the wallet; `reviseSession` runs another round on the
   same task (no child task). `customerDeployTesting` merges the PR into `main` (testing
   deploy); `customerDeployProd` tags `main` (go live).

Task lifecycle: `queued → running → (pendingReview ↔ revising) → complete | failed | needs_quote`.

### Warm vs fresh revisions (a COGS rule, not a UX one)

A revision always produces the same thing — more commits on the SAME branch, updating the SAME PR
— but `reviseSession` picks HOW based on `claudeAgent.js#isSessionWarm`:

- **Warm** (last round closed < `SESSION_WARM_MINUTES` = 4 ago AND fewer than `MAX_WARM_ROUNDS` = 3
  rounds so far) → `continueFixSession` resumes the session, as before.
- **Cold** → `startFixSession` with `buildResumePrompt`: a NEW session that checks out the existing
  branch, gets a short recap of the earlier rounds (~900 tokens), and updates the same PR.

Why: a managed-agent session's prompt cache is ephemeral (~5 min) and its context grows every
round, and every tool call replays that context. Resuming a cold session therefore pays a full
cache re-write plus a growing replay before doing any work — on one real 8-round session that
overhead was ~⅓ of the total COGS, marked up to the owner by the cost-plus price. Going fresh also
makes the price independent of how long the owner took to reply.

**Two invariants when changing this code:**
- Fresh sessions are only safe when the branch is resolvable from `task.prUrl` (`getPrHeadRef`) —
  a fresh clone lands on the DEFAULT branch, so with no branch we MUST fall back to a resume or
  we'd silently drop the earlier rounds' work.
- Swapping `task.sessionId` MUST reset `reviewedCostUsd` and `reviewedSeconds` to 0. `markRoundReady`
  computes the round's COGS as `cumulative session usage − reviewedCostUsd`, and a new session's
  usage restarts at zero — leaving the old baseline makes the subtraction underflow and the round
  bills as free. Prior rounds keep their own deltas in `task.rounds` (which is what `actualCostUsd`
  sums), and `priorSessionIds` retains the sessions the task has moved off for cost forensics.

## The wallet gate (no new agent work on a negative balance)

**2026-11-28 — STOP LINE ₹700, NO WAIVERS (founder: "dont allow bosun negative balance, stop all the
services as soon it went below 0. nothing works"; he chose "stop earlier" over writing off a shortfall).**
`blocksNewWork` is now `balance < WALLET_STOP_BELOW_INR` (₹700, shared/billing.js) — bigger than the biggest
single post-billed charge (mv-guard's ~₹600 day charge at midnight IST), so the wallet never crosses ₹0.
`billingPaused` makes a service FREE; it no longer keeps anything running below the line (walletHalts,
assertCanStartWork, assistant, reels, buyer checks, daily plan, mv-guard all dropped the waiver). The
platform's popups also stop (its /api/engagement/rules asks walletStatus). Why: on 2026-11-27 hourly
sourcing runs gated at ₹0 overshot to −₹27, then the guard billed its ₹598 day → −₹626. Text below that
says "below ₹0" / "waived by billingPaused" is superseded by this paragraph.

An org whose `balance` has gone NEGATIVE cannot START anything that spends COGS. `utils/walletGate.js`
is the one place this lives (`assertCanStartWork(org)` / `assertOrgCanStartWork(db, orgId)`), over the
shared predicate `blocksNewWork(balance)` (`balance < 0`) and the single customer sentence
`NEGATIVE_BALANCE_MESSAGE`. It throws `failed-precondition / LOW_BALANCE`, which every customer
surface maps to that sentence, and the dashboard disables the submit button before the call is made.

Gated (every customer callable that starts or resumes an agent run): `createTask`, `confirmQuote`,
`reviseSession`; `startChat` / `replyToChat` / `approveChatBuild`; `planFeature` /
`approveFeaturePlan` / `reviseFeaturePlan` / `addFeatureChange` / `retryFeatureStep`; `planDesign` /
`replyToClarify` / `refineMockup`; `startComparison` / `replyToComparison` / `refineComparison`. In
the four handlers with a local `loadOrgCtx` the check sits inside it, so every lane that loads org
context is covered by construction.

NOT gated, deliberately: reading, `approveFix` (that debit is money we have already earned — the
gate must never stand between us and a charge), the deploy callables, the free `editFeaturePlan` /
`approveDesign` hand-offs, and `advanceFeature`'s automatic move to the next step of a plan the
owner already approved (blocking mid-feature would strand a half-built feature; the per-feature
`FEATURE_BUILD_CAP_INR` still bounds it).

The waiver is the operator's: an org with `agent_work` in `billingPaused` keeps working at a
negative balance (testing / goodwill), exactly as `daily_plan` does for the nightly planner.

**Every other lane too (founder 2026-11-04: "nothing should be working if the balance is below ₹0").**
`walletHalts(org, ...services)` / `refuseIfWalletHalted` in the same file stop the sourcing crons
(supply, buyer, project), `sourceOnDemand`, EOD summary, session + blog intelligence, the weekly /
monthly reports, the SEO report, and the compose / lead-brief endpoints (402 `LOW_BALANCE`). Waived by
`agent_work` or the lane's own `billingPaused` entry. Settling usage already delivered (`usageMeter`,
popups, `pollSessions`) is never gated. The ops guard (mv-guard, in agent-hub) reads the same balance
and stops its runs.

## The feature pipeline ("Plan a feature")

A bigger ask, broken into a sequence of fix-sized steps that build one at a time. Planning is
**code-aware** and the plan is **reviewed before any building**.

Feature lifecycle: `planning → plan_review → running (step by step) → complete` (`plan_failed` on a
bad plan; refine/redo loop back to `planning`).

1. `planFeature` (customer callable, `handlers/featureTasks.js`) — persists the owner's screenshots
   once (Files API, `claudeAgent.js#uploadImagesToFiles`), fetches the Figma design, and starts a
   **code-aware managed-agent PLANNING session** (`utils/featurePlan.js#startPlanningSession`): it
   clones the repo, reads it (`AGENTS.md` + relevant files), sees the design + screenshots, and emits
   the ordered steps each tagged `kind:'static'|'dynamic'`. This is ASYNC (a real session) — the
   feature is written `status:'planning'`; **nothing is charged or built yet**. The planning session
   is a `tasks/{id}` of `kind:'planning'` so `pollSessions` picks it up.
2. `pollSessions` planning branch — on the planning session finishing, `featurePlan.js#extractPlan`
   parses its `RESULT_JSON`, writes `feature.steps` (`{title, description, kind, status, taskId}`),
   sets `status:'plan_review'`, and charges the breakdown (`priceForPlanning` = 2× the session's real
   COGS, in a transaction). Failed/over-cap planning → `plan_failed`, **never charged**.
3. Owner reviews in the dashboard: **approve** (`approveFeaturePlan` → `running`, start step 0),
   **request changes** (`reviseFeaturePlan {mode:'refine'}` — re-plan with the prior steps + note),
   or **start over** (`{mode:'replace'}` — re-plan a new prompt). Each re-plan is a fresh planning
   session, charged the same way.
4. Each step is an ORDINARY fix task carrying `featureId` + `stepIndex` — same pipeline, but
   charged the flat feature-step price under the per-feature cap (see "Money rules"). `startFeatureStep` carries **Figma + the owner's screenshots
   (by file_id) + Jam** (Jam rides in the embedded `feature.prompt`) into every step. The owner sees
   a clean step title; the agent gets the "step N of M, build on earlier steps" framing.
5. Owner tests → deploys the step to testing (merges to `main`). `deployTaskToTesting` →
   `advanceFeature` marks the step done and starts the next (its agent clones the updated `main`).
   `listMyFeatures` composes the view (proposed steps with `kind` while reviewing; the active step via
   `utils/sessionView.js` while building). `listMySessions` filters out `featureId` tasks.
6. When every step is on testing, one go-live tags `main` and publishes the whole feature.
7. After a feature is `complete`, `addFeatureChange` appends a follow-up change as a NEW step
   (`added:true`, carrying its own `changeText`/screenshots) — same review/approve/charge lifecycle,
   so its cost rolls into the feature total, and `buildAgentPrompt` gives the agent the whole feature
   as context (it's all merged into the repo). This is the in-feature alternative to a standalone fix.

New collection `features/{id}` follows the cardinal rule: owner-read, backend-only writes
(`firestore.rules`). Screenshots persist as Anthropic Files (`feature.screenshotFileIds`) so they
carry into the plan + every step without bloating the doc (Firestore caps at 1 MB).

## Figma design-to-code (enriches a fix — NOT a separate task type)

When a customer pastes a **figma.com link** into "what's broken", the fix is enriched with the
design so the agent builds it **pixel-perfect**. This rides the normal fix pipeline + tier pricing —
no new task type, no billing change. It mirrors the `jam` link pattern, but because Figma's official
MCP is OAuth-only/client-gated (can't be a vault `static_bearer` like GitHub/Jam), we use the **Figma
REST API** instead:

- An operator connects the org's Figma **Personal Access Token** via `adminFigma.js` (Admin panel).
  It's validated against `GET /v1/me` and stored backend-only in `orgSecrets/{orgId}.figma` (the
  vault — never returned to the browser); a non-secret `org.figma.connected` + handle is mirrored.
- `utils/figma.js` is the only integration point: `designContextFromText({ org, secretData, text })`
  fires iff the text has a figma link AND the org is connected. It pulls the node tree
  (`/v1/files/:key/nodes`) into an **exact spec** (positions, sizes, auto-layout gap/padding, fonts,
  hex colours) + a rendered PNG (`/v1/images`). Any failure degrades to `null` — a bad link never
  blocks the fix.
- `createTask` (initial) and `reviseSession` (revision) call it and pass `figmaDesign` to
  `startFixSession` / `continueFixSession`; `buildFixPrompt` / `buildRevisePrompt` add a `figmaNote`
  that attaches the PNG as the LAST image and instructs exact-value, repo-native reproduction.
- `firestore.rules` unchanged — `orgSecrets.figma` is client-unreadable; the `org.figma` mirror is
  owner-readable like other non-secret org status fields.

## Property sourcing relay

A separate, near-zero-COGS metered lane — it never touches the fix pipeline or `finalize.js`.
Cron `runSourcingJobs` (`functions/handlers/runSourcingJobs.js`, HOURLY around the clock — 24
runs/day, IST-anchored; every 30 min until 2026-09-28 and again 2026-10-12 → 10-16, hourly since) runs for every org with `sourcing.enabled`. Per org,
`sourcing.cronEveryHours = N` throttles it to IST hours divisible by N — a Firestore flip, not a
redeploy, for an org running out of Apify budget (Apify is the ORG's bill, see "Relay & billing"):

- **Matrix pull** — orgs with `sourcing.matrixUrl` pull the platform's demand-ranked query matrix
  (HMAC-signed GET, `utils/sourcing.js#fetchQueryMatrix`): `targets` plus a per-intent freshness
  `policy { saleMonths, rentMonths, fallbackMaxLeads }` (defaults 3/1/3 via
  `DEFAULT_SOURCING_POLICY`). Orgs without a matrix run static `cfg.queries` (no classify/policy).
- **Fetch → gates** — Apify Google-SERP fetch, individual-post filter, dedup-forever vs
  `sourcingSeen/{orgId}/keys`, FB-post enrichment (real `postedAt`), hard org-level recency cutoff
  (`freshnessMonths`, the outer bound), then (matrix path only) a Gemini classify gate
  (`utils/classifyListing.js`, fails OPEN → lead relayed as `classifyStatus:'unverified'`).
  Locality-UNKNOWN is not locality-wrong: a genuine listing whose SERP text names NO place (Google
  truncates titles mid-phrase; group-page snippets get lifted from adjacent posts) is detoured
  (`localityNamed:false` → `localityPending`), enriched, and re-classified on the FULL post text
  (pass 3c2) — it only dies on evidence, never on a truncated snippet.
- **Per-intent freshness** — after classify, rent/lease leads older than `rentMonths` and
  sale/unknown-intent leads older than `saleMonths` are dropped (unknown `postedAt` is kept). A
  target left with ZERO fresh leads re-admits up to `fallbackMaxLeads` newest stale ones as
  `freshness:'stale-fallback'`; everything else relays as `'fresh'`.
- **The buyer lane (`mode:'buyer'`)** — a SEPARATE cron (`runBuyerSourcingJobs`, every 2h at :15, so it
  never collides with the supply ticks), opt-in per org via `sourcing.buyerLane`. Same pipeline, three
  differences: `queryGen.js` swaps the intent OR-group to demand phrasing (`wanted OR "looking for" OR
  required …`, translated per-locality), the side gate INVERTS (a `seeking` post is the product; an
  `offering` post drops as `supply-post`, RETRYABLY, so a buyer run can never bury inventory), and the
  lane carries its own budget (`buyerMaxPerRun`, default UNCAPPED) plus its own window
  (`buyerFreshnessMonths`, default = the org window). It always pulls the matrix DRY and rotates
  through the ranking with `sourcing.buyerCursor` — stamping cadence here would make the supply cron
  skip the localities the buyer run just visited. Why it exists: over the 60 runs to 2026-09-01 the
  by-product harvest relayed 9 buyers out of 420 leads, and 90 of the 99 buyer posts it found died on
  recency (59 posted >12 months ago) — a supply query surfaces old high-engagement "looking for a
  2BHK?" threads, not this week's requirement. Lanes are toggled with `adminSetSourcingLanes`.
  **The SERP leg of this cron is RETIRED (2026-09-03)** — it runs only for an org that opts back in
  with `sourcing.buyerSerpLane`. Per relayed buyer lead over the 10 days to 2026-09-03 it cost 135
  SERP results + 4.8 paid FB post scrapes + 32 classify calls, against the GROUP lane's 35 feed items,
  ZERO paid scrapes and 25 classify calls, for the same ~1 lead per leg — ~4× the fetch spend, and the
  only leg still paying the per-post enrichment fee, to buy the staler version of the same lead. The
  hand-fired probe stays ("Source buyers (SERP, retired)" → `adminSourceBuyers` with no `source`) so
  the two sources can be re-compared without paying for the comparison every two hours.
- **The GROUP lane (`sourceBuyerGroups`) — the buyer lane's FRESH source.** The SERP buyer lane above
  topped out at year-old posts, because Google's index of facebook group feeds is 300–700 days stale;
  reading the feeds directly (`utils/sourcing.js#fetchGroupFeed`, actor
  `apify~facebook-groups-scraper` — NOT the posts actor, which answers `no_items` for every feed)
  returns same-day posts. Groups are configured as `sourcing.buyerGroups: [{url, city}]`
  (`adminSetSourcingLanes`; the CITY is the classify target, since a metro group has no single
  locality) and run twice a day on the buyer cron's 08:15/20:15 IST ticks, one leg per city, in
  buyer mode through the ordinary pipeline. The one upstream difference: feed items arrive ALREADY
  FULL (`origin:'group-feed'` — complete text, real date, phone, photos, author), so step 3c1 skips
  the paid per-post enrichment and lifts `author` off the listing (dedup fuel, never forwarded).
  First live pass (2026-09-01, 52 groups / 10 TN cities): 21 buyer leads relayed, 0–19 days old,
  ~95% genuine — versus 9 in 28h from the by-product and 2/run from the SERP buyer lane. Manual
  trigger: "Scan buyer groups now" (`adminSourceBuyers {source:'groups'}`). **Since 2026-09-03 this
  is the buyer cron's only scheduled leg**, so the demand lane's whole cost knob is
  `buyerGroupPostsPerVisit` / the per-group `posts` override. Measured cost was ~$4–5/day on the
  org's Apify bill (52 groups × 2 visits × 20 posts at $2.60/1,000), not the ₹150/day first estimated.
- **The MANUAL group lane (2026-09-25) — the group lane without the scraper.** The org's admins read
  the groups themselves and paste posts on the platform's Sourced buyers page ("📋 Paste from groups",
  `web/src/components/admin/GroupPostsPanel.tsx` → `/api/admin/sourced-buyers/group-posts`). That calls
  `sourceOnDemand` with `mode:'manual'` (`items[]`, ≤50) — or `mode:'groups'` for the configured group
  list — and `utils/manualPosts.js` runs them through `runForOrg` in buyer mode with owner posts kept.
  Pasted posts are `origin:'manual'`, which rides the pre-enriched path (no paid scrape, zero Apify);
  dedup, classify, relay and the per-lead charge are unchanged. Every item gets a per-post outcome
  (`queued` buyer/owner, `duplicate`, `rejected`, `too-old`, `bad-link`, `no-text`) via a tapped
  `leg.lead`. The scheduled group scan is switched off by setting `sourcing.buyerLane` false.
  **Paste-only groups:** a `buyerGroups` entry with `manualOnly: true` stays listed for the admin
  page but `sourceBuyerGroups` never scrapes it. Since 2026-09-25 only Chennai + Coimbatore (12
  groups) are scanned; the other 8 cities (40 groups) are paste-only — over Sep 11–25 Chennai was 36%
  of the scan's cost for ~88% of its buyers, and 5 cities found zero buyers, their owner posts
  costing ₹6–54 each vs ~₹1.70 from the SERP supply lane.
- **Salvage lanes (opt-in per org)** — the classifier also returns `side` (offering vs seeking).
  With `sourcing.buyerLeads`, a genuine on-target "wanted / looking for" post relays as
  `listing.leadType:'buyer'` (usually phone-less — the value is the post link + request text); with
  `sourcing.offTargetLeads`, a confident genuine listing whose only failure is the locality relays
  as `leadType:'off-target'` carrying its real place in `extracted.locality`. Both flags default OFF
  — the platform webhook must route the tag first. Flag-off buyer posts drop RETRYABLY (never
  buried); off-target rejects stay dead as before. `maxPerRun` is the SUPPLY budget — supply and
  off-target compete for it, buyer draws on `buyerMaxPerRun` (default uncapped) so a full supply cap
  can no longer starve the demand lane. Within the supply budget the lanes still rank supply →
  off-target so salvage never displaces on-target inventory.
- **Repost dedup is per-lane** (`utils/sourcing.js`). Supply keys on `ownerListingKey` (phone + coarse
  price/BHK/type). That returns null for nearly every buyer post — they carry no phone (0/4 in the
  2026-07-17 measurement; buyers say "DM me") — so the buyer lane keys on `buyerRequestKey`: the phone
  if there is one, else the POSTER (`extractAuthor`, best-effort off the scraper item), fingerprinted
  against what they want. Null on either path means "relay it", never a silent drop.
- **Relay & billing** — each lead is HMAC-signed and POSTed to the org webhook; only a 2xx marks
  it seen and debits the org wallet (charge-on-delivery; non-2xx retries next run). Seller/supply
  leads draw the jittered band (₹2.54–₹2.74); BUYER leads bill the flat `SOURCED_BUYER_UNIT_INR`
  (**₹12.40 since 2026-09-03**, owner-set; was ₹5.20 from 2026-09-01) —
  `priceForSourcedBatch(count, {buyerCount})`, one debit per batch, the split recorded on the
  transaction (`buyerCount`) and in `unitPrices`. The buyer unit is a HAND-SET **scarcity** price,
  NOT cost-plus: Bosun's own COGS on a buyer lead is the Gemini classify alone (₹1.82–₹2.42), so
  ₹12.40 is ~5–7× cost against the house 3× rule — what it is priced on is ~12 buyer leads/day
  against ~360 seller listings. **Apify is the customer org's cost, not Bosun's** — the group actor's
  $2.60/1,000 posts (~₹150/day, ~35–50 posts per relayed lead) sets the ORG's all-in economics
  (~₹21–25 per buyer lead with this charge on top) and must never be folded into the unit price.
  Re-price by editing that one constant; nothing else in the lane reads a rate.
- **Arrival auto-rejects are not billed** (2026-10-16) — `relayListing` reads the 2xx body: a
  receiver that answers `billable: false` (MaadiVeedu: seller already has a posted property / was
  already called) has the lead marked seen (`billed: false` on the seen doc, never re-sent) but not
  charged, and it is not counted in `relayed`; funnel key `relayedUnbilled`. Silence = billable.
  **The known-seller skip (2026-10-18)** learns from those rejections: the rejected lead's phone is
  recorded (`sourcingSeen` `rejphone_<10>`, 90-day expiry) and the next post carrying that number in
  its Google title/snippet dies in step 3a2 (`knownSellerSkipped`, marked dead) before the paid scrape
  and the classify. Keyed on the RECEIVER's rejections only, never on our relay history — 10 of 102
  billed leads in the measurement week were phones we had sent before and MaadiVeedu kept them.
- **Hard phone blocklist** (2026-10-23) — `sourcing.blockedPhones` (10-digit) is the receiver's
  never-again list (abusive sellers it already deleted). Unlike the known-seller skip it never
  expires and is not a heuristic: `utils/sourcing.js#blockedPhoneIn` checks the extracted phone AND
  every number in title/snippet/full text, at 3a1 (SERP text, before the paid scrape) and again at 3g
  (right before the webhook, after enrichment) — every lane, dead-marked, funnel `blockedPhoneSkipped`.
  `adminSourcingRelayLead` refuses it too. The platform's Blocked numbers page owns the list and pushes
  it whole to the HMAC endpoint `sourcingBlocklist` (`set` / `list`); operators can also use
  `adminSetSourcingLanes {blockedPhonesAdd|blockedPhonesRemove}`. The platform's ingest refuses the
  same numbers (`billable:false`) as a second gate.
- **Region / language gate** (2026-10-16) — the classifier also returns `state` and `language`;
  `orgFitDropReason` drops (dead, funnel `orgFitDropped`) a lead whose state or language is outside
  `sourcing.allowedStates` / `sourcing.allowedLanguages`. Empty lists = no filter; unknown = kept.
  MaadiVeedu: Tamil Nadu + Puducherry, tamil + english.
- **Operator override** — `adminSourcingRelayLead` relays ONE recorded (dropped) lead by hand from
  the run-detail panel ("Relay & bill"): enrich → same HMAC webhook → mark seen → debit the same
  one-lead unit price. The gates are advice, the human is the backstop — the money rules never bend
  for the override (a webhook reject bills nothing).
- **Audit trail** — `utils/sourcingRun.js` records each run to `sourcingRuns/{runId}`: the per-target
  funnel (matrix targets, the Gemini queries built for each, and every gate from SERP fetch to
  webhook) plus a `leads` subcollection with a row per listing examined — its URL, originating query,
  and which gate dropped it. Backend-only writes, read ONLY via the operator callables
  (`adminSourcingRuns` / `adminSourcingRunDetail` / `adminSourcingLeadLedger`). The recorder is a
  RECORDER, never a gate: every write is best-effort and swallowed, so a failed audit write can never
  fail a run that would have delivered and billed. `expiresAt` carries a 90-day TTL (see `TTL_DAYS`
  for the one-time `gcloud firestore fields ttls update` needed to activate the policy). Counters are
  pinned by `functions/scripts/validate-sourcing-funnel.mjs` — an in-memory Firestore + stubbed
  network drives the real `runForOrg` through every gate (`node scripts/validate-sourcing-funnel.mjs`,
  no Firebase/Apify/network).
- **The three metered lanes.** Sourcing is only one of them: `selfpost_compose` (₹0.25/WhatsApp
  message, `sourcingCompose`) and `autopost_usage` (₹0.50/auto-published listing, `usageMeter`) are
  billed the same wallet. `adminMetrics` returns all three as `lanes` + `propertyTotal`; the sub-rupee
  ones accrue in paise on the org, so some earned revenue is always still held as `pendingAccrualInr`
  rather than debited.

## The website assistant (a metered lane on the customer's PUBLIC site)

A chat widget on the customer's own website — MaadiVeedu's visitors type "2 BHK for rent in
Velachery under 20k" (English, Tamil or Tanglish) and the assistant searches live listings, shows
them as cards, captures an enquiry, files a buyer requirement when nothing matches, drafts a listing
for a seller, and reads a signed-in owner's own listings / leads / plan back to them. The BRAIN runs
here; the DATA never leaves the platform.

- **Split.** `utils/assistant.js` is the brain: persona (`buildSystemInstruction`), the tool
  contract (`TOOL_DEFS`, nine tools with a deliberately small enum vocabulary), the Gemini Flash
  step (`modelStep`, thinking off), reply parsing and card building. `handlers/assistantChat.js` is
  the HMAC endpoint (same relay secret as every customer→Bosun call) with three actions: `message`,
  `tool_results`, `history`. Bosun returns either a REPLY or a list of TOOL CALLS; the platform
  executes the tools in the same request that holds the real signed-in user and posts the results
  back. The exact Gemini `Content` history (model turns, thought signatures) is persisted on
  `assistantConversations/{orgId}__{conversationId}` between hops because a functionResponse must
  follow its functionCall verbatim. `MAX_TOOL_HOPS` = 4, then the model is forced to answer.
- **Cards are never free-form.** The model names listings by id inside a `[[show:ID,ID]]` marker and
  Bosun builds the card from the CACHED tool result (`rememberListings` / `cardsFor`) — it cannot
  invent a price, a photo or a link. Ids leaking into prose are swapped for titles (`scrubIds`).
  Every reply ends with a `[[suggest:a|b|c]]` line that becomes tap chips.
- **Metered two ways.** (1) `assistant_message`, `ASSISTANT_MESSAGE_PRICE_PAISE` = ₹0.50 flat per
  DELIVERED reply (2.5× the ~20 paise measured COGS; the same rate as an auto-posted listing — it
  launched at ₹1 and was cut on 2026-09-05 because a chat reply must not cost four WhatsApp
  messages). (2) `assistant_outcome`, `ASSISTANT_OUTCOME_PRICE_PAISE` = ₹5 per NEW capture in a
  turn — an enquiry sent, a requirement filed, a listing drafted — keyed on the platform's
  `captured:true` on the tool result (a repeat by the same visitor is not a capture). Both settle
  through `settleMetered` (utils/meter.js; `assistantAccrualPaise` / `assistantOutcomeAccrualPaise`),
  idempotent on `${conversationId}:${turn}` and `${conversationId}:${turn}:${tool}`. Tool hops are
  free; a degraded (model-down) reply is FREE and says so. Per-org override via `pricing.*`. Both
  lanes show in `adminMetrics`. History is capped at 24 `Content` entries so a long chat's COGS stays
  within ~2× a fresh one.
- **Guards.** A NEGATIVE balance refuses the lane (402 `LOW_BALANCE`) — unlike the other metered
  lanes, because a public widget is unbounded demand; waived when `assistant_message` or
  `agent_work` is in `billingPaused`. Per-org daily cap (`org.assistant.dailyCap`, default 3000
  replies, tracked in `assistantUsage/{orgId}:{day}`) and per-conversation daily cap (default 60);
  `org.assistant.enabled === false` switches it off. The PLATFORM rate-limits per visitor in front
  of all this — these are backstops.
- **Validate** with `node scripts/validate-assistant.mjs` (pure) and
  `VERTEX_PROJECT=bosun-76bba node scripts/validate-assistant.mjs --live` (a real Gemini loop
  against a fake platform: guest search→enquire, Tamil member leads, seller draft, off-topic).
  Re-run the live one after any change to the system instruction — a prompt regression shows up
  there before it reaches a customer's site.
- **Platform side** (maadiveedu-unified-platform): `web/src/app/api/assistant/chat/route.ts`
  (rate limit, verified user, the hop loop), `web/src/lib/assistantTools.ts` (the nine tool
  implementations), `assistantMappers.ts` (enum translation), `assistantAuth.ts` (Bearer ID token →
  member, else guest), `components/assistant/AssistantWidget.tsx`, and `/admin/assistant` for the
  owner's view. Env: `BOSUN_ASSISTANT_URL` + the existing `BOSUN_SOURCING_SECRET` / `BOSUN_ORG_ID`.
- **TTL**: transcripts carry `expiresAt` (30 days) — activate once with
  `gcloud firestore fields ttls update expiresAt --collection-group=assistantConversations --enable-ttl`.

## Buyer background checks (is this buyer an agent?)

Every buyer in the customer's buyer bank — sourced from a Facebook group, an enquiry on a listing, a
requirement filed on the portal — is checked for agent activity, and a verdict WITH EVIDENCE goes back
to the bank's timeline. Design page (founder-approved 2026-10-18):
https://claude.ai/artifact/PfJcoQdmK98LasmuqGGWME. Brain: `utils/buyerCheck.js` (pure; every outside
call injectable). Firestore, scheduling, money, endpoint: `handlers/buyerChecks.js`.

- **Evidence, cheapest first**: where they came from (enquiry → buyer, group "wanted" post → neutral);
  our own history (`sourcingSeen` owner docs = every seller phone we relayed; other `buyerChecks`
  records on the same phone/profile/poster); the platform's behaviour snapshot (`buyerCheck.snapshotUrl`,
  GET signed `${ts}.buyer-snapshot`); Google on the phone and name (the org's SERP actor);
  the Facebook profile (Apify `cleansyntax~facebook-profile-posts-scraper` by default — details +
  latest posts in two calls; `buyerCheck.profileActorId` overrides, `false` skips); staff call
  outcomes. Every line carries
  its link and the exact words. A private profile / empty search is "no evidence", never a bad sign.
- **Verdict**: Sonnet 5.5 via `utils/claude.js#generateStructured` (structured outputs — the forced-tool
  trick `generateJson` uses is a 400 on the 5.5 tier). The SCORE decides the label
  (`verdictFromScore`: ≥0.75 agent, ≥0.45 possible agent, else buyer); a torn answer (low confidence /
  mid score) is re-judged by **Opus 5.5** = the deep check. No substance at all → `unclear`, no model
  call, on watch. Measured COGS: Sonnet ≈ $0.01, Opus ≈ $0.03 per check.
- **Money** (`shared/billing.js` "Buyer background check"): `buyer_check` ₹12 on a verdict with
  evidence, `buyer_check_deep` ₹36 when Opus re-judged — one check settles exactly ONE of the two
  (`serviceFor`), idempotent on `${buyerKey}:${checkNo}`. Free: unclear, the 14-day override review,
  staff outcomes, behaviour events, redelivery. Both lanes in `adminMetrics`.
- **Records**: `buyerChecks/{orgId__buyerKey}` (`buyerKey` = `lead:<id>` | `user:<uid>` | `phone:<10>`)
  + `timeline` subcollection (every event with evidence). **One person, one record** (2026-10-19):
  every action resolves the caller's buyerKey / buyerId / userId / phone against the canonical ids AND
  the stored aliases (`findRecord`) before creating anything, so an enquiry (`user:`) followed minutes
  later by the mirror sweep's lead (`lead:`) merges into the first record instead of a second ₹12 check
  whose Unclear overwrote the paid Buyer on the card (the 2026-10-19 morning batch did exactly that).
  A merge that adds a lead id re-POSTs the record's `lastPayload` (free, `redelivery:true`) so the new
  lead carries the verdict + timeline; `buyerCheckRuns` (per batch forensics, 90-day
  TTL — `gcloud firestore fields ttls update expiresAt --collection-group=buyerCheckRuns --enable-ttl`);
  `buyerCheckDays/{orgId}:{dateKey}` counters for the digest. All backend-only.
- **Lifecycle**: status `due` → (batch) → `done` | `watch` (unclear; re-judged on behaviour or after
  `watchDays` = 90 on behaviour alone) | `review_pending` (an override, audited free after 14 days:
  `confirmed` or `challenged` → task to the overriding admin + super-admin). `dueReason` pick order:
  override_review, manual, new, behaviour, renewal (badge every 90 days), watch_expiry, backfill —
  newest activity first, capped at `buyerCheck.maxPerBatch` (owner: **5 per batch**, two batches a day
  at **10:00 and 22:00 IST**, `runBuyerChecks`). The EFFECTIVE verdict (`effective`) is the staff call
  outcome or admin override if newer than the last check, else the model's.
- **Endpoint `buyerChecks`** (same HMAC as every customer call): enqueue / behaviour / override
  (reason required) / staffOutcome / history / status / list. Verdicts, evidence, events and tasks
  (`buyer_verify_call` for a possible agent, `override_challenge`) are POSTed to `buyerCheck.verdictUrl`
  (platform `/api/ingest/buyer-verdict`); a failed delivery retries next batch, never re-bills.
- **Telegram digest** `buyerCheckDailyReport` 22:30 IST — temporary (founder: "just for a few days"):
  `buyerCheck.telegram = { enabled, chatId }` on the org, bot token in the vault
  (`orgSecrets.buyerCheck.telegramBotToken`), both via `adminSetBuyerCheck`. Counts "converted" from
  the platform's `behaviour {event:{type:'converted'}}`.
- **Validate**: `node scripts/validate-buyer-check.mjs` (pure: fake Firestore, scripted model, pins
  every money rule above). Live loop: `ANTHROPIC_API_KEY=… node scripts/validate-buyer-check.mjs --live`
  (the stub assertions are name-keyed; read the printed verdicts).
- **Platform side** (maadiveedu-unified-platform, PR `feat/buyer-background-check`): client
  `lib/bosunBuyerCheck.ts`, routes `/api/ingest/buyer-verdict` + `/api/sourcing/buyer-snapshot`, verdict
  chip + Why + Override on the buyer card and bank, the two task types on Today's Tasks, super-admin
  `/admin/buyer-checks` (challenge queue, per-admin override scorecard, backfill button).

## Listing reels (a video lane inside the website assistant)

"Make a video of the Velachery flat" in Ask MaadiVeedu → Bosun renders a 9:16 reel for WhatsApp
status / Instagram: the listing's own photos with a slow Ken-Burns move, captions + price overlaid, a
voice-over in the visitor's language, and an **"Ask MaadiVeedu" end card with a QR to the listing** —
every shared reel advertises the assistant, which is the point. Two styles: `photo` (any visitor) and
`animated` (opens on a 6 s **Veo 3.1 Lite** image-to-video clip made FROM the cover photo; **signed-in
members only** — the sign-in is the hook). Generative video never imagines the property: the hero
clip is a camera move over the real cover photo, and text-to-video is not used.

- **Split.** `utils/reel.js` makes the file (flash-lite script with a deterministic fallback →
  Gemini TTS `gemini-2.5-flash-preview-tts` → optional Veo → canvas overlays → ffmpeg segments →
  stream-copy concat → Storage `reels/{orgId}/{jobId}/` via download-token URLs). It has no Firestore
  and no billing. `handlers/reelJobs.js` is the HMAC endpoint (`create` / `status`, same relay secret
  as every customer→Bosun call) plus `processReelJob`, a Firestore `onDocumentCreated` worker on
  `reelJobs/{id}` (2 vCPU, 540 s) — generation takes 1–3 minutes and a Cloud Run instance has no CPU
  after it answers, so the request only queues. The worker claims the job in a transaction (a
  redelivered event cannot render twice). `reelLatest/{org__listing__style}` points at the newest
  job so a second ask within 24 h gets the same video free (no composite index).
- **Assistant wiring.** `make_reel` is the tenth tool in `TOOL_DEFS`; the platform runs it (gathers
  photos, enforces "animated needs a member", POSTs `create`) and returns the job id; the model marks
  the reply `[[reel:JOBID]]` and Bosun attaches `reply.reel` from the CACHED tool result
  (`reelFromToolResult` / `reelFor` — if Flash forgets the marker the turn's reel is attached anyway).
  The widget polls the platform's `/api/assistant/reel`, which polls `status`.
- **Reel history.** `list_my_reels` (member-only) lets a seller get back a reel they made earlier.
  The platform calls `reelJobs` `action:'list'` with the signed-in user's id; Bosun queries
  `reelJobs` on `requestedBy.userId` newest-first (composite index `requestedBy.userId` ASC +
  `createdAt` DESC in `firestore.indexes.json` — deploy it with `firebase deploy --only
  firestore:indexes` before the platform ships its half), drops failed jobs and other orgs' jobs,
  and returns the same fields as `status` plus `createdAtMs`. Rows are remembered like `make_reel`
  results (`reelsFromListResult`) so `[[reel:JOBID]]` on a history answer plays that reel; they are
  never auto-attached. History is bounded by the 30-day job TTL.
- **Rendering rules learned the hard way.** ffmpeg-static (7.0) has NO drawtext (needs harfbuzz),
  and resvg drew Tamil vowel signs in the wrong place — so captions and the end card are drawn with
  `@napi-rs/canvas` (Skia shapes Tamil correctly) using the bundled Noto fonts in `functions/assets/fonts`.
  The final mux passes an explicit `-t` + `apad=whole_dur` — an open-ended `apad` with `-shortest`
  on a stream-copied video never ends. Every segment uses identical x264 settings so concat is a copy.
- **Metered** as `reel_photo` (₹55) / `reel_animated` (₹90, operator-set 2026-09-05; launched at ₹15 / ₹149) in `shared/billing.js`, settled by the
  worker through `settleMetered` on a DELIVERED video only, idempotent on the job id; a failed job
  bills nothing and an animated job that Veo refused **degrades to photo and bills reel_photo**
  (`styleDelivered`, `fallbackReason` on the job). Guards: `org.reel.enabled`, the negative-balance
  gate (waived by `reel_photo` / `agent_work` in `billingPaused`), `org.reel.dailyCap` (40),
  `animatedDailyCap` (10), `conversationDailyCap` (3). COGS: photo ≈ ₹1–2, animated ≈ ₹30–40.
- **Validate** with `node scripts/validate-reel.mjs` (pure: synthetic photos, no model, pins the
  ffmpeg/canvas path), `VERTEX_PROJECT=bosun-76bba node scripts/validate-reel.mjs --live [--animated]`,
  and `scripts/make-reel.mjs listing.json --out reel.mp4` to hand-make one for a demo. `reelJobs`
  TTL: `gcloud firestore fields ttls update expiresAt --collection-group=reelJobs --enable-ttl`.
- **Platform side**: `web/src/lib/assistantReel.ts` (client), `make_reel` in `assistantTools.ts`
  (`listingPhotos` in the mappers), `/api/assistant/reel/route.ts`, and the `ReelCard` in
  `AssistantWidget.tsx` (poll → play → Share on WhatsApp / Download, "Made with Ask MaadiVeedu").

## Social publishing service (org-scoped; first customer ETN)

A separate service line on top of the org model: an org's CMS (first customer: Erithazhal News,
integrated by OrcaTek) publishes a news item to the org's OWN X / Instagram / YouTube via
`POST /api/publish/v1/posts` (an org's API key in `X-API-Key`, sha256-hashed in `publishApiKeys`
→ `orgId`). Not billed, not wallet-gated, no Firebase Auth. Client-facing spec + operator
onboarding: `docs/ETN_PUBLISH_API.md`. No customer is named in code: ETN is onboarded as an ordinary
org (Admin panel), our TEST org via `functions/scripts/publish-onboard.mjs --create-test-org`.

- **Org state** (`utils/publish/orgs.js`): `organisations/{orgId}.publish` = `{ enabled` (per-org
  switch, default off; off → POST 403 and the runner holds the org's jobs), `rateLimitPerMinute`,
  non-secret `apps`/`accounts` mirrors `}`. Each org's own platform app credentials are set through
  `PUT /api/publish/v1/admin/orgs/{orgId}/apps/{platform}` and stored encrypted in
  `orgSecrets/{orgId}.publishApps` (merge writes; never env or defineSecret names).
- **Functions** (`handlers/publish.js`): `publishApi` (HTTP; Hosting rewrites `/api/publish/**`,
  `/oauth/**`, `/publish-admin` to it — keep those rewrites ABOVE the SPA `**`), `publishPostCreated`
  (runs a new post), `publishWorker` (every minute: `publish_at`, retries, Instagram processing),
  `publishMaintenance` (daily token refresh, media purge). Logic in `utils/publish/*`; `routes.js`
  and `runner.js` take injected db/fetch/clock so `functions/test/publish` runs with no network
  (`cd functions && npm test`, node:test). Secrets: only `PUBLISH_ADMIN_KEY`, `PUBLISH_TOKEN_KEY`.
- **Keys and limits**: operator API under `/api/publish/v1/admin/orgs/{orgId}` (X-Admin-Key) creates,
  lists (prefix only) and revokes keys; per-key fixed-window rate limit in `publishRateLimits/{keyId}`
  (key → org → env `PUBLISH_RATE_LIMIT_PER_MINUTE` → 60), 429 with `Retry-After`.
- **Tokens** are AES-256-GCM encrypted (`PUBLISH_TOKEN_KEY`, AAD `orgId/platform`) in
  `publishTokens/{orgId}__{platform}`; X rotates refresh tokens, so refresh is single-flight via a
  lock on that doc. `/oauth/{p}/start?org_id=` builds the authorize URL from that org's app.
- **Per-platform isolation**: each platform's job lives at `publishPosts/{id}.platforms.<p>`; progress
  ids (video id, IG container, post id) are saved as they happen so a retry never re-posts.
- Media is copied once to `publish-media/{orgId}/{postId}/` (download-token URL for Instagram,
  streamed bytes for X/YouTube); URLs are SSRF-checked (https, no private hosts, redirects re-checked).

## Customer Studio (org features, roles, numbered catalogue, news videos)

`/studio` is one org-scoped page for any customer org; design and operator notes in
`docs/CUSTOMER_STUDIO.md`, the customer API (news videos, catalogue) in `docs/CUSTOMER_API.md`. No
customer is named in code: per-org data lives in `organisations/{orgId}` (`features`, `studio`) and
`scripts/studio-seeds/*.json`.

- **Feature switches**: `functions/utils/features.js` is the ONLY registry (one row per feature, with
  its new-org default and its rule for orgs created before the switches). Enforce a new feature in the
  backend with `featureOn(org, key)` (403 `FEATURE_DISABLED` / callable `permission-denied`); the page
  only hides tabs. Operators switch live (`adminSetOrgFeature`, audited in `adminAudit`).
- **Roles**: `users/{uid}.orgRoles.{orgId}` owner/admin, else member; set only by operators
  (`adminSetUserOrgRole`). Anything that touches access, secrets, defaults, deletes or billing is
  `manage: true` in `utils/studio/actions.js`.
- **One callable** `studio` with an `action`; every check (membership, switches, role, billing
  visibility) is in `memberContext` + the `ACTIONS` table. Secrets are write-only; an access key or a
  rotated signing secret is returned once. Members READ `mediaItems`, `studioAssets`, `shotJobs`,
  `studioActivity` of their org in the rules; all writes are Admin SDK.
- **Numbers** for voices, music and backgrounds are stable and never reused (`catalogue.js`; per-org
  counters only grow). Voices 2, 3, 6, 7 are the premium ElevenLabs voices (`PREMIUM_VOICES`):
  offered only to an org with the `premiumVoices` switch (off by default; founder 19 Dec 2026), else
  the "no longer offered" field error as after their 16 Dec removal. Reels fall back to the built-in voice of the same gender (1 or 5). The
  Studio shows a "Premium" pill and never a voice price. `ELEVENLABS_API_KEY` is bound only to `processShotJob`.
- **Guest voice pick** (`/voices/<token>`, no login): an operator link (`adminVoicePickLink` or
  `scripts/voice-pick-link.mjs`; only a hash of the token is stored, expires in 14 days) where the
  client picks one voice for tutorial videos → `studio.tutorialVoice` (never `studio.voices`). Public
  function `voicePick` behind the Hosting rewrite `/api/voice-pick/**`. CUSTOMER_STUDIO.md §11.
  Per-org samples: `studio.voiceSampleSet` (set with `scripts/voice-sample-set.mjs`) makes the page and
  the Studio catalogue play `public/studio/voices/sets/<set>/v{n}.mp3` for the voices `VOICE_SAMPLE_SETS`
  lists (catalogue.js); the rest keep the generic sample. Clips: `scripts/studio-voice-sample-set.mjs`.
- **News videos** (`POST /api/v1/shots`, same `X-API-Key` as publishing; Hosting rewrite `/api/v1/**`
  → `publishApi`): `shotJobs/{id}` → `processShotJob` (Firestore trigger, 2 vCPU / 4 GiB) →
  `shotRender.js` (canvas frames + ffmpeg, a port of the ETN prototype) → Storage `shots/{orgId}/` →
  meter `news_shot` (cost-plus, `shotChargePaise` in `shared/billing.js`, unless the org has a fixed
  `pricing.news_shot` in paise, which wins) → media library → optional publishing post. A failed video bills nothing.
- **AI picture for a shot with none (founder 17 Dec 2026):** no `images`, or none fetched → the worker
  makes one with Nano Banana 3 (`utils/studio/shotImage.js`, model `geminiImageModel()`, env
  `GEMINI_IMAGE_MODEL`), shows it, bills it as the "generated images" term, and the API says
  `generated_image: true`. A failed picture never fails the shot: frame alone + a warning. `generate_image: false` turns it off.
- **Per-org money knobs (founder 16 Dec 2026, OrcaTek):** `pricing.news_shot` 3600 (₹36 ex-GST a video;
  the wallet is ex-GST, GST is on the top-up invoice), `walletStopBelowInr` 50 (`walletStopLineInr(org)`;
  only the shots API and Studio text read it so far; keep it above the org's biggest single charge), and
  `platformFeeRate` 0.05 (`platformFeeRateFor(org)`: a 5% fee line on its top-up invoices instead of
  10%; 0 drops the fee line). MaadiVeedu stays on the 10% default.
- **What customers never see (founder 16 Dec 2026):** the operator console (/admin sends non-operators
  home; callables enforce `requireAdmin`) and Bosun's internal cost. `shotJobs` (holds `cost.ttsUsd` /
  `renderUsd`) is backend-only in firestore.rules; customer views carry only `charged_*`. Videos made free
  as a trial carry `freeTrial: true` on the shot, its media item and its meter row: "Free trial" in the
  Media tab, `free_trial: true` in the API, a "Free trial videos" ₹0 row in Costs.
- **Media library** `mediaItems/{type_id}` is written by the reel and shot workers; older reels via
  `scripts/studio-backfill-media.mjs`.

## Frontend conventions

- Vite aliases: `@` → `src/`, `@shared` → `shared/`. Use them in imports.
- React Router v7, three top-level routes (`/`, `/auth`, `/dashboard`, `/admin`). Auth is
  guarded by `RequireAuth` in `App.jsx`.
- Tailwind v4 via `@tailwindcss/vite` — config lives inline in `index.css`, not a separate file.
- Customer-facing UI is read-only on Firestore via `onSnapshot` hooks (`useBalance`, `useTasks`,
  `useOrg`, `useSite`). All mutations go through callable functions in `src/firebase/functions.js`.
- The customer UI never reads `tasks/{id}` directly for the chat — it uses the `listMySessions`
  callable which strips operator-only fields (PR url, raw model, raw API cost).

## UI language rules (strict — repeated from README)

Never show technical words in customer-facing UI: prompt, token, agent, API, deploy, diff,
repository, CSS, etc. Use plain phrasing: "What's broken", "Fix is ready", "What we changed",
"Working on it". The operator-only Admin panel and adminGithub callables are exempt.

## Secrets & config

- Frontend env: `.env.local` with `VITE_*` keys (see `.env.example`).
- Functions env: `functions/.env` for local; production secrets are bound via `defineSecret`
  in `functions/utils/secrets.js` and listed in each callable's `secrets:` array.
- Operator-only callables (everything in `admin.js` / `adminGithub.js`) gate on
  `ADMIN_EMAILS` — do not assume Firebase Auth role claims.
- Firebase project id: `bosun-76bba` (`.firebaserc`).
- Default Functions region: `asia-south1`. Keep new callables on the same region.

## MCP servers & environment switching

The repo declares two MCP servers in `.mcp.json` (auto-enabled via `.claude/settings.json`):
**firebase** (official `firebase-tools experimental:mcp`) and **jam** (`https://mcp.jam.dev/mcp`,
per-user OAuth — call `mcp__jam__authenticate` once to sign in).

`.firebaserc` defines three project aliases: `default`/`testing`/`production`. The Firebase MCP has
no `--project` flag — switch the active project at runtime with the MCP tool
`firebase_update_environment(active_project: "testing" | "production")`. Rules:

- **Default to `testing` (`maadiveedu-6b8ce`).** Before any Firebase MCP read/write, check the
  active project with `firebase_get_environment`; if it isn't the intended env, switch it.
- **Use `production` (`maadiveeduvas`) only when a production URL/domain or the word "production" is
  explicitly given.** Otherwise stay on testing.
- **Switch back to `testing` after a production task** (active project is sticky per project dir),
  and **confirm before any production write** (data/auth/config changes).
- **Deploy guard:** these aliases are for MCP project *context* only. NEVER `firebase deploy`
  against `testing`/`production` from this repo — `firebase.json` here is Bosun's app, and those
  projects are deployed from the `maadiveedu-unified-platform` repo. Bosun deploys only ever target
  `default` (`bosun-76bba`).
- **Jam** has no environment dimension — use it to inspect a shared Jam recording (console/network/
  repro) whenever a jam.dev link is referenced.
