/**
 * Per-organisation feature switches: organisations/{orgId}.features.{key} = true | false.
 *
 * The registry below is the one place a feature is declared; adding a feature is one line. Bosun
 * operators switch features live from the Admin page ("Org features", adminSetOrgFeature, every
 * change written to adminAudit and the org's Studio activity). The backend enforces them: a
 * switched-off feature answers 403 FEATURE_DISABLED (HTTP API) or a permission-denied callable
 * error carrying { code: 'FEATURE_DISABLED', feature }. The Studio shows only enabled tabs.
 *
 * Defaults and older orgs:
 *   - a NEW org (adminCreateOrg) gets an explicit `features` map: everything off except the
 *     `newOrg: true` rows (studio, media, billing, team);
 *   - an org created before the switches existed has no `features` map; for it, a feature with a
 *     `legacy` rule keeps today's behaviour (publish = publish.enabled; reels, sourcing and the Call
 *     Point stay on), so deploying this changes nothing for existing customers;
 *   - an explicit features.{key} value always wins.
 * `publish` also honours the older publish.enabled switch for orgs without features.publish, and
 * setPublishSettings writes both, so the publish admin API and the Admin page agree.
 */
export const FEATURES = [
  // key            label                                  newOrg  legacy (org without a features map)
  ['studio', 'Studio page', true],
  ['media', 'Media library', true],
  ['voices', 'Voices', false],
  // Premium (ElevenLabs) voices 2, 3, 6, 7 in the catalogue, defaults and news shots (founder 19 Dec
  // 2026, MaadiVeedu first). Off for new and older orgs alike; reels always use a standard voice.
  ['premiumVoices', 'Premium voices', false],
  ['backgrounds', 'Music and backgrounds', false],
  ['apiKeys', 'Access keys for your systems', false],
  ['publish', 'Publishing to X, Instagram and YouTube', false, (org) => org?.publish?.enabled === true],
  ['shots', 'News shots (video from text)', false],
  ['reels', 'Listing reels', false, () => true],
  ['sourcing', 'Property sourcing', false, () => true],
  ['callPoint', 'Call Point', false, () => true],
  ['billing', 'Billing', true],
  ['team', 'Team', true],
].map(([key, label, newOrg, legacy = null]) => ({ key, label, newOrg, legacy }));

export const FEATURE_KEYS = FEATURES.map((f) => f.key);
const BY_KEY = new Map(FEATURES.map((f) => [f.key, f]));
export const isFeatureKey = (k) => BY_KEY.has(k);

/** The `features` map a new org is created with. */
export function newOrgFeatures() {
  return Object.fromEntries(FEATURES.map((f) => [f.key, f.newOrg]));
}

/** Is `key` on for this org doc (the raw organisations/{id} data)? */
export function featureOn(org, key) {
  const f = BY_KEY.get(key);
  if (!f || !org) return false;
  const explicit = org.features?.[key];
  if (typeof explicit === 'boolean') return explicit;
  if (key === 'publish') return f.legacy(org); // publish.enabled stays authoritative until features.publish is set
  if (org.features && typeof org.features === 'object') return f.newOrg;
  return f.legacy ? !!f.legacy(org) : f.newOrg;
}

/** { key: bool } for every registered feature. */
export function featureMap(org) {
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, featureOn(org, k)]));
}

/** For the Admin page: every feature with its label, state, and whether that state is explicit. */
export function featureRows(org) {
  return FEATURES.map((f) => ({ key: f.key, label: f.label, on: featureOn(org, f.key), explicit: typeof org?.features?.[f.key] === 'boolean' }));
}

export class FeatureDisabled extends Error {
  constructor(key) {
    super(`${BY_KEY.get(key)?.label || key} is not switched on for your organisation. Ask Bosun to enable it.`);
    this.code = 'FEATURE_DISABLED';
    this.feature = key;
  }
}

/** Throw FeatureDisabled unless every key is on. */
export function requireFeature(org, ...keys) {
  for (const k of keys) if (!featureOn(org, k)) throw new FeatureDisabled(k);
}

/** The Firestore update for one switch (dotted path, so the rest of the map is kept). */
export const featurePatch = (key, on, nowMs) => ({ [`features.${key}`]: !!on, featuresUpdatedAt: nowMs });

export const ADMIN_AUDIT = 'adminAudit';
