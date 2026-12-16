// The Studio callable's actions against an in-memory Firestore and a fake bucket: who can do what,
// feature switches, the library (numbers, defaults, soft delete), keys shown once, write-only app
// secrets, own-org-only connect, billing and the cost breakdown, team without Bosun operators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fakeDb } from '../publish/fakes.mjs';
import { runStudioAction } from '../../utils/studio/actions.js';
import { recordMedia, costBreakdown, monthKey } from '../../utils/studio/library.js';

const KEY = crypto.randomBytes(32);
const NOW = Date.UTC(2026, 11, 16, 6, 0, 0);
const ENV = { PUBLISH_BASE_URL: 'https://bosun.example' };

function fakeStorage() {
  const files = new Map();
  return {
    files,
    put(path, bytes, contentType) { files.set(path, { bytes, contentType }); },
    async stat(p) { return files.get(p) || null; },
    async move(from, to) { files.set(to, files.get(from)); files.delete(from); return { url: `https://files/${to}` }; },
  };
}

async function setup() {
  const db = fakeDb();
  const storage = fakeStorage();
  await db.collection('organisations').doc('orca').set({
    name: 'Orcatek', balance: 4200,
    features: { studio: true, media: true, voices: true, backgrounds: true, apiKeys: true, publish: true, shots: true, billing: true, team: true },
  });
  await db.collection('organisations').doc('mv').set({ name: 'MaadiVeedu', balance: 5112, sourcing: { enabled: true, webhookUrl: 'https://mv/hook', buyerLane: true } });
  await db.collection('users').doc('mem').set({ email: 'mem@orca.in', orgIds: ['orca'], activeOrgId: 'orca' });
  await db.collection('users').doc('own').set({ email: 'own@orca.in', orgIds: ['orca'], orgRoles: { orca: 'owner' } });
  await db.collection('users').doc('fin').set({ email: 'fin@orca.in', orgIds: ['orca'], canViewInvoices: true });
  await db.collection('users').doc('op').set({ email: 'vinodhec@gmail.com', orgIds: ['mv', 'orca'], activeOrgId: 'mv' });
  await db.collection('users').doc('mvu').set({ email: 'a@mv.in', orgIds: ['mv'], orgRoles: { mv: 'admin' } });
  const deps = { db, storage, key: () => KEY, env: ENV, now: () => NOW };
  const as = (uid, email) => (data) => runStudioAction(deps, { uid, token: { email } }, data);
  return { db, storage, deps, mem: as('mem', 'mem@orca.in'), own: as('own', 'own@orca.in'), fin: as('fin', 'fin@orca.in'), op: as('op', 'vinodhec@gmail.com'), mvu: as('mvu', 'a@mv.in') };
}

test('overview: tabs from feature switches; billing figures only for managers / invoice viewers', async () => {
  const { db, mem, own, mvu } = await setup();
  await db.collection('invoices').doc('i1').set({ orgId: 'orca', number: 'SW/2026-27/0040', issuedAtMs: NOW - 1e6, payableInr: 6490, paidInr: 0 });
  await db.collection('invoices').doc('i2').set({ orgId: 'orca', number: 'SW/2026-27/0037', issuedAtMs: NOW - 9e8, payableInr: 6490, paidInr: 6490 });
  await recordMedia(db, { orgId: 'orca', kind: 'shot', title: 'a', createdAtMs: NOW - 1000, source: { type: 'shot', id: 's1' } });
  await recordMedia(db, { orgId: 'orca', kind: 'shot', title: 'old', createdAtMs: Date.UTC(2026, 9, 1), source: { type: 'shot', id: 's0' } });
  const m = await mem({ action: 'overview' });
  assert.equal(m.role, 'member');
  assert.equal(m.can_see_billing, false);
  assert.equal(m.wallet, undefined);
  assert.deepEqual(m.media, { this_month: 1, total: 2, last_at_ms: NOW - 1000 });
  assert.ok(m.on.includes('shots') && !m.on.includes('sourcing') && !m.on.includes('reels'));
  const o = await own({ action: 'overview' });
  assert.deepEqual(o.wallet, { balance_inr: 4200, stop_below_inr: 700 });
  assert.deepEqual(o.invoices, { pending: 1, pending_inr: 6490, pending_numbers: ['SW/2026-27/0040'] });
  // MaadiVeedu has no features map: today's lanes stay on, publish stays off.
  const v = await mvu({ action: 'overview' });
  assert.equal(v.features.reels, true);
  assert.equal(v.features.sourcing, true);
  assert.equal(v.features.publish, false);
  await assert.rejects(mvu({ action: 'keys.list' }), (e) => e.details?.code === 'FEATURE_DISABLED' && e.details.feature === 'apiKeys');
  await assert.rejects(mvu({ action: 'overview', orgId: 'orca' }), (e) => e.details?.code === 'NOT_MEMBER');
  await assert.rejects(mem({ action: 'nope' }), /Unknown action/);
});

test('library: members upload (numbered from 11, type/size checked); managers set defaults and delete; numbers never reused', async () => {
  const { db, storage, mem, own } = await setup();
  storage.put('studio-uploads/orca/mem/t.mp3', 2_000_000, 'audio/mpeg');
  const a = await mem({ action: 'asset.add', kind: 'music', uploadPath: 'studio-uploads/orca/mem/t.mp3', name: 'Our theme', durationSec: 21.43 });
  assert.equal(a.number, 11);
  assert.ok(storage.files.has(`studio/orca/music/${a.id}.mp3`));
  assert.ok(!storage.files.has('studio-uploads/orca/mem/t.mp3'));
  // Someone else's staging folder, wrong type, too big.
  storage.put('studio-uploads/orca/own/x.mp3', 10, 'audio/mpeg');
  await assert.rejects(mem({ action: 'asset.add', kind: 'music', uploadPath: 'studio-uploads/orca/own/x.mp3' }), (e) => e.field === 'uploadPath');
  storage.put('studio-uploads/orca/mem/p.gif', 10, 'image/gif');
  await assert.rejects(mem({ action: 'asset.add', kind: 'background', uploadPath: 'studio-uploads/orca/mem/p.gif' }), /JPEG, PNG or WebP/);
  storage.put('studio-uploads/orca/mem/big.mp3', 11 * 1024 * 1024, 'audio/mpeg');
  await assert.rejects(mem({ action: 'asset.add', kind: 'music', uploadPath: 'studio-uploads/orca/mem/big.mp3' }), /too big/);
  storage.put('studio-uploads/orca/mem/f.png', 300_000, 'image/png');
  const bg = await mem({ action: 'asset.add', kind: 'background', uploadPath: 'studio-uploads/orca/mem/f.png', name: 'Lamp', palette: 'charcoal' });
  assert.equal(bg.number, 11); // numbered per kind

  await assert.rejects(mem({ action: 'defaults.set', music: { default: 11 } }), (e) => e.details?.code === 'MANAGER_ONLY');
  await own({ action: 'defaults.set', music: { default: 11, breakingDefault: 'none' }, background: { default: 11 }, voices: { female: 4, male: 5, default: 'male' } });
  const org = db.raw('organisations', 'orca');
  assert.deepEqual(org.studio.voices, { female: 4, male: 5, default: 'male' });
  assert.equal(org.studio.music.default, 11);
  assert.equal(org.studio.music.breakingDefault, null);
  await assert.rejects(own({ action: 'defaults.set', voices: { female: 5 } }), /not a female voice/);
  await assert.rejects(own({ action: 'defaults.set', music: { default: 99 } }), /not in your library/);

  let cat = await mem({ action: 'catalogue' });
  assert.equal(cat.music_default, 11);
  assert.equal(cat.music_breaking_default, null);
  assert.equal(cat.voice_defaults.default, 'male');
  assert.ok(!JSON.stringify(cat).includes('storagePath'));
  assert.equal(cat.upload_prefix, 'studio-uploads/orca/mem/');

  await assert.rejects(mem({ action: 'asset.delete', id: a.id }), (e) => e.details?.code === 'MANAGER_ONLY');
  await own({ action: 'asset.delete', id: a.id });
  cat = await mem({ action: 'catalogue' });
  assert.equal(cat.music_default, 2); // back to the built-in default
  assert.ok(!cat.music.some((m) => m.number === 11));
  storage.put('studio-uploads/orca/mem/t2.mp3', 1000, 'audio/mpeg');
  assert.equal((await mem({ action: 'asset.add', kind: 'music', uploadPath: 'studio-uploads/orca/mem/t2.mp3' })).number, 12);
  const acts = (await mem({ action: 'activity' })).items.map((i) => i.detail);
  assert.ok(acts.includes('Music 11 removed'));
});

test('access keys: managers create (shown once) and revoke; members only see prefixes', async () => {
  const { db, mem, own } = await setup();
  await assert.rejects(mem({ action: 'keys.create', label: 'CMS' }), (e) => e.details?.code === 'MANAGER_ONLY');
  const k = await own({ action: 'keys.create', label: 'Newsroom CMS' });
  assert.match(k.api_key, /^bpub_/);
  assert.equal(k.shown_once, true);
  const list = await mem({ action: 'keys.list' });
  assert.equal(list.keys.length, 1);
  assert.equal(list.rate_limit_per_minute, 60);
  assert.ok(!JSON.stringify(list).includes(k.api_key));
  assert.equal([...db.docs.values()].find((d) => d.keyId === k.key_id).createdBy, 'own@orca.in');
  await own({ action: 'keys.revoke', keyId: k.key_id });
  assert.equal((await mem({ action: 'keys.list' })).keys[0].active, false);
  await assert.rejects(own({ action: 'keys.revoke', keyId: 'nope' }), (e) => e.code === 'not-found');
  await assert.rejects(own({ action: 'keys.create', label: ' ' }), (e) => e.details?.field === 'label');
});

test('accounts: app secret is write-only; connect is for the caller\'s own org only', async () => {
  const { db, mem, own } = await setup();
  await assert.rejects(own({ action: 'accounts.connect', platform: 'x' }), /Add your X app keys first/);
  await assert.rejects(mem({ action: 'accounts.setApp', platform: 'x', clientId: 'id', clientSecret: 's' }), (e) => e.details?.code === 'MANAGER_ONLY');
  await own({ action: 'accounts.setApp', platform: 'x', clientId: 'cid-123', clientSecret: 'super-secret-value' });
  const view = await mem({ action: 'accounts' });
  assert.ok(!JSON.stringify(view).includes('super-secret-value'));
  assert.deepEqual(view.platforms.find((p) => p.platform === 'x'), { platform: 'x', name: 'X', app_configured: true, client_id: 'cid-123', connected: false });
  // Stored encrypted in the vault, not on the org doc.
  assert.ok(!JSON.stringify(db.raw('organisations', 'orca')).includes('super-secret-value'));
  assert.ok(!JSON.stringify(db.raw('orgSecrets', 'orca')).includes('super-secret-value'));
  const r = await own({ action: 'accounts.connect', platform: 'x', orgId: 'orca', org_id: 'mv' });
  const state = new URL(r.authorize_url).searchParams.get('state');
  assert.equal(db.raw('publishOauthStates', state).orgId, 'orca');
  assert.equal(new URL(r.authorize_url).searchParams.get('client_id'), 'cid-123');
});

test('MaadiVeedu: sourcing lanes and runs, signing secret status and manager-only rotate', async () => {
  const { db, mvu, op, own } = await setup();
  await db.collection('orgSecrets').doc('mv').set({ sourcing: { secret: 'old-secret', updatedAt: NOW - 5000 } });
  await db.collection('sourcingRuns').doc('r1').set({ orgId: 'mv', trigger: 'cron', startedAt: NOW - 3600e3, relayed: 4, amountInr: 120, targets: [{ locality: 'Panjappur' }] });
  await db.collection('sourcingRuns').doc('r2').set({ orgId: 'mv', trigger: 'buyer-cron', startedAt: NOW - 600e3, relayed: 2, amountInr: 40, targets: [] });
  await db.collection('sourcingRuns').doc('r3').set({ orgId: 'orca', trigger: 'cron', startedAt: NOW, relayed: 9 });
  const s = await mvu({ action: 'sourcing' });
  assert.deepEqual(s.runs.map((r) => r.id), ['r2', 'r1']);
  assert.deepEqual(s.lanes.map((l) => [l.key, l.on, l.last_run_ms]), [['supply', true, NOW - 3600e3], ['buyers', true, NOW - 600e3], ['buyerChecks', false, null]]);
  const acc = await mvu({ action: 'accounts' });
  assert.deepEqual(acc.signing_secret, { set: true, rotated_at_ms: NOW - 5000 });
  assert.equal(acc.publish_on, false);
  assert.ok(!JSON.stringify(acc).includes('old-secret'));
  await assert.rejects(mvu({ action: 'signing.rotate' }), (e) => e.details?.field === 'confirm');
  const r = await mvu({ action: 'signing.rotate', confirm: 'ROTATE' });
  assert.match(r.secret, /^[0-9a-f]{64}$/);
  assert.equal(db.raw('orgSecrets', 'mv').sourcing.secret, r.secret);
  // Orcatek uses no signed requests (no sourcing, reels or Call Point): nothing to rotate.
  await assert.rejects(own({ action: 'signing.rotate', confirm: 'ROTATE' }), (e) => e.details?.code === 'FEATURE_DISABLED');
  assert.equal((await own({ action: 'accounts' })).signing_secret, null);
  // The operator is a member of both orgs and switches with orgId.
  assert.equal((await op({ action: 'overview', orgId: 'orca' })).org.name, 'Orcatek');
  assert.equal((await op({ action: 'overview' })).org.name, 'MaadiVeedu');
});

test('billing and cost breakdown: invoice viewers and managers only; by service and IST month from the meter log + ledger', async () => {
  const { db, mem, fin, own } = await setup();
  await db.collection('invoices').doc('i1').set({ orgId: 'orca', number: 'SW/1', issuedAtMs: NOW - 1e6, payableInr: 590, paidInr: 0 });
  await db.collection('invoices').doc('i2').set({ orgId: 'mv', number: 'SW/2', issuedAtMs: NOW - 1e6, payableInr: 590 });
  const meter = (id, service, pricePaise, at, extra = {}) => db.collection('usage_meter_log').doc(id).set({ orgId: 'orca', service, idempotencyKey: id, qty: 1, pricePaise, createdAt: at, ...extra });
  await meter('m1', 'news_shot', 1500, NOW - 1000);
  await meter('m2', 'news_shot', 1700, NOW - 2000);
  await meter('m3', 'reel_photo', 2500, Date.UTC(2026, 10, 30, 20, 0)); // 1 Dec IST
  await meter('m4', 'reel_photo', 2500, NOW - 3000, { waived: true });
  await meter('m5', 'news_shot', 1500, Date.UTC(2025, 0, 1)); // outside the window
  await meter('m6', 'news_shot', 3600, NOW - 2500, { waived: true, freeTrial: true }); // a free trial video
  await db.collection('transactions').doc('t1').set({ orgId: 'orca', type: 'debit', kind: 'sourcing', amount: 35.5, count: 3, description: 'Sourcing run (3 listings)', createdAt: NOW - 5000 });
  await db.collection('transactions').doc('t3').set({ orgId: 'orca', type: 'debit', kind: 'design', amount: 0, createdAt: NOW - 5000 }); // no description: plain name, not the raw kind
  await db.collection('transactions').doc('t2').set({ orgId: 'orca', type: 'debit', kind: 'reel_photo', amount: 25, createdAt: NOW - 5000 }); // already in the meter log
  await assert.rejects(mem({ action: 'billing' }), (e) => e.details?.code === 'BILLING_ONLY');
  const b = await fin({ action: 'billing' });
  assert.deepEqual(b.pending.map((i) => i.number), ['SW/1']);
  assert.equal(b.wallet.balance_inr, 4200);
  const c = await own({ action: 'costs', months: 3 });
  assert.equal(c.total_paise, 1500 + 1700 + 2500 + 3550);
  const shots = c.services.find((s) => s.key === 'news_shot');
  assert.deepEqual([shots.count, shots.paise], [2, 3200]);
  assert.deepEqual(c.services.find((s) => s.key === 'reel_photo').count, 2);
  assert.ok(c.services.every((s) => !/cost-plus/i.test(s.label)));
  assert.equal(c.services.find((s) => s.key === 'sourcing').label, 'Property sourcing — leads found');
  assert.equal(c.services.find((s) => s.key === 'design').label, 'Design work');
  const trial = c.services.find((s) => s.key === 'free_trial');
  assert.deepEqual([trial.label, trial.count, trial.paise], ['Free trial videos', 1, 0]);
  assert.deepEqual(c.by_month.map((m) => [m.month, m.total_paise]), [['2026-12', 1500 + 1700 + 2500 + 3550]]);
  assert.equal(monthKey(Date.UTC(2026, 10, 30, 20, 0)), '2026-12');
});

test('team: roles shown; Bosun operators hidden from customers, visible to operators', async () => {
  const { mem, op } = await setup();
  const t = await mem({ action: 'team' });
  assert.deepEqual(t.members.map((m) => [m.email, m.role]), [['fin@orca.in', 'member'], ['mem@orca.in', 'member'], ['own@orca.in', 'owner']]);
  const all = await op({ action: 'team', orgId: 'orca' });
  assert.ok(all.members.some((m) => m.email === 'vinodhec@gmail.com' && m.bosun === true));
});
