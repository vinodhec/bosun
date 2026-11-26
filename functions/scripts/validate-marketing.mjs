/**
 * Marketing agent checks.
 *
 *   node scripts/validate-marketing.mjs            pure checks (pricing, cap, cost maths) — no network
 *   node scripts/validate-marketing.mjs --live     end-to-end against the Firestore EMULATOR with real
 *                                                  model calls. Refuses to run without FIRESTORE_EMULATOR_HOST.
 *
 * --live needs: ANTHROPIC_API_KEY, MKT_OPENAI_KEY, MKT_DATA_URL + MKT_TEST_SECRET (a numbers endpoint
 * that verifies the same signature the customer platform does). Optional MKT_GEMINI_KEY, MKT_OPENAI_MODEL.
 */
import assert from 'node:assert/strict';
import {
  marketingChargePaise, marketingCapState, marketingActionAllowed, MARKETING_MONTHLY_CAP_PAISE,
  ANTHROPIC_GST_RATE,
} from '../shared/billing.js';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  ok   ${name}${extra ? `  — ${extra}` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${name}${extra ? `  — ${extra}` : ''}`); }
};
const rupees = (p) => `₹${(p / 100).toFixed(2)}`;

console.log('Pure checks');
{
  const r = 90;
  const one = marketingChargePaise({ bosunKeyCostUsd: 1 }, { rate: r });
  ok('our key: twice the cost plus GST once', one === Math.ceil(1 * (2 + ANTHROPIC_GST_RATE) * r * 100), rupees(one));
  const byok = marketingChargePaise({ byokCostUsd: 1 }, { rate: r });
  ok('their key: 1x of what their provider charged', byok === Math.ceil(r * 100), rupees(byok));
  ok('both add up', marketingChargePaise({ bosunKeyCostUsd: 1, byokCostUsd: 1 }, { rate: r }) >= one + byok - 1);
  ok('nothing spent, nothing charged', marketingChargePaise({}) === 0 && marketingChargePaise({ bosunKeyCostUsd: -5 }) === 0);
  ok('cap is ₹3,000', MARKETING_MONTHLY_CAP_PAISE === 300000);
  ok('79% is ok', marketingCapState(0.79 * 300000).state === 'ok');
  ok('80% is degraded', marketingCapState(0.8 * 300000).state === 'degraded');
  ok('100% is stopped', marketingCapState(300000).state === 'stopped' && marketingCapState(999999).percent === 100);
  ok('degraded allows only the weekly plan', marketingActionAllowed('degraded', 'weekly_plan') && !marketingActionAllowed('degraded', 'chat') && !marketingActionAllowed('degraded', 'draft'));
  ok('stopped allows nothing', !marketingActionAllowed('stopped', 'weekly_plan') && !marketingActionAllowed('stopped', 'chat'));
  const M = await import('../utils/marketingAgent.js');
  ok('Fable cost maths', Math.abs(M.fableCostUsd({ input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 }) - 58.2) < 1e-9);
  ok('OpenAI cached input at 0.1x', Math.abs(M.openaiCostUsd('gpt-6.1-terra', { input_tokens: 1e6, output_tokens: 0, input_tokens_details: { cached_tokens: 1e6 } }) - 0.1) < 1e-9);
  ok('unknown customer model costed at the dearest rate', M.openaiCostUsd('mystery', { input_tokens: 0, output_tokens: 1e6 }) === 10);
  const sys = M.buildSystemPrompt({ profile: {}, coreMemories: [{ text: 'Plots outperform flats in Erode.' }], decisions: [{ number: 2, status: 'active', text: 'Tanglish first.', atMs: Date.now() }, { number: 1, status: 'overruled', text: 'English only.', atMs: Date.now() }] });
  ok('prompt carries approved lessons and active decisions only', sys.includes('Plots outperform') && sys.includes('#2') && !sys.includes('English only'));
  ok('prompt never mentions the vendor or pricing', !/bosun|multiplier|anthropic|openai|gemini/i.test(sys));
}

if (!process.argv.includes('--live')) {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// ── Live, on the emulator ───────────────────────────────────────────────────────────────────────
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('Refusing --live without FIRESTORE_EMULATOR_HOST: this test writes org, wallet and usage rows.');
  process.exit(2);
}
for (const k of ['ANTHROPIC_API_KEY', 'MKT_OPENAI_KEY', 'MKT_DATA_URL', 'MKT_TEST_SECRET']) assert.ok(process.env[k], `${k} missing`);

const { initializeApp } = await import('firebase-admin/app');
const { getFirestore } = await import('firebase-admin/firestore');
initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-marketing' });
const db = getFirestore();
const { handleMarketing, settleMarketing, marketingAgent, platformNumbers, monthKey } = await import('../handlers/marketingAgent.js');
const { signPayload } = await import('../utils/sourcing.js');

const ORG = 'testorg';
const SECRET = process.env.MKT_TEST_SECRET;
const orgRef = db.collection('organisations').doc(ORG);
await orgRef.set({
  name: 'Test org', balance: 500,
  marketing: { enabled: true, dataUrl: process.env.MKT_DATA_URL, profile: { adBudget: 'a test budget of ₹7,500 a month, not yet approved for any channel.' } },
});
await db.collection('orgSecrets').doc(ORG).set({
  sourcing: { secret: SECRET },
  marketing: { openaiKey: process.env.MKT_OPENAI_KEY, openaiModel: process.env.MKT_OPENAI_MODEL || '', geminiKey: process.env.MKT_GEMINI_KEY || '' },
});

const ledger = [];
const call = async (body) => {
  const t = Date.now();
  const before = (await orgRef.get()).data();
  const out = await handleMarketing({ db, body: { orgId: ORG, staff: 'Vignesh', ...body } });
  const after = (await orgRef.get()).data();
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  return { ...out, secs, debit: before.balance - after.balance };
};
const meterRow = async (action, key) => (await db.collection('usage_meter_log').doc(`${ORG}:marketing_agent:${action}:${key}`).get()).data();
const note = (label, row, secs) => {
  if (!row) return;
  ledger.push({ label, ...row, secs });
  console.log(`       cost: ours $${row.bosunKeyCostUsd.toFixed(4)}, theirs $${row.byokCostUsd.toFixed(4)} → charged ${rupees(row.pricePaise)} in ${secs}s  [${row.calls.map((c) => `${c.what}:${c.model}`).join(', ')}]`);
};
const show = (t) => console.log(String(t).split('\n').map((l) => `       | ${l}`).join('\n'));

console.log('\nLive: numbers endpoint');
const truth = await platformNumbers({ orgId: ORG, dataUrl: process.env.MKT_DATA_URL, secret: SECRET })({ report: 'overview', days: 7, town: '' });
const realNow = truth.thisWindow.realBuyerEnquiries;
ok('signed numbers call works', Number.isFinite(realNow), `real buyer enquiries, 7 days: ${realNow}`);
let refused = false;
try { await platformNumbers({ orgId: ORG, dataUrl: process.env.MKT_DATA_URL, secret: 'wrong' })({ report: 'overview', days: 7 }); } catch { refused = true; }
ok('numbers endpoint refuses a bad signature', refused);

console.log('\nLive: HTTP auth on the endpoint');
{
  const fake = (body, headers) => new Promise((resolve) => {
    const raw = JSON.stringify(body);
    const req = { method: 'POST', rawBody: Buffer.from(raw), body, get: (h) => headers[h.toLowerCase()], headers };
    const res = { code: 200, status(c) { this.code = c; return this; }, json(j) { resolve({ code: this.code, json: j }); }, set() { return this; }, setHeader() {}, getHeader() {}, on() {}, end() { resolve({ code: this.code }); } };
    marketingAgent(req, res);
  });
  const body = { orgId: ORG, action: 'status' };
  const bad = await fake(body, { 'x-bosun-signature': 'sha256=00', 'x-bosun-timestamp': String(Date.now()) });
  ok('unsigned request is refused', bad.code === 401);
  const s = signPayload(SECRET, JSON.stringify(body));
  const good = await fake(body, { 'x-bosun-signature': s.signature, 'x-bosun-timestamp': s.timestamp });
  ok('signed request is accepted', good.code === 200 && good.json.status.state === 'ok', JSON.stringify(good.json.status));
  ok('status shows a percentage and the cap only', Object.keys(good.json.status).sort().join() === 'capInr,month,percent,state');
}

console.log('\nLive: memory and decisions (no AI)');
const mem = await call({ action: 'memory_add', text: 'Always write the town name in the first line of a post.', shelf: 'core' });
ok('staff lesson is approved on arrival', mem.json.status === 'approved');
const dec1 = await call({ action: 'decision_add', text: 'Posts go out in Tanglish first, English second.' });
const dec2 = await call({ action: 'decision_add', text: 'Posts go out in Tamil script first for towns outside Chennai and Coimbatore.', overrules: dec1.json.number });
const decs = (await call({ action: 'decisions' })).json.decisions;
ok('decisions are numbered and an overruled one stays on file', dec2.json.number === 2 && decs.find((d) => d.number === 1).status === 'overruled' && decs.length === 2);
ok('bookkeeping costs nothing', mem.debit === 0 && dec1.debit === 0);

console.log('\nLive: everyday chat on the customer key');
const q1 = await call({ action: 'chat', chatId: 'c1', turnId: 't1', message: 'How many real buyer enquiries did we get in the last 7 days, and which towns gave the most?' });
show(q1.json.reply);
ok('quick chat answers', q1.status === 200 && q1.json.mode === 'quick');
ok('it states the real figure from the platform', String(q1.json.reply).includes(String(realNow)), `expects ${realNow}`);
note('quick chat (numbers)', await meterRow('chat', 'c1.t1'), q1.secs);
const usage1 = (await db.collection('marketing_usage').doc(`${ORG}__${monthKey()}`).get()).data();
const q1b = await call({ action: 'chat', chatId: 'c1', turnId: 't1', message: 'How many real buyer enquiries did we get in the last 7 days, and which towns gave the most?' });
const usage1b = (await db.collection('marketing_usage').doc(`${ORG}__${monthKey()}`).get()).data();
ok('a retried turn replays the stored answer and is not charged again', q1b.json.replay === true && q1b.json.reply === q1.json.reply && usage1b.billedPaise === usage1.billedPaise && q1b.debit === 0);

console.log('\nLive: a draft asked for in chat (writer + blind second check)');
const q2 = await call({ action: 'chat', chatId: 'c1', turnId: 't2', message: 'Write me one Instagram post in Tanglish for plots in Coimbatore.' });
show(q2.json.reply);
const drafts1 = (await call({ action: 'drafts' })).json.drafts;
ok('the draft is saved pending', drafts1.length >= 1 && drafts1[0].status === 'pending', `${drafts1.length} draft(s)`);
ok('one post asked for, one draft saved', drafts1.length === 1, `${drafts1.length} draft(s)`);
if (drafts1[0]) {
  console.log(`       second check: ${drafts1[0].check.verdict}, score ${drafts1[0].check.score}, by ${drafts1[0].check.model}`);
  (drafts1[0].check.problems || []).forEach((p) => console.log(`         - ${p}`));
  ok('the second check ran on a different model from the writer', drafts1[0].check.model && drafts1[0].check.model !== drafts1[0].writerModel);
  ok('house lesson applied: town in the first line', /coimbatore|kovai/i.test(String(drafts1[0].body).split('\n').slice(0, 2).join(' ')));
}
note('quick chat (draft)', await meterRow('chat', 'c1.t2'), q2.secs);

console.log('\nLive: "think harder" on Fable');
const q3 = await call({ action: 'chat', chatId: 'c1', turnId: 't3', mode: 'deep', message: 'We have a ₹7,500 ad test budget for one month. Looking at the last 28 days, which one town and which kind of property should the test go to, and what would make you change your mind?' });
show(q3.json.reply);
ok('deep chat answers', q3.status === 200 && q3.json.mode === 'deep' && String(q3.json.reply).length > 200);
ok('it treats ad spend as the founder\'s call', /founder/i.test(q3.json.reply));
note('deep chat #1', await meterRow('chat', 'c1.t3'), q3.secs);
const q4 = await call({ action: 'chat', chatId: 'c1', turnId: 't4', message: 'ok. one line: which town did you pick?' });
show(q4.json.reply);
note('quick follow-up', await meterRow('chat', 'c1.t4'), q4.secs);
const q5 = await call({ action: 'chat', chatId: 'c1', turnId: 't5', mode: 'deep', message: 'Vignesh says owners in that town rarely pick up calls from buyers. Does that change the plan? Remember this if it matters.' });
show(q5.json.reply);
ok('second deep turn replays the stored thread (thinking blocks intact) without an API error', q5.status === 200 && String(q5.json.reply).length > 80);
note('deep chat #2', await meterRow('chat', 'c1.t5'), q5.secs);

console.log('\nLive: memory approval loop');
let mems = (await call({ action: 'memories' })).json.memories;
const proposed = mems.filter((m) => m.status === 'proposed');
ok('the agent proposed a lesson and it is waiting, not active', proposed.length >= 1, proposed.map((m) => m.text).join(' | ').slice(0, 300));
if (proposed[0]) {
  await call({ action: 'memory_decide', id: proposed[0].id, decision: 'reject' });
  const M = await import('../utils/marketingAgent.js');
  const again = await M.proposeMemory(db, ORG, { text: proposed[0].text, shelf: 'extended', why: 'retry' });
  ok('a rejected lesson cannot be proposed again', again.duplicate === true && again.status === 'rejected');
}

console.log('\nLive: human decides a draft, then nightly lessons');
if (drafts1[0]) {
  const d = await call({ action: 'draft_decide', id: drafts1[0].id, decision: 'reject', note: 'Too many hashtags and it sounds like an ad. We never use the word "dream". Keep it to 3 hashtags.' });
  ok('draft decision recorded', d.json.ok === true && d.debit === 0);
}
const dist = await call({ action: 'distill', runKey: 'night1' });
ok('distiller ran', dist.status === 200, `${(dist.json.proposed || []).length} lesson(s) proposed`);
mems = (await call({ action: 'memories' })).json.memories;
mems.filter((m) => m.status === 'proposed').forEach((m) => console.log(`       proposed (${m.source}, ${m.shelf}): ${m.text}`));
ok('distiller lessons wait for approval', mems.filter((m) => m.source === 'distiller').every((m) => m.status === 'proposed'));
note('nightly lessons', await meterRow('distill', 'night1'), dist.secs);
const firstNew = mems.find((m) => m.status === 'proposed');
if (firstNew) {
  await call({ action: 'memory_decide', id: firstNew.id, decision: 'approve', shelf: 'core' });
  await call({ action: 'chat', chatId: 'c2', turnId: 't1', message: 'hi' });
  const sys = (await db.collection('marketing_chats').doc(`${ORG}__c2`).get()).data().system;
  ok('an approved lesson reaches the next conversation', sys.includes(firstNew.text));
  note('quick chat (hi)', await meterRow('chat', 'c2.t1'), '-');
}

console.log('\nLive: weekly plan');
const plan = await call({ action: 'weekly_plan', runKey: 'r1' });
show(plan.json.text);
ok('weekly plan written and stored', plan.status === 200 && /monday/i.test(plan.json.text) && (await call({ action: 'plan_get' })).json.plan.text === plan.json.text);
note('weekly plan', await meterRow('weekly_plan', `${plan.json.week}.r1`), plan.secs);

console.log('\nLive: direct draft');
const dd = await call({ action: 'draft', draftKey: 'd1', brief: { channel: 'whatsapp_status', town: 'Salem', topic: 'Buyers are asking for houses in Salem and we have very few listed', angle: 'Ask owners in Salem to list; use the request count if the facts support it', language: 'tamil' } });
show(dd.json.body);
ok('direct draft works, Tamil script', dd.status === 200 && /[஀-௿]/.test(dd.json.body || ''), `check ${dd.json.check?.verdict} ${dd.json.check?.score}`);
note('direct draft', await meterRow('draft', 'd1'), dd.secs);

console.log('\nLive: money');
{
  const rows = (await db.collection('usage_meter_log').where('orgId', '==', ORG).get()).docs.map((d) => d.data());
  const sum = rows.reduce((s, r) => s + r.pricePaise, 0);
  const usage = (await db.collection('marketing_usage').doc(`${ORG}__${monthKey()}`).get()).data();
  const org = (await orgRef.get()).data();
  const txs = (await db.collection('transactions').where('orgId', '==', ORG).get()).docs.map((d) => d.data());
  const debited = txs.reduce((s, t) => s + t.amount, 0);
  ok('month usage equals the sum of the meter rows', usage.billedPaise === sum, `${rupees(sum)} over ${rows.length} actions`);
  ok('wallet moved by whole rupees and the remainder is held as paise', 500 - org.balance === debited && debited * 100 + org.marketingAccrualPaise === sum, `wallet ₹500 → ₹${org.balance}, carry ${org.marketingAccrualPaise}p`);
  ok('every meter row prices exactly by the shared rule', rows.every((r) => r.pricePaise === marketingChargePaise(r)));
  ok('wallet rows carry no model or vendor name', txs.every((t) => !/fable|claude|gpt|gemini|openai/i.test(t.description)));
  const again = await settleMarketing(db, { orgId: ORG, action: 'draft', key: 'd1', spend: { bosunKeyCostUsd: 1, byokCostUsd: 1, calls: [] } });
  ok('settling the same key twice charges once', again.alreadyBilled === true && again.chargedPaise === 0);
}

console.log('\nLive: gates');
{
  const usageRef = db.collection('marketing_usage').doc(`${ORG}__${monthKey()}`);
  const real = (await usageRef.get()).data().billedPaise;
  await usageRef.update({ billedPaise: 240000 });
  const c = await call({ action: 'chat', chatId: 'c3', turnId: 't1', message: 'hi' });
  ok('at 80% chat is refused with the cap message', c.status === 429 && c.json.error === 'MONTHLY_CAP' && c.json.status.state === 'degraded' && c.debit === 0, JSON.stringify(c.json.status));
  const d = await call({ action: 'draft', draftKey: 'd2', brief: { channel: 'facebook', topic: 'x', angle: 'y', language: 'english' } });
  ok('at 80% drafts are refused', d.status === 429);
  ok('at 80% reading and approving still work', (await call({ action: 'drafts' })).status === 200 && (await call({ action: 'plan_get' })).status === 200);
  await usageRef.update({ billedPaise: 300000 });
  const w = await call({ action: 'weekly_plan', runKey: 'r2' });
  ok('at 100% even the weekly plan stops', w.status === 429 && w.json.status.state === 'stopped' && w.json.status.percent === 100);
  await usageRef.update({ billedPaise: real });
  await orgRef.update({ balance: -1 });
  const low = await call({ action: 'chat', chatId: 'c3', turnId: 't2', message: 'hi' });
  ok('a wallet below zero stops AI work', low.status === 402 && low.json.error === 'LOW_BALANCE');
  await orgRef.update({ balance: 100, billingPaused: ['marketing_agent'] });
  const free = await call({ action: 'chat', chatId: 'c3', turnId: 't3', message: 'hi' });
  const u = (await usageRef.get()).data();
  ok('a paused org is not charged, and the waived amount still counts toward the cap', free.status === 200 && free.debit === 0 && u.waivedPaise > 0 && u.billedPaise === real, `waived ${rupees(u.waivedPaise)}`);
  await orgRef.update({ 'marketing.enabled': false });
  ok('a switched-off org gets nothing', (await call({ action: 'status' })).status === 403);
}

console.log('\nCost per action (measured)');
for (const r of ledger) console.log(`  ${r.label.padEnd(24)} ${rupees(r.pricePaise).padStart(8)}   ours $${r.bosunKeyCostUsd.toFixed(4)}  theirs $${r.byokCostUsd.toFixed(4)}  ${r.secs}s`);
const total = ledger.reduce((s, r) => s + r.pricePaise, 0);
console.log(`  this test run charged the test org ${rupees(total)}; real provider spend ours $${ledger.reduce((s, r) => s + r.bosunKeyCostUsd, 0).toFixed(3)}, theirs $${ledger.reduce((s, r) => s + r.byokCostUsd, 0).toFixed(4)}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
