#!/usr/bin/env node
// Operator script for the marketing connections (utils/marketingConnections.js, marketingAds.js,
// marketingWhatsapp.js). It uses the same helpers the functions use. No customer is named here;
// every org is passed by id. Run from functions/ with ADC (gcloud auth application-default login)
// and PUBLISH_TOKEN_KEY in env (needed to store or read tokens).
//
// Tokens are read from stdin, never from the command line, so they do not land in shell history:
//   node scripts/marketing-connect.mjs --org <orgId> --page-token <pageId>  < token.txt   # system-user token -> Page token
//   node scripts/marketing-connect.mjs --org <orgId> --ads-token            < token.txt   # Marketing API token
//   node scripts/marketing-connect.mjs --org <orgId> --set config.json      # merges into organisations/{id}.marketingConnections
//   node scripts/marketing-connect.mjs --org <orgId> --kill "reason"        # kill switch on (ads, posts, WhatsApp all refuse)
//   node scripts/marketing-connect.mjs --org <orgId>                        # run checkConnections and print the result
//
// config.json example (a LOCAL file; amounts in paise, so 150000 = Rs 1,500):
//   { "posting": { "mode": "dry" },
//     "ads": { "mode": "dry", "adAccountId": "1234567890", "pageId": "...", "maxDailyBudgetPaise": 150000,
//              "dailyAllowancePaise": 200000 },
//     "whatsapp": { "mode": "off", "sendUrl": "https://<site>/api/ingest/whatsapp-send", "dailyCap": 50 } }
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { loadKey } from '../utils/publish/crypto.js';
import { makeTokens } from '../utils/publish/service.js';
import { checkConnections, connectFacebookPageToken } from '../utils/marketingConnections.js';
import { makeAdsClient, saveMetaAdsToken, readMetaAdsToken } from '../utils/marketingAds.js';
import { loadOrg, MODES } from '../utils/marketingOps.js';
import { makeMarketingGuards } from '../utils/marketingGuards.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const die = (m) => { console.error(m); process.exit(1); };
const stdin = () => readFileSync(0, 'utf8').trim();

const orgId = val('--org');
if (!orgId) die('usage: node scripts/marketing-connect.mjs --org <orgId> [--page-token <pageId> | --ads-token | --set file.json | --kill "reason"]');

initializeApp({ projectId: process.env.FIREBASE_PROJECT || 'bosun-76bba' });
const db = getFirestore();
if (!(await loadOrg(db, orgId))) die(`no organisations/${orgId}`);
const env = process.env;
const guards = () => { const g = makeMarketingGuards(db); return { budgetGuard: g.budgetGuard, contentGuard: g.contentGuard }; };
const key = () => (env.PUBLISH_TOKEN_KEY ? loadKey(env.PUBLISH_TOKEN_KEY) : die('PUBLISH_TOKEN_KEY is not set'));

if (has('--page-token')) {
  const pageId = val('--page-token');
  if (!pageId || pageId.startsWith('--')) die('--page-token needs the Page id');
  const page = await connectFacebookPageToken({ fetch, tokens: makeTokens({ db, fetch, env }) }, orgId, { token: stdin(), pageId });
  console.log(`Facebook Page connected: ${page.name || page.id}`);
} else if (has('--ads-token')) {
  await saveMetaAdsToken(db, key(), orgId, stdin());
  console.log('Meta ads token stored (encrypted). Run with only --org to check it.');
} else if (has('--set')) {
  const cfg = JSON.parse(readFileSync(val('--set'), 'utf8'));
  for (const hand of ['posting', 'ads', 'whatsapp']) {
    if (cfg[hand]?.mode && !MODES.includes(cfg[hand].mode)) die(`${hand}.mode must be one of ${MODES.join(', ')}`);
  }
  await db.collection('organisations').doc(orgId).set({ marketingConnections: cfg }, { merge: true });
  console.log('marketingConnections updated:', JSON.stringify(cfg));
} else if (has('--kill')) {
  const client = makeAdsClient({ db, fetch, getToken: (o) => readMetaAdsToken(db, key(), o), ...guards() });
  console.log(JSON.stringify(await client.engageKillSwitch(orgId, { reason: val('--kill') || 'operator', by: 'script' }), null, 2));
} else {
  const adsClient = makeAdsClient({ db, fetch, getToken: (o) => readMetaAdsToken(db, key(), o), ...guards() });
  const out = await checkConnections(orgId, { db, fetch, publishTokens: makeTokens({ db, fetch, env }), adsClient });
  for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(14)} ${v.status.padEnd(14)} ${v.detail || ''}`);
}
