/**
 * Publishing on top of bosun's existing organisation model (organisations/{orgId}, created by the
 * operator through adminCreateOrg / the Admin panel; per-org secrets in orgSecrets/{orgId}).
 * A publishing customer is just an org; nothing here knows any customer by name.
 *
 *   organisations/{orgId}.publish = {
 *     enabled: bool,                    the per-org on/off switch (default off)
 *     rateLimitPerMinute: number|null,  default for the org's new API keys
 *     apps:     { x|instagram|youtube|facebook: { configured, clientId, updatedAt } }   non-secret
 *     accounts: { x|instagram|youtube|facebook: { connected, username, needsReconnect, updatedAt } }  mirror
 *     updatedAt
 *   }
 *   orgSecrets/{orgId}.publishApps.{platform} = { clientId, box }   box = AES-GCM({ clientSecret })
 *
 * Each org brings its OWN platform apps (its X app, its Google Cloud project, its Instagram app),
 * so the app credentials are per org and are set at onboarding through the admin API — never in
 * code or env. All writes are backend-only (firestore.rules: organisations writes false,
 * orgSecrets read/write false). Timestamps are ms numbers.
 */
import { encryptJson, decryptJson } from './crypto.js';
import { PLATFORMS } from './config.js';
import { featureOn } from '../features.js';

export const ORGS = 'organisations';
export const ORG_SECRETS = 'orgSecrets';

export const isValidOrgId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

const appAad = (orgId, platform) => `${orgId}/${platform}/app`;

/** { id, name, publish } or null. */
export async function getOrg(db, orgId) {
  if (!isValidOrgId(orgId)) return null;
  const snap = await db.collection(ORGS).doc(orgId).get();
  if (!snap.exists) return null;
  const d = snap.data();
  return { id: orgId, name: d.name || orgId, publish: d.publish || {}, features: d.features || null };
}

/** Publishing is the `publish` feature (utils/features.js); publish.enabled still counts for orgs without it. */
export const isPublishEnabled = (org) => !!org && featureOn(org, 'publish');

/** Non-secret publish summary of an org, for the admin API. */
export function publishSummary(org) {
  const p = org.publish || {};
  const apps = {};
  const accounts = {};
  for (const k of PLATFORMS) {
    apps[k] = { configured: !!p.apps?.[k]?.configured };
    const a = p.accounts?.[k];
    accounts[k] = a ? { connected: !!a.connected, username: a.username || null, needs_reconnect: !!a.needsReconnect } : { connected: false };
  }
  return {
    org_id: org.id, name: org.name, publish_enabled: isPublishEnabled(org),
    rate_limit_per_minute: p.rateLimitPerMinute || null, apps, accounts,
  };
}

/** Every organisation with its publish summary, by name (mirrors adminListOrgs). */
export async function listOrgs(db) {
  const snap = await db.collection(ORGS).orderBy('name').get();
  return snap.docs.map((d) => publishSummary({ id: d.id, name: d.data().name || d.id, publish: d.data().publish || {}, features: d.data().features || null }));
}

/** Turn publishing on/off and/or set the org's default per-key rate limit. Org must exist. */
export async function setPublishSettings(db, orgId, { enabled, rateLimitPerMinute }, nowMs) {
  const patch = { 'publish.updatedAt': nowMs };
  if (typeof enabled === 'boolean') { patch['publish.enabled'] = enabled; patch['features.publish'] = enabled; }
  if (rateLimitPerMinute !== undefined) patch['publish.rateLimitPerMinute'] = rateLimitPerMinute;
  await db.collection(ORGS).doc(orgId).update(patch);
}

/** Store the org's own app credentials for one platform (secret encrypted). */
export async function setAppCredentials(db, key, orgId, platform, { clientId, clientSecret }, nowMs) {
  const box = encryptJson({ clientSecret }, key, appAad(orgId, platform));
  await db.collection(ORG_SECRETS).doc(orgId).set(
    { publishApps: { [platform]: { clientId, box, updatedAt: nowMs } } },
    { merge: true },
  );
  await db.collection(ORGS).doc(orgId).update({
    [`publish.apps.${platform}`]: { configured: true, clientId, updatedAt: nowMs },
    'publish.updatedAt': nowMs,
  });
}

/** { clientId, clientSecret } of the org's app for this platform, or null if not set. */
export async function getAppCredentials(db, key, orgId, platform) {
  if (!isValidOrgId(orgId) || !PLATFORMS.includes(platform)) return null;
  const snap = await db.collection(ORG_SECRETS).doc(orgId).get();
  const a = snap.exists ? snap.data()?.publishApps?.[platform] : null;
  if (!a?.clientId || !a?.box) return null;
  const { clientSecret } = decryptJson(a.box, key, appAad(orgId, platform));
  return clientSecret ? { clientId: a.clientId, clientSecret } : null;
}

/** Mirror a platform connection's non-secret status onto the org doc (as Figma does). */
export async function mirrorAccount(db, orgId, platform, { connected, username = null, needsReconnect = false }, nowMs) {
  await db.collection(ORGS).doc(orgId).update({
    [`publish.accounts.${platform}`]: { connected, username, needsReconnect, updatedAt: nowMs },
  }).catch(() => {}); // the org doc is a display mirror; tokens are the source of truth
}
