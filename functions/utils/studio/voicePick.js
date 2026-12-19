/**
 * Guest voice-pick link: a no-login page (/voices/<token>) where a client plays every voice their org
 * may use and picks ONE for their tutorial videos. Same idea as the invoice / dues share links
 * (utils/invoiceShare.js: a 32-hex random token, revocable, the only way in without signing in), with
 * two differences: only a SHA-256 of the token is stored (the doc id of `voicePickLinks/{hash}`), and
 * every link expires (`expiresAtMs`, 14 days by default).
 *
 *   voicePickLinks/{sha256(token)}  { orgId, createdAtMs, expiresAtMs, createdBy, revokedAtMs,
 *                                     picks, lastPickAtMs, rate: { windowStart, count } }  backend only
 *
 * A pick writes `organisations/{orgId}.studio.tutorialVoice = { number, name, premium, pickedAtMs,
 * via: 'guest-link' }` (a dotted update: `studio.voices`, the reel and news defaults, never change),
 * an `adminAudit` row and a line in the org's Studio activity. The voice is checked against
 * voicesFor(the org's `premiumVoices` switch), so a premium voice is refused when the switch is off.
 *
 * Nothing here returns a price, a cost or an engine name: the page is for the client.
 * Pure apart from the injected `db`; the HTTP binding is handlers/voicePick.js.
 */
import { createHash, randomBytes } from 'node:crypto';
import { voicesFor, findVoice, sampleUrlFor } from './catalogue.js';
import { featureOn, ADMIN_AUDIT } from '../features.js';
import { logActivity } from './access.js';
import { AdminOpError } from './adminOps.js';

export const VOICE_PICK_LINKS = 'voicePickLinks';
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 60;
const DAY_MS = 86400000;
/** POSTs (picks) per link per window: plenty for a person changing their mind, nothing for a script. */
export const PICK_LIMIT = 20;
export const PICK_WINDOW_MS = 10 * 60 * 1000;
/** A pick body is `{"voice":7}`; anything near this size is not one. */
export const MAX_BODY_BYTES = 512;

export const TOKEN_RE = /^[a-f0-9]{32}$/;
export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newToken = () => randomBytes(16).toString('hex');
// Same base as the invoice links (utils/invoice.js), read here so the link script needs no synced shared/.
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://bosun-76bba.web.app').replace(/\/$/, '');
export const voicePickUrlFor = (token) => `${PUBLIC_BASE_URL}/voices/${encodeURIComponent(token)}`;

const orgNameOf = (org) => org?.name || org?.studio?.brand?.name || '';

/**
 * Operator: make a new link for an org. Returns the URL once; only its hash is stored. Older links
 * of the org stay valid until they expire or are revoked (revokeVoicePickLinks).
 */
export async function createVoicePickLink(db, { orgId, days = DEFAULT_DAYS, by, nowMs = Date.now(), token = newToken() }) {
  orgId = String(orgId ?? '').trim();
  if (!orgId) throw new AdminOpError('invalid-argument', 'orgId required.');
  const d = days == null || days === '' ? DEFAULT_DAYS : Number(days);
  if (!Number.isInteger(d) || d < 1 || d > MAX_DAYS) throw new AdminOpError('invalid-argument', `days must be a whole number from 1 to ${MAX_DAYS}.`);
  const orgSnap = await db.collection('organisations').doc(orgId).get();
  if (!orgSnap.exists) throw new AdminOpError('not-found', 'Organisation not found.');
  if (!TOKEN_RE.test(token)) throw new Error('bad token');
  const hash = hashToken(token);
  const expiresAtMs = nowMs + d * DAY_MS;
  await db.collection(VOICE_PICK_LINKS).doc(hash).set({
    orgId, createdAtMs: nowMs, expiresAtMs, createdBy: by || null, revokedAtMs: null, picks: 0, lastPickAtMs: null,
  });
  await db.collection(ADMIN_AUDIT).add({ atMs: nowMs, by: by || null, action: 'voicePick.link', orgId, linkId: hash.slice(0, 12), expiresAtMs });
  return { orgId, orgName: orgNameOf(orgSnap.data()), url: voicePickUrlFor(token), expiresAtMs, linkId: hash.slice(0, 12) };
}

/** Operator: revoke every live link of an org (they 404 at once). Returns how many were revoked. */
export async function revokeVoicePickLinks(db, { orgId, by, nowMs = Date.now() }) {
  orgId = String(orgId ?? '').trim();
  if (!orgId) throw new AdminOpError('invalid-argument', 'orgId required.');
  const snap = await db.collection(VOICE_PICK_LINKS).where('orgId', '==', orgId).get();
  const live = snap.docs.filter((d) => !d.data().revokedAtMs);
  for (const d of live) await d.ref.update({ revokedAtMs: nowMs, revokedBy: by || null });
  await db.collection(ADMIN_AUDIT).add({ atMs: nowMs, by: by || null, action: 'voicePick.revoke', orgId, count: live.length });
  return { orgId, revoked: live.length };
}

const liveLink = (link, nowMs) => !!link && !link.revokedAtMs && Number(link.expiresAtMs) > nowMs;

/** The link and its org for a token, or null (bad shape, unknown, revoked, expired, org gone). */
export async function resolveVoicePickLink(db, token, nowMs = Date.now()) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const ref = db.collection(VOICE_PICK_LINKS).doc(hashToken(token));
  const snap = await ref.get();
  const link = snap.exists ? snap.data() : null;
  if (!liveLink(link, nowMs)) return null;
  const orgRef = db.collection('organisations').doc(link.orgId);
  const orgSnap = await orgRef.get();
  if (!orgSnap.exists) return null;
  return { ref, link, orgRef, org: orgSnap.data() };
}

/**
 * What the guest page shows. Voices: premium first, then by number. No price, cost or engine. A voice
 * plays the org's own sample when its `studio.voiceSampleSet` has one (catalogue.js sampleUrlFor).
 */
export function voicePickView({ org, link }) {
  const premium = featureOn(org, 'premiumVoices');
  const set = org?.studio?.voiceSampleSet;
  const voices = [...voicesFor(premium)]
    .sort((a, b) => (Number(!!b.premium) - Number(!!a.premium)) || a.number - b.number)
    .map((v) => ({ number: v.number, name: v.name, gender: v.gender, tone: v.tone, sample_url: sampleUrlFor(v, set), premium: !!v.premium }));
  return {
    org_name: orgNameOf(org),
    expires_at_ms: link.expiresAtMs,
    voices,
    current: currentPick(org, { premium }),
  };
}

/** The org's tutorial voice if it is still one the org may use, else null. */
function currentPick(org, { premium }) {
  const t = org?.studio?.tutorialVoice;
  const v = t ? findVoice(Number(t.number), { premium }) : null;
  if (!v) return null;
  return { number: v.number, name: v.name, premium: !!v.premium, picked_at_ms: t.pickedAtMs || null };
}

export class VoicePickError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const GONE_MESSAGE = 'This link is not valid any more. Please ask Bosun to send a new one.';

/**
 * A guest picks `voice` (a number, or "3"). One transaction: link still live, under its rate limit,
 * voice allowed for the org now; then studio.tutorialVoice + the link's counters + the audit row.
 */
export async function pickVoice(db, { token, voice, nowMs = Date.now() }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new VoicePickError(404, GONE_MESSAGE);
  const n = typeof voice === 'number' ? voice : (typeof voice === 'string' && /^\d{1,4}$/.test(voice.trim()) ? Number(voice.trim()) : NaN);
  if (!Number.isInteger(n) || n < 1) throw new VoicePickError(400, 'Choose a voice from the list.');
  const linkRef = db.collection(VOICE_PICK_LINKS).doc(hashToken(token));
  const auditRef = db.collection(ADMIN_AUDIT).doc();
  const out = await db.runTransaction(async (tx) => {
    const ls = await tx.get(linkRef);
    const link = ls.exists ? ls.data() : null;
    if (!liveLink(link, nowMs)) throw new VoicePickError(404, GONE_MESSAGE);
    const windowStart = nowMs - (nowMs % PICK_WINDOW_MS);
    const used = link.rate?.windowStart === windowStart ? Number(link.rate.count) || 0 : 0;
    if (used >= PICK_LIMIT) throw new VoicePickError(429, 'Too many changes in a short time. Please wait a few minutes and try again.');
    const orgRef = db.collection('organisations').doc(link.orgId);
    const os = await tx.get(orgRef);
    if (!os.exists) throw new VoicePickError(404, GONE_MESSAGE);
    const org = os.data();
    const premium = featureOn(org, 'premiumVoices');
    const v = findVoice(n, { premium });
    if (!v) throw new VoicePickError(400, `Voice ${n} is not available. Choose a voice from the list.`);
    const before = org.studio?.tutorialVoice || null;
    const after = { number: v.number, name: v.name, premium: !!v.premium, pickedAtMs: nowMs, via: 'guest-link' };
    tx.update(orgRef, { 'studio.tutorialVoice': after });
    tx.update(linkRef, { picks: (Number(link.picks) || 0) + 1, lastPickAtMs: nowMs, rate: { windowStart, count: used + 1 } });
    tx.set(auditRef, {
      atMs: nowMs, by: 'guest-link', action: 'studio.tutorialVoice', orgId: link.orgId, linkId: linkRef.id.slice(0, 12),
      before: before ? { number: before.number ?? null, name: before.name ?? null } : null, after: { number: v.number, name: v.name, premium: !!v.premium },
    });
    return { orgId: link.orgId, org: { ...org, studio: { ...(org.studio || {}), tutorialVoice: after } }, link, v };
  });
  await logActivity(db, { orgId: out.orgId, by: { email: 'Voice link' }, action: 'studio.tutorialVoice', detail: `Voice ${out.v.number} (${out.v.name}) picked for tutorial videos`, nowMs });
  return voicePickView({ org: out.org, link: out.link });
}

const tokenFrom = (req) => {
  const fromPath = (req.path || '').split('/').filter(Boolean).pop() || '';
  let t = '';
  try { t = decodeURIComponent(fromPath); } catch { t = ''; }
  return String(req.query?.t || t || '').trim();
};

/**
 * The public endpoint (Hosting rewrites /api/voice-pick/** here): GET → the view, POST {voice} →
 * save and the new view. JSON in and out, never cached or indexed, 404 for any link that is not live.
 * deps: { db, now: () => ms }
 */
export async function handleVoicePick({ db, now = Date.now }, req, res) {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  const fail = (status, error) => res.status(status).json({ error });
  const token = tokenFrom(req);
  try {
    if (req.method === 'GET') {
      const r = await resolveVoicePickLink(db, token, now());
      if (!r) return fail(404, GONE_MESSAGE);
      return res.status(200).json(voicePickView(r));
    }
    if (req.method === 'POST') {
      const size = req.rawBody ? req.rawBody.length : Buffer.byteLength(JSON.stringify(req.body ?? ''));
      if (size > MAX_BODY_BYTES) return fail(413, 'That request is too big.');
      const ct = String(req.get?.('content-type') || req.headers?.['content-type'] || '');
      if (!/^application\/json\b/i.test(ct)) return fail(415, 'Send JSON.');
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const view = await pickVoice(db, { token, voice: body.voice, nowMs: now() });
      return res.status(200).json(view);
    }
    res.set('Allow', 'GET, POST');
    return fail(405, 'GET or POST only.');
  } catch (e) {
    if (e instanceof VoicePickError) {
      if (e.status === 429) res.set('Retry-After', String(Math.ceil(PICK_WINDOW_MS / 1000)));
      return fail(e.status, e.message);
    }
    console.error('voicePick:error', e?.stack || e);
    return fail(500, 'Something went wrong. Please try again.');
  }
}
