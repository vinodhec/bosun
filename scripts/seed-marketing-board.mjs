#!/usr/bin/env node
/**
 * Seed a customer's Work board with the marketing goals (G0 to G4) and the first person items from
 * the plan (section 0c), through the board's signed API (`POST /api/ingest/work-item`).
 *
 * Dry run by default: prints every op it would send and sends nothing. `--live` sends.
 *
 *   node scripts/seed-marketing-board.mjs --org <bosunOrgId>
 *   node scripts/seed-marketing-board.mjs --org <bosunOrgId> --start 2026-12-24 --assignee-uid <uid>
 *   BOARD_URL=https://... BOARD_SECRET=... node scripts/seed-marketing-board.mjs --org <id> --live
 *
 * Options:
 *   --org <id>            the Bosun organisation id the board expects (checked against its BOSUN_ORG_ID)
 *   --start YYYY-MM-DD    first working day for due dates (default: tomorrow, IST)
 *   --assignee-uid <uid>  Vignesh's user id on the customer platform (default: none, name only)
 *   --live                send; needs BOARD_URL (site origin) and BOARD_SECRET (the org's sourcing secret)
 *
 * Every op carries a stable key (goalId, or externalId `${org}:${goalId}:${slug}:seed-2026-12-22`), so a
 * repeat run changes nothing that people have already worked on (the board keeps ticks and status).
 * Setup items go to Vignesh (founder, 22 Dec 2026); where a step needs the owner it reads
 * "get X from Sagul sir". Developer items are linked only when they have an issue number, through
 * `link_dev`; a board without that op yet answers `unknown_op`, which is reported and skipped.
 * Items of kind "agent" in the plan are not board items and are listed as skipped.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createBoardClient } = await import(path.join(ROOT, 'functions/utils/marketingBoard.js'));
const { MAADIVEEDU_GOALS, toBoardGoal } = await import(path.join(ROOT, 'functions/utils/marketingGoals.js'));

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const live = args.includes('--live');
const orgId = opt('--org');
const assigneeUid = opt('--assignee-uid') || null;
const IST_MS = 5.5 * 3600 * 1000;
const tomorrow = new Date(Date.now() + IST_MS + 24 * 3600 * 1000).toISOString().slice(0, 10);
const start = opt('--start') || tomorrow;
if (!orgId || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
  console.error('Usage: seed-marketing-board.mjs --org <bosunOrgId> [--start YYYY-MM-DD] [--assignee-uid <uid>] [--live]');
  process.exit(2);
}

const SEED_TAG = 'seed-2026-12-22';
const VIGNESH = { name: 'Vignesh', uid: assigneeUid };

/** Working day `n` (0 = start, Sundays skipped) at HH:MM IST, as epoch ms. */
function dueAt(n, hhmm = '18:00') {
  let d = new Date(`${start}T00:00:00Z`);
  let left = n;
  while (d.getUTCDay() === 0) d = new Date(d.getTime() + 86400000);
  while (left > 0) {
    d = new Date(d.getTime() + 86400000);
    if (d.getUTCDay() !== 0) left -= 1;
  }
  const [h, m] = hhmm.split(':').map(Number);
  return d.getTime() + (h * 60 + m) * 60000 - IST_MS;
}

// Person items (plan 0c). `day` is the working day it is due on.
const PERSON_ITEMS = [
  {
    goalId: 'G0', slug: 'open-board-first-tick', day: 0, due: '12:00', proofRequired: false,
    title: 'Open the Work board on your phone and tick this item',
    why: 'Every marketing job reaches you on this board. This first tick shows it works where you look every day (C1).',
    unblocks: 'Every other item on the board',
    steps: ['Open the MaadiVeedu admin on your phone and go to the Work board', 'Open this item', 'Tick this step and the next one', 'Write in the updates which app you check most during the day'],
  },
  {
    goalId: 'G0', slug: 'meta-business-partner-pages', day: 1, proofRequired: true,
    title: 'Meta Business: add Bosun as a partner and connect the Instagram account and Facebook Page',
    why: 'Bosun needs partner access to post on Instagram and Facebook for MaadiVeedu without anyone sharing a password (C4).',
    unblocks: 'Automatic posting on Instagram and Facebook',
    steps: [
      'Get the Meta Business login (or admin access to it) from Sagul sir',
      'Open business.facebook.com, Settings, Partners, and add Bosun as a partner with the ID Bosun sends you',
      'Give the partner access to the MaadiVeedu Facebook Page and the Instagram account',
      'Check under Accounts that the Instagram account is connected to the Facebook Page',
      'Upload a screenshot of the partner screen as proof',
    ],
  },
  {
    goalId: 'G0', slug: 'meta-ad-account-limit', day: 2, proofRequired: true,
    title: 'Meta ad account: payment card and a Rs 60,000 account spending limit',
    why: 'Ads can only run from an ad account with a card, and the account spending limit is the hard stop on what Meta can ever charge (C5). The limit matches the agreed Rs 2,000 a day.',
    unblocks: 'Paid tests from 19 Jan',
    steps: [
      'In Meta Business, Accounts, Ad accounts: open the MaadiVeedu ad account, or create one if there is none',
      'Get the payment card details from Sagul sir and add the card under Billing',
      'Set the account spending limit to Rs 60,000',
      'Give the Bosun partner access to the ad account',
      'Upload a screenshot of the spending limit screen as proof',
    ],
  },
  {
    goalId: 'G0', slug: 'whatsapp-business-number', day: 2, proofRequired: true,
    title: 'WhatsApp Business: a new number and business verification',
    why: 'Owner messages and payment-drop recovery need the official WhatsApp Business account on its own number, not a personal one (C6).',
    unblocks: 'WhatsApp templates and owner messages',
    steps: [
      'Find out which number and account whatsapp-broadcasts already uses, and write it in the updates',
      'Get a new number for the business (a SIM not used on WhatsApp before)',
      'Get the business verification documents from Sagul sir (registration or GST certificate, address proof)',
      'In Meta Business, WhatsApp accounts: add the number, set the display name MaadiVeedu, and start business verification',
      'Upload a screenshot of the verification status as proof',
    ],
  },
  {
    goalId: 'G0', slug: 'whatsapp-templates', day: 4, proofRequired: true,
    title: 'WhatsApp templates: submit the first message templates for approval',
    why: 'WhatsApp only allows business-started messages from approved templates; without them no owner can be messaged (C6).',
    unblocks: 'Owner messages, renewal reminders, payment-drop recovery',
    steps: [
      'Open WhatsApp Manager, Message templates, once the number from the previous item is verified',
      'Create each template Bosun sends you, word for word (Tamil and English)',
      'Submit them for approval',
      'Write in the updates which were approved and which were rejected, with the reason Meta gives',
    ],
  },
  {
    goalId: 'G1', slug: 'expired-owner-calls', day: 4, proofRequired: true,
    title: 'Call the 100 expired plot owners, 20 a day',
    why: 'These owners already posted with us once. A call asking them to post again is the cheapest way to more owners posting themselves.',
    unblocks: 'G1 owners posting',
    steps: [
      'Take the list of 100 expired plot owners from the board attachment',
      'Call 20 a day with the script given; ask if the plot is still for sale and offer to help them post it again',
      'For each call note: reached or not, still selling or not, will post or not',
      'Upload the day\'s call log as proof each evening',
    ],
  },
  {
    goalId: 'G1', slug: 'rescue-calls-half-done', day: 1, proofRequired: true,
    title: 'Rescue calls: owners stuck at OTP or a half-done listing',
    why: 'These owners started posting and stopped. Helping them finish is the shortest path to a new owner listing.',
    unblocks: 'G1 owners posting',
    steps: ['Open the in-progress listings list', 'Call each owner who is stuck at OTP or has a half-done listing', 'Help them finish on the call, or note why they stopped', 'Upload the call log as proof'],
  },
  {
    goalId: 'G1', slug: 'thanjavur-owner-calls', day: 3, proofRequired: true,
    title: '10 calls to Thanjavur owners who posted themselves: how did you find us',
    why: 'Knowing how owners found us tells us which channel to spend on first.',
    unblocks: 'Channel choice for the first ads',
    steps: ['Take 10 Thanjavur owners who posted their own listing in the last 4 weeks', 'Call each and ask how they first heard of MaadiVeedu', 'Write each answer in the updates', 'Upload the call log as proof'],
  },
  {
    goalId: 'G1', slug: 'qr-standee', day: 6, proofRequired: true,
    title: 'Place one QR standee',
    why: 'A standee with its own QR code shows whether offline places bring owners, once tracking (C2) is live.',
    unblocks: 'Offline channel test',
    steps: ['Wait until the board shows the QR code for this standee (tracking C2)', 'Get the standee printed with that QR code', 'Place it at the agreed spot', 'Upload a photo of it in place as proof'],
  },
  {
    goalId: 'G4', slug: 'tried-to-pay-calls', day: 3, proofRequired: true,
    title: 'Call the 62 people who tried to pay and did not',
    why: 'They wanted to pay. Finding out what stopped them is the fastest way to more paid revenue.',
    unblocks: 'G4 revenue, the payment-drop fix',
    steps: ['Take the list of 62 from the board attachment', 'Call each and ask what stopped the payment', 'Help them finish if they still want to', 'Write the reasons in the updates and upload the call log as proof'],
  },
];

// Developer items (plan 0c). Only those with an issue number can be linked now.
const DEV_ITEMS = [
  { goalId: 'G0', slug: 'work-board', title: 'Work board (C0)', issueNumber: 2228 },
  { goalId: 'G0', slug: 'tracking-gaps', title: 'Tracking gaps (C2)', issueNumber: null },
  { goalId: 'G0', slug: 'marketing-data-c3', title: 'marketing-data: owner_posting, channel_results, spend (C3)', issueNumber: null },
  { goalId: 'G1', slug: 'owner-landing-page', title: 'Owner landing page for ads', issueNumber: null },
  { goalId: 'G3', slug: 'fresh-count', title: 'Fresh count and percent per focus city', issueNumber: null },
  { goalId: 'G4', slug: 'failed-payments-report', title: 'Report: failed and expired payments by reason', issueNumber: null },
  { goalId: 'G4', slug: 'payment-drop-recovery', title: 'Buyer Rs 149 payment-drop recovery', issueNumber: null },
];
const AGENT_ITEMS = ['G1 Tamil owner ad (waits on C5, C2)', 'G3 Renewal reminders (waits on C6)', 'G2 Buyer ads (waits on G3)'];

const externalId = (goalId, slug) => `${orgId}:${goalId}:${slug}:${SEED_TAG}`;
const goalOps = MAADIVEEDU_GOALS.map((g) => ({ op: 'upsert_goal', payload: toBoardGoal(g) }));
const itemOps = PERSON_ITEMS.map((it) => ({
  op: 'upsert_item',
  payload: {
    externalId: externalId(it.goalId, it.slug), goalId: it.goalId, title: it.title, why: it.why, unblocks: it.unblocks,
    steps: it.steps.map((s, i) => `${i + 1}. ${s}`), assigneeUid: VIGNESH.uid, assigneeName: VIGNESH.name,
    dueAt: dueAt(it.day, it.due), proofRequired: it.proofRequired,
  },
}));
const devOps = DEV_ITEMS.filter((d) => d.issueNumber).map((d) => ({
  op: 'link_dev', payload: { goalId: d.goalId, externalId: externalId(d.goalId, d.slug), issueNumber: d.issueNumber, title: d.title },
}));
const ops = [...goalOps, ...itemOps, ...devOps];

console.log(`${live ? 'LIVE' : 'DRY RUN'}: ${ops.length} ops for org ${orgId}, start ${start}, assignee Vignesh${assigneeUid ? ` (${assigneeUid})` : ' (no uid)'}`);
for (const d of DEV_ITEMS.filter((x) => !x.issueNumber)) console.log(`skip dev item (no issue yet): ${d.goalId} ${d.title}`);
for (const a of AGENT_ITEMS) console.log(`skip agent item (not a board item): ${a}`);

if (!live) {
  for (const o of ops) console.log(JSON.stringify({ op: o.op, ...o.payload }));
  console.log('Nothing sent. Add --live to send.');
  process.exit(0);
}

const baseUrl = process.env.BOARD_URL;
const secret = process.env.BOARD_SECRET;
if (!baseUrl || !secret) {
  console.error('--live needs BOARD_URL and BOARD_SECRET in the environment');
  process.exit(2);
}
const board = createBoardClient({ baseUrl, secret, orgId });
const call = { upsert_goal: (p) => board.upsertGoal(p), upsert_item: (p) => board.upsertItem(p), link_dev: (p) => board.linkDev(p) };
let failed = 0;
for (const o of ops) {
  const r = await call[o.op](o.payload);
  const key = o.payload.externalId || o.payload.goalId;
  if (r.ok) console.log(`ok   ${o.op} ${key}${r.created ? ' (created)' : ''}`);
  else if (r.unsupported) console.log(`skip ${o.op} ${key}: the board has no link_dev yet`);
  else {
    failed += 1;
    console.log(`FAIL ${o.op} ${key}: ${r.status} ${r.error}`);
  }
}
process.exit(failed ? 1 : 0);
