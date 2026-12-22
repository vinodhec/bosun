/**
 * Connection status for the marketing agent's hands, one doc per org:
 *
 *   marketing_connections/{orgId} = {
 *     instagram | facebook_page | meta_ads | whatsapp: { status, detail, checkedAt },
 *     checkedAt,
 *   }
 *   status: 'not_connected' | 'connected' | 'error'
 *
 * checkConnections(orgId) tests each with one harmless read:
 *   instagram       GET graph.instagram.com/me                  (publish token store)
 *   facebook_page   GET graph.facebook.com/{page-id}?fields=id,name  (publish token store)
 *   meta_ads        GET act_{id}?fields=account_status,currency,spend_cap,amount_spent,timezone_name
 *                   The ad account must be on Asia/Kolkata for live ads (Meta reports `today` in
 *                   the account's time zone). Otherwise meta_ads.readyForLive is false; in live
 *                   mode the status is `error`, in dry mode it stays `connected` with the reason.
 *                   meta_ads.adsStatus carries the ads watch's last pause line, when there is one.
 *   whatsapp        signed POST {sendUrl} { action: 'ping' } on the customer's site
 * Nothing is written to any platform. A check that throws is recorded as `error` with the reason.
 *
 * connectFacebookPageToken() stores a system-user token for a Page (the no-OAuth path in
 * docs/marketing-connections-setup.md) after checking it can read the Page.
 */
import * as IG from './publish/instagram.js';
import * as FB from './publish/facebook.js';
import { TOKENS, tokenDocId } from './publish/tokens.js';
import { ORG_SECRETS } from './publish/orgs.js';
import { signPayload } from './sourcing.js';
import { actId, adsConfig, readAdsPauseStatus } from './marketingAds.js';
import { whatsappConfig } from './marketingWhatsapp.js';
import { loadOrg, modeOf } from './marketingOps.js';

export const CONNECTIONS = 'marketing_connections';
export const CONNECTION_KINDS = ['instagram', 'facebook_page', 'meta_ads', 'whatsapp'];
const PUBLISH_PLATFORM = { instagram: 'instagram', facebook_page: 'facebook' };

const short = (e) => String(e?.message || e).slice(0, 300);
const st = (status, detail, at) => ({ status, detail: String(detail || '').slice(0, 300), checkedAt: at });

async function tokenDoc(db, orgId, platform) {
  const s = await db.collection(TOKENS).doc(tokenDocId(orgId, platform)).get();
  return s.exists ? s.data() : null;
}

/**
 * @param {object} deps
 *   db, fetch, now
 *   publishTokens   { get(orgId, platform) -> { accessToken, account } }  (makeTokens in production)
 *   adsClient       makeAdsClient(...) result (only readAccount is used)
 */
export async function checkConnections(orgId, { db, fetch, publishTokens, adsClient, now = Date.now }) {
  const org = await loadOrg(db, orgId);
  const at = now();
  const out = {};

  for (const kind of ['instagram', 'facebook_page']) {
    const platform = PUBLISH_PLATFORM[kind];
    try {
      const doc = await tokenDoc(db, orgId, platform);
      if (!doc) { out[kind] = st('not_connected', `${kind === 'instagram' ? 'Instagram' : 'Facebook Page'} is not connected`, at); continue; }
      if (doc.needsReconnect) { out[kind] = st('error', `needs reconnecting: ${doc.lastError || 'token expired or revoked'}`, at); continue; }
      const t = await publishTokens.get(orgId, platform);
      if (kind === 'instagram') {
        const me = await IG.getMe({ fetch, accessToken: t.accessToken });
        out[kind] = st('connected', `@${me.username || me.id}`, at);
      } else {
        const page = await FB.getPage({ fetch, accessToken: t.accessToken, pageId: t.account?.id || doc.account?.id });
        out[kind] = st('connected', `Page ${page.name || page.id}`, at);
      }
    } catch (e) {
      out[kind] = st('error', short(e), at);
    }
  }

  const ads = adsConfig(org);
  if (!actId(ads.adAccountId)) out.meta_ads = st('not_connected', 'no ad account id set', at);
  else {
    try {
      const a = await adsClient.readAccount(orgId);
      if (a.status !== 'active') out.meta_ads = st('error', `ad account is ${a.status}`, at);
      else if (a.currency && a.currency !== 'INR') out.meta_ads = st('error', `ad account currency is ${a.currency}; budgets here are in paise (INR)`, at);
      else if (!a.spendCapPaise) out.meta_ads = st('error', 'no account spending limit is set; set one before ads go live', at);
      else if (a.capReached) out.meta_ads = st('error', 'account spending limit reached', at);
      else if (a.timezoneProblem && modeOf(org, 'ads') === 'live') out.meta_ads = st('error', `not ready for live: ${a.timezoneProblem}`, at);
      else out.meta_ads = st('connected', `${a.name || a.id}, limit ${a.spendCapPaise} paise, spent ${a.amountSpentPaise} paise${a.timezoneProblem ? `; not ready for live: ${a.timezoneProblem}` : ''}`, at);
      out.meta_ads.readyForLive = out.meta_ads.status === 'connected' && !a.timezoneProblem;
      out.meta_ads.timezone = a.timezone;
      const pause = await readAdsPauseStatus(db, orgId);
      if (pause?.statusText) out.meta_ads.adsStatus = pause;
    } catch (e) {
      out.meta_ads = st(e?.code === 'NO_TOKEN' ? 'not_connected' : 'error', short(e), at);
    }
  }

  const wa = whatsappConfig(org);
  if (!wa.sendUrl) out.whatsapp = st('not_connected', 'no send URL set', at);
  else {
    try {
      const sec = await db.collection(ORG_SECRETS).doc(orgId).get();
      const secret = sec.exists ? sec.data()?.sourcing?.secret : null;
      if (!secret) throw new Error('no shared signing secret');
      const body = JSON.stringify({ action: 'ping', orgId });
      const { signature, timestamp } = signPayload(secret, body, at);
      const res = await fetch(wa.sendUrl, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-bosun-signature': signature, 'x-bosun-timestamp': String(timestamp) } });
      const data = await res.json().catch(() => null);
      if (res.status === 200 && data?.ok === true) {
        const n = Array.isArray(data.templates) ? data.templates.length : null;
        out.whatsapp = st('connected', `${data.provider || 'provider unknown'}${n !== null ? `, ${n} approved templates` : ''}`, at);
      } else out.whatsapp = st('error', `send route answered HTTP ${res.status}`, at);
    } catch (e) {
      out.whatsapp = st('error', short(e), at);
    }
  }

  await db.collection(CONNECTIONS).doc(orgId).set({ orgId, ...out, checkedAt: at });
  return out;
}

export async function readConnections(db, orgId) {
  const s = await db.collection(CONNECTIONS).doc(orgId).get();
  const d = s.exists ? s.data() : {};
  return Object.fromEntries(CONNECTION_KINDS.map((k) => [k, d[k] || { status: 'not_connected', detail: 'never checked', checkedAt: null }]));
}

/**
 * Store the Page token behind a system-user token (no OAuth): /me/accounts lists the Pages the
 * system user was given, with each Page's own token; that Page token is what posts.
 */
export async function connectFacebookPageToken({ fetch, tokens }, orgId, { token, pageId }) {
  const page = await FB.pageFromUserToken({ fetch, userToken: token, pageId });
  await FB.getPage({ fetch, accessToken: page.accessToken, pageId: page.id });
  await tokens.save(orgId, 'facebook', { accessToken: page.accessToken, refreshToken: null, expiresIn: FB.NO_EXPIRY_SECONDS, scope: 'system_user', account: { id: page.id, username: page.name } });
  return { id: page.id, name: page.name };
}
