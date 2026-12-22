/**
 * Platform tokens, encrypted at rest (AES-256-GCM, key = PUBLISH_TOKEN_KEY), one doc per org per
 * platform: publishTokens/{orgId}__{platform}. Only `box` is secret; the rest (account handle,
 * expiry, health) is what the admin screen shows.
 *
 * Refresh is on demand (access token within 2 minutes of expiry) and from the daily maintenance job
 * (Instagram's 60-day token; a weekly keep-alive for X and Google). X ROTATES its refresh token on
 * every use, so two concurrent refreshes would burn the chain — a lease on the doc makes a refresh
 * single-flight; a second caller waits and reads the winner's token.
 */
import { encryptJson, decryptJson } from './crypto.js';
import { PlatformError, sleep as realSleep } from './http.js';
import { PLATFORMS } from './config.js';

export const TOKENS = 'publishTokens';
export const EXPIRY_SKEW_MS = 2 * 60 * 1000;
const LOCK_MS = 60 * 1000;

export const tokenDocId = (orgId, platform) => `${orgId}__${platform}`;

export function makeTokenStore({ db, key, refreshers, now = Date.now, sleep = realSleep, onStatus = async () => {} }) {
  const ref = (orgId, platform) => db.collection(TOKENS).doc(tokenDocId(orgId, platform));
  const aad = (orgId, platform) => `${orgId}/${platform}`;

  async function save(orgId, platform, t) {
    const at = now();
    await ref(orgId, platform).set({
      orgId, platform,
      box: encryptJson({ accessToken: t.accessToken, refreshToken: t.refreshToken || null }, key, aad(orgId, platform)),
      accessExpiresAt: at + (Number(t.expiresIn) || 3600) * 1000,
      issuedAt: at, lastRefreshAt: at, connectedAt: at,
      account: { id: t.account?.id || null, username: t.account?.username || null },
      scope: t.scope || '', needsReconnect: false, lastError: null, lockUntil: 0,
    });
    await onStatus(orgId, platform, { connected: true, username: t.account?.username || null, needsReconnect: false });
  }

  async function read(orgId, platform) {
    const snap = await ref(orgId, platform).get();
    if (!snap.exists) return null;
    const d = snap.data();
    return { doc: d, secret: decryptJson(d.box, key, aad(orgId, platform)) };
  }

  async function tryLock(r) {
    return db.runTransaction(async (tx) => {
      const s = await tx.get(r);
      if (!s.exists) return false;
      if ((s.data().lockUntil || 0) > now()) return false;
      tx.update(r, { lockUntil: now() + LOCK_MS });
      return true;
    });
  }

  /** Refresh now (single-flight). Returns { accessToken, account }. */
  async function refresh(orgId, platform, { force = false } = {}) {
    const r = ref(orgId, platform);
    for (let i = 0; i < 40; i++) {
      const cur = await read(orgId, platform);
      if (!cur) throw new PlatformError(`${platform} is not connected`, { code: 'NOT_CONNECTED', reconnect: true });
      if (!force && cur.doc.accessExpiresAt - now() > EXPIRY_SKEW_MS && i > 0) {
        return { accessToken: cur.secret.accessToken, account: cur.doc.account }; // someone else refreshed
      }
      if (await tryLock(r)) {
        try {
          const t = await refreshers[platform]({ orgId, refreshToken: cur.secret.refreshToken, accessToken: cur.secret.accessToken });
          const secret = { accessToken: t.accessToken, refreshToken: t.refreshToken || cur.secret.refreshToken || null };
          await r.update({
            box: encryptJson(secret, key, aad(orgId, platform)),
            accessExpiresAt: now() + (Number(t.expiresIn) || 3600) * 1000,
            lastRefreshAt: now(), needsReconnect: false, lastError: null, lockUntil: 0,
          });
          return { accessToken: secret.accessToken, account: cur.doc.account };
        } catch (e) {
          await r.update({ lockUntil: 0, lastError: String(e?.message || e).slice(0, 300), ...(e?.reconnect ? { needsReconnect: true } : {}) });
          if (e?.reconnect) await onStatus(orgId, platform, { connected: true, username: cur.doc.account?.username || null, needsReconnect: true });
          if (e instanceof PlatformError && e.reconnect) {
            e.message = `${e.message} — the ${platform} connection needs to be reconnected on the upload screen`;
          }
          throw e;
        }
      }
      if (force && i > 0) {
        const again = await read(orgId, platform);
        if (again && again.doc.lastRefreshAt > cur.doc.lastRefreshAt) return { accessToken: again.secret.accessToken, account: again.doc.account };
      }
      await sleep(1500);
    }
    throw new PlatformError(`${platform}: token refresh is busy`, { retryable: true, code: 'REFRESH_BUSY' });
  }

  /** A usable access token, refreshing first if it is (nearly) expired. */
  async function get(orgId, platform) {
    const cur = await read(orgId, platform);
    if (!cur) throw new PlatformError(`${platform} is not connected for this organisation`, { code: 'NOT_CONNECTED', reconnect: true });
    if (cur.doc.needsReconnect) {
      throw new PlatformError(`${platform} connection has expired or was revoked; reconnect it on the upload screen`, { code: 'NEEDS_RECONNECT', reconnect: true });
    }
    if (cur.doc.accessExpiresAt - now() > EXPIRY_SKEW_MS) return { accessToken: cur.secret.accessToken, account: cur.doc.account };
    return refresh(orgId, platform);
  }

  /** Non-secret connection status for every platform. */
  async function status(orgId) {
    const out = {};
    for (const p of PLATFORMS) {
      const snap = await ref(orgId, p).get();
      if (!snap.exists) { out[p] = { connected: false }; continue; }
      const d = snap.data();
      out[p] = {
        connected: true, username: d.account?.username || null, account_id: d.account?.id || null,
        access_expires_at: new Date(d.accessExpiresAt).toISOString(), last_refresh_at: new Date(d.lastRefreshAt).toISOString(),
        needs_reconnect: !!d.needsReconnect, last_error: d.lastError || null,
      };
    }
    return out;
  }

  /** Is this platform connected and usable (for the POST pre-check)? */
  async function isConnected(orgId, platform) {
    const snap = await ref(orgId, platform).get();
    return snap.exists && !snap.data().needsReconnect;
  }

  return { save, get, refresh, status, isConnected, read };
}

/**
 * What the maintenance job refreshes: Instagram when < 15 days remain (Instagram refuses tokens
 * younger than 24 h); X and YouTube once a week to keep the refresh chain alive.
 */
export function needsMaintenanceRefresh(doc, nowMs) {
  if (doc.needsReconnect) return false;
  const day = 24 * 3600 * 1000;
  if (doc.platform === 'facebook') return false; // Page and system-user tokens do not expire or refresh
  if (doc.platform === 'instagram') {
    return doc.accessExpiresAt - nowMs < 15 * day && nowMs - doc.lastRefreshAt > day && doc.accessExpiresAt > nowMs;
  }
  return nowMs - doc.lastRefreshAt > 7 * day;
}
