#!/usr/bin/env node
/**
 * Point an org's voice samples at one of its own sample sets (or back to the generic ones): sets
 * organisations/{orgId}.studio.voiceSampleSet, read by the guest voice-pick page and the Studio
 * catalogue (functions/utils/studio/catalogue.js VOICE_SAMPLE_SETS / sampleUrlFor). Writes an
 * adminAudit row (action 'studio.voiceSampleSet', before / after), like the operator callables.
 *
 *   node scripts/voice-sample-set.mjs <orgId> <set> --project bosun-76bba        # e.g. maadiveedu-post-property
 *   node scripts/voice-sample-set.mjs <orgId> --clear --project bosun-76bba      # back to the generic samples
 *
 * --project is required (no default). Uses Application Default Credentials
 * (gcloud auth application-default login). --by sets the audit name (default: script:$USER).
 * The set must be one VOICE_SAMPLE_SETS knows in THIS checkout, and must be deployed (functions +
 * hosting) before it shows: an unknown set name is harmless (every voice keeps its generic sample).
 */
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const valueFlags = new Set(['--project', '--by']);
const [orgId, set] = args.filter((a, i) => !a.startsWith('--') && !valueFlags.has(args[i - 1]));
const project = opt('--project');
const clear = args.includes('--clear');
const by = opt('--by') || `script:${os.userInfo().username}`;
const { VOICE_SAMPLE_SETS, SAMPLE_SET_RE } = await import(path.join(ROOT, 'functions/utils/studio/catalogue.js'));
if (!orgId || !project || clear === !!set) {
  console.error('Usage: voice-sample-set.mjs <orgId> <set|--clear> [--by name] --project <id>');
  console.error(`Sets: ${Object.keys(VOICE_SAMPLE_SETS).join(', ')}`);
  process.exit(2);
}
if (set && (!SAMPLE_SET_RE.test(set) || !Object.hasOwn(VOICE_SAMPLE_SETS, set))) {
  console.error(`Unknown set "${set}". Sets: ${Object.keys(VOICE_SAMPLE_SETS).join(', ')}`);
  process.exit(2);
}

const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
initializeApp({ projectId: project, ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }) });
const db = getFirestore();

try {
  const ref = db.collection('organisations').doc(orgId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`Organisation ${orgId} not found in ${project}.`);
  const org = snap.data();
  const before = org.studio?.voiceSampleSet ?? null;
  const after = clear ? null : set;
  const nowMs = Date.now();
  if (before === after) {
    console.log(`${org.name || orgId} (${orgId}): voiceSampleSet already ${after ?? '(none)'}; nothing written.`);
    process.exit(0);
  }
  await ref.update({ 'studio.voiceSampleSet': clear ? FieldValue.delete() : set });
  await db.collection('adminAudit').add({ atMs: nowMs, by, action: 'studio.voiceSampleSet', orgId, before, after });
  console.log(`${org.name || orgId} (${orgId}) in ${project}: voiceSampleSet ${before ?? '(none)'} -> ${after ?? '(none)'}`);
  if (after) console.log(`Voices with their own sample: ${VOICE_SAMPLE_SETS[after].join(', ')}; the rest keep the generic sample.`);
  process.exit(0);
} catch (e) {
  console.error(e?.message || e);
  process.exit(1);
}
