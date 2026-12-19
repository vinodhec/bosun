#!/usr/bin/env node
/**
 * Make (or revoke) an org's guest "pick a voice for your tutorial videos" link — the same thing the
 * operator callable adminVoicePickLink does (functions/utils/studio/voicePick.js). Prints the URL
 * once; only a hash of the token is stored, so keep the URL from this output.
 *
 *   node scripts/voice-pick-link.mjs <orgId> [--days N] --project bosun-76bba
 *   node scripts/voice-pick-link.mjs <orgId> --revoke --project bosun-76bba      # every live link of the org
 *
 * --project is required (no default). Uses Application Default Credentials
 * (gcloud auth application-default login). --by sets the audit name (default: script:$USER).
 */
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const valueFlags = new Set(['--days', '--project', '--by']);
const orgId = args.find((a, i) => !a.startsWith('--') && !valueFlags.has(args[i - 1]));
const project = opt('--project');
const revoke = args.includes('--revoke');
const days = opt('--days');
const by = opt('--by') || `script:${os.userInfo().username}`;
if (!orgId || !project || (days != null && !/^\d+$/.test(days))) {
  console.error('Usage: voice-pick-link.mjs <orgId> [--days N] [--revoke] [--by name] --project <id>');
  process.exit(2);
}

const { createVoicePickLink, revokeVoicePickLinks, DEFAULT_DAYS } = await import(path.join(ROOT, 'functions/utils/studio/voicePick.js'));
const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
initializeApp({ projectId: project, ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }) });
const db = getFirestore();

try {
  if (revoke) {
    const r = await revokeVoicePickLinks(db, { orgId, by });
    console.log(`Revoked ${r.revoked} voice-pick link(s) of ${orgId} in ${project}.`);
  } else {
    const r = await createVoicePickLink(db, { orgId, days: days == null ? DEFAULT_DAYS : Number(days), by });
    console.log(`${r.orgName || orgId} (${orgId}) in ${project}`);
    console.log(`Valid until ${new Date(r.expiresAtMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST (link ${r.linkId})`);
    console.log(r.url);
  }
  process.exit(0);
} catch (e) {
  console.error(e?.message || e);
  process.exit(1);
}
