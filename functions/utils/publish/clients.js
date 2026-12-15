/**
 * Social publishing clients (ETN first). Each client owns its OWN X / Google / Instagram apps, so
 * the app credentials are per client: `<PREFIX>_<PLATFORM>_CLIENT_ID` / `_CLIENT_SECRET`, read from
 * Secret Manager (bound to the functions in handlers/publish.js). Adding a client = one entry here
 * plus its six defineSecret lines and adding them to PUBLISH_SECRETS.
 *
 * Nothing in this file is a secret. The values live only in Secret Manager:
 *   firebase functions:secrets:set ETN_X_CLIENT_SECRET   (etc. — see docs/ETN_PUBLISH_API.md)
 */
import { defineSecret } from 'firebase-functions/params';

export const PLATFORMS = ['x', 'instagram', 'youtube'];

// Operator key for /oauth/*/start, the upload screen and the admin endpoints.
export const PUBLISH_ADMIN_KEY = defineSecret('PUBLISH_ADMIN_KEY');
// 32 random bytes, base64 — the AES-256-GCM key the platform tokens are encrypted with at rest.
export const PUBLISH_TOKEN_KEY = defineSecret('PUBLISH_TOKEN_KEY');

export const ETN_X_CLIENT_ID = defineSecret('ETN_X_CLIENT_ID');
export const ETN_X_CLIENT_SECRET = defineSecret('ETN_X_CLIENT_SECRET');
export const ETN_YOUTUBE_CLIENT_ID = defineSecret('ETN_YOUTUBE_CLIENT_ID');
export const ETN_YOUTUBE_CLIENT_SECRET = defineSecret('ETN_YOUTUBE_CLIENT_SECRET');
export const ETN_INSTAGRAM_CLIENT_ID = defineSecret('ETN_INSTAGRAM_CLIENT_ID');
export const ETN_INSTAGRAM_CLIENT_SECRET = defineSecret('ETN_INSTAGRAM_CLIENT_SECRET');

export const PUBLISH_SECRETS = [
  PUBLISH_ADMIN_KEY, PUBLISH_TOKEN_KEY,
  ETN_X_CLIENT_ID, ETN_X_CLIENT_SECRET,
  ETN_YOUTUBE_CLIENT_ID, ETN_YOUTUBE_CLIENT_SECRET,
  ETN_INSTAGRAM_CLIENT_ID, ETN_INSTAGRAM_CLIENT_SECRET,
];

export const CLIENTS = {
  etn: { id: 'etn', name: 'Erithazhal News', envPrefix: 'ETN' },
};

export const DEFAULT_CLIENT_ID = 'etn';

export function getClient(clientId) {
  return Object.prototype.hasOwnProperty.call(CLIENTS, clientId) ? CLIENTS[clientId] : null;
}

/** Public origin the platform apps' redirect URIs are registered under. */
export function baseUrl(env = process.env) {
  return String(env.PUBLISH_BASE_URL || 'https://practicethedeal.com').replace(/\/$/, '');
}

export function redirectUri(platform, env = process.env) {
  return `${baseUrl(env)}/oauth/${platform}/callback`;
}

/** The client's app credentials for one platform, from env (Secret Manager injects them). */
export function appCredentials(clientId, platform, env = process.env) {
  const client = getClient(clientId);
  if (!client || !PLATFORMS.includes(platform)) return null;
  const p = `${client.envPrefix}_${platform.toUpperCase()}`;
  const id = (env[`${p}_CLIENT_ID`] || '').trim();
  const secret = (env[`${p}_CLIENT_SECRET`] || '').trim();
  if (!id || !secret) return null;
  return { clientId: id, clientSecret: secret };
}
