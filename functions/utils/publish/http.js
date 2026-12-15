/**
 * One fetch wrapper for the three platform APIs. Every failure becomes a PlatformError that says
 * whether trying again could help (network error, 408, 429, 5xx) — the runner's backoff keys off it.
 * Never logs or echoes URLs or headers: they carry access tokens (Instagram takes them in the query).
 */

export class PlatformError extends Error {
  constructor(message, { status = 0, retryable = false, code = '', reconnect = false } = {}) {
    super(message);
    this.name = 'PlatformError';
    this.status = status;
    this.retryable = retryable;
    this.code = code;
    this.reconnect = reconnect; // the stored connection is dead; the operator must reconnect
  }
}

export const isRetryableStatus = (s) => s === 408 || s === 429 || s >= 500;

/** Pull a human-readable message out of X, Google and Instagram error bodies. */
export function extractError(data, fallback) {
  if (!data || typeof data !== 'object') return typeof data === 'string' && data ? data.slice(0, 300) : fallback;
  const e = data.error;
  if (e && typeof e === 'object') return e.error_user_msg || e.message || fallback;
  if (typeof e === 'string') return data.error_description ? `${e}: ${data.error_description}` : e;
  if (data.detail) return data.title ? `${data.title}: ${data.detail}` : data.detail;
  if (Array.isArray(data.errors) && data.errors[0]) return data.errors[0].message || data.errors[0].detail || fallback;
  if (data.error_message) return data.error_message;
  return fallback;
}

/**
 * @param {Function} fetchImpl
 * @param {string} url
 * @param {object} o  { method, headers, json, form, body, label, redirect }
 * @returns {Promise<{status:number, headers:Headers, data:any}>}
 */
export async function call(fetchImpl, url, o = {}) {
  const label = o.label || 'platform';
  const headers = { ...(o.headers || {}) };
  let body = o.body;
  if (o.json !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    body = JSON.stringify(o.json);
  } else if (o.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(Object.entries(o.form).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();
  }
  let res;
  try {
    res = await fetchImpl(url, { method: o.method || 'GET', headers, body, redirect: o.redirect || 'follow', ...(o.duplex ? { duplex: o.duplex } : {}) });
  } catch (e) {
    throw new PlatformError(`${label}: network error (${e?.message || e})`, { retryable: true, code: 'NETWORK' });
  }
  const text = await res.text().catch(() => '');
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  const okStatuses = o.okStatuses || [];
  if (!res.ok && !okStatuses.includes(res.status)) {
    const msg = extractError(data, `HTTP ${res.status}`);
    throw new PlatformError(`${label}: ${msg}`, { status: res.status, retryable: isRetryableStatus(res.status), code: `HTTP_${res.status}` });
  }
  return { status: res.status, headers: res.headers, data };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
