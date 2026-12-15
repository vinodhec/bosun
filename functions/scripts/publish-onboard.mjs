#!/usr/bin/env node
// Onboard an organisation onto the social publishing service (utils/publish/*), using the SAME
// helpers the admin API uses. A publishing customer is just a bosun org: create it in the Admin
// panel (adminCreateOrg) — except the internal TEST org, which --create-test-org makes here with the
// adminCreateOrg shape. No customer is named in this file; every real org is passed by id.
// Run from functions/ with ADC (gcloud auth application-default login):
//
//   node scripts/publish-onboard.mjs --create-test-org                 # find-or-create "Bosun Publish TEST"
//   node scripts/publish-onboard.mjs --org <orgId> --apps apps.json    # needs PUBLISH_TOKEN_KEY in env
//   node scripts/publish-onboard.mjs --org <orgId> --enable --rate 30
//   node scripts/publish-onboard.mjs --org <orgId> --new-key "CMS prod"   # prints the key ONCE
//   node scripts/publish-onboard.mjs --org <orgId> --disable
//   node scripts/publish-onboard.mjs --org <orgId>                     # status only
//
// apps.json (a LOCAL file outside the repo; never commit it):
//   { "x": { "client_id": "...", "client_secret": "..." }, "youtube": {...}, "instagram": {...} }
// Connecting the accounts is a browser step (OAuth consent by the account owner); this script
// prints how to start it.
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { ORGS, getOrg, publishSummary, setPublishSettings, setAppCredentials } from '../utils/publish/orgs.js';
import { createApiKey } from '../utils/publish/service.js';
import { loadKey } from '../utils/publish/crypto.js';
import { PLATFORMS, baseUrl } from '../utils/publish/config.js';

const TEST_ORG_NAME = 'Bosun Publish TEST';
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const die = (m) => { console.error(m); process.exit(1); };

if (!has('--create-test-org') && !val('--org')) {
  die('usage: node scripts/publish-onboard.mjs (--create-test-org | --org <orgId>) [--apps file.json] [--enable|--disable] [--rate N] [--new-key "label"]');
}
if (has('--enable') && has('--disable')) die('--enable and --disable together');

initializeApp({ projectId: process.env.FIREBASE_PROJECT || 'bosun-76bba' });
const db = getFirestore();
const now = Date.now();

let orgId = val('--org');
if (has('--create-test-org')) {
  const found = await db.collection(ORGS).where('publish.test', '==', true).limit(1).get();
  if (!found.empty) {
    orgId = found.docs[0].id;
    console.log(`TEST org exists: ${orgId}`);
  } else {
    // Same shape as handlers/admin.js#adminCreateOrg, plus the publish block (on, marked test).
    const ref = await db.collection(ORGS).add({
      name: TEST_ORG_NAME, balance: 0, createdAt: FieldValue.serverTimestamp(),
      publish: { enabled: true, test: true, updatedAt: now },
    });
    orgId = ref.id;
    console.log(`TEST org created: ${orgId} ("${TEST_ORG_NAME}")`);
  }
}

if (!(await getOrg(db, orgId))) die(`no organisations/${orgId}: create the org in the Admin panel first`);

const appsFile = val('--apps');
if (appsFile) {
  if (!process.env.PUBLISH_TOKEN_KEY) die('--apps needs PUBLISH_TOKEN_KEY in the environment (the same value as the secret)');
  const key = loadKey(process.env.PUBLISH_TOKEN_KEY);
  const apps = JSON.parse(readFileSync(appsFile, 'utf8'));
  for (const p of Object.keys(apps)) {
    if (!PLATFORMS.includes(p)) die(`unknown platform in ${appsFile}: ${p}`);
    const { client_id: clientId, client_secret: clientSecret } = apps[p] || {};
    if (!clientId || !clientSecret) die(`${p}: client_id and client_secret are required`);
    await setAppCredentials(db, key, orgId, p, { clientId, clientSecret }, now);
    console.log(`app set: ${p} (secret stored encrypted in orgSecrets/${orgId})`);
  }
}

const settings = {};
if (has('--enable')) settings.enabled = true;
if (has('--disable')) settings.enabled = false;
if (val('--rate') !== undefined) {
  const n = Number(val('--rate'));
  if (!Number.isInteger(n) || n < 1 || n > 10000) die('--rate must be an integer 1..10000');
  settings.rateLimitPerMinute = n;
}
if (Object.keys(settings).length) await setPublishSettings(db, orgId, settings, now);

const label = val('--new-key');
if (label !== undefined) {
  const k = await createApiKey(db, { orgId, label, nowMs: now });
  console.log(`\nNEW API KEY for ${orgId} (shown once; only its hash is stored): ${k.apiKey}`);
  console.log(`key_id ${k.keyId}, prefix ${k.prefix}. Revoke: DELETE /api/publish/v1/admin/orgs/${orgId}/api-keys/${k.keyId}`);
}

const s = publishSummary(await getOrg(db, orgId));
console.log(`\n${s.name} (${s.org_id}): publishing ${s.publish_enabled ? 'ON' : 'OFF'}, rate ${s.rate_limit_per_minute || 'default'}/min`);
for (const p of PLATFORMS) {
  const a = s.accounts[p];
  console.log(`  ${p.padEnd(9)} app ${s.apps[p].configured ? 'set' : 'NOT set'}, account ${a.connected ? `connected${a.username ? ` @${a.username}` : ''}${a.needs_reconnect ? ' (needs reconnect)' : ''}` : 'not connected'}`);
}
console.log(`\nConnect accounts: open ${baseUrl(process.env)}/publish-admin, enter the admin key, pick this org,`);
console.log('press Connect per platform and have the account owner approve (or POST /oauth/{platform}/start?org_id=...).');
process.exit(0);
