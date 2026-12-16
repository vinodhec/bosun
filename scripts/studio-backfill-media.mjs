#!/usr/bin/env node
/**
 * Backfill the Studio media library (mediaItems) from reels made before it existed. Ready
 * reelJobs → one mediaItems doc each (id reel_{jobId}, the same id the reel worker writes now, so
 * running it twice, or after the worker has written some, changes nothing twice).
 *
 * Reel jobs expire (TTL on expiresAt), so only reels still in reelJobs can be filed.
 * Reels made before voices were numbered were all read in Kore = catalogue voice 1.
 *
 *   node scripts/studio-backfill-media.mjs --project bosun-76bba --dry-run             # counts + sample, no writes
 *   node scripts/studio-backfill-media.mjs --project bosun-76bba --org q0u3BNn2Hy7CowRYEilC
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/studio-backfill-media.mjs --project demo-bosun
 *
 * Uses Application Default Credentials. --project is required (no default), so it cannot hit prod
 * by accident.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'functions', 'package.json'));
const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const dry = args.includes('--dry-run');
const project = opt('--project');
const onlyOrg = opt('--org');
if (!project) { console.error('Pass --project <id> (bosun-76bba for prod). Add --dry-run to only count.'); process.exit(2); }

const { recordMedia, mediaDocId } = await import(path.join(ROOT, 'functions/utils/studio/library.js'));
const { findVoice } = await import(path.join(ROOT, 'functions/utils/studio/catalogue.js'));

initializeApp({ projectId: project, ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }) });
const db = getFirestore();

let q = db.collection('reelJobs').where('status', '==', 'ready');
if (onlyOrg) q = q.where('orgId', '==', onlyOrg);
const snap = await q.get();
const byOrg = new Map();
let written = 0, skipped = 0;
const kore = findVoice(1);
for (const doc of snap.docs) {
  const j = doc.data();
  if (!j.orgId || !j.videoUrl) { skipped += 1; continue; }
  const item = {
    orgId: j.orgId, kind: 'reel', title: j.listing?.title || j.listing?.id || doc.id,
    createdAtMs: j.createdAtMs || j.createdAt?.toMillis?.() || Date.now(),
    durationSec: j.durationSec || null,
    voice: j.voiced === false ? null : j.voice ? { number: j.voice.number ?? null, name: j.voice.name || null } : { number: kore.number, name: kore.name },
    chargedPaise: Math.round((Number(j.chargedInr) || 0) * 100),
    url: j.videoUrl, thumbnailUrl: j.posterUrl || null, source: { type: 'reel', id: doc.id },
    tags: { style: j.styleDelivered || j.style || null, locale: j.locale || null, listingId: j.listing?.id || null },
  };
  byOrg.set(j.orgId, (byOrg.get(j.orgId) || 0) + 1);
  if (dry) {
    if (written < 3) console.log('would write', mediaDocId(item.source), JSON.stringify({ ...item, url: item.url.slice(0, 60) }));
    written += 1;
    continue;
  }
  await recordMedia(db, item);
  written += 1;
}
console.log(`${dry ? 'would write' : 'wrote'} ${written} media item(s); skipped ${skipped} (no org or video).`);
for (const [org, n] of byOrg) console.log(`  ${org}: ${n}`);
