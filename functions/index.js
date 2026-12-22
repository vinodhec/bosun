import { initializeApp } from 'firebase-admin/app';

initializeApp();

// Called by the app right after sign-in to create the user record (gen2 callable).
export { ensureUser } from './handlers/ensureUser.js';

// Customer-facing callables.
export { classifyTask } from './handlers/classifyTask.js';   // step 1: estimate
export { createTask } from './handlers/createTask.js';        // step 2: run
export { listMySessions, reviseSession, approveFix, confirmQuote, declineQuote, setActiveOrg, shareSession, unshareSession, getSharedSession } from './handlers/customerTasks.js'; // view + revise + approve + big-job quotes + active-org switch + share
// Plan a feature → code-aware breakdown, owner reviews/approves/refines, then sequential fix steps.
export { planFeature, approveFeaturePlan, reviseFeaturePlan, editFeaturePlan, addFeatureChange, listMyFeatures, retryFeatureStep, shareFeature, unshareFeature, getSharedFeature, forkFeature } from './handlers/featureTasks.js';
// Design a screen → clarify chat + a live HTML mock the owner approves before a real build runs.
export { planDesign, replyToClarify, refineMockup, approveDesign, listMyDesigns, getDesignMockHtml, shareDesign, unshareDesign, getSharedDesign, forkDesign } from './handlers/designTasks.js';
// Size up the competition → code-aware comparison vs competitors, a two-sided scorecard + scoped
// actions that route into Fix / Design / Plan. Clarify-first; charged when the report is ready.
export { startComparison, replyToComparison, refineComparison, listMyComparisons } from './handlers/compareTasks.js';
export { startChat, replyToChat, approveChatBuild, getChatMockHtml, listMyChats } from './handlers/chatbotTasks.js';

// Operator-only admin callables — credits live at the organisation level.
export {
  adminCreateOrg,
  adminAddCredits,
  adminIssueServiceInvoice,
  adminDeductCredits,
  adminListTransactions,
  adminListOrgs,
  adminSetUserOrg,
  adminRemoveUserOrg,
  adminSetOrgApproval,
  adminSetOrgBilling,
  adminSetAutoTopUp,
  // Per-org feature switches and member roles (Studio; utils/features.js, utils/studio/adminOps.js).
  adminSetOrgFeature,
  adminSetUserOrgRole,
  adminListUsers,
  adminSetUserDeploy,
  adminQuoteTask,
  adminMetrics,
  adminBackfillGamification,
  adminListInvoices,
  adminInvoiceHtml,
  adminSetUserInvoices,
  adminGstReport,
  adminRecordPurchase,
  adminListPurchases,
  adminDeletePurchase,
  // Receivables: payments received against invoices (FIFO allocation), roll-up, share link.
  adminRecordPayment,
  adminDeletePayment,
  adminListPayments,
  adminReceivables,
  adminInvoiceShareLink,
  adminDuesShareLink,
  // Guest voice-pick link for an org's tutorial voice (utils/studio/voicePick.js).
  adminVoicePickLink,
  adminVoicePickLinkRevoke,
} from './handlers/admin.js';

// Auto top-up (credit line): an org's balance falling below its threshold credits the configured
// amount and issues an UNPAID invoice. Config via adminSetAutoTopUp; settled like any other invoice
// by recording the payment (adminRecordPayment).
export { autoTopUpOnBalance } from './handlers/autoTopUp.js';

// Customer-facing GST tax invoices (issued on wallet top-ups). List + printable HTML + share link,
// and the PUBLIC share-by-token page (Hosting rewrites /i/** to publicInvoice).
export { listMyInvoices, getMyInvoiceHtml, getMyInvoiceShareLink, publicInvoice, publicDues } from './handlers/invoices.js';

// Operator-only: connect an org's Figma account so a pasted design link enriches a fix with
// exact design context (the agent builds the UI pixel-perfect).
export { adminConnectFigma, adminDisconnectFigma } from './handlers/adminFigma.js';

// Operator-only: configure an org's sourced-listing relay (Apify query matrix + webhook + HMAC),
// plus an on-demand trigger to run one org's relay immediately for end-to-end testing.
// plus the read side: the per-run funnel audit trail (which targets, which queries, what was
// relayed vs dropped and at which gate) and the historical lead ledger.
export {
  adminConfigureSourcing,
  adminDisableSourcing,
  adminRunSourcingNow,
  adminSourceTopTarget,
  adminSourceBuyers,
  adminSetSourcingLanes,
  adminPlanNow,
  adminSourcingRuns,
  adminSourcingRunDetail,
  adminSourcingLeadLedger,
  adminSourcingRelayLead,
} from './handlers/adminSourcing.js';

// Customer-facing (HMAC-signed) read of the org's own sourcing run history — powers the platform
// admin console's "Bosun runs" popup ("did that serve really fetch/scrape/relay?").
export { sourcingRunsFeed } from './handlers/sourcingRunsFeed.js';

// Operator: connect an org's GitHub repo (+ token + MCP vault) so fixes can run,
// and run a fix against any org's repo for testing.
export {
  adminSetGithubRepo,
  adminRunFix,
  adminListTasks,
  adminListFeatures,
  adminListDesigns,
  adminListChats,
  adminStopTask,
  deployTesting,
  deployProd,
  customerDeployTesting,
  customerDeployProd,
  previewTesting,
  revertTesting,
  customerPreviewTesting,
  customerRevertTesting,
} from './handlers/adminGithub.js';

// Scheduled: finalize finished sessions → bill the org; terminate over-budget ones.
export { pollSessions, reconcileFailedCosts } from './handlers/pollSessions.js';

// Scheduled: relay fresh sourced property listings to each org's webhook → bill per listing.
export { runSourcingJobs, runBuyerSourcingJobs } from './handlers/runSourcingJobs.js';

// HTTP (customer→Bosun, HMAC-signed with the org's own relay secret): compose the WhatsApp message
// the customer sends a property owner, in the owner's language. Billed ₹0.25 per compose, settled
// in-request.
export { sourcingCompose } from './handlers/sourcingCompose.js';
export { waCompose } from './handlers/waCompose.js';
export { dmCompose } from './handlers/dmCompose.js';

// HTTP (customer→Bosun, same HMAC): usage-event meter. The customer's platform reports each
// listing its sweep auto-published off a Bosun-sourced lead; priced here (₹0.50/auto_post,
// shared/billing.js) — the event carries no price on the wire. Idempotent per lead, replay-safe.
// Also prices the WhatsApp outreach event (wa_message_delivered, flat per outbound message) and can
// replay daily_plan events — see SERVICE_DEFS in the handler.
export { usageMeter } from './handlers/usageMeter.js';

// HTTP (customer→Bosun, same HMAC): the WEBSITE ASSISTANT's turn endpoint. The customer's public
// site mounts a chat widget; Bosun runs the brain (Gemini Flash + tool loop, utils/assistant.js),
// hands tool calls back to the platform to execute as the real signed-in user, and meters ONE
// `assistant_message` (₹1.20, shared/billing.js) per delivered reply — tool hops are free, a
// degraded reply is free. Actions: message | tool_results | history.
export { assistantChat } from './handlers/assistantChat.js';
export { staffCoach } from './handlers/staffCoach.js';

// HTTP (customer→Bosun, same HMAC) + Firestore worker: listing REELS made from inside the website
// assistant (`make_reel`). `reelJobs` takes the listing and answers with a job id; `processReelJob`
// renders the 9:16 video (photos + voice-over, optionally a Veo hero shot), uploads it and meters
// ONE reel_photo / reel_animated on delivery. See utils/reel.js and shared/billing.js.
export { reelJobs, processReelJob } from './handlers/reelJobs.js';

// Buyer background checks (shared/billing.js "Buyer background check"): every buyer in the
// customer's buyer bank is checked for agent activity — our own history, portal behaviour, Google,
// the Facebook profile — and a verdict with evidence goes back to the bank's timeline. `buyerChecks`
// is the HMAC endpoint (enqueue / behaviour / override / staffOutcome / history / status / list);
// `runBuyerChecks` runs the 10:00 + 22:00 IST batches; `buyerCheckDailyReport` is the 22:30 Telegram
// digest (temporary); the admin* callables configure, run now, report now and inspect.
export { buyerChecks, runBuyerChecks, buyerCheckDailyReport, adminSetBuyerCheck, adminRunBuyerChecksNow, adminBuyerCheckReportNow, adminBuyerChecks } from './handlers/buyerChecks.js';

// HTTP (customer→Bosun, same HMAC): "source THIS place now". The platform's buyer queue names a
// locality + intent and one targeted supply leg runs immediately — same pipeline, audit trail and
// charge-on-delivery as a cron leg; leads reach the org through the ordinary webhook while the
// platform polls its own queue. 90s per-org cooldown; deliberately not gated on sourcing.enabled.
export { sourceOnDemand } from './handlers/sourceOnDemand.js';
export { sourcingBlocklist } from './handlers/sourcingBlocklist.js';
export { walletStatus } from './handlers/walletStatus.js';   // platform asks before billed work (wallet gate)

// Builder projects from the TN RERA register → the platform's sourced-project ingest (field-visit
// lane), weekly cron + operator run-now. Direct fetch, no Apify; billed flat per relayed project.
export { runProjectSourcingJobs, adminSourceProjectsNow } from './handlers/projectSourcing.js';

// Admin work-queue planner (daily_plan service line): 08:30 IST cron pulls the platform's
// work-state, allocates per-admin task plans (utils/planTasks.js — the ONLY copy of the rules),
// composes Flash briefings, POSTs the plan back, settles ₹/plan-day. sourcingPlanNow is the
// platform's 09:15 IST on-demand safety trigger (same HMAC as usageMeter). Both hours moved from
// 01:30/07:00 on 2026-09-03 — see the schedule comment in handlers/planDailyTasks.js.
export { planDailyTasks, sourcingPlanNow } from './handlers/planDailyTasks.js';

// EOD WhatsApp team summary — 18:30 IST, asks the platform to aggregate + send the day's
// scoreboard to the org's staff numbers. Flat ₹10/summary-day, charged only on sent > 0.
export { eodSummary } from './handlers/eodSummary.js';

// Nightly Session Intelligence (02:30 IST): classify yesterday's sessions into intent segments,
// build the daily demand map, refresh the engagement message library (EN+TA, {count}-grounded),
// flag anomalies, deliver the engagement-pack to the platform. Covered by the base fee up to the
// monthly session pool (org.sessionMeter.<yyyymm> counts toward it).
export { sessionIntelligence, settleConversionPopups } from './handlers/sessionIntelligence.js';

// Blog Intelligence (03:00 IST nightly): read each newly-published post, classify its audience
// (buyer/seller/investor/neutral) with Gemini Flash, deliver the verdicts to the platform so the
// blog conversion cards target the right reader. blogClassifyNow is the on-demand test/backfill.
export { blogIntelligence, blogClassifyNow } from './handlers/blogIntelligence.js';

// Lead call-brief: given a website-captured lead's full session context, Gemini writes the call
// brief (summary, action items, how to capture). HMAC-authed, billed 3× cost per generation,
// idempotent per lead — the platform calls it ONCE when the lead is created.
export { leadBriefNow } from './handlers/leadBrief.js';
export { marketingAgent } from './handlers/marketingAgent.js';
export { marketingAdsWatch } from './handlers/marketingAds.js';

// Marketing autopilot (phase 1): IST 08:30 / 13:00 / 18:00 — reads the customer's Work board, plans
// person tasks with one model call, chases late items in code, logs a run record. Per org
// `marketing.autopilot.mode` 'off' (default) | 'dry' | 'live'. Model cost recorded, never debited.
export { marketingAutopilotMorning, marketingAutopilotMidday, marketingAutopilotEvening } from './handlers/marketingAutopilot.js';

// Composed reports: weekly intelligence (Mon 03:30 IST) + monthly proof-of-value (1st 04:00 IST) —
// deterministic aggregates from our ledgers, Flash prose, delivered to the platform's report ingest.
export { weeklyIntelligence, monthlyProofOfValue } from './handlers/intelligenceReports.js';

// Weekly SEO report (seo_weekly_report service line): Mon 05:00 IST cron pulls Search Console for
// the last complete week, computes WoW tables deterministically, re-scores last week's action items
// (the accountability loop), Flash narrates, delivers to the platform's /api/ingest/seo-report,
// settles a banded flat fee on the ack. seoReportNow is the on-demand/test trigger (same HMAC).
export { weeklySeoReport, seoReportNow } from './handlers/seoWeeklyReport.js';

// Scheduled: refresh the cached live USD->INR rate the billing path converts COGS at.
export { refreshExchangeRate } from './handlers/fxRate.js';

// Chat & code — the live-preview lane. openConsoleSession signs a session request to Bosun's
// console box (console/server.mjs); consoleHook is where that box reports its URL, each live
// minute (metered: console_minute), each turn and each shipped PR.
export { openConsoleSession, consoleHook, listMyConsoleSessions } from './handlers/consoleTasks.js';

// HTTP (provider→Bosun, per-org bearer token in the URL): inbound PROVIDER alerts for the ops-watch
// service — Vercel spend management, GCP budgets (Pub/Sub push), GCP alert policies. Records one
// opsAlerts row + a Telegram line; the customer's ops-host runner (mv-guard) picks the row up on its
// next pass. Not billed. Billing for the service is the ops_watch_day line through usageMeter.
export { opsAlertHook } from './handlers/opsAlertHook.js';

// Social publishing service, scoped to organisations. An org's CMS publishes a news item to the
// org's own X / Instagram / YouTube through /api/publish/v1 (the org's API key, rate-limited, per-org
// on/off switch); the operator sets the org's apps, connects its accounts via
// /oauth/{x,youtube,instagram}/start?org_id= and uses /publish-admin. Tokens and app secrets are
// encrypted at rest; posts run on create, the worker handles publish_at + retries. docs/ETN_PUBLISH_API.md.
export { publishApi, publishPostCreated, publishWorker, publishMaintenance } from './handlers/publish.js';

// Customer Studio (org dashboard): media library, voices, music and backgrounds, access keys,
// connected accounts, billing, team. One callable with an action; see docs/CUSTOMER_STUDIO.md.
export { studio } from './handlers/studio.js';
// News shots (POST /api/v1/shots → shotJobs/{id}); utils/studio/shots.js, docs/CUSTOMER_API.md.
export { processShotJob } from './handlers/shots.js';
// Guest page /voices/<token>: an org's client plays the voices and picks one for tutorial videos.
export { voicePick } from './handlers/voicePick.js';
