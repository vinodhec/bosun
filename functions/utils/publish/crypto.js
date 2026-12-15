/**
 * Crypto helpers for the publishing service: AES-256-GCM boxes for platform tokens at rest, API-key
 * hashing, constant-time comparison, PKCE.
 */
import crypto from 'node:crypto';

export function loadKey(b64) {
  const key = Buffer.from(String(b64 || '').trim(), 'base64');
  if (key.length !== 32) throw new Error('PUBLISH_TOKEN_KEY must be 32 random bytes, base64-encoded');
  return key;
}

/**
 * Encrypt a JSON value. `aad` binds the box to where it is stored (e.g. "<orgId>/x") so a ciphertext
 * copied onto another client's or platform's record fails to decrypt.
 */
export function encryptJson(value, key, aad = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { v: 1, alg: 'A256GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

export function decryptJson(box, key, aad = '') {
  if (!box || box.v !== 1) throw new Error('unknown token box version');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

export const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** Constant-time string equality (hashing first makes the lengths equal). */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** PKCE S256 pair (RFC 7636). */
export function pkcePair() {
  const verifier = randomToken(48); // 64 chars, within 43..128
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** Stable JSON (sorted keys) for hashing a request body. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
