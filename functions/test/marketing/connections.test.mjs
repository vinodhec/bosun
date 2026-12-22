import test from 'node:test';
import assert from 'node:assert/strict';
import { checkConnections, readConnections, connectFacebookPageToken, CONNECTIONS } from '../../utils/marketingConnections.js';
import { makeAdsClient, ADS_VERSION } from '../../utils/marketingAds.js';
import { FB_VERSION } from '../../utils/publish/facebook.js';
import { IG_VERSION } from '../../utils/publish/instagram.js';
import { fakeFetch, json } from '../publish/fakes.mjs';
import { orgDb, NOW } from './helpers.mjs';

const tokens = { get: async (_o, p) => ({ accessToken: `tok-${p}`, account: { id: p === 'facebook' ? '777' : 'ig1' } }) };
const conn = { ads: { mode: 'dry', adAccountId: '1234' }, whatsapp: { sendUrl: 'https://site.example.com/api/ingest/whatsapp-send' } };

async function setup(c = conn) {
  const db = await orgDb(c);
  await db.collection('orgSecrets').doc('org1').set({ sourcing: { secret: 'shh' } });
  for (const p of ['instagram', 'facebook']) await db.collection('publishTokens').doc(`org1__${p}`).set({ platform: p, needsReconnect: false, account: { id: p === 'facebook' ? '777' : 'ig1' } });
  return db;
}

test('all four connected with only read calls; stored one doc per org', async () => {
  const db = await setup();
  const f = fakeFetch([
    { match: `https://graph.instagram.com/${IG_VERSION}/me`, reply: () => json(200, { user_id: 'ig1', username: 'orgone' }) },
    { match: `https://graph.facebook.com/${FB_VERSION}/777?`, reply: () => json(200, { id: '777', name: 'Org One Homes' }) },
    { match: `https://graph.facebook.com/${ADS_VERSION}/act_1234?`, reply: () => json(200, { id: 'act_1234', account_status: 1, currency: 'INR', spend_cap: '6000000', amount_spent: '0' }) },
    { method: 'POST', match: 'https://site.example.com/api/ingest/whatsapp-send', reply: () => json(200, { ok: true, provider: 'meta', templates: ['a', 'b'] }) },
  ]);
  const adsClient = makeAdsClient({ db, fetch: f, getToken: async () => 'T' });
  const out = await checkConnections('org1', { db, fetch: f, publishTokens: tokens, adsClient, now: () => NOW });
  assert.deepEqual(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.status])), { instagram: 'connected', facebook_page: 'connected', meta_ads: 'connected', whatsapp: 'connected' });
  assert.match(out.whatsapp.detail, /2 approved templates/);
  assert.equal(JSON.parse(f.calls.at(-1).body).action, 'ping');
  assert.ok(f.calls.every((c) => c.method === 'GET' || c.url.startsWith('https://site.example.com')), 'no writes to Meta');
  assert.equal(db.raw(CONNECTIONS, 'org1').meta_ads.status, 'connected');
  assert.equal((await readConnections(db, 'org1')).instagram.checkedAt, NOW);
});

test('not connected and error states', async () => {
  const db = await orgDb({ ads: { mode: 'live', adAccountId: '1234' } });
  await db.collection('publishTokens').doc('org1__instagram').set({ platform: 'instagram', needsReconnect: true, lastError: 'revoked' });
  const f = fakeFetch([
    { match: `https://graph.facebook.com/${ADS_VERSION}/act_1234?`, reply: () => json(200, { account_status: 1, currency: 'INR', spend_cap: '0', amount_spent: '0' }) },
  ]);
  const adsClient = makeAdsClient({ db, fetch: f, getToken: async () => 'T' });
  const out = await checkConnections('org1', { db, fetch: f, publishTokens: tokens, adsClient, now: () => NOW });
  assert.equal(out.instagram.status, 'error'); assert.match(out.instagram.detail, /revoked/);
  assert.equal(out.facebook_page.status, 'not_connected');
  assert.equal(out.meta_ads.status, 'error'); assert.match(out.meta_ads.detail, /spending limit/);
  assert.equal(out.whatsapp.status, 'not_connected');
  const noTok = await checkConnections('org1', { db, fetch: f, publishTokens: tokens, adsClient: makeAdsClient({ db, fetch: f }), now: () => NOW });
  assert.equal(noTok.meta_ads.status, 'not_connected');
});

test('a system-user token is turned into the Page token and stored', async () => {
  const saved = [];
  const f = fakeFetch([
    { match: `https://graph.facebook.com/${FB_VERSION}/me/accounts`, reply: () => json(200, { data: [{ id: '777', name: 'Org One Homes', access_token: 'PAGE' }] }) },
    { match: `https://graph.facebook.com/${FB_VERSION}/777?`, reply: () => json(200, { id: '777', name: 'Org One Homes' }) },
  ]);
  const page = await connectFacebookPageToken({ fetch: f, tokens: { save: async (...a) => saved.push(a) } }, 'org1', { token: 'SYSUSER', pageId: '777' });
  assert.equal(page.id, '777');
  assert.equal(saved[0][1], 'facebook'); assert.equal(saved[0][2].accessToken, 'PAGE');
  assert.match(f.calls[1].url, /access_token=PAGE/);
});
