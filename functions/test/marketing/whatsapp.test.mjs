import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { sendWhatsappTemplate, readWhatsappStatus, WA_DAILY } from '../../utils/marketingWhatsapp.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { orgDb, yes, clock, NOW } from './helpers.mjs';

const URL_ = 'https://site.example.com/api/ingest/whatsapp-send';
const wa = (over = {}) => ({ whatsapp: { mode: 'live', sendUrl: URL_, dailyCap: 100, ...over } });
const input = { opId: 'wa-1', templateName: 'new_listing_alert', language: 'en', parameters: ['2BHK in Erode', 'Rs 45 lakh'], phone: '+91 98765 43210' };

async function db(conn = wa()) {
  const d = await orgDb(conn);
  await d.collection('orgSecrets').doc('org1').set({ sourcing: { secret: 'shh' } });
  return d;
}
const site = (reply = (req) => json(200, { ok: true, opId: JSON.parse(req.body).opId, accepted: 1, skipped: {} })) => fakeFetch([{ method: 'POST', match: URL_, reply }]);

test('mode off refuses, nothing sent', async () => {
  const d = await db({ whatsapp: { sendUrl: URL_, dailyCap: 10 } });
  const f = site();
  assert.equal((await sendWhatsappTemplate(d, 'org1', input, { fetch: f, contentGuard: yes })).code, 'MODE_OFF');
  assert.equal(f.calls.length, 0);
});

test('kill switch refuses', async () => {
  const d = await db({ ...wa(), killSwitch: true });
  assert.equal((await sendWhatsappTemplate(d, 'org1', input, { fetch: site(), contentGuard: yes })).code, 'KILL_SWITCH');
});

test('dry logs the would-be request (phone masked) and sends nothing', async () => {
  const d = await db(wa({ mode: 'dry' }));
  const f = site();
  const r = await sendWhatsappTemplate(d, 'org1', input, { fetch: f });
  assert.equal(r.status, 'dry');
  assert.equal(r.result.wouldPost.payload.template.name, 'new_listing_alert');
  assert.doesNotMatch(JSON.stringify(r.result), /98765/);
  assert.equal(f.calls.length, 0);
});

test('parameters go through contentGuard; a no or a missing guard in live stops the send', async () => {
  const d = await db();
  const f = site();
  let seen;
  const r = await sendWhatsappTemplate(d, 'org1', input, { fetch: f, contentGuard: async (a) => { seen = a; return { ok: false, reason: 'price not verified' }; } });
  assert.equal(r.code, 'CONTENT_REFUSED'); assert.deepEqual(seen.texts, input.parameters);
  assert.equal((await sendWhatsappTemplate(d, 'org1', { ...input, opId: 'wa-2' }, { fetch: f })).code, 'CONTENT_REFUSED');
  assert.equal(f.calls.length, 0);
});

test('live sends one signed request the site can verify', async () => {
  const d = await db();
  const f = site();
  const r = await sendWhatsappTemplate(d, 'org1', input, { fetch: f, contentGuard: yes, now: () => NOW });
  assert.equal(r.status, 'done'); assert.equal(r.result.accepted, 1);
  const c = f.calls[0];
  const ts = c.headers['x-bosun-timestamp'];
  assert.equal(c.headers['x-bosun-signature'], `sha256=${createHmac('sha256', 'shh').update(`${ts}.${c.body}`).digest('hex')}`);
  const body = JSON.parse(c.body);
  assert.deepEqual([body.action, body.opId, body.template.name, body.recipient.phone, body.maxRecipients], ['send', 'wa-1', 'new_listing_alert', '+919876543210', 1]);
});

test('same opId twice sends once', async () => {
  const d = await db();
  const f = site();
  await sendWhatsappTemplate(d, 'org1', input, { fetch: f, contentGuard: yes });
  const again = await sendWhatsappTemplate(d, 'org1', input, { fetch: f, contentGuard: yes });
  assert.equal(again.replay, true); assert.equal(f.calls.length, 1);
});

test('per-day cap: a list send gets only what is left; unused is given back; then refused', async () => {
  const d = await db(wa({ dailyCap: 5 }));
  const now = clock();
  const f = site((req) => json(200, { ok: true, accepted: 3, skipped: { suppressed: 1, no_opt_in: 1 } }));
  const r = await sendWhatsappTemplate(d, 'org1', { ...input, phone: null, listRef: 'buyers_erode', opId: 'l1' }, { fetch: f, contentGuard: yes, now });
  assert.equal(JSON.parse(f.calls[0].body).maxRecipients, 5);
  assert.equal(r.result.accepted, 3);
  assert.equal(d.raw(WA_DAILY, 'org1__2026-12-22').reserved, 3, '2 unused were given back');
  await sendWhatsappTemplate(d, 'org1', { ...input, phone: null, listRef: 'buyers_erode', opId: 'l2' }, { fetch: f, contentGuard: yes, now });
  assert.equal(JSON.parse(f.calls[1].body).maxRecipients, 2);
  const capped = await sendWhatsappTemplate(d, 'org1', { ...input, opId: 'l3' }, { fetch: f, contentGuard: yes, now });
  assert.equal(capped.code, 'DAILY_CAP'); assert.equal(f.calls.length, 2);
  now.advance(24 * 3600 * 1000);
  assert.equal((await sendWhatsappTemplate(d, 'org1', { ...input, opId: 'l4' }, { fetch: f, contentGuard: yes, now })).status, 'done', 'a new IST day resets');
});

test('no cap configured, bad template name or two recipients: refused', async () => {
  const d = await db(wa({ dailyCap: undefined }));
  assert.equal((await sendWhatsappTemplate(d, 'org1', input, { fetch: site(), contentGuard: yes })).code, 'NO_CAP');
  const d2 = await db();
  assert.equal((await sendWhatsappTemplate(d2, 'org1', { ...input, templateName: 'New Listing!' }, { fetch: site(), contentGuard: yes })).code, 'BAD_TEMPLATE');
  assert.equal((await sendWhatsappTemplate(d2, 'org1', { ...input, opId: 'x2', listRef: 'l' }, { fetch: site(), contentGuard: yes })).code, 'BAD_RECIPIENT');
});

test('site 4xx: refused and the reservation is returned; 5xx: failed and kept', async () => {
  const d = await db();
  const r = await sendWhatsappTemplate(d, 'org1', input, { fetch: site(() => json(400, { ok: false, error: 'template not approved' })), contentGuard: yes, now: () => NOW });
  assert.equal(r.code, 'SITE_REFUSED'); assert.match(r.reason, /not approved/);
  assert.equal(d.raw(WA_DAILY, 'org1__2026-12-22').reserved, 0);
  await assert.rejects(() => sendWhatsappTemplate(d, 'org1', { ...input, opId: 'wa-5' }, { fetch: site(() => json(502, { ok: false })), contentGuard: yes, now: () => NOW }), /failed/);
  assert.equal(d.raw(WA_DAILY, 'org1__2026-12-22').reserved, 1);
});

test('status read is signed and returns counts', async () => {
  const d = await db();
  const f = site(() => json(200, { ok: true, counts: { sent: 3, delivered: 2 }, updatedAt: 'x' }));
  const s = await readWhatsappStatus(d, 'org1', 'wa-1', { fetch: f });
  assert.equal(s.counts.delivered, 2); assert.equal(JSON.parse(f.calls[0].body).action, 'status');
});
