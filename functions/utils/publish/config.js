/**
 * Social publishing: static configuration. Nothing here is per organisation and nothing here is a
 * secret. Per-org state lives on the org (utils/publish/orgs.js):
 *   organisations/{orgId}.publish   on/off switch, rate limit, connected-account mirror (non-secret)
 *   orgSecrets/{orgId}.publishApps  the org's own X / Google / Instagram / Meta app credentials (encrypted)
 *   publishTokens/{orgId}__{p}      the org's connected-account tokens (encrypted)
 *
 * The only Secret Manager secrets are service-wide (bound in handlers/publish.js):
 *   PUBLISH_ADMIN_KEY   operator key for /oauth/{p}/start, the upload screen, the admin endpoints
 *   PUBLISH_TOKEN_KEY   32 random bytes, base64: the AES-256-GCM key for tokens and app secrets
 */
import { defineSecret } from 'firebase-functions/params';

export const PLATFORMS = ['x', 'instagram', 'youtube', 'facebook'];
export const PLATFORM_NAMES = { x: 'X', instagram: 'Instagram', youtube: 'YouTube', facebook: 'Facebook Page' };

export const PUBLISH_ADMIN_KEY = defineSecret('PUBLISH_ADMIN_KEY');
export const PUBLISH_TOKEN_KEY = defineSecret('PUBLISH_TOKEN_KEY');
export const PUBLISH_SECRETS = [PUBLISH_ADMIN_KEY, PUBLISH_TOKEN_KEY];

/** Requests per minute per API key when neither the key nor the env sets one. */
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;

export function defaultRateLimit(env = process.env) {
  const n = parseInt(env.PUBLISH_RATE_LIMIT_PER_MINUTE, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RATE_LIMIT_PER_MINUTE;
}

/** Public origin the platform apps' redirect URIs are registered under. */
export function baseUrl(env = process.env) {
  return String(env.PUBLISH_BASE_URL || 'https://practicethedeal.com').replace(/\/$/, '');
}

export function redirectUri(platform, env = process.env) {
  return `${baseUrl(env)}/oauth/${platform}/callback`;
}
