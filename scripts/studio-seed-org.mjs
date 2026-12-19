#!/usr/bin/env node
/**
 * Seed one organisation's Studio from a JSON file (per-org data lives in scripts/studio-seeds/,
 * never in code): feature switches, default voices, brand (end card, labels, logo), the client's
 * own music under fixed numbers, and music/background defaults.
 *
 *   node scripts/studio-seed-org.mjs scripts/studio-seeds/orcatek-etn.json --project bosun-76bba --dry-run
 *   node scripts/studio-seed-org.mjs scripts/studio-seeds/maadiveedu.json --project bosun-76bba
 *
 * Every part is optional in the file:
 *   features   list of feature keys to switch ON; every other registered key is written OFF
 *              (one adminAudit entry per change, like the Admin page)
 *   voices     { female, male, default }  catalogue numbers
 *   brand      { name, followLines[2], followSpoken, followSpokenEn, followButton, sectionLabel, sectionLabelEn, breakingLabel }
 *   logoFile   local PNG → studio/{orgId}/brand/logo.png, brand.logoPath
 *   music      [{ number, name, file }]  uploaded and filed under exactly that number (skipped if taken)
 *   defaults   { music: { default, breakingDefault }, background: { ... } }  (setDefaults rules)
 *
 * --project is required (no default). Uses Application Default Credentials and the Studio bucket
 * (STUDIO_BUCKET or {project}.firebasestorage.app).
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const file = args.find((a) => a.endsWith('.json'));
const project = opt('--project');
const dry = args.includes('--dry-run');
if (!file || !project) { console.error('Usage: studio-seed-org.mjs <seed.json> --project <id> [--dry-run]'); process.exit(2); }
const seed = JSON.parse(readFileSync(file, 'utf8'));
const orgId = seed.orgId;
if (!orgId) { console.error('seed file has no orgId'); process.exit(2); }

const { FEATURES, featureOn } = await import(path.join(ROOT, 'functions/utils/features.js'));
const { setOrgFeature } = await import(path.join(ROOT, 'functions/utils/studio/adminOps.js'));
const { addAsset, setDefaults, listAssets, stagingPrefix } = await import(path.join(ROOT, 'functions/utils/studio/library.js'));
const { findVoice } = await import(path.join(ROOT, 'functions/utils/studio/catalogue.js'));

const plan = [];
for (const k of seed.features || []) if (!FEATURES.some((f) => f.key === k)) { console.error(`unknown feature ${k}`); process.exit(2); }
for (const g of ['female', 'male']) {
  const n = seed.voices?.[g];
  // A premium voice (2, 3, 6, 7) is a valid default only for an org whose seed switches premiumVoices on.
  if (n != null && findVoice(n, { premium: (seed.features || []).includes('premiumVoices') })?.gender !== g) { console.error(`voice ${n} is not ${g}`); process.exit(2); }
}
for (const m of seed.music || []) statSync(m.file); // fail early on a missing file
if (seed.logoFile) statSync(seed.logoFile);

const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
initializeApp({ projectId: project, ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }) });
const db = getFirestore();
const orgRef = db.collection('organisations').doc(orgId);
const org = (await orgRef.get()).data();
if (!org) { console.error(`organisations/${orgId} does not exist in ${project}`); process.exit(1); }
console.log(`${dry ? '[dry run] ' : ''}${org.name || orgId} (${orgId}) in ${project}`);

const by = 'seed-script';
if (seed.features) {
  const want = new Set(seed.features);
  for (const f of FEATURES) {
    const on = want.has(f.key);
    const explicit = typeof org.features?.[f.key] === 'boolean';
    if (explicit && org.features[f.key] === on) continue;
    plan.push(`feature ${f.key}: ${featureOn(org, f.key) ? 'on' : 'off'}${explicit ? '' : ' (implied)'} → ${on ? 'on' : 'off'}`);
    if (!dry) await setOrgFeature(db, { orgId, key: f.key, on, by });
  }
}

let assets = await listAssets(db, orgId);
if (seed.music?.length || seed.logoFile) {
  const { getStorage } = require('firebase-admin/storage');
  const { bucketStorage, studioBucketName } = await import(path.join(ROOT, 'functions/utils/studio/storage.js'));
  process.env.GCLOUD_PROJECT ||= project;
  const storage = dry ? null : bucketStorage(getStorage().bucket(studioBucketName()));
  for (const m of seed.music || []) {
    if (assets.some((a) => a.kind === 'music' && a.number === m.number)) { plan.push(`music ${m.number}: already there`); continue; }
    plan.push(`music ${m.number}: upload ${path.basename(m.file)} as "${m.name}"`);
    if (dry) continue;
    const staged = `${stagingPrefix(orgId, by)}${m.number}${path.extname(m.file) || '.mp3'}`;
    await storage.upload(staged, readFileSync(m.file), 'audio/mpeg');
    await addAsset(db, storage, { orgId, uid: by, kind: 'music', uploadPath: staged, name: m.name, wanted: m.number });
  }
  if (seed.logoFile) {
    plan.push(`logo: upload ${path.basename(seed.logoFile)} → studio/${orgId}/brand/logo.png`);
    if (!dry) {
      const { url } = await storage.upload(`studio/${orgId}/brand/logo.png`, readFileSync(seed.logoFile), 'image/png');
      await orgRef.update({ 'studio.brand.logoPath': `studio/${orgId}/brand/logo.png`, 'studio.brand.logoUrl': url });
    }
  }
  assets = await listAssets(db, orgId);
}

if (seed.brand) {
  const patch = Object.fromEntries(Object.entries(seed.brand).map(([k, v]) => [`studio.brand.${k}`, v]));
  plan.push(`brand: ${Object.keys(seed.brand).join(', ')}`);
  if (!dry) await orgRef.update(patch);
}
const defaults = { ...(seed.defaults || {}), ...(seed.voices ? { voices: seed.voices } : {}) };
if (Object.keys(defaults).length) {
  plan.push(`defaults: ${JSON.stringify(defaults)}`);
  if (!dry) await setDefaults(db, orgId, defaults);
}
for (const p of plan) console.log(`  ${p}`);
console.log(dry ? 'Nothing written (dry run).' : 'Done.');
