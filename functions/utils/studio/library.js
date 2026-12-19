/**
 * The Studio's data: the org's media library, its uploaded music/backgrounds, its defaults, its
 * cost breakdown and its team. All writes come through handlers/studio.js (callables that check
 * membership and role) or the workers; firestore.rules lets members READ mediaItems and
 * studioAssets of their own orgs and nothing else.
 *
 *   mediaItems/{source.type}_{source.id} = { orgId, kind: 'shot'|'reel'|'voice'|'demo', title,
 *     status: 'ready'|'failed', createdAtMs, durationSec, voice: {number,name}|null,
 *     music: number|null, background: number|null, chargedPaise, url, thumbnailUrl,
 *     storagePath, source: { type: 'shot'|'reel'|'publish'|'backfill', id } }
 *     One doc per thing made, written by the shot worker, the reel worker and the backfill script;
 *     the id is derived from the source, so a retried worker overwrites instead of duplicating.
 *   studioAssets/{id} = { orgId, kind: 'music'|'background', number, name, storagePath, url,
 *     contentType, bytes, durationSec, palette, createdAtMs, createdBy, deletedAtMs }
 *
 * Storage is behind a small adapter so this stays testable:
 *   storage.stat(path)        → { bytes, contentType } | null
 *   storage.move(from, to)    → { url }   (sets a download token)
 */
import { ASSETS, PALETTES, catalogueView, findVoice, isPremiumVoiceNumber, nextNumber, musicList, backgroundList } from './catalogue.js';
import { SERVICE_DEFS, METER_LOG } from '../meter.js';
import { featureOn } from '../features.js';
import { adminAllowlist } from '../admin.js';

export const MEDIA = 'mediaItems';
export const MEDIA_KINDS = ['shot', 'reel', 'voice', 'demo'];

export const UPLOAD_RULES = {
  music: { maxBytes: 10 * 1024 * 1024, types: { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav' }, folder: 'music' },
  background: { maxBytes: 5 * 1024 * 1024, types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }, folder: 'backgrounds' },
};
/** Where the browser may upload before studioAddAsset files it (storage.rules mirrors this). */
export const stagingPrefix = (orgId, uid) => `studio-uploads/${orgId}/${uid}/`;

export const mediaDocId = (source) => `${source.type}_${String(source.id).replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 200);

/** Write (or overwrite) one media library entry. */
export async function recordMedia(db, item) {
  if (!item?.orgId || !item?.source?.type || !item?.source?.id) throw new Error('recordMedia: orgId and source {type,id} required');
  const id = mediaDocId(item.source);
  const doc = {
    orgId: item.orgId,
    kind: MEDIA_KINDS.includes(item.kind) ? item.kind : 'shot',
    title: String(item.title || '').slice(0, 200),
    status: item.status || 'ready',
    createdAtMs: item.createdAtMs || Date.now(),
    durationSec: item.durationSec ?? null,
    voice: item.voice ? { number: item.voice.number ?? null, name: item.voice.name || null } : null,
    music: item.music ?? null,
    background: item.background ?? null,
    chargedPaise: item.chargedPaise ?? null,
    url: item.url || null,
    thumbnailUrl: item.thumbnailUrl || null,
    storagePath: item.storagePath || null,
    source: { type: item.source.type, id: String(item.source.id) },
    ...(item.tags ? { tags: item.tags } : {}),
  };
  await db.collection(MEDIA).doc(id).set(doc, { merge: true });
  return { id, ...doc };
}

const mediaView = (id, d) => ({
  id, kind: d.kind, title: d.title, status: d.status, created_at_ms: d.createdAtMs, duration_sec: d.durationSec,
  voice: d.voice, music: d.music, background: d.background, charged_paise: d.chargedPaise,
  ...(d.freeTrial ? { free_trial: true } : {}),
  url: d.url, thumbnail_url: d.thumbnailUrl, source: d.source?.type || null, tags: d.tags || {},
});

export async function listMedia(db, orgId, { limit = 60 } = {}) {
  const snap = await db.collection(MEDIA).where('orgId', '==', orgId).orderBy('createdAtMs', 'desc').limit(Math.min(Math.max(limit, 1), 200)).get();
  return snap.docs.map((d) => mediaView(d.id, d.data()));
}

/** Every asset the org ever had (deleted ones too, so numbers are never reused). */
export async function listAssets(db, orgId) {
  const snap = await db.collection(ASSETS).where('orgId', '==', orgId).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function loadCatalogue(db, orgId, org = null) {
  const o = org || (await db.collection('organisations').doc(orgId).get()).data() || {};
  const assets = await listAssets(db, orgId);
  const premium = featureOn(o, 'premiumVoices');
  return { studio: o.studio || {}, assets, view: catalogueView({ studio: o.studio || {}, assets, premium }) };
}

export class LibraryError extends Error {
  constructor(message, field = null) { super(message); this.code = 'invalid-argument'; this.field = field; }
}

/**
 * File an upload into the org's library: check it, move it under studio/{orgId}/, give it the next
 * number (or `wanted`, for seeding a client's own "track 51") in one transaction on the org doc.
 */
export async function addAsset(db, storage, { orgId, uid, kind, uploadPath, name, wanted = null, palette = null, durationSec = null, nowMs = Date.now() }) {
  const rule = UPLOAD_RULES[kind];
  if (!rule) throw new LibraryError('kind must be "music" or "background".', 'kind');
  if (typeof uploadPath !== 'string' || !uploadPath.startsWith(stagingPrefix(orgId, uid)) || uploadPath.includes('..')) {
    throw new LibraryError('Upload the file first, then add it.', 'uploadPath');
  }
  const st = await storage.stat(uploadPath);
  if (!st) throw new LibraryError('The uploaded file was not found. Please upload it again.', 'uploadPath');
  const ext = rule.types[st.contentType];
  if (!ext) throw new LibraryError(kind === 'music' ? 'Music must be an MP3, M4A, AAC or WAV file.' : 'Pictures must be JPEG, PNG or WebP.', 'file');
  if (st.bytes > rule.maxBytes) throw new LibraryError(`That file is too big (limit ${rule.maxBytes / 1024 / 1024} MB).`, 'file');
  if (palette != null && !PALETTES[palette]) throw new LibraryError(`palette must be one of ${Object.keys(PALETTES).join(', ')}.`, 'palette');
  const cleanName = String(name || '').trim().slice(0, 80) || (kind === 'music' ? 'Track' : 'Background');

  const ref = db.collection(ASSETS).doc();
  const finalPath = `studio/${orgId}/${rule.folder}/${ref.id}.${ext}`;
  const orgRef = db.collection('organisations').doc(orgId);
  const existing = await listAssets(db, orgId);
  // Number first (transaction on the org's counter), then move the bytes, then write the doc.
  const number = await db.runTransaction(async (tx) => {
    const o = (await tx.get(orgRef)).data() || {};
    const counter = o.studio?.counters?.[kind] ?? null;
    const n = nextNumber({ counter, assets: existing, kind, wanted });
    tx.update(orgRef, { [`studio.counters.${kind}`]: n.counter });
    return n.number;
  }).catch((e) => { throw e instanceof LibraryError ? e : new LibraryError(e.message, 'number'); });
  const { url } = await storage.move(uploadPath, finalPath, st.contentType);
  const doc = {
    orgId, kind, number, name: cleanName, storagePath: finalPath, url, contentType: st.contentType, bytes: st.bytes,
    durationSec: durationSec ?? null, palette: kind === 'background' ? (palette || 'navy') : null,
    createdAtMs: nowMs, createdBy: uid, deletedAtMs: null,
  };
  await ref.set(doc);
  return { id: ref.id, ...doc };
}

/** Soft delete: the number stays taken forever. A default that pointed at it is cleared. */
export async function deleteAsset(db, { orgId, id, nowMs = Date.now() }) {
  const ref = db.collection(ASSETS).doc(String(id || ''));
  const snap = await ref.get();
  if (!snap.exists || snap.data().orgId !== orgId) throw new LibraryError('No such item in your library.', 'id');
  const a = snap.data();
  if (a.deletedAtMs) return { id, number: a.number, alreadyDeleted: true };
  await ref.update({ deletedAtMs: nowMs });
  const org = (await db.collection('organisations').doc(orgId).get()).data() || {};
  const sect = a.kind === 'music' ? 'music' : 'background';
  // Back to the built-in default (for music, null would mean "no music", so use the 'builtin' marker).
  const patch = {};
  for (const k of ['default', 'breakingDefault']) if (org.studio?.[sect]?.[k] === a.number) patch[`studio.${sect}.${k}`] = 'builtin';
  if (Object.keys(patch).length) await db.collection('organisations').doc(orgId).update(patch);
  return { id, number: a.number, kind: a.kind };
}

/**
 * Set the org's defaults. Any subset of:
 *   voices: { male: n, female: n, default: 'male'|'female' }
 *   music: { default: n|'none', breakingDefault: n|'none' }
 *   background: { default: n, breakingDefault: n }
 */
export async function setDefaults(db, orgId, input) {
  const org = (await db.collection('organisations').doc(orgId).get()).data() || {};
  const assets = await listAssets(db, orgId);
  const patch = {};
  const v = input?.voices;
  if (v) {
    // Premium voices (2, 3, 6, 7) only while the org's premiumVoices switch is on.
    const premium = featureOn(org, 'premiumVoices');
    for (const g of ['male', 'female']) {
      if (v[g] === undefined) continue;
      const f = findVoice(v[g], { premium });
      if (!f && !premium && isPremiumVoiceNumber(v[g])) throw new LibraryError(`Voice ${v[g]} is no longer offered.`, `voices.${g}`);
      if (!f || f.gender !== g) throw new LibraryError(`Voice ${v[g]} is not a ${g} voice.`, `voices.${g}`);
      patch[`studio.voices.${g}`] = f.number;
    }
    if (v.default !== undefined) {
      if (v.default !== 'male' && v.default !== 'female') throw new LibraryError('The default voice must be male or female.', 'voices.default');
      patch['studio.voices.default'] = v.default;
    }
  }
  for (const [sect, list, allowNone] of [['music', musicList(assets), true], ['background', backgroundList(assets), false]]) {
    const s = input?.[sect];
    if (!s) continue;
    for (const k of ['default', 'breakingDefault']) {
      if (s[k] === undefined) continue;
      if (allowNone && (s[k] === 'none' || s[k] === null)) { patch[`studio.${sect}.${k}`] = null; continue; }
      const n = Number(s[k]);
      if (!list.some((x) => x.number === n)) throw new LibraryError(`${sect === 'music' ? 'Music' : 'Background'} ${s[k]} is not in your library.`, `${sect}.${k}`);
      patch[`studio.${sect}.${k}`] = n;
    }
  }
  if (!Object.keys(patch).length) throw new LibraryError('Nothing to change.');
  patch['studio.updatedAtMs'] = Date.now();
  await db.collection('organisations').doc(orgId).update(patch);
  return { studio: { ...org.studio }, patch };
}

const toMs = (t) => (t == null ? null : typeof t === 'number' ? t : typeof t.toMillis === 'function' ? t.toMillis() : t instanceof Date ? t.getTime() : null);
const IST_MS = 5.5 * 3600 * 1000;
export const monthKey = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 7);

/**
 * Cost by service and by month, from the meter log (what each metered event was priced at) and the
 * ledger debits that are not metered (sourcing batches, compose, ...). No pricing happens here:
 * amounts are what was charged; a line with no price shows its count and ₹0.
 * @returns {{ months: string[], services: {key,label,count,paise}[], byMonth: {month, total_paise, services: {key,count,paise}[]}[], total_paise }}
 */
// Plain names for ledger-only kinds (debits written without a meter row). These are the customer's
// own charges; the names never mention our cost or how the price is made (founder 16 Dec 2026).
export const KIND_LABELS = {
  sourcing: 'Property sourcing — leads found',
  project_sourcing: 'Project sourcing — projects found',
  conversion_popup: 'Website conversion pop-ups',
  lead_brief: 'Lead call-brief',
  initial: 'New feature — first build',
  new_scope: 'Feature change — added scope',
  design: 'Design work',
  admin_adjustment: 'One-off work',
  marketing_agent: 'Marketing agent',
  selfpost_compose: 'Self-post message composition',
};

export async function costBreakdown(db, orgId, { nowMs = Date.now(), months = 6, sinceMs = null } = {}) {
  const since = sinceMs ?? (() => { const d = new Date(nowMs + IST_MS); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); d.setUTCMonth(d.getUTCMonth() - (months - 1)); return d.getTime() - IST_MS; })();
  const meterKinds = new Set(Object.values(SERVICE_DEFS).map((d) => d.kind));
  const rows = [];
  const meter = await db.collection(METER_LOG).where('orgId', '==', orgId).get();
  for (const d of meter.docs) {
    const r = d.data();
    const at = toMs(r.createdAt);
    if (at == null || at < since) continue;
    const def = SERVICE_DEFS[r.service];
    // Free trial work (r.freeTrial, set by the operator) is listed apart, at ₹0.
    rows.push(r.freeTrial
      ? { key: 'free_trial', label: 'Free trial videos', at, count: r.qty || 1, paise: 0 }
      : { key: r.service, label: def?.label || KIND_LABELS[r.service] || r.service, at, count: r.qty || 1, paise: r.waived ? 0 : (r.pricePaise || 0) * (r.qty || 1) });
  }
  const tx = await db.collection('transactions').where('orgId', '==', orgId).where('type', '==', 'debit').get();
  for (const d of tx.docs) {
    const r = d.data();
    if (meterKinds.has(r.kind)) continue; // already counted from the meter log, at the event price
    const at = toMs(r.createdAt);
    if (at == null || at < since) continue;
    rows.push({ key: r.kind || 'other', label: KIND_LABELS[r.kind] || (r.description ? String(r.description).split(' (')[0].slice(0, 60) : (r.kind || 'Other')), at, count: r.count || 1, paise: Math.round((r.amount || 0) * 100) });
  }
  const services = new Map();
  const byMonth = new Map();
  for (const r of rows) {
    const s = services.get(r.key) || { key: r.key, label: r.label, count: 0, paise: 0 };
    s.count += r.count; s.paise += r.paise; services.set(r.key, s);
    const m = monthKey(r.at);
    const mm = byMonth.get(m) || { month: m, total_paise: 0, services: new Map() };
    const ms = mm.services.get(r.key) || { key: r.key, count: 0, paise: 0 };
    ms.count += r.count; ms.paise += r.paise; mm.services.set(r.key, ms); mm.total_paise += r.paise;
    byMonth.set(m, mm);
  }
  const monthsOut = [...byMonth.values()].sort((a, b) => (a.month < b.month ? 1 : -1)).map((m) => ({ ...m, services: [...m.services.values()].sort((a, b) => b.paise - a.paise) }));
  const svc = [...services.values()].sort((a, b) => b.paise - a.paise || b.count - a.count);
  return { since_ms: since, services: svc, by_month: monthsOut, total_paise: svc.reduce((a, s) => a + s.paise, 0) };
}

/**
 * People in the org with their role (never other orgs' data). Bosun operators (ADMIN_EMAILS) who
 * joined the org to help are hidden from customer members; an operator viewing sees everyone.
 */
export async function teamList(db, orgId, { viewerIsOperator = false, operatorEmails = adminAllowlist() } = {}) {
  const snap = await db.collection('users').where('orgIds', 'array-contains', orgId).get();
  const ops = new Set(operatorEmails.map((e) => e.toLowerCase()));
  return snap.docs.filter((d) => viewerIsOperator || !ops.has(String(d.data().email || '').toLowerCase())).map((d) => {
    const u = d.data();
    const r = u.orgRoles?.[orgId];
    const operator = ops.has(String(u.email || '').toLowerCase());
    return { uid: d.id, email: u.email || null, name: u.displayName || u.name || null, role: r === 'owner' || r === 'admin' ? r : 'member', last_seen_ms: toMs(u.lastSeenAt ?? u.lastLoginAt ?? null), ...(operator ? { bosun: true } : {}) };
  }).sort((a, b) => (a.email || '').localeCompare(b.email || ''));
}
