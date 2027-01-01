/**
 * Marketing agent — the brain.
 *
 * One flat agent a customer's marketing person talks to (MaadiVeedu: Vignesh). It reads the
 * customer's own numbers, remembers what worked, and writes drafts. It never posts, sends or spends:
 * every output is a draft a human approves and posts by hand.
 *
 * Shape (operator decisions 2026-11-26, plan doc "Architecture and memory"):
 *   - Numbers are fetched live from the customer platform and computed THERE, in code. The model
 *     only narrates them; it is told never to state a figure it did not get from `get_numbers`.
 *   - Memory has two shelves. `core` is injected into every conversation; `extended` is searched.
 *     Anything the agent (or the nightly distiller) wants to remember is stored `proposed` and is
 *     INVISIBLE to the agent until a human approves it. Rejected rows are kept so the same lesson is
 *     never proposed twice. Forgetting is soft (status `forgotten`).
 *   - Decisions are a numbered, dated log the founder can overrule; active ones are injected.
 *   - Two lanes by cost: everyday chat and drafts run on the customer's OWN ChatGPT key, the blind
 *     second check on the customer's own Gemini key (Claude Haiku on our key when they have none),
 *     and Fable does the weekly plan, the nightly memory lessons and "think harder" chat.
 *   - Every AI call's real cost is measured from the provider's `usage` and returned split by who
 *     paid the provider (our key vs theirs) — pricing lives only in /shared/billing.js.
 *
 * Fable 5.2 specifics this file depends on: thinking is adaptive (no budget), forced tool_choice
 * is rejected (we never force), no sampling params, and a conversation's history must be replayed
 * append-only with every block intact — so the Fable thread is stored whole and never edited, and
 * the system prompt + tool list are frozen per conversation.
 *
 * Nothing here touches the wallet. Storage is Firestore (server-only collections, default-deny).
 */
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { FieldValue } from 'firebase-admin/firestore';
import { CLAUDE_HAIKU, usageCostUsd, generateStructured } from './claude.js';
import { buildTaggedLink, tagLinksInText } from './marketingLinks.js';

export const FABLE = 'claude-fable-5-2';
/** $ per 1M tokens. Fable: input / output / cache read / 5-minute cache write. */
export const FABLE_USD_PER_M = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 };
/** The customer's own models (BYOK). $ per 1M tokens in / out. An unknown model is costed at the dearest row so we never under-count. */
export const BYOK_USD_PER_M = {
  'gpt-6.1-terra': { input: 1, output: 5 },
  'gpt-6.1-sol': { input: 2, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
};
export const DEFAULT_OPENAI_MODEL = 'gpt-6.1-terra';
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export const COL = {
  chats: 'marketing_chats',
  memories: 'marketing_memories',
  decisions: 'marketing_decisions',
  drafts: 'marketing_drafts',
  plans: 'marketing_plans',
};

export const REPORTS = ['overview', 'enquiries', 'demand', 'supply', 'searches', 'gaps', 'owner_response'];
export const CHANNELS = ['instagram', 'facebook', 'whatsapp_status', 'google_business', 'youtube_short_script', 'blog_outline', 'google_ad'];
export const LANGUAGES = ['tamil', 'english', 'tanglish'];
const MAX_CHAT_TURNS = 40;
const MAX_TOOL_STEPS = 8;

// ── Cost ──────────────────────────────────────────────────────────────────────────────────────

export function fableCostUsd(usage) {
  const u = usage || {};
  const n = (k) => Number(u[k]) || 0;
  return (
    n('input_tokens') * FABLE_USD_PER_M.input +
    n('output_tokens') * FABLE_USD_PER_M.output +
    n('cache_read_input_tokens') * FABLE_USD_PER_M.cacheRead +
    n('cache_creation_input_tokens') * FABLE_USD_PER_M.cacheWrite
  ) / 1e6;
}

function byokRate(model) {
  if (BYOK_USD_PER_M[model]) return BYOK_USD_PER_M[model];
  return Object.values(BYOK_USD_PER_M).reduce((a, b) => (b.output > a.output ? b : a));
}

/** OpenAI Responses `usage`: cached input tokens sit inside input_tokens and bill at 0.1×. */
export function openaiCostUsd(model, usage) {
  const r = byokRate(model);
  const inp = Number(usage?.input_tokens) || 0;
  const cached = Math.min(inp, Number(usage?.input_tokens_details?.cached_tokens) || 0);
  const out = Number(usage?.output_tokens) || 0;
  return ((inp - cached) * r.input + cached * r.input * 0.1 + out * r.output) / 1e6;
}

/** Gemini `usageMetadata`: thinking tokens bill as output. */
export function geminiCostUsd(model, meta) {
  const r = byokRate(model);
  const inp = Number(meta?.promptTokenCount) || 0;
  const out = (Number(meta?.candidatesTokenCount) || 0) + (Number(meta?.thoughtsTokenCount) || 0);
  return (inp * r.input + out * r.output) / 1e6;
}

/** A running tally of one action's spend, split by who paid the provider. */
export function newSpend() {
  return { bosunKeyCostUsd: 0, byokCostUsd: 0, calls: [] };
}
function addSpend(spend, { payer, model, costUsd, what }) {
  if (payer === 'bosun') spend.bosunKeyCostUsd += costUsd;
  else spend.byokCostUsd += costUsd;
  spend.calls.push({ payer, model, what, costUsd: Number(costUsd.toFixed(6)) });
}

// ── Memory and decisions ──────────────────────────────────────────────────────────────────────

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9஀-௿]+/g, ' ').trim();

export async function listMemories(db, orgId, statuses = ['approved']) {
  const snap = await db.collection(COL.memories).where('orgId', '==', orgId).get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((m) => statuses.includes(m.status))
    .sort((a, b) => (b.proposedAtMs || 0) - (a.proposedAtMs || 0));
}

/**
 * Store a lesson as `proposed`. Returns `{ id }`, or `{ duplicate: true }` when the same text is
 * already on file in ANY status — which is what stops a rejected lesson being proposed again.
 */
export async function proposeMemory(db, orgId, { text, shelf = 'extended', why = '', source = 'agent' }) {
  const clean = String(text || '').trim().slice(0, 500);
  if (clean.length < 12) return { error: 'too-short' };
  const key = norm(clean);
  const existing = await db.collection(COL.memories).where('orgId', '==', orgId).get();
  const hit = existing.docs.find((d) => norm(d.data().text) === key);
  if (hit) return { duplicate: true, id: hit.id, status: hit.data().status };
  const ref = db.collection(COL.memories).doc();
  await ref.set({
    orgId, text: clean, shelf: shelf === 'core' ? 'core' : 'extended', why: String(why || '').slice(0, 400),
    source, status: 'proposed', proposedAtMs: Date.now(), proposedAt: FieldValue.serverTimestamp(),
  });
  return { id: ref.id };
}

/** approve | reject | forget — a human's call, recorded with who made it. Never deletes. */
export async function decideMemory(db, orgId, { id, decision, by = '', shelf }) {
  const status = { approve: 'approved', reject: 'rejected', forget: 'forgotten' }[decision];
  if (!status) return { error: 'bad-decision' };
  const ref = db.collection(COL.memories).doc(String(id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().orgId !== orgId) return { error: 'not-found' };
  await ref.update({
    status, decidedBy: String(by).slice(0, 80), decidedAtMs: Date.now(),
    ...(shelf === 'core' || shelf === 'extended' ? { shelf } : {}),
  });
  return { ok: true, status };
}

/** A lesson a human types in directly is approved on arrival. */
export async function addMemory(db, orgId, { text, shelf = 'core', by = '' }) {
  const p = await proposeMemory(db, orgId, { text, shelf, source: 'staff' });
  if (!p.id || p.duplicate) return p;
  await db.collection(COL.memories).doc(p.id).update({ status: 'approved', decidedBy: String(by).slice(0, 80), decidedAtMs: Date.now() });
  return { id: p.id, status: 'approved' };
}

/** Keyword search over the approved extended shelf. Small shelf, so scoring in code beats an index. */
export async function searchMemory(db, orgId, query) {
  const words = [...new Set(norm(query).split(' ').filter((w) => w.length > 2))];
  if (!words.length) return [];
  const all = (await listMemories(db, orgId, ['approved'])).filter((m) => m.shelf !== 'core');
  return all
    .map((m) => ({ m, score: words.filter((w) => norm(m.text).includes(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ m }) => ({ id: m.id, text: m.text }));
}

export async function listDecisions(db, orgId) {
  const snap = await db.collection(COL.decisions).where('orgId', '==', orgId).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.number || 0) - (a.number || 0));
}

/** Append a numbered decision. `overrules` (a number) marks that earlier decision overruled — it stays on file.
 * `status: 'record'` files a log entry (the autopilot's run notes) that is listed but never injected
 * into a conversation's system prompt, which only takes `active` decisions.
 */
export async function addDecision(db, orgId, { text, by = '', overrules = null, status = 'active' }) {
  // A run record is only listed, never put in a prompt, so it may be longer than a decision.
  const clean = String(text || '').trim().slice(0, status === 'record' ? 1500 : 600);
  if (clean.length < 8) return { error: 'too-short' };
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(db.collection(COL.decisions).where('orgId', '==', orgId));
    const rows = snap.docs.map((d) => ({ ref: d.ref, ...d.data() }));
    const number = rows.reduce((m, r) => Math.max(m, Number(r.number) || 0), 0) + 1;
    const target = overrules ? rows.find((r) => Number(r.number) === Number(overrules)) : null;
    if (target) tx.update(target.ref, { status: 'overruled', overruledBy: number });
    const ref = db.collection(COL.decisions).doc();
    tx.set(ref, {
      orgId, number, text: clean, by: String(by).slice(0, 80), status: status === 'record' ? 'record' : 'active',
      ...(target ? { overrules: Number(overrules) } : {}), atMs: Date.now(), at: FieldValue.serverTimestamp(),
    });
    return { id: ref.id, number };
  });
}

// ── Prompt ────────────────────────────────────────────────────────────────────────────────────

const istDate = (ms = Date.now()) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * The system prompt for one conversation. Built once when the conversation starts and stored with
 * it: Fable binds its reasoning to the exact system text, so it must not change mid-thread. A
 * memory approved today reaches the agent in the NEXT conversation.
 */
export function buildSystemPrompt({ profile = {}, coreMemories = [], decisions = [] }) {
  const p = profile;
  const brand = p.brand || 'MaadiVeedu';
  const lines = [
    `You are the marketing assistant for ${brand} (${p.site || 'maadiveedu.com'}), ${p.about || 'a real-estate marketplace for Tamil Nadu where owners list houses, plots, land and rentals and buyers enquire directly'}.`,
    `You work with ${p.staffName || 'Vignesh'}, who handles marketing by hand: he approves everyday content, posts it himself, and checks the big calls with the founder. He is not a marketing specialist, so you are the specialist on the team.`,
    '',
    `The goal right now: ${p.goal || 'more genuine buyer enquiries on listings'}. Judge every idea by whether it is likely to bring real buyers, not by reach or likes.`,
    '',
    'How you work',
    `- You only write drafts and advice. You cannot post, send, publish or spend, and you should never say you did. ${p.staffName || 'Vignesh'} posts what he approves.`,
    '- Any number you state must come from the get_numbers tool in this conversation. If you have not fetched it, fetch it or say you do not have it. Never estimate a figure and present it as data. When a count is small, say so instead of reading a trend into it.',
    '- Everyday content is his to approve. These need the founder, so flag them as "check with the founder" instead of treating them as decided: ad spend or a change to it, a new channel, prices, offers, or any promise made to buyers or owners.',
    p.adBudget ? `- Paid ads: ${p.adBudget}` : '- Paid ads: a small monthly test budget only. Recommend where it goes; never assume it is approved.',
    '- When he asks for a post, reel script, ad or WhatsApp status, use create_draft so it is saved for his approval and gets an independent second check. Use it for one draft at a time, with a clear angle.',
    '- When you learn something durable about what works for this business (a town, an angle, a format, something he told you about how they operate), call propose_memory. It is saved for his approval and you will not see it until he approves, so do not rely on it within this conversation.',
    '- The lessons and decisions listed below are settled. Follow them; if the numbers now disagree with one, say so plainly and let him decide.',
    '',
    'How you write to him',
    '- Plain, short, practical. Lead with what to do today. Plain text, no tables, no headings; short lines he can read on a phone.',
    '- Tamil Nadu context: towns, Tamil and Tanglish phrasing, rupees, lakhs and crores, cents and grounds for land.',
    '- If he writes in Tamil or Tanglish, reply the same way.',
    '- Say what you are unsure about. A wrong confident answer costs him more than "I do not know yet".',
    '',
    `Today is ${istDate()} (IST).`,
  ];
  if (coreMemories.length) {
    lines.push('', 'Approved lessons (always apply):');
    coreMemories.slice(0, 40).forEach((m) => lines.push(`- ${m.text}`));
  }
  const active = decisions.filter((d) => d.status === 'active').slice(0, 30);
  if (active.length) {
    lines.push('', 'Decision log (active, newest first):');
    active.forEach((d) => lines.push(`- #${d.number} (${istDate(d.atMs)}${d.by ? `, ${d.by}` : ''}): ${d.text}`));
  }
  return lines.join('\n');
}

/** Tool definitions in Anthropic shape. Frozen per conversation along with the system prompt. */
export const TOOLS = [
  {
    name: 'get_numbers',
    description:
      'Fetch live business numbers, computed by the platform. Reports: overview (headline counts for the window), enquiries (buyer enquiries by day, origin, page and town), demand (what buyers asked for: requirements by town, type and source), supply (new and active listings by town and type), searches (what people search on the site, and where search came up empty), gaps (towns where demand outruns supply), owner_response (how many owners open or act on the leads they get). Call this before stating any figure.',
    input_schema: {
      type: 'object',
      properties: {
        report: { type: 'string', enum: REPORTS },
        days: { type: 'integer', description: 'Window in days, 1 to 90. Use 7 for this week, 28 for a month.' },
        town: { type: 'string', description: 'Optional town to narrow to, e.g. "Coimbatore".' },
      },
      required: ['report', 'days'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_memory',
    description: 'Search the approved lessons that are not already in front of you (past results, town notes, what was tried). Use it when a question touches something you may have learned before.',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'propose_memory',
    description: 'Propose a durable lesson to remember. It is saved for human approval and stays invisible to you until approved. One clear sentence, specific enough to act on. Use shelf "core" only for rules that should apply to everything.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        shelf: { type: 'string', enum: ['core', 'extended'] },
        why: { type: 'string', description: 'The evidence: what happened, or what he said.' },
      },
      required: ['text', 'shelf', 'why'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_draft',
    description: 'Write one piece of content and save it for approval. A second, independent check scores it before he sees it. Returns the draft text, the check score and any problems found. Call it once per piece he asked for; never call it again to improve a draft you just made.',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: CHANNELS },
        town: { type: 'string', description: 'Town the content is about, or empty for all of Tamil Nadu.' },
        topic: { type: 'string', description: 'What the content is about.' },
        angle: { type: 'string', description: 'The hook or point of view, and any fact from get_numbers it should use.' },
        language: { type: 'string', enum: LANGUAGES },
      },
      required: ['channel', 'topic', 'angle', 'language'],
      additionalProperties: false,
    },
  },
];

// ── Model callers ─────────────────────────────────────────────────────────────────────────────

let _anthropic = null;
function anthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

async function openaiResponses({ key, body }) {
  const resp = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error(`openai-http-${resp.status}: ${t.slice(0, 200)}`);
  }
  return resp.json();
}

const openaiText = (r) =>
  (r.output || []).filter((o) => o.type === 'message').flatMap((o) => o.content || []).map((c) => c.text || '').join('').trim();

/**
 * Run tools the model asked for. Every tool returns a short JSON string; a failure is returned to
 * the model as an error it can read, never thrown, so one bad fetch does not kill the turn.
 */
async function runTool(ctx, name, input) {
  try {
    if (name === 'get_numbers') {
      const report = REPORTS.includes(input?.report) ? input.report : 'overview';
      const days = Math.min(90, Math.max(1, Math.floor(Number(input?.days) || 7)));
      const town = String(input?.town || '').trim().slice(0, 60);
      const data = await ctx.fetchNumbers({ report, days, town });
      return JSON.stringify(data).slice(0, 12000);
    }
    if (name === 'search_memory') return JSON.stringify({ results: await searchMemory(ctx.db, ctx.orgId, input?.query) });
    if (name === 'propose_memory') {
      const r = await proposeMemory(ctx.db, ctx.orgId, { text: input?.text, shelf: input?.shelf, why: input?.why, source: ctx.memorySource || 'agent' });
      if (r.duplicate) return JSON.stringify({ saved: false, note: `Already on file (${r.status}). Do not propose it again.` });
      if (r.error) return JSON.stringify({ saved: false, note: r.error });
      ctx.proposed.push(r.id);
      return JSON.stringify({ saved: true, note: 'Saved for approval.' });
    }
    if (name === 'create_draft') {
      if (ctx.draftsThisTurn >= 3) return JSON.stringify({ error: 'Limit of 3 drafts in one reply. Ask him which to do next.' });
      ctx.draftsThisTurn += 1;
      const d = await createDraft({ ...ctx, brief: input });
      if (d.error) return JSON.stringify({ error: d.error });
      ctx.drafts.push(d.id);
      return JSON.stringify({ draftId: d.id, body: d.body, check: d.check, note: 'Saved for his approval. Do not redraft this yourself: show him this draft and any problems the check found, and let him decide.' });
    }
    return JSON.stringify({ error: `unknown tool ${name}` });
  } catch (e) {
    return JSON.stringify({ error: String(e?.message || e).slice(0, 200) });
  }
}

/**
 * Fable tool loop. `messages` is the stored thread and is only ever appended to. Returns the new
 * thread, the reply text and the stop reason. Cost goes onto ctx.spend (our key).
 */
export async function fableLoop(ctx, { system, messages, effort = 'medium', maxTokens = 6000, tools = TOOLS, what = 'chat' }) {
  const thread = [...messages];
  let text = '';
  let stop = 'end_turn';
  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const resp = await anthropic().messages.create({
      model: FABLE,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      tools,
      thinking: { type: 'adaptive' },
      output_config: { effort },
      messages: thread,
    });
    addSpend(ctx.spend, { payer: 'bosun', model: FABLE, costUsd: fableCostUsd(resp.usage), what });
    thread.push({ role: 'assistant', content: resp.content });
    stop = resp.stop_reason;
    const said = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (said) text = said;
    if (stop === 'pause_turn') continue;
    if (stop !== 'tool_use') break;
    const results = [];
    for (const b of resp.content.filter((x) => x.type === 'tool_use')) {
      results.push({ type: 'tool_result', tool_use_id: b.id, content: await runTool(ctx, b.name, b.input) });
    }
    thread.push({ role: 'user', content: results });
  }
  if (stop === 'refusal') text = 'I cannot help with that one. Ask me another way, or about something else.';
  if (stop === 'tool_use') text = text || 'I ran out of steps on that one. Ask me for a smaller piece of it.';
  if (stop === 'max_tokens') text = `${text}\n\n(I was cut off here. Ask me to continue.)`.trim();
  return { thread, text, stop };
}

/**
 * Everyday chat on the customer's own ChatGPT key, same tools. Stateless on OpenAI's side: we pass
 * the plain transcript in and carry the function-call items ourselves within the turn.
 */
export async function openaiLoop(ctx, { system, transcript, what = 'chat', tools: toolDefs = TOOLS }) {
  const model = ctx.keys.openaiModel || DEFAULT_OPENAI_MODEL;
  const tools = toolDefs.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema }));
  const input = transcript.map((m) => ({ role: m.role, content: m.text }));
  let text = '';
  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const r = await openaiResponses({ key: ctx.keys.openaiKey, body: { model, instructions: system, input, tools, store: false } });
    addSpend(ctx.spend, { payer: 'byok', model, costUsd: openaiCostUsd(model, r.usage), what });
    const calls = (r.output || []).filter((o) => o.type === 'function_call');
    text = openaiText(r) || text;
    if (!calls.length) break;
    // Carry the model's own items back verbatim, then our outputs. Reasoning items are dropped:
    // with store:false they cannot be referenced again.
    for (const o of r.output || []) if (o.type === 'function_call' || o.type === 'message') input.push(o);
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.arguments || '{}'); } catch { args = {}; }
      input.push({ type: 'function_call_output', call_id: c.call_id, output: await runTool(ctx, c.name, args) });
    }
  }
  return { text: text || 'I could not finish that. Try asking again.' };
}

// ── Drafts ────────────────────────────────────────────────────────────────────────────────────

const CHANNEL_NOTES = {
  instagram: 'Instagram post caption: a strong first line, 3 to 6 short lines, one clear call to action, 5 to 8 relevant hashtags at the end.',
  facebook: 'Facebook post: conversational, 4 to 8 short lines, one clear call to action, no hashtag wall.',
  whatsapp_status: 'WhatsApp status text: 2 to 4 very short lines, one call to action. No hashtags.',
  google_business: 'Google Business Profile update: factual, 3 to 5 lines, the town named early, one call to action.',
  youtube_short_script: 'Script for a 30 to 40 second vertical video: hook in the first 2 seconds, then 4 to 6 short spoken lines with the on-screen text for each, then the call to action.',
  blog_outline: 'Blog outline: a title that matches what people search, then 5 to 7 section headings with one line each on what the section covers.',
  google_ad: 'Google Search ad: 3 headlines of at most 30 characters and 2 descriptions of at most 90 characters, plus 5 keyword ideas.',
};

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'integer', description: '0 to 10. 8 or more means ready to post as is.' },
    verdict: { type: 'string', enum: ['pass', 'fix'] },
    problems: { type: 'array', items: { type: 'string' } },
  },
  required: ['score', 'verdict', 'problems'],
  additionalProperties: false,
};

function writerPrompt({ profile, brief, facts, lessons }) {
  const brand = profile.brand || 'MaadiVeedu';
  return [
    `Write one piece of marketing content for ${brand} (${profile.site || 'maadiveedu.com'}), a real-estate marketplace for Tamil Nadu where buyers contact owners directly.`,
    `Purpose: bring genuine buyers to enquire on listings.`,
    `Format: ${CHANNEL_NOTES[brief.channel]}`,
    `Language: ${brief.language === 'tanglish' ? 'Tanglish (Tamil in English letters mixed with English, the way people text)' : brief.language === 'tamil' ? 'Tamil, in Tamil script, everyday spoken style' : 'simple Indian English'}.`,
    brief.town ? `Town: ${brief.town}.` : 'Area: Tamil Nadu in general.',
    `Topic: ${brief.topic}`,
    `Angle: ${brief.angle}`,
    '',
    'Rules: use only the facts given below, and no other numbers. Make no promise about price, returns, loan approval, legal clearance or how fast a buyer will find a home. No fake urgency. Do not name competitors. It should sound like a local person wrote it, not an advert.',
    lessons.length ? `\nHouse lessons to follow:\n${lessons.map((l) => `- ${l}`).join('\n')}` : '',
    `\nFacts you may use (live platform numbers):\n${facts}`,
    '\nReturn only the content, ready to paste. No notes before or after.',
  ].filter(Boolean).join('\n');
}

function checkerPrompt({ brief, body, facts }) {
  return [
    'You are checking one piece of marketing content before a human posts it for a Tamil Nadu real-estate marketplace. You did not write it. Be strict and specific.',
    `Channel format expected: ${CHANNEL_NOTES[brief.channel]}`,
    `Language expected: ${brief.language}.`,
    brief.town ? `Town: ${brief.town}.` : '',
    '',
    'Score 0 to 10 on whether a real buyer would stop, understand, and enquire. Mark "fix" and list each problem when any of these is true: a number or claim not supported by the facts below; a promise about price, returns, loans, legal status or speed; it reads like a generic advert; wrong language or script; wrong format or length for the channel; no clear call to action; anything that could embarrass the brand.',
    `\nFacts the writer was allowed to use:\n${facts}`,
    `\n--- CONTENT ---\n${body}\n--- END ---`,
  ].filter(Boolean).join('\n');
}

/** Draft channel → link channel, and whether the link goes in the text itself or beside it. */
const DRAFT_LINKS = {
  instagram: ['instagram', 'Link for the bio or a story sticker'], facebook: ['facebook', ''], whatsapp_status: ['whatsapp_status', ''],
  google_business: ['google_business', ''], youtube_short_script: ['youtube', 'Link for the description'],
  blog_outline: ['blog', 'Link for the call to action'], google_ad: ['google_ad', 'Final URL'],
};

export function withDraftLink({ siteUrl, brief, body, id }) {
  if (!siteUrl) return { body, link: null };
  const [channel, label] = DRAFT_LINKS[brief.channel];
  const args = { siteUrl, channel, goalId: 'G2', campaign: `${brief.town} ${brief.topic}`, content: `draft-${id}` };
  const link = buildTaggedLink(args).url;
  // Past drafts are shown to the writer, so a link in its text may carry an old draft's tags.
  const tagged = tagLinksInText(body, { ...args, retag: true });
  if (!label && tagged !== body) return { body: tagged, link };
  return { body: `${tagged}\n\n${label ? `${label}: ` : ''}${link}`, link };
}

/**
 * Write one draft on the customer's ChatGPT key, then have a different model score it blind (it sees
 * the content and the facts, not who wrote it or why). Saved `pending` for a human to approve.
 */
export async function createDraft(ctx) {
  const { db, orgId, keys, spend, profile = {} } = ctx;
  const b = ctx.brief || {};
  const brief = {
    channel: CHANNELS.includes(b.channel) ? b.channel : 'instagram',
    language: LANGUAGES.includes(b.language) ? b.language : 'english',
    town: String(b.town || '').trim().slice(0, 60),
    topic: String(b.topic || '').trim().slice(0, 300),
    angle: String(b.angle || '').trim().slice(0, 600),
  };
  if (!brief.topic) return { error: 'topic-required' };
  if (!keys?.openaiKey) return { error: 'writer-key-missing' };

  let facts = '(no numbers available)';
  try {
    facts = JSON.stringify(await ctx.fetchNumbers({ report: 'overview', days: 14, town: brief.town })).slice(0, 4000);
  } catch (e) {
    console.error('marketing:draft:numbers', String(e?.message || e).slice(0, 200));
  }
  const lessons = (await listMemories(db, orgId, ['approved'])).filter((m) => m.shelf === 'core').slice(0, 20).map((m) => m.text);

  const writerModel = keys.openaiModel || DEFAULT_OPENAI_MODEL;
  const w = await openaiResponses({ key: keys.openaiKey, body: { model: writerModel, input: writerPrompt({ profile, brief, facts, lessons }), store: false } });
  addSpend(spend, { payer: 'byok', model: writerModel, costUsd: openaiCostUsd(writerModel, w.usage), what: 'draft-write' });
  const body = openaiText(w).slice(0, 6000);
  if (!body) return { error: 'writer-empty' };

  // Blind second check on a different model family from the writer.
  let check = null;
  const prompt = checkerPrompt({ brief, body, facts });
  if (keys.geminiKey) {
    const model = keys.geminiModel || DEFAULT_GEMINI_MODEL;
    try {
      const ai = new GoogleGenAI({ apiKey: keys.geminiKey });
      const r = await ai.models.generateContent({
        model, contents: prompt,
        config: { responseMimeType: 'application/json', responseSchema: { ...CHECK_SCHEMA, additionalProperties: undefined }, temperature: 0 },
      });
      addSpend(spend, { payer: 'byok', model, costUsd: geminiCostUsd(model, r.usageMetadata), what: 'draft-check' });
      check = { ...JSON.parse(r.text), model };
    } catch (e) {
      console.error('marketing:draft:gemini-check', String(e?.message || e).slice(0, 200));
    }
  }
  if (!check) {
    const r = await generateStructured({ model: CLAUDE_HAIKU, prompt, schema: CHECK_SCHEMA, effort: 'low', maxOutputTokens: 1200 });
    if (r) {
      addSpend(spend, { payer: 'bosun', model: CLAUDE_HAIKU, costUsd: usageCostUsd(CLAUDE_HAIKU, r.usage), what: 'draft-check' });
      check = { ...r.data, model: CLAUDE_HAIKU };
    }
  }
  const cleanCheck = check
    ? {
        score: Math.max(0, Math.min(10, Math.round(Number(check.score) || 0))),
        verdict: check.verdict === 'pass' ? 'pass' : 'fix',
        problems: (Array.isArray(check.problems) ? check.problems : []).map((s) => String(s).slice(0, 300)).slice(0, 8),
        model: check.model,
      }
    : { score: null, verdict: 'unchecked', problems: ['The second check did not run. Read this one with extra care.'], model: null };

  // The link is made by code and added after the check, so whoever posts it has it ready. Drafts are for buyers (G2).
  const ref = db.collection(COL.drafts).doc();
  const { body: finalBody, link } = withDraftLink({ siteUrl: ctx.siteUrl, brief, body, id: ref.id });
  await ref.set({
    orgId, ...brief, body: finalBody, link, writerModel, check: cleanCheck, status: 'pending',
    createdAtMs: Date.now(), createdAt: FieldValue.serverTimestamp(),
  });
  return { id: ref.id, body: finalBody, link, check: cleanCheck, brief };
}

export async function listDrafts(db, orgId, { status = null, limit = 40 } = {}) {
  const snap = await db.collection(COL.drafts).where('orgId', '==', orgId).get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((d) => !status || d.status === status)
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0))
    .slice(0, limit)
    .map(({ createdAt, ...d }) => d);
}

/** approve | reject a draft. The note (why) is what the nightly distiller learns from. */
export async function decideDraft(db, orgId, { id, decision, by = '', note = '', finalBody = '' }) {
  const status = { approve: 'approved', reject: 'rejected', posted: 'posted' }[decision];
  if (!status) return { error: 'bad-decision' };
  const ref = db.collection(COL.drafts).doc(String(id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().orgId !== orgId) return { error: 'not-found' };
  await ref.update({
    status, decidedBy: String(by).slice(0, 80), decidedAtMs: Date.now(), note: String(note).slice(0, 600),
    ...(finalBody ? { finalBody: String(finalBody).slice(0, 6000) } : {}),
  });
  return { ok: true, status };
}

// ── Conversations ─────────────────────────────────────────────────────────────────────────────

const chatDocId = (orgId, chatId) => `${orgId}__${chatId}`;

export function newCtx({ db, orgId, keys, fetchNumbers, profile }) {
  return { db, orgId, keys: keys || {}, fetchNumbers, profile: profile || {}, spend: newSpend(), proposed: [], drafts: [], draftsThisTurn: 0 };
}

/**
 * One chat turn. `mode` 'quick' runs on the customer's ChatGPT key; 'deep' runs on Fable.
 * Idempotent on `turnId`: a retry of a turn that already answered returns the stored reply with
 * zero spend, so a network retry can never be billed twice.
 */
export async function chatTurn({ db, orgId, chatId, turnId, message, mode = 'quick', staff = '', keys, fetchNumbers, profile }) {
  const ctx = newCtx({ db, orgId, keys, fetchNumbers, profile });
  const ref = db.collection(COL.chats).doc(chatDocId(orgId, chatId));
  const snap = await ref.get();
  let chat = snap.exists ? snap.data() : null;
  if (chat && chat.lastTurnId === turnId) {
    return { reply: chat.lastReply, mode: chat.lastMode, replay: true, spend: ctx.spend, drafts: [], proposed: [], turns: chat.turns };
  }
  if (!chat) {
    const [memories, decisions] = await Promise.all([listMemories(db, orgId, ['approved']), listDecisions(db, orgId)]);
    chat = {
      orgId, chatId, staff: String(staff).slice(0, 80), turns: 0, createdAtMs: Date.now(),
      system: buildSystemPrompt({ profile, coreMemories: memories.filter((m) => m.shelf === 'core'), decisions }),
      transcriptJson: '[]', fableJson: '[]', fableSeen: 0,
    };
  }
  if (chat.turns >= MAX_CHAT_TURNS) return { error: 'chat-full', spend: ctx.spend };

  const transcript = JSON.parse(chat.transcriptJson || '[]');
  const text = String(message || '').trim().slice(0, 4000);
  if (!text) return { error: 'empty-message', spend: ctx.spend };
  const useDeep = mode === 'deep' || !ctx.keys.openaiKey;
  let reply = '';
  let fableThread = JSON.parse(chat.fableJson || '[]');
  let fableSeen = Number(chat.fableSeen) || 0;

  if (useDeep) {
    // Fable has its own append-only thread. Turns the quick lane handled since Fable last spoke are
    // appended to THIS user message as context — nothing earlier is touched.
    const missed = transcript.slice(fableSeen);
    const preface = missed.length
      ? `(Earlier in this chat, handled by the quick assistant while you were not in the loop:\n${missed.map((m) => `${m.role === 'user' ? 'He' : 'Assistant'}: ${m.text}`).join('\n').slice(0, 6000)}\n)\n\n`
      : '';
    const out = await fableLoop(ctx, { system: chat.system, messages: [...fableThread, { role: 'user', content: preface + text }], effort: 'medium' });
    fableThread = out.thread;
    reply = out.text;
    fableSeen = transcript.length + 2;
  } else {
    const out = await openaiLoop(ctx, { system: chat.system, transcript: [...transcript.slice(-16), { role: 'user', text }] });
    reply = out.text;
  }

  transcript.push({ role: 'user', text, atMs: Date.now() }, { role: 'assistant', text: reply, mode: useDeep ? 'deep' : 'quick', atMs: Date.now() });
  await ref.set({
    ...chat,
    turns: (chat.turns || 0) + 1,
    transcriptJson: JSON.stringify(transcript),
    fableJson: JSON.stringify(fableThread),
    fableSeen,
    lastTurnId: turnId, lastReply: reply, lastMode: useDeep ? 'deep' : 'quick',
    updatedAtMs: Date.now(),
  });
  return { reply, mode: useDeep ? 'deep' : 'quick', spend: ctx.spend, drafts: ctx.drafts, proposed: ctx.proposed, turns: (chat.turns || 0) + 1 };
}

export async function getChat(db, orgId, chatId) {
  const snap = await db.collection(COL.chats).doc(chatDocId(orgId, chatId)).get();
  if (!snap.exists) return { transcript: [], turns: 0 };
  const c = snap.data();
  return { transcript: JSON.parse(c.transcriptJson || '[]'), turns: c.turns || 0 };
}

// ── Scheduled-style jobs (also callable on demand) ────────────────────────────────────────────

const weekKey = (ms = Date.now()) => {
  const d = new Date(ms + 5.5 * 3600 * 1000);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
};

/** The week's plan, on Fable at high effort, from live numbers. One stored plan per org per week (Monday key). */
export async function weeklyPlan({ db, orgId, keys, fetchNumbers, profile, week = weekKey() }) {
  const ctx = newCtx({ db, orgId, keys, fetchNumbers, profile });
  const [memories, decisions] = await Promise.all([listMemories(db, orgId, ['approved']), listDecisions(db, orgId)]);
  const system = buildSystemPrompt({ profile, coreMemories: memories.filter((m) => m.shelf === 'core'), decisions });
  const ask = [
    `Write the marketing plan for the week starting ${week}.`,
    'First pull the numbers you need (at least the 7-day and 28-day overview, and gaps). Then write:',
    '1. What the numbers say, in three or four lines, with the actual figures.',
    '2. The one thing to focus on this week and why.',
    '3. A day-by-day task list, Monday to Saturday: for each day one or two concrete things he does by hand (what to post where, about which town, in which language). Keep it doable in about an hour a day.',
    '4. Anything that needs the founder before it can happen.',
    '5. What you will look at next week to know whether it worked.',
    'Do not create drafts now; he will ask for each one.',
  ].join('\n');
  const out = await fableLoop(ctx, { system, messages: [{ role: 'user', content: ask }], effort: 'high', maxTokens: 8000, tools: TOOLS.filter((t) => t.name !== 'create_draft'), what: 'weekly-plan' });
  await db.collection(COL.plans).doc(`${orgId}__${week}`).set({ orgId, week, text: out.text, createdAtMs: Date.now() });
  return { week, text: out.text, spend: ctx.spend, proposed: ctx.proposed };
}

export async function getPlan(db, orgId, week = weekKey()) {
  const snap = await db.collection(COL.plans).doc(`${orgId}__${week}`).get();
  return snap.exists ? { week, text: snap.data().text, createdAtMs: snap.data().createdAtMs } : { week, text: '' };
}

/**
 * Nightly memory lessons. Fable reads what happened since `sinceMs` — the chats and what the human
 * approved or rejected, with his notes — and proposes at most five durable lessons. Everything it
 * proposes lands `proposed`; nothing reaches the agent without a human. Returns zero spend and no
 * model call when there was no activity.
 */
export async function distill({ db, orgId, keys, fetchNumbers, profile, sinceMs = Date.now() - 24 * 3600 * 1000 }) {
  const ctx = newCtx({ db, orgId, keys, fetchNumbers, profile });
  ctx.memorySource = 'distiller';
  const [chats, drafts, memories] = await Promise.all([
    db.collection(COL.chats).where('orgId', '==', orgId).get(),
    listDrafts(db, orgId, { limit: 200 }),
    listMemories(db, orgId, ['approved', 'rejected', 'proposed', 'forgotten']),
  ]);
  const talk = chats.docs
    .flatMap((d) => JSON.parse(d.data().transcriptJson || '[]'))
    .filter((m) => (m.atMs || 0) >= sinceMs)
    .map((m) => `${m.role === 'user' ? 'He' : 'Assistant'}: ${m.text}`)
    .join('\n')
    .slice(0, 24000);
  const decided = drafts
    .filter((d) => (d.decidedAtMs || 0) >= sinceMs)
    .map((d) => `[${d.status}] ${d.channel}${d.town ? `, ${d.town}` : ''}, ${d.language}. Check score ${d.check?.score ?? 'n/a'}. His note: ${d.note || '(none)'}\n${String(d.finalBody || d.body).slice(0, 500)}`)
    .join('\n\n')
    .slice(0, 12000);
  if (!talk && !decided) return { proposed: [], spend: ctx.spend, skipped: 'no-activity' };

  const system = [
    'You keep the long-term memory for a marketing assistant that works for a Tamil Nadu real-estate marketplace.',
    'From the activity below, pick out durable lessons: things that will still be true and useful next month. Good lessons are specific (a town, a format, a phrasing he rejects, a rule about how the business works). Skip one-off tasks, anything already on file, and anything you are guessing at.',
    'Call propose_memory once per lesson, at most five. If nothing qualifies, propose nothing and say so in one line. A human approves each one before it is ever used.',
  ].join('\n');
  const onFile = memories.map((m) => `- (${m.status}) ${m.text}`).join('\n').slice(0, 8000);
  const ask = `Already on file, including rejected ones that must not be proposed again:\n${onFile || '(nothing yet)'}\n\nConversations:\n${talk || '(none)'}\n\nDrafts he decided on:\n${decided || '(none)'}`;
  const out = await fableLoop(ctx, { system, messages: [{ role: 'user', content: ask }], effort: 'medium', maxTokens: 4000, tools: TOOLS.filter((t) => t.name === 'propose_memory'), what: 'distill' });
  return { proposed: ctx.proposed, note: out.text, spend: ctx.spend };
}
