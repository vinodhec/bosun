/**
 * Marketing autopilot — one wake of the marketing lead (plan sections 0a to 0e, phase 1).
 *
 * Three wakes a day (IST 08:30, 13:00, 18:00). Each does: look, think, act, write it down.
 *   Claim   a transactional doc keyed `${orgId}:${slot}:${yyyy-mm-dd}`; a repeated trigger does nothing.
 *   Look    board items changed since the stored cursor (mirrored locally so chasing can see items
 *           that did not change), today's numbers through the same signed `get_numbers` call the
 *           chat uses, open goals, the ledger position, and owners and buyers this week against the
 *           frozen baseline (marketingGoalReport.js), which goes on every run report.
 *   Think   ONE model call through the existing lanes in marketingAgent.js (the customer's ChatGPT
 *           key when set, Fable otherwise), returning JSON person tasks. The JSON is validated
 *           strictly here; anything that fails is dropped and logged.
 *           Links are never the model's: it names channel, page and piece, and marketingLinks.js
 *           makes the tagged link, which becomes the first step(s) of the task.
 *   Act     upsert_item per valid task (externalId `${orgId}:${goalId}:${slug}:${date}`), unless the
 *           work already has an open item on the board (duplicateOf below: dropped, never sent); a
 *           short note (add_update) on an existing item when the plan has something new to say. Chasing is
 *           plain code: a past-due item that is not done gets one reminder a day; an item blocked
 *           for over 24 h is listed in the run record.
 *   Escalate also plain code, so it works when planning fails: each block of over 24 h becomes ONE task
 *           for the person in `marketing.autopilot.escalateTo` = { key, name, uid } (the business
 *           owner), plus one note on the blocked item. Outside the day limits and duplicateOf. What
 *           was sent is kept in the state doc (`escalations`), so a task the owner has done or
 *           dropped is never sent again; a later block of the same item is a new one. Optional:
 *           without a uid nothing is sent and the run record carries a warning.
 *   Write   a run record (ops sent, refused and why, cursor, cost) and a `record` entry in the
 *           decision log (listed, never injected into chat prompts).
 *
 * A run always ends with a finished record. Every live item is reserved in the day's plan before it
 * is sent, and each op is put on the run record as it happens, so a crash (or a killed function)
 * leaves the next wake knowing what may be on the board. A wake that finds an older record still at
 * `running` closes it as `failed`.
 *
 * Due times are settled in code too (meetableDue): work planned at 18:00, on a Sunday, or too late to
 * finish today is due on the next working day at 18:00, and counts toward that day's limits as well.
 *
 * Hard limits in code, never left to the model: at most 8 new person items a day per assignee,
 * at most 240 planned minutes a day per assignee, and no item may carry a new claim, price or offer
 * (checkClaims below; an allow-list per org for the few phrases that are already true).
 *
 * Mode per org (`organisations/{id}.marketing.autopilot.mode`): 'off' (default) does nothing,
 * 'dry' does everything except board writes and stores the would-be ops on the run record, 'live'
 * sends them. A live run that cannot deliver (no board URL, no secret, an assignee without a uid)
 * stops with status 'not-configured'; a dry run lists the same problems as `warnings`. Model cost is recorded in the usage collections but never debited from the wallet:
 * the marketing fee is flat with AI usage included.
 */
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { marketingChargePaise, marketingCapState, MARKETING_MONTHLY_CAP_PAISE } from '../shared/billing.js';
import { walletHalts } from './walletGate.js';
import * as M from './marketingAgent.js';
import { createBoardClient } from './marketingBoard.js';
import { GOAL_SEEDS, listGoals, seedGoals, goalsNeedingSync, toBoardGoal, markGoalSynced, nextTarget } from './marketingGoals.js';
import { ledgerPosition, istParts } from './marketingLedger.js';
import { readAdsPauseStatus } from './marketingAds.js';
import { LinkError, LINK_CHANNELS, MAX_TASK_LINKS, linksForTask, linkStep, orgSiteUrl, tagLinksInText } from './marketingLinks.js';
import { WEEKLY_REQUEST, buildGoalReport } from './marketingGoalReport.js';

export const SERVICE = 'marketing_autopilot';
export const RUNS_COL = 'marketing_runs';
export const STATE_COL = 'marketing_autopilot_state';
export const MIRROR_COL = 'marketing_board_items';
const METER_LOG = 'usage_meter_log';
const USAGE = 'marketing_usage';

export const SLOTS = { '0830': '08:30', 1300: '13:00', 1800: '18:00' };
export const MODES = ['off', 'dry', 'live'];
export const MAX_NEW_ITEMS_PER_DAY = 8;
export const MAX_MINUTES_PER_DAY = 240;
export const DEFAULT_ASSIGNEES = [{ key: 'vignesh', name: 'Vignesh', uid: null }];
export const WORK_DAY_END = '18:00'; // IST; same hour the board seed uses
export const DUE_MARGIN_MINUTES = 60;
const ESCALATION_MINUTES = 30; // only used to pick a due time the owner can meet
const EVENING_SLOT = '1800';
const STALE_RUN_MS = 15 * 60 * 1000; // the function itself is stopped after 9 minutes
const BLOCKED_LIST_AFTER_MS = 24 * 3600 * 1000;
const IST_MS = 5.5 * 3600 * 1000;

// ── Safe writes ───────────────────────────────────────────────────────────────────────────────

/**
 * A copy Firestore will always accept: undefined, functions and symbols are left out (null inside a
 * list), a list directly inside a list and any non-plain object become text. Not for FieldValue.
 */
export function plain(v, inList = false) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') return v;
  if (typeof v === 'bigint') return String(v);
  if (typeof v !== 'object') return inList ? null : undefined;
  if (Array.isArray(v)) return inList ? JSON.stringify(plain(v)) : v.map((x) => plain(x, true));
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) return String(v);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]).filter(([, x]) => x !== undefined));
}

/** The small part of a board response worth keeping. upsert_* answer created/changed, add_update answers added. */
const opResult = (r) => plain({ ok: r.ok === true, status: r.status, error: r.error, itemId: r.itemId, goalId: r.goalId, created: r.created, changed: r.changed, added: r.added });

// ── Config ────────────────────────────────────────────────────────────────────────────────────

const validPerson = (a) => Boolean(a) && /^[a-z0-9_-]{1,40}$/.test(String(a.key || ''));
const toPerson = (a) => ({ key: a.key, name: String(a.name || a.key).slice(0, 120), uid: a.uid ? String(a.uid).slice(0, 128) : null });

export function autopilotConfig(org) {
  const cfg = org?.marketing || {};
  const ap = cfg.autopilot || {};
  const assignees = (Array.isArray(ap.assignees) && ap.assignees.length ? ap.assignees : DEFAULT_ASSIGNEES)
    .filter(validPerson).map(toPerson);
  let boardBaseUrl = String(ap.boardBaseUrl || '');
  if (!boardBaseUrl && cfg.dataUrl) {
    try { boardBaseUrl = new URL(cfg.dataUrl).origin; } catch { boardBaseUrl = ''; }
  }
  return {
    mode: MODES.includes(ap.mode) ? ap.mode : 'off',
    boardBaseUrl,
    assignees: assignees.length ? assignees : DEFAULT_ASSIGNEES,
    // Who gets a task when someone's item stays blocked (the business owner). Never planned for by the model.
    escalateTo: validPerson(ap.escalateTo) ? toPerson(ap.escalateTo) : null,
    allowedClaims: Array.isArray(ap.allowedClaims) ? ap.allowedClaims.map(String).filter(Boolean) : [],
    lane: ap.lane === 'deep' ? 'deep' : 'quick',
    goalSeed: GOAL_SEEDS[ap.goalSeed] ? ap.goalSeed : null,
    // Not a money cap. The one money cap is the ledger's (marketingLedger.js, Rs 2,000 a day all-in).
    // This is the monthly ceiling on Bosun's own AI cost for the org (`marketing.capPaise`, shared
    // with the marketing chat in handlers/marketingAgent.js). Under the flat plan that cost is
    // recorded but never charged, so it only decides whether the autopilot may make a model call.
    aiCeilingPaise: Number(cfg.capPaise) > 0 ? Number(cfg.capPaise) : MARKETING_MONTHLY_CAP_PAISE,
  };
}

/** What stops this org's runs from reaching the board and the right person. Empty = deliverable. */
export function configProblems(cfg) {
  const out = [];
  if (!cfg.boardBaseUrl) out.push('config: boardBaseUrl missing (and no dataUrl to take it from)');
  for (const a of cfg.assignees) if (!a.uid) out.push(`config: assignee ${a.key} (${a.name}) has no uid`);
  return out;
}

// ── Claims checker ────────────────────────────────────────────────────────────────────────────

/** Phrases that are already true for every customer of this kind and may always appear. */
export const BASE_ALLOWED_CLAIMS = ['zero brokerage', 'no brokerage'];

/** Each pattern is a kind of new claim, price or offer the autopilot may never write on its own. */
export const CLAIM_PATTERNS = [
  ['price', /(₹|\brs\.?\s*\d|\binr\b|\brupees?\b|\d\s*\/-|\b\d+(\.\d+)?\s*(lakhs?|lacs?|crores?|k)\b)/i],
  ['discount', /\d+\s*%\s*(off|discount|cashback)|\b(discount|cashback|coupon|promo\s*code|voucher|refund)s?\b/i],
  ['offer', /\b(free|offer|offers|deal of|limited[- ]time|special price|best price|lowest price|cheapest)\b/i],
  ['promise', /\b(guarantee[ds]?|guaranteed|assured|promise[ds]?|100\s*%|no\.?\s*1|number one|#1)\b/i],
  ['status-claim', /\b(verified|certified|trusted by|rated|govt[- ]approved|rera[- ]approved|legal(ly)? clear)\b/i],
];

/**
 * Check text for a new claim, price or offer. Allowed phrases (base + the org's own list, matched
 * case-insensitively as whole phrases) are blanked out first. Returns { ok, hits: [{ kind, text }] }.
 */
export function checkClaims(text, allowed = []) {
  let t = ` ${String(text || '')} `;
  for (const phrase of [...BASE_ALLOWED_CLAIMS, ...allowed]) {
    const esc = String(phrase).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    if (esc) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'giu'), ' ');
  }
  const hits = [];
  for (const [kind, re] of CLAIM_PATTERNS) {
    const m = t.match(re);
    if (m) hits.push({ kind, text: m[0].trim() });
  }
  return { ok: hits.length === 0, hits };
}

// ── Task validation and limits ────────────────────────────────────────────────────────────────

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** IST date + "HH:MM" → epoch ms. */
export function istDueMs(date, hhmm) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) - IST_MS;
}

/** The working day after an IST date (Sundays skipped, as in scripts/seed-marketing-board.mjs). */
export function nextWorkingDay(date) {
  let ms = Date.parse(`${date}T00:00:00Z`);
  do ms += 86400000; while (new Date(ms).getUTCDay() === 0);
  return new Date(ms).toISOString().slice(0, 10);
}

/** New work is never due today at the evening check-in or on a Sunday. */
const plansForToday = (date, slot) => slot !== EVENING_SLOT && new Date(`${date}T00:00:00Z`).getUTCDay() !== 0;

/**
 * A due time the person can meet. Today only when it is a working day, this is not the evening
 * check-in, and the task's minutes plus a margin fit before the working day ends; then it is the
 * planner's time, moved later if that leaves too little time and never past the end of the day.
 * Otherwise the next working day at 18:00 IST. Returns { dueAt, today }.
 */
export function meetableDue({ date, slot, nowMs, minutes, dueTime }) {
  const end = istDueMs(date, WORK_DAY_END);
  const step = 5 * 60000;
  const earliest = Math.ceil((nowMs + (minutes + DUE_MARGIN_MINUTES) * 60000) / step) * step;
  if (!plansForToday(date, slot) || earliest > end) return { dueAt: istDueMs(nextWorkingDay(date), WORK_DAY_END), today: false };
  return { dueAt: Math.min(end, Math.max(earliest, istDueMs(date, dueTime))), today: true };
}

export const externalIdFor = (orgId, goalId, slug, date) => `${orgId}:${goalId}:${slug}:${date}`;

/**
 * Strict check of one model task. Returns { ok: true, task } (normalised) or { ok: false, reason }.
 * ctx: { goalIds:Set, assignees:[{key}], date, nowMs, slot, allowedClaims, planned, siteUrl }
 * `planned` is the day's plan so far; a task already in it is an update, and keeps the due time it
 * has when the new one could not be met today.
 */
export function validateTask(raw, ctx) {
  const bad = (reason) => ({ ok: false, reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('not-an-object');
  const allowedKeys = new Set(['goalId', 'slug', 'title', 'why', 'steps', 'dueTime', 'minutes', 'proofRequired', 'assignee', 'links']);
  const extra = Object.keys(raw).filter((k) => !allowedKeys.has(k));
  if (extra.length) return bad(`unknown-fields:${extra.join(',')}`);
  if (typeof raw.goalId !== 'string' || !ctx.goalIds.has(raw.goalId)) return bad('goalId-not-open');
  if (typeof raw.slug !== 'string' || raw.slug.length < 3 || raw.slug.length > 60 || !SLUG_RE.test(raw.slug)) return bad('slug');
  if (typeof raw.title !== 'string' || raw.title.trim().length < 5 || raw.title.length > 200) return bad('title');
  if (typeof raw.why !== 'string' || raw.why.trim().length < 10 || raw.why.length > 1000) return bad('why');
  if (!Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 12) return bad('steps-count');
  if (raw.steps.some((s) => typeof s !== 'string' || s.trim().length < 3 || s.length > 500)) return bad('steps-text');
  if (typeof raw.dueTime !== 'string' || !TIME_RE.test(raw.dueTime)) return bad('dueTime');
  if (!Number.isInteger(raw.minutes) || raw.minutes < 5 || raw.minutes > MAX_MINUTES_PER_DAY) return bad('minutes');
  if (typeof raw.proofRequired !== 'boolean') return bad('proofRequired');
  const assigneeKey = raw.assignee === undefined ? ctx.assignees[0].key : raw.assignee;
  const assignee = ctx.assignees.find((a) => a.key === assigneeKey);
  if (!assignee) return bad('assignee');
  const externalId = externalIdFor(ctx.orgId, raw.goalId, raw.slug, ctx.date);
  const prior = ctx.planned?.[externalId];
  const due = meetableDue({ date: ctx.date, slot: ctx.slot, nowMs: ctx.nowMs, minutes: raw.minutes, dueTime: raw.dueTime });
  if (due.today && !prior && istDueMs(ctx.date, raw.dueTime) <= ctx.nowMs) return bad('due-in-past');
  const dueAt = !due.today && prior?.dueAt ? prior.dueAt : due.dueAt;
  let links;
  try {
    links = linksForTask({ siteUrl: ctx.siteUrl, goalId: raw.goalId, slug: raw.slug, date: ctx.date, text: [raw.title, ...raw.steps].join('\n'), wanted: raw.links ?? [] });
  } catch (e) {
    if (e instanceof LinkError) return bad(`links:${e.message}`);
    throw e;
  }
  // The names in a link are public too.
  const names = links.length ? [raw.slug, ...links.map((l) => l.content)].map((s) => s.replace(/-/g, ' ')) : [];
  const claims = checkClaims([raw.title, raw.why, ...raw.steps, ...names].join('\n'), ctx.allowedClaims);
  if (!claims.ok) return bad(`claim:${claims.hits.map((h) => `${h.kind}(${h.text})`).join(',')}`);
  const tags = { siteUrl: ctx.siteUrl, channel: links[0]?.channel || 'other', goalId: raw.goalId, campaign: raw.slug, content: links[0]?.content || 'step', retag: true };
  const steps = [...links.map(linkStep), ...raw.steps.map((s) => tagLinksInText(s.trim().replace(/^\d+[.)]\s*/, ''), tags))];
  return {
    ok: true,
    task: {
      externalId, goalId: raw.goalId, slug: raw.slug, title: raw.title.trim(), why: raw.why.trim(),
      steps: steps.map((s, i) => `${i + 1}. ${s}`), links,
      dueTime: raw.dueTime, dueAt, minutes: raw.minutes, proofRequired: raw.proofRequired, assignee,
    },
  };
}

/**
 * Apply the per-assignee day limits. `planned` is what earlier wakes today already planned:
 * { [externalId]: { assignee, minutes } }, plus work planned on an earlier day that is due today or
 * later (carriedPlan). A task whose externalId is already planned is an update:
 * it does not count as new, and its minutes replace the old figure. Returns { accepted, refused }.
 */
export function applyDayLimits(tasks, planned = {}, { maxNew = MAX_NEW_ITEMS_PER_DAY, maxMinutes = MAX_MINUTES_PER_DAY } = {}) {
  const book = structuredClone(planned);
  const accepted = [];
  const refused = [];
  for (const t of tasks) {
    const key = t.assignee.key;
    const mine = Object.entries(book).filter(([, v]) => v.assignee === key);
    const isUpdate = Boolean(book[t.externalId]);
    const newCount = mine.length;
    const minutes = mine.reduce((s, [id, v]) => s + (id === t.externalId ? 0 : Number(v.minutes) || 0), 0);
    if (!isUpdate && newCount >= maxNew) {
      refused.push({ externalId: t.externalId, reason: `limit:${maxNew}-new-items-a-day` });
      continue;
    }
    if (minutes + t.minutes > maxMinutes) {
      refused.push({ externalId: t.externalId, reason: `limit:${maxMinutes}-minutes-a-day` });
      continue;
    }
    book[t.externalId] = { assignee: key, minutes: t.minutes };
    accepted.push(t);
  }
  return { accepted, refused, planned: book };
}

/** From an earlier day's plan, the entries whose work falls on `date` or later: they use up this day too. */
export function carriedPlan(planned, date) {
  return Object.fromEntries(Object.entries(planned || {}).filter(([, v]) => Number(v?.dueAt) > 0 && istDay(v.dueAt) >= date));
}

// ── Work already on the board ─────────────────────────────────────────────────────────────────

const isPerson = (it) => (it.kind || 'person') === 'person';
/** How an open item is named to the model and in a note: its externalId, or the board id for one typed in by hand. */
const itemRef = (it) => it.externalId || it.itemId;
const slugOf = (externalId) => String(externalId || '').split(':')[2] || '';
const normTitle = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const FILLER = new Set(('the and for with who did not how you your our their them they this that from into while could can its '
  + 'are was has have had one per day daily today tomorrow batch item new').split(' '));

/** The telling words of a slug and title, with common endings cut so "payment" meets "pay" and "calls" meets "call". */
function workWords(slug, title) {
  const words = normTitle(`${String(slug || '').replace(/-/g, ' ')} ${title || ''}`).split(' ')
    .filter((w) => w.length > 2 && !/^\d+$/.test(w) && !FILLER.has(w))
    .map((w) => { const cut = w.replace(/(ments?|ings?|ed|s)$/, ''); return cut.length > 2 ? cut : w; });
  return new Set(words);
}

/**
 * The open board item (todo, doing or blocked) this task would repeat, or null. Same goal, and: the
 * same slug under any date or seed tag, the same title, or at least 3 telling words in common that
 * make up 60% of the shorter one (the model rewords both slug and title from day to day). The very
 * item an earlier wake today created is an update, not a repeat, unless it is blocked.
 */
export function duplicateOf(task, openItems) {
  const same = openItems.filter((it) => isPerson(it) && it.goalId === task.goalId);
  const own = same.find((it) => it.externalId === task.externalId);
  if (own) return own.status === 'blocked' ? own : null;
  const mine = workWords(task.slug, task.title);
  return same.find((it) => {
    const slug = slugOf(it.externalId);
    if (slug === task.slug || normTitle(it.title) === normTitle(task.title)) return true;
    const theirs = workWords(slug, it.title);
    const shared = [...mine].filter((w) => theirs.has(w)).length;
    return shared >= 3 && shared / Math.min(mine.size, theirs.size) >= 0.6;
  }) || null;
}

/** Strict check of one note on an existing item. Returns { ok: true, note } or { ok: false, reason }. */
export function validateNote(raw, { openItems, allowedClaims }) {
  const bad = (reason) => ({ ok: false, reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('update-not-an-object');
  const item = typeof raw.item === 'string' && raw.item ? openItems.find((it) => isPerson(it) && itemRef(it) === raw.item) : null;
  if (!item) return bad('update-item-not-open');
  if (typeof raw.text !== 'string' || raw.text.trim().length < 5 || raw.text.length > 500) return bad('update-text');
  const claims = checkClaims(raw.text, allowedClaims);
  if (!claims.ok) return bad(`claim:${claims.hits.map((h) => `${h.kind}(${h.text})`).join(',')}`);
  return { ok: true, note: { itemId: item.itemId, externalId: item.externalId || null, text: raw.text.trim() } };
}

/** Pull the JSON object out of a model reply (tolerates a ```json fence or a line before it). */
export function parsePlanJson(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const v = JSON.parse(s.slice(a, b + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// ── Chasing (code only) ───────────────────────────────────────────────────────────────────────

const OPEN_ITEM = new Set(['todo', 'doing']);

/** Items that are past due and not done, not already chased today. */
export function itemsToChase(items, { nowMs, date, chasedOn = {} }) {
  return items.filter((it) => isPerson(it)
    && OPEN_ITEM.has(it.status)
    && Number(it.dueAt) > 0 && Number(it.dueAt) < nowMs
    && chasedOn[it.itemId] !== date);
}

/** Items blocked for over 24 hours, for a person to see. */
export function blockedTooLong(items, nowMs) {
  return items
    .filter((it) => it.status === 'blocked' && Number(it.blockedSinceMs) > 0 && nowMs - Number(it.blockedSinceMs) > BLOCKED_LIST_AFTER_MS)
    .map((it) => ({
      itemId: it.itemId, title: it.title, assigneeName: it.assigneeName || null, blockedReason: it.blockedReason || null,
      blockedForHours: Math.floor((nowMs - Number(it.blockedSinceMs)) / 3600000),
    }));
}

// ── Escalating a block to the owner (code only) ───────────────────────────────────────────────

const BLOCK_LOG = /^(Blocked: |Restored to Blocked$|Edited: .*\bset to Blocked\b)/s;
const UNBLOCK_LOG = /^(Started$|Marked done|Restored to |Edited: .*\b(set to (To do|Doing|Done)|dropped)\b)/s;

/**
 * When the block an item is in now began, from the board's own update log, or null when the log does
 * not say. It catches an item that was unblocked and blocked again between two wakes, and gives the
 * same answer if our mirror is lost. Writing a new reason while already blocked is the same block.
 */
export function blockStartFromLog(item) {
  if (item.status !== 'blocked') return null;
  let start = null;
  for (const u of Array.isArray(item.updates) ? item.updates : []) {
    if (!u || u.by?.uid === 'agent') continue;
    const text = String(u.text || '');
    if (BLOCK_LOG.test(text)) start ??= Number(u.at) || null;
    else if (UNBLOCK_LOG.test(text)) start = null;
  }
  return start;
}

/** Person items blocked for over 24 hours that are not already with the owner. */
export function itemsToEscalate(items, { nowMs, ownerUid = null }) {
  const stuck = new Set(blockedTooLong(items, nowMs).map((b) => b.itemId));
  return items.filter((it) => isPerson(it) && stuck.has(it.itemId) && !(ownerUid && it.assigneeUid === ownerUid));
}

/**
 * What is already sent for the block this item is in, or null. The start of a block can shift when the
 * mirror is lost, so only a start read from the board's log, after the task was sent, is a new block.
 * (An item seen unblocked has its entry removed in runForOrg.)
 */
export function priorEscalation(item, escalations = {}) {
  const e = escalations[item.itemId];
  return e && !(Number(item.blockLoggedMs) > e.sentAtMs) ? e : null;
}

const clip = (v, max) => {
  const t = String(v || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : t;
};

/**
 * The owner's task for one blocked item, within the board's field limits (title 200, why 1000,
 * step 500). Fixed wording around a person's own words, so it does not go through checkClaims: that
 * gate is for text the model writes, and a reason may well name an amount.
 */
export function escalationTask(item, { orgId, to, sinceMs, date, slot, nowMs }) {
  const who = clip(item.assigneeName, 60);
  const them = who || 'the team';
  const reason = clip(item.blockedReason, 700);
  const itemKey = crypto.createHash('sha256').update(String(item.itemId)).digest('hex').slice(0, 16);
  return {
    externalId: `${orgId}:escalation:unblock-${itemKey}:${sinceMs}`,
    goalId: item.goalId,
    title: clip(`Unblock${who ? ` ${who}` : ''}: ${item.title}`, 200),
    why: `This task has been blocked since ${istDay(sinceMs)} and cannot go on without you. ${reason ? `The reason written on it: "${reason}"` : 'No reason is written on it.'}`,
    unblocks: clip(item.title, 200),
    steps: [
      `1. Open the blocked task on the Work board: "${clip(item.title, 200)}"`,
      `2. Read the reason and do what it asks for, or give ${them} what is needed. If it is not clear, ask ${them}.`,
      '3. Do not write passwords, OTPs or card numbers on the board.',
      `4. Tell ${them} it is done, tick these steps and mark this task done.`,
    ],
    assigneeUid: to.uid, assigneeName: to.name,
    dueAt: meetableDue({ date, slot, nowMs, minutes: ESCALATION_MINUTES, dueTime: WORK_DAY_END }).dueAt,
    proofRequired: false,
  };
}

export const escalationNote = (to) => `Passed to ${to.name}, who now has a task on this board to clear the block. When it is cleared, press Start here and carry on.`;

const istTime = (ms) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);

export function chaseText(item) {
  return `Reminder: this was due ${istDay(item.dueAt)} at ${istTime(item.dueAt)} IST and is not done yet. Please tick the steps you have done and update the status. If something is stopping you, mark it blocked and write the reason.`;
}

// ── Mirror of the board (so chasing sees items that did not change) ───────────────────────────

const mirrorId = (orgId, itemId) => `${orgId}__${String(itemId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)}`;

async function updateMirror(db, orgId, items, nowMs) {
  for (const it of items) {
    if (!it || !it.itemId) continue;
    const ref = db.collection(MIRROR_COL).doc(mirrorId(orgId, it.itemId));
    const prior = (await ref.get()).data() || null;
    const blockLoggedMs = blockStartFromLog(it);
    let blockedSinceMs = blockLoggedMs;
    if (it.status === 'blocked' && !blockedSinceMs) blockedSinceMs = prior?.status === 'blocked' && prior.blockedSinceMs ? prior.blockedSinceMs : Number(it.updatedAtMs) || nowMs;
    await ref.set(plain({
      orgId, itemId: it.itemId, externalId: it.externalId || null, goalId: it.goalId || null, kind: it.kind || 'person',
      title: String(it.title || '').slice(0, 200), status: it.status || 'todo', blockedReason: it.blockedReason || null,
      assigneeName: it.assigneeName || null, assigneeUid: it.assigneeUid || null, dueAt: Number(it.dueAt) || null,
      stepsDone: (it.steps || []).filter((s) => s.done).length, stepsTotal: (it.steps || []).length,
      proofCount: (it.proof || []).length, updatedAtMs: Number(it.updatedAtMs) || 0, blockedSinceMs, blockLoggedMs, mirroredAtMs: nowMs,
    }));
  }
}

async function openMirrorItems(db, orgId) {
  const snap = await db.collection(MIRROR_COL).where('orgId', '==', orgId).get();
  return snap.docs.map((d) => d.data()).filter((it) => !['done', 'dropped'].includes(it.status));
}

// ── Think ─────────────────────────────────────────────────────────────────────────────────────

export function buildThinkPrompt({ date, slot, goals, numbers, openItems, planned, ledger, assignees, adsStatus = null, escalateTo = null, goalReport = null }) {
  const goalLines = goals.map((g) => {
    const t = nextTarget(g, date);
    return `- ${g.goalId} ${g.title}: ${g.measure}. Now ${g.baseline?.text ?? g.baseline?.value ?? 'unknown'}${t ? `; next target ${t.text || t.value} by ${t.by}` : ''}.`;
  });
  const itemLines = openItems.slice(0, 40).map((it) => `- id ${itemRef(it)} [${it.status}] ${it.title} (goal ${it.goalId || '?'}, ${it.assigneeName || 'unassigned'}, due ${it.dueAt ? `${istDay(it.dueAt)} ${istTime(it.dueAt)}` : 'none'}, steps ${it.stepsDone}/${it.stepsTotal})${it.blockedReason ? ` blocked: ${it.blockedReason}` : ''}`);
  const plannedLine = ([id, v]) => `- ${id} (${v.assignee}, ${v.minutes} min${v.dueAt ? `, due ${istDay(v.dueAt)} ${istTime(v.dueAt)}` : ''})`;
  const isToday = ([id]) => id.endsWith(`:${date}`);
  const plannedLines = Object.entries(planned).filter(isToday).map(plannedLine);
  const carriedLines = Object.entries(planned).filter((e) => !isToday(e)).map(plannedLine);
  const nextDay = nextWorkingDay(date);
  return [
    `It is ${date}, the ${SLOTS[slot]} IST check-in. You are the marketing lead and you plan today's work for the people on the team.`,
    `People: ${assignees.map((a) => `${a.key} (${a.name})`).join(', ')}. The first one is the default. Each person has about 4 hours a day for this work in total.`,
    '',
    'Open goals:',
    ...goalLines,
    '',
    ...(goalReport ? ['Owners and buyers this week against the frozen baseline (already worked out; "tagged" came from our links):', ...goalReport.lines.map((l) => `- ${l}`), ''] : []),
    `Today's numbers (from the platform, last 7 days): ${numbers ? JSON.stringify(numbers).slice(0, 4000) : 'not available this time'}`,
    `Budget this month (paise): cap ${ledger.monthCapPaise}, counted so far ${ledger.countedPaise}, left for ads today ${ledger.adsLeftTodayPaise}.`,
    ...(adsStatus?.paused && adsStatus.statusText ? [`Meta ads: ${adsStatus.statusText}.`] : []),
    '',
    'Open items already on the board (this work is assigned and has its own due date; blocked ones are waiting on something):',
    ...(itemLines.length ? itemLines : ['- none']),
    '',
    'Already planned today by earlier check-ins (repeat a slug to update that item instead of adding a new one):',
    ...(plannedLines.length ? plannedLines : ['- none']),
    ...(carriedLines.length ? ['', 'Planned on an earlier day and still to be done (counts toward the limits; do not repeat):', ...carriedLines] : []),
    '',
    'Rules:',
    '- Only person work that needs a body, a voice or an account owner. Each task: clear numbered steps a non-specialist can follow, how long it takes, and whether proof (a photo, a screenshot, a call log) is needed.',
    `- At most ${MAX_NEW_ITEMS_PER_DAY} items a day and ${MAX_MINUTES_PER_DAY} minutes a day per person, counting what is already planned.`,
    '- Never write a price, an amount of money, a discount, an offer, a promise or a claim such as "verified" or "guaranteed". Those need the owner, not you.',
    !plansForToday(date, slot)
      ? `- Anything you add at this check-in is work for the next working day and will be due ${nextDay} at ${WORK_DAY_END} IST. Write "${WORK_DAY_END}" as dueTime.`
      : `- Due times are later today, by ${WORK_DAY_END} IST, and leave the task's minutes plus an hour from now. Work that cannot fit today is moved to ${nextDay} at ${WORK_DAY_END} IST.`,
    '- "tasks" is only for work that is NOT on the board yet. Never return a task that repeats, rewords, splits or schedules part of an open item above, blocked or not: it is dropped. Leave open items alone.',
    ...(escalateTo?.uid ? [`- A blocked item is passed to ${escalateTo.name} by itself after 24 hours. Never add a task or a note to escalate, chase or unblock one.`] : []),
    '- If someone needs to know something new about an open item, add one short note to it in "updates" with its exact id. Not a reminder (those go out by themselves). Usually "updates" is empty.',
    `- Never write a link to our site yourself. For every ad, post, poster or WhatsApp message a task puts out, add one entry to "links" and the system makes the tagged link and puts it in the steps. channel: ${Object.keys(LINK_CHANNELS).join(', ')}. page: a public path such as /post-property (owners) or /properties (buyers); leave it out for the goal's usual page. content: two or three words for that one piece, such as erode-bus-stand; every poster needs its own. At most ${MAX_TASK_LINKS}. A task that puts nothing out has no "links".`,
    '- Do not write goal figures in "note"; the run report adds them itself.',
    '- Prefer fewer, sharper tasks. If nothing new is worth doing, return an empty list.',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"tasks":[{"goalId":"G1","slug":"expired-owner-calls","title":"...","why":"...","steps":["...","..."],"dueTime":"17:30","minutes":120,"proofRequired":true,"assignee":"vignesh","links":[{"channel":"poster","page":"/post-property","content":"erode-bus-stand"}]}],"updates":[{"item":"<id of an open item>","text":"..."}],"note":"one line on why this plan"}',
    'slug: lowercase words joined by hyphens, stable for the same piece of work.',
  ].join('\n');
}

/**
 * The default thinker: one call through the existing lanes (customer's ChatGPT key in the quick
 * lane, Fable in the deep lane or when there is no customer key). Only `get_numbers` is offered
 * as a tool, so the model cannot write drafts or memories from here.
 */
export async function thinkWithLanes({ db, orgId, keys, fetchNumbers, profile, prompt, lane }) {
  const ctx = M.newCtx({ db, orgId, keys, fetchNumbers, profile });
  const tools = M.TOOLS.filter((t) => t.name === 'get_numbers');
  const system = 'You plan the day for a small marketing team. You reply with JSON only, in the exact shape asked for.';
  let text;
  if (lane === 'quick' && keys?.openaiKey) {
    text = (await M.openaiLoop(ctx, { system, transcript: [{ role: 'user', text: prompt }], what: 'autopilot', tools })).text;
  } else {
    text = (await M.fableLoop(ctx, { system, messages: [{ role: 'user', content: prompt }], effort: 'medium', maxTokens: 6000, tools, what: 'autopilot' })).text;
  }
  return { text, spend: ctx.spend };
}

// ── Usage (recorded, never debited) ───────────────────────────────────────────────────────────

async function readUsagePaise(db, orgId, monthKey) {
  const u = (await db.collection(USAGE).doc(`${orgId}__${monthKey}`).get()).data() || {};
  const n = (k) => (typeof u[k] === 'number' ? u[k] : 0);
  return n('billedPaise') + n('waivedPaise') + n('includedPaise');
}

/** One usage row per run, idempotent on the run's op id. Counts toward the monthly ceiling; no wallet write. */
export async function recordAutopilotUsage(db, { orgId, opId, spend, monthKey }) {
  const pricePaise = marketingChargePaise(spend);
  const logRef = db.collection(METER_LOG).doc(`${orgId}:${SERVICE}:run:${opId}`);
  const usageRef = db.collection(USAGE).doc(`${orgId}__${monthKey}`);
  await db.runTransaction(async (tx) => {
    if ((await tx.get(logRef)).exists) return;
    tx.set(logRef, plain({
      orgId, service: SERVICE, action: 'run', idempotencyKey: opId, qty: 1, pricePaise, debitInr: 0, included: true,
      bosunKeyCostUsd: Number(spend.bosunKeyCostUsd.toFixed(6)), byokCostUsd: Number(spend.byokCostUsd.toFixed(6)),
      calls: spend.calls, createdAtMs: Date.now(),
    }));
    tx.set(usageRef, {
      orgId, month: monthKey, calls: FieldValue.increment(1),
      bosunKeyCostUsd: FieldValue.increment(spend.bosunKeyCostUsd), byokCostUsd: FieldValue.increment(spend.byokCostUsd),
      includedPaise: FieldValue.increment(pricePaise), updatedAtMs: Date.now(),
    }, { merge: true });
  });
  return { pricePaise };
}

// ── The run ───────────────────────────────────────────────────────────────────────────────────

export const runOpId = (orgId, slot, date) => `${orgId}:${slot}:${date}`;
export const runDocId = (orgId, slot, date) => `${orgId}__${date}__${slot}`;

/**
 * Close runs of this org that were claimed and never finished (function killed, or the final write
 * failed). What they sent stays on their record. Returns their op ids.
 */
async function closeStaleRuns(db, orgId, { nowMs, opId }) {
  const snap = await db.collection(RUNS_COL).where('orgId', '==', orgId).where('status', '==', 'running').get();
  const closed = [];
  for (const d of snap.docs) {
    const r = d.data();
    if (r.opId === opId || nowMs - Number(r.claimedAtMs) < STALE_RUN_MS) continue;
    await d.ref.set({ status: 'failed', finishedAtMs: nowMs, errors: [...(r.errors || []), `run: never finished; closed by ${opId}`] }, { merge: true });
    closed.push(r.opId);
  }
  return closed;
}

/** Save the finished record. If the full one is refused, save a bare one of plain text and numbers. Never throws. */
async function finishRun(runRef, record) {
  try {
    await runRef.set(plain(record));
    return;
  } catch (e) {
    console.error('marketingRun:record', record.opId, e?.message || e);
    record.status = 'failed';
    record.errors.push(`record: ${String(e?.message || e).slice(0, 200)}`);
  }
  try {
    const text = (v) => String(v ?? '').slice(0, 300);
    const ops = (list) => list.map((o) => ({ op: text(o.op), key: text(o.key || o.externalId), status: Number(o.status ?? o.result?.status) || 0, reason: text(o.reason) }));
    await runRef.set({
      orgId: record.orgId, opId: record.opId, slot: record.slot, date: record.date, mode: record.mode, status: 'failed', partial: true,
      claimedAtMs: record.claimedAtMs, finishedAtMs: record.finishedAtMs, errors: record.errors.map(text),
      opsSent: ops(record.opsSent), opsRefused: ops(record.opsRefused), goalReport: { ok: record.goalReport.ok, lines: record.goalReport.lines.map((l) => String(l).slice(0, 600)) },
    });
  } catch (e) {
    // Firestore itself is not taking writes; the next wake closes the record (closeStaleRuns).
    console.error('marketingRun:record-bare', record.opId, e?.message || e);
  }
}

/**
 * One wake for one org. Never throws for an org-level problem: returns a summary.
 * deps (all optional, for tests): board, fetchNumbers, think, keys, secret, nowMs.
 */
export async function runForOrg(db, orgId, { slot, deps = {} } = {}) {
  const nowMs = deps.nowMs ?? Date.now();
  if (!SLOTS[slot]) return { orgId, skipped: 'bad-slot' };
  const orgSnap = await db.collection('organisations').doc(orgId).get();
  if (!orgSnap.exists) return { orgId, skipped: 'no-org' };
  const org = orgSnap.data();
  const cfg = autopilotConfig(org);
  if (cfg.mode === 'off') return { orgId, skipped: 'mode-off' };
  if (walletHalts(org, SERVICE)) return { orgId, skipped: 'low-balance' };

  const { date, monthKey } = istParts(nowMs);
  const opId = runOpId(orgId, slot, date);
  const runRef = db.collection(RUNS_COL).doc(runDocId(orgId, slot, date));

  // Claim. A repeated trigger for the same slot and day finds the doc and does nothing.
  const claimed = await db.runTransaction(async (tx) => {
    if ((await tx.get(runRef)).exists) return false;
    tx.set(runRef, { orgId, opId, slot, date, mode: cfg.mode, status: 'running', claimedAtMs: nowMs });
    return true;
  });
  if (!claimed) return { orgId, skipped: 'already-claimed', opId };

  const record = {
    orgId, opId, slot, date, mode: cfg.mode, claimedAtMs: nowMs, opsSent: [], opsRefused: [], wouldSend: [], dropped: [], blocked: [],
    errors: [], warnings: [], cursor: null, cost: { bosunKeyCostUsd: 0, byokCostUsd: 0, pricePaise: 0, debitedInr: 0 }, note: '',
    goalReport: buildGoalReport({ error: 'the run stopped before reading it' }),
  };
  let chased = 0;
  let escalated = 0;
  try {
    try {
      for (const id of await closeStaleRuns(db, orgId, { nowMs, opId })) record.warnings.push(`earlier run ${id} never finished; closed as failed`);
    } catch (e) {
      record.warnings.push(`stale runs: ${String(e?.message || e).slice(0, 120)}`);
    }

    // Secrets and the board client.
    const secrets = deps.secrets || (await db.collection('orgSecrets').doc(orgId).get()).data() || {};
    const keys = deps.keys || {
      openaiKey: secrets.marketing?.openaiKey || '', openaiModel: secrets.marketing?.openaiModel || '',
      geminiKey: secrets.marketing?.geminiKey || '', geminiModel: secrets.marketing?.geminiModel || '',
    };
    const problems = configProblems(cfg);
    let board = deps.board || null;
    if (!board && cfg.boardBaseUrl) {
      try {
        board = createBoardClient({ baseUrl: cfg.boardBaseUrl, secret: secrets.sourcing?.secret, orgId });
      } catch (e) {
        problems.push(`board: ${e.message}`);
      }
    }
    if (problems.length && cfg.mode === 'live') {
      record.errors.push(...problems);
      throw Object.assign(new Error('live run not started: it cannot deliver'), { runStatus: 'not-configured' });
    }
    record.warnings.push(...problems);
    const fetchNumbers = deps.fetchNumbers || null;

    // Goals: seed (missing only) when the org names a seed, then the open ones.
    if (cfg.goalSeed) await seedGoals(db, orgId, GOAL_SEEDS[cfg.goalSeed]);
    const goals = await listGoals(db, orgId, { status: 'open' });

    // ── Look ──
    const stateRef = db.collection(STATE_COL).doc(orgId);
    const state = (await stateRef.get()).data() || {};
    const cursorMs = Number(state.cursorMs) || 0;
    record.cursor = { from: cursorMs, to: cursorMs };
    const escalations = { ...(state.escalations || {}) }; // live only: { [itemId]: { externalId, sinceMs, sentAtMs, noted } }
    let boardUnread = false;
    if (board) {
      const read = await board.listItemsSince(cursorMs);
      if (read.ok) {
        await updateMirror(db, orgId, read.items, nowMs);
        for (const it of read.items) if (it?.itemId && it.status !== 'blocked') delete escalations[it.itemId];
        if (read.asOf > cursorMs) record.cursor.to = read.asOf;
      } else {
        boardUnread = true;
        record.errors.push(`read: ${read.error}`);
      }
    }
    const openItems = await openMirrorItems(db, orgId);

    let numbers = null;
    if (fetchNumbers) {
      try {
        numbers = await fetchNumbers({ report: 'overview', days: 7, town: '' });
      } catch (e) {
        record.errors.push(`numbers: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    let weekly = null;
    let weeklyError = fetchNumbers ? '' : 'numbers are not connected';
    if (fetchNumbers) {
      try {
        weekly = await fetchNumbers(WEEKLY_REQUEST);
      } catch (e) {
        weeklyError = String(e?.message || e).slice(0, 120);
        record.errors.push(`goal report: ${weeklyError}`);
      }
    }
    record.goalReport = buildGoalReport({ weekly, goals: await listGoals(db, orgId), seedGoals: GOAL_SEEDS[cfg.goalSeed] || [], date, error: weeklyError });
    if (!weeklyError && !record.goalReport.ok) record.warnings.push(`goal report: ${record.goalReport.reason}`);
    const ledger = await ledgerPosition(db, { org, orgId, nowMs });
    record.ledger = ledger;
    // The ads watch's last pause, if any (for example "ads paused: yesterday's overspend left ...").
    let adsStatus = null;
    try { adsStatus = await readAdsPauseStatus(db, orgId); } catch (e) { record.errors.push(`ads status: ${String(e?.message || e).slice(0, 120)}`); }
    if (adsStatus) record.adsStatus = adsStatus;

    const sameDay = state.day?.date === date;
    const day = sameDay ? state.day : { date, chasedOn: {} };
    const before = state.day?.planned || {};
    day.planned = sameDay ? { dry: {}, live: {}, ...before } : { dry: carriedPlan(before.dry, date), live: carriedPlan(before.live, date) };
    // The whole doc is written, not merged: a merge would keep earlier days' entries inside `planned`.
    const saveState = (cursorMsNow) => stateRef.set(plain({ ...state, orgId, cursorMs: cursorMsNow, day, escalations, lastRunOpId: opId, updatedAtMs: nowMs }));
    const planned = day.planned[cfg.mode] || {};

    // ── Think ──
    let rawTasks = [];
    let rawNotes = [];
    const usedPaise = await readUsagePaise(db, orgId, monthKey);
    if (!goals.length) {
      record.note = 'no open goals';
    } else if (boardUnread) {
      record.note = 'board could not be read: no planning this wake, since new work could repeat an item already there';
    } else if (marketingCapState(usedPaise, cfg.aiCeilingPaise).state === 'stopped') {
      record.note = 'monthly AI ceiling reached: no planning call this wake';
    } else {
      const prompt = buildThinkPrompt({ date, slot, goals, numbers, openItems, planned, ledger, assignees: cfg.assignees, adsStatus, escalateTo: cfg.escalateTo, goalReport: record.goalReport });
      const think = deps.think || ((args) => thinkWithLanes({ ...args, lane: cfg.lane }));
      let out = { text: '', spend: M.newSpend() };
      try {
        out = await think({ db, orgId, keys, fetchNumbers: fetchNumbers || (async () => ({ error: 'numbers-not-connected' })), profile: org.marketing?.profile || {}, prompt });
      } catch (e) {
        record.errors.push(`think: ${String(e?.message || e).slice(0, 160)}`);
      }
      const spend = out.spend || M.newSpend();
      record.cost.bosunKeyCostUsd = Number(spend.bosunKeyCostUsd.toFixed(6));
      record.cost.byokCostUsd = Number(spend.byokCostUsd.toFixed(6));
      if (spend.calls.length) record.cost.pricePaise = (await recordAutopilotUsage(db, { orgId, opId, spend, monthKey })).pricePaise;
      const plan = parsePlanJson(out.text);
      if (!plan || !Array.isArray(plan.tasks)) {
        if (out.text) record.dropped.push({ reason: 'reply-not-json', sample: String(out.text).slice(0, 200) });
      } else {
        rawTasks = plan.tasks;
        rawNotes = Array.isArray(plan.updates) ? plan.updates : [];
        record.note = String(plan.note || '').slice(0, 300);
      }
    }

    // ── Validate and limit ──
    const vctx = { orgId, goalIds: new Set(goals.map((g) => g.goalId)), assignees: cfg.assignees, date, slot, nowMs, allowedClaims: cfg.allowedClaims, planned, siteUrl: orgSiteUrl(org) };
    const valid = [];
    const drop = (reason, raw) => {
      record.dropped.push({ reason, title: String(raw?.title || raw?.text || '').slice(0, 120), goalId: typeof raw?.goalId === 'string' ? raw.goalId.slice(0, 100) : null });
      console.warn('marketingRun:drop', orgId, reason, String(raw?.title || raw?.text || '').slice(0, 80));
    };
    for (const raw of rawTasks.slice(0, 30)) {
      const v = validateTask(raw, vctx);
      const dup = v.ok ? duplicateOf(v.task, openItems) : null;
      if (!v.ok) drop(v.reason, raw);
      else if (dup) drop(`already-on-board(${dup.status}):${itemRef(dup)}`, raw);
      else valid.push(v.task);
    }
    const notes = new Map(); // one note an item
    for (const raw of rawNotes.slice(0, 30)) {
      const v = validateNote(raw, { openItems, allowedClaims: cfg.allowedClaims });
      if (v.ok) notes.set(v.note.itemId, v.note);
      else drop(v.reason, raw);
    }
    const limited = applyDayLimits(valid, planned);
    for (const r of limited.refused) record.opsRefused.push({ op: 'upsert_item', externalId: r.externalId, reason: r.reason });

    // ── Act ──
    const live = cfg.mode === 'live';
    const nextPlanned = { ...planned };
    const send = async (op, payload, call) => {
      if (!live) {
        record.wouldSend.push({ op, ...payload });
        return { ok: true, dry: true };
      }
      const id = { op, key: payload.externalId || payload.goalId || payload.updateId, ...(payload.itemId ? { itemId: payload.itemId } : {}) };
      let r;
      try {
        r = await call();
      } catch (e) {
        // It may or may not have reached the board: keep it on the record, then end the run as failed.
        record.opsRefused.push({ ...id, reason: `threw: ${String(e?.message || e).slice(0, 160)}`, status: 0 });
        throw e;
      }
      if (r.ok) record.opsSent.push({ ...id, result: opResult(r) });
      else record.opsRefused.push({ ...id, reason: String(r.error || 'unknown').slice(0, 200), status: Number(r.status) || 0 });
      // Progress, so a killed function still leaves what it sent. The final write repeats all of it.
      try {
        await runRef.set(plain({ opsSent: record.opsSent, opsRefused: record.opsRefused }), { merge: true });
      } catch (e) {
        console.error('marketingRun:progress', opId, e?.message || e);
      }
      return r;
    };

    // Goals the board has not seen in their current form (the board needs a goal before its items).
    for (const g of goalsNeedingSync(await listGoals(db, orgId))) {
      const payload = toBoardGoal(g);
      const r = await send('upsert_goal', payload, () => board.upsertGoal(payload));
      if (r.ok && !r.dry) await markGoalSynced(db, orgId, g.goalId, nowMs);
    }

    // Blocks of over 24 h go to the owner: first, so nothing the model planned can get in the way. Not
    // when the board could not be read (the block may be gone); the next wake does it then.
    const toEscalate = boardUnread ? [] : itemsToEscalate(openItems, { nowMs, ownerUid: cfg.escalateTo?.uid });
    if (toEscalate.length && !cfg.escalateTo?.uid) {
      record.warnings.push(`escalation: ${toEscalate.length} item(s) blocked over 24 h not passed on: marketing.autopilot.escalateTo needs { key, name, uid }`);
    } else {
      for (const it of toEscalate) {
        let sent = priorEscalation(it, escalations);
        if (!sent) {
          const payload = escalationTask(it, { orgId, to: cfg.escalateTo, sinceMs: it.blockedSinceMs, date, slot, nowMs });
          const r = await send('upsert_item', payload, () => board.upsertItem(payload));
          if (!r.ok) continue; // same key again at the next wake
          escalated += 1;
          sent = { externalId: payload.externalId, sinceMs: it.blockedSinceMs, sentAtMs: nowMs, noted: false };
          if (live) {
            escalations[it.itemId] = sent;
            await saveState(cursorMs);
          }
        }
        if (sent.noted) continue;
        const note = { itemId: it.itemId, text: escalationNote(cfg.escalateTo), updateId: `bosun-escalated-${sent.sinceMs}` };
        const r = await send('add_update', note, () => board.addUpdate(note));
        if (r.ok && live) {
          sent.noted = true;
          await saveState(cursorMs);
        }
      }
    }

    for (const t of limited.accepted) {
      const payload = {
        externalId: t.externalId, goalId: t.goalId, title: t.title, why: t.why, unblocks: '', steps: t.steps,
        assigneeUid: t.assignee.uid, assigneeName: t.assignee.name, dueAt: t.dueAt, proofRequired: t.proofRequired,
      };
      // Reserve first, send second: nothing can reach the board that the day's plan does not know of.
      const prior = nextPlanned[t.externalId];
      nextPlanned[t.externalId] = { assignee: t.assignee.key, minutes: t.minutes, dueAt: t.dueAt };
      day.planned[cfg.mode] = nextPlanned;
      if (live) await saveState(cursorMs);
      const r = await send('upsert_item', { ...payload, minutes: t.minutes }, () => board.upsertItem(payload));
      // Free the place only on a clear no. After a timeout or a 5xx the item may be on the board.
      if (!r.ok && (r.local || (r.status >= 400 && r.status < 500))) {
        if (prior) nextPlanned[t.externalId] = prior;
        else delete nextPlanned[t.externalId];
        await saveState(cursorMs);
      }
    }

    // Notes on existing items: the day's key makes the board keep at most one a day per item.
    for (const n of notes.values()) {
      const payload = { itemId: n.itemId, ...(n.externalId ? { externalId: n.externalId } : {}), text: n.text, updateId: `bosun-note-${date}` };
      await send('add_update', payload, () => board.addUpdate(payload));
    }

    // Chasing: one reminder a day per past-due item; blocked over 24 h goes on the record.
    const chasedOn = { ...(day.chasedOn || {}) };
    for (const it of itemsToChase(openItems, { nowMs, date, chasedOn })) {
      const payload = { itemId: it.itemId, text: chaseText(it), updateId: `bosun-chase-${date}` };
      const r = await send('add_update', payload, () => board.addUpdate(payload));
      if (r.ok) chased += 1;
      if (r.ok && !r.dry) chasedOn[it.itemId] = date;
    }
    record.blocked = blockedTooLong(openItems, nowMs);

    // ── Write it down ──
    day.planned[cfg.mode] = nextPlanned;
    day.chasedOn = chasedOn;
    await saveState(record.cursor.to);
    record.status = record.errors.length ? 'done-with-errors' : 'done';
  } catch (e) {
    record.status = e?.runStatus || 'failed';
    record.errors.push(`run: ${String(e?.message || e).slice(0, 200)}`);
    console.error('marketingRun:err', orgId, opId, e?.message || e);
  }

  record.finishedAtMs = Date.now();
  await finishRun(runRef, record);
  const planned = (record.mode === 'live' ? record.opsSent : record.wouldSend).filter((o) => o.op === 'upsert_item').length - escalated;
  try {
    await M.addDecision(db, orgId, {
      text: `Autopilot ${SLOTS[slot]} run, ${date} (${record.mode}${{ 'not-configured': ', not started', failed: ', failed' }[record.status] || ''}): ${planned} task(s) ${record.mode === 'live' ? 'sent' : 'would be sent'}, ${record.dropped.length} dropped, ${record.opsRefused.length} refused, ${chased} reminder(s), ${record.blocked.length} blocked over 24 h${escalated ? `, ${escalated} ${record.mode === 'live' ? '' : 'would be '}escalated to ${cfg.escalateTo.name}` : ''}. ${record.goalReport.lines.join(' ')} ${record.note}${['not-configured', 'failed'].includes(record.status) ? record.errors.join('; ') : ''}`.trim(),
      by: 'Marketing autopilot', status: 'record',
    });
  } catch (e) {
    console.error('marketingRun:decision', orgId, e?.message || e);
  }
  return { orgId, opId, status: record.status, mode: record.mode, planned, dropped: record.dropped.length, refused: record.opsRefused.length, chased, blocked: record.blocked.length, escalated };
}
