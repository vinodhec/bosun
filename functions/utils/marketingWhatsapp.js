/**
 * The marketing agent's WhatsApp hand. Bosun holds no WhatsApp credentials: the customer's site
 * sends, with its own provider, number, opt-out list and delivery log. Bosun asks it to, over one
 * signed route on the customer's site (it does not exist yet; see the setup ticket
 * "WhatsApp send route for the marketing agent"):
 *
 *   POST {sendUrl}            sendUrl = organisations/{id}.marketingConnections.whatsapp.sendUrl,
 *                             e.g. https://<customer-site>/api/ingest/whatsapp-send
 *   headers  x-bosun-signature: sha256=<hex HMAC of `${timestamp}.${body}`>, x-bosun-timestamp
 *            (the org's shared sourcing secret, orgSecrets/{id}.sourcing.secret; same scheme as
 *            /api/ingest/work-item)
 *   body     { action: 'send', orgId, opId, template: { name, language }, parameters: [string],
 *              buttonUrlParam?, recipient: { phone } | { listRef }, maxRecipients }
 *   reply    { ok, opId, accepted, skipped: { suppressed, no_opt_in, cap, duplicate, ... }, replay? }
 *
 *   body     { action: 'status', orgId, opId }
 *   reply    { ok, opId, counts: { queued, sent, delivered, read, failed }, updatedAt }
 *
 * Rules here (tests in test/marketing/whatsapp.test.mjs):
 *   - mode per org (marketingConnections.whatsapp.mode): `off` (default) refuses; `dry` logs the
 *     signed request it would send and sends nothing; `live` sends;
 *   - kill switch: refused;
 *   - template name must look like an approved WhatsApp template name (lowercase, digits, _);
 *     approval itself is checked by the customer side, which only sends approved templates;
 *   - every template parameter goes through contentGuard (no guard in live: refused);
 *   - per-day cap (marketingConnections.whatsapp.dailyCap, IST day): recipients are reserved
 *     before the call and what the site did not accept is given back afterwards;
 *   - opId: logged in marketing_ops, a repeat returns the first result; the site dedupes on it too.
 */
import { signPayload } from './sourcing.js';
import { ORG_SECRETS } from './publish/orgs.js';
import { checkGuard, connectionsConfig, istDateKey, killSwitchOn, loadOrg, modeOf, refuse, runOp, MarketingRefusal } from './marketingOps.js';
import { orgSiteUrl, tagLinksInText, tagUrlEnding } from './marketingLinks.js';

export const WA_DAILY = 'marketing_whatsapp_daily';
export const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
export const LANGUAGE_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
export const PHONE_RE = /^\+?[1-9]\d{7,14}$/;
export const TIMEOUT_MS = 20_000;

export function whatsappConfig(org) {
  const w = connectionsConfig(org).whatsapp;
  return w && typeof w === 'object' ? w : {};
}

const httpsUrl = (u) => { try { const x = new URL(String(u)); return x.protocol === 'https:' ? x.toString() : null; } catch { return null; } };

async function sharedSecret(db, orgId) {
  const s = await db.collection(ORG_SECRETS).doc(orgId).get();
  return s.exists ? s.data()?.sourcing?.secret || null : null;
}

/** Reserve up to `want` sends from today's cap. Returns how many were granted. */
export async function reserveDaily(db, { orgId, date, want, cap }) {
  const ref = db.collection(WA_DAILY).doc(`${orgId}__${date}`);
  return db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const used = s.exists ? s.data().reserved || 0 : 0;
    const grant = Math.max(0, Math.min(want, cap - used));
    if (grant > 0) tx.set(ref, { orgId, date, cap, reserved: used + grant }, { merge: true });
    return grant;
  });
}

export async function releaseDaily(db, { orgId, date, count }) {
  if (!(count > 0)) return;
  const ref = db.collection(WA_DAILY).doc(`${orgId}__${date}`);
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const used = s.exists ? s.data().reserved || 0 : 0;
    tx.set(ref, { reserved: Math.max(0, used - count) }, { merge: true });
  });
}

async function postSigned(fetch, url, secret, payload, now) {
  const body = JSON.stringify(payload);
  const { signature, timestamp } = signPayload(secret, body, now());
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, {
      method: 'POST', body, ...(ctl ? { signal: ctl.signal } : {}),
      headers: { 'content-type': 'application/json', 'x-bosun-signature': signature, 'x-bosun-timestamp': String(timestamp) },
    });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ask the customer's site to send one approved template.
 * @param {object} input  { opId, templateName, language, parameters, buttonUrlParam, phone | listRef, maxRecipients }
 * @param {object} deps   { fetch, contentGuard, now, log }
 */
export async function sendWhatsappTemplate(db, orgId, input = {}, { fetch, contentGuard, now = Date.now, log } = {}) {
  const org = await loadOrg(db, orgId);
  const mode = modeOf(org, 'whatsapp');
  const cfg = whatsappConfig(org);
  const { opId, templateName, language = 'en', phone = null, listRef = null } = input;
  // Links to the customer's own site get our tags before the content check and the log.
  const tags = { siteUrl: orgSiteUrl(org), channel: 'whatsapp', goalId: input.goalId, campaign: input.campaign || templateName, content: opId };
  const parameters = Array.isArray(input.parameters) ? input.parameters.map((p) => (typeof p === 'string' ? tagLinksInText(p, { ...tags, bare: true }) : p)) : input.parameters === undefined ? [] : input.parameters;
  const buttonUrlParam = input.buttonUrlParam ? tagUrlEnding(input.buttonUrlParam, tags) : null;
  const request = { templateName, language, parameters, buttonUrlParam, phone: phone ? `…${String(phone).slice(-4)}` : null, listRef, maxRecipients: input.maxRecipients ?? null };
  return runOp(db, { orgId, opId, kind: 'whatsapp.send', mode, request, now, log }, async () => {
    if (!org) return refuse('NO_ORG', 'organisation not found');
    if (killSwitchOn(org)) return refuse('KILL_SWITCH', 'the marketing kill switch is on for this organisation');
    if (mode === 'off') return refuse('MODE_OFF', 'WhatsApp is off for this organisation (marketingConnections.whatsapp.mode)');
    if (!TEMPLATE_NAME_RE.test(String(templateName || ''))) return refuse('BAD_TEMPLATE', 'templateName must be an approved template name: lowercase letters, digits and _');
    if (!LANGUAGE_RE.test(String(language))) return refuse('BAD_LANGUAGE', 'language must be a WhatsApp language code such as en, ta or en_US');
    if (!Array.isArray(parameters) || parameters.some((p) => typeof p !== 'string' || !p.trim() || p.length > 1024)) {
      return refuse('BAD_PARAMETERS', 'parameters must be non-empty strings of at most 1024 characters');
    }
    if (!!phone === !!listRef) return refuse('BAD_RECIPIENT', 'give exactly one of phone or listRef');
    if (phone && !PHONE_RE.test(String(phone).replace(/[\s-]/g, ''))) return refuse('BAD_RECIPIENT', 'phone must be a full number with country code');
    if (listRef && !/^[A-Za-z0-9_.:-]{1,120}$/.test(String(listRef))) return refuse('BAD_RECIPIENT', 'listRef must be a list id from the customer site');

    const cap = Number(cfg.dailyCap);
    if (!Number.isInteger(cap) || cap <= 0) return refuse('NO_CAP', 'marketingConnections.whatsapp.dailyCap is not set');
    const g = await checkGuard(contentGuard, 'contentGuard', mode, { orgId, opId, kind: 'whatsapp', texts: [...parameters, ...(buttonUrlParam ? [buttonUrlParam] : [])], detail: { templateName, language } });
    if (!g.ok) return refuse('CONTENT_REFUSED', g.reason);

    const sendUrl = httpsUrl(cfg.sendUrl);
    const want = phone ? 1 : Math.max(1, Math.min(Number(input.maxRecipients) || cap, cap));
    const payload = {
      action: 'send', orgId, opId, template: { name: templateName, language }, parameters,
      ...(buttonUrlParam ? { buttonUrlParam } : {}),
      recipient: phone ? { phone: String(phone).replace(/[\s-]/g, '') } : { listRef },
    };
    if (mode === 'dry') {
      return { status: 'dry', reason: g.guarded ? null : g.reason, result: { wouldPost: { url: sendUrl, payload: { ...payload, recipient: phone ? { phone: request.phone } : { listRef }, maxRecipients: want } } } };
    }
    if (!sendUrl) return refuse('NO_SEND_URL', 'marketingConnections.whatsapp.sendUrl is not set to an https URL');
    const secret = await sharedSecret(db, orgId);
    if (!secret) return refuse('NO_SECRET', 'the org has no shared signing secret (orgSecrets.sourcing.secret)');
    if (typeof fetch !== 'function') throw new MarketingRefusal('NO_FETCH', 'fetch not supplied');

    const date = istDateKey(now());
    const granted = await reserveDaily(db, { orgId, date, want, cap });
    if (granted < 1) return refuse('DAILY_CAP', `today's WhatsApp cap of ${cap} is used up`);
    let r;
    try {
      r = await postSigned(fetch, sendUrl, secret, { ...payload, maxRecipients: granted }, now);
    } catch (e) {
      // Unknown outcome: keep the reservation (the site may have sent) and let a retry with the
      // same opId find out; the site dedupes on opId.
      throw new Error(`WhatsApp send route did not answer: ${String(e?.message || e).slice(0, 200)}`);
    }
    if (r.status < 200 || r.status >= 300 || r.data?.ok !== true) {
      if (r.status >= 400 && r.status < 500) await releaseDaily(db, { orgId, date, count: granted });
      const msg = r.data?.error || r.data?.message || `HTTP ${r.status}`;
      if (r.status >= 400 && r.status < 500) return refuse('SITE_REFUSED', `the site refused: ${String(msg).slice(0, 300)}`);
      throw new Error(`WhatsApp send route failed: ${String(msg).slice(0, 300)}`);
    }
    const accepted = Math.max(0, Math.min(granted, Number(r.data.accepted) || 0));
    await releaseDaily(db, { orgId, date, count: granted - accepted });
    return { status: 'done', result: { accepted, skipped: r.data.skipped || {}, replay: !!r.data.replay } };
  });
}

/** Delivery counts for one send, read from the customer's site. Read only, no opId of its own. */
export async function readWhatsappStatus(db, orgId, opId, { fetch, now = Date.now } = {}) {
  const org = await loadOrg(db, orgId);
  if (!org || modeOf(org, 'whatsapp') !== 'live') throw new MarketingRefusal('MODE_OFF', 'WhatsApp is not live for this organisation');
  const sendUrl = httpsUrl(whatsappConfig(org).sendUrl);
  const secret = await sharedSecret(db, orgId);
  if (!sendUrl || !secret) throw new MarketingRefusal('NOT_CONNECTED', 'sendUrl or signing secret missing');
  const r = await postSigned(fetch, sendUrl, secret, { action: 'status', orgId, opId }, now);
  if (r.status !== 200 || r.data?.ok !== true) throw new Error(`WhatsApp status failed: HTTP ${r.status}`);
  return { opId, counts: r.data.counts || {}, updatedAt: r.data.updatedAt || null };
}
