/**
 * Marketing board client — the signed calls Bosun makes to a customer's Work board
 * (MaadiVeedu: POST /api/ingest/work-item and GET /api/ingest/work-items, customer #2229).
 *
 * Signing is the same as every other Bosun to platform call (utils/sourcing.js#signPayload):
 * HMAC-SHA256 over `${timestamp}.${rawBody}` with the org's relay secret
 * (orgSecrets/{orgId}.sourcing.secret), sent as `x-bosun-signature` + `x-bosun-timestamp`.
 * The GET has no body, so it signs the fixed string `work-items`, as the platform expects.
 *
 * Every write carries a stable key, so a repeat is harmless on the platform side:
 *   upsert_goal  → goalId
 *   upsert_item  → externalId (the platform maps it to a fixed doc id)
 *   add_update   → updateId
 *   link_dev     → externalId (customer #2232, not live yet: a 400 `unknown_op` is reported as
 *                  `unsupported`, never as a failure the caller has to handle)
 *
 * Network behaviour: each request has a timeout; a network error or a 5xx is retried ONCE after a
 * short pause; a 4xx is never retried (the input is wrong and a retry cannot fix it). No method
 * throws for an HTTP or network failure: each returns `{ ok, status, error?, ... }`.
 */
import { signPayload } from './sourcing.js';

export const WRITE_PATH = '/api/ingest/work-item';
export const READ_PATH = '/api/ingest/work-items';
export const DEFAULT_TIMEOUT_MS = 20000;
export const RETRY_PAUSE_MS = 1500;

const GOAL_STATUSES = ['open', 'done', 'dropped'];
const ITEM_STATUSES = ['todo', 'doing', 'blocked', 'done', 'dropped'];
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** The board's two URLs from a base like `https://maadiveedu.com`. */
export function boardUrls(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('board-base-url-invalid');
  return { writeUrl: `${base}${WRITE_PATH}`, readUrl: `${base}${READ_PATH}` };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJson(resp) {
  const text = await resp.text().catch(() => '');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

/**
 * Build a client for one org's board.
 *   baseUrl   the platform origin
 *   secret    the org's relay secret
 *   orgId     sent in every write body (the platform checks it against its own BOSUN_ORG_ID)
 *   fetchImpl, sleep, timeoutMs, now  injectable for tests
 */
export function createBoardClient({ baseUrl, secret, orgId, fetchImpl = globalThis.fetch, sleep = sleepMs, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now }) {
  if (!secret) throw new Error('board-secret-missing');
  const { writeUrl, readUrl } = boardUrls(baseUrl);

  /** One request with one retry on a network error or 5xx. `build` makes fresh headers per try (fresh timestamp). */
  async function send(build) {
    let last = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { url, init } = build();
      try {
        const resp = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        const json = await readJson(resp);
        if (resp.ok) return { ok: true, status: resp.status, attempts: attempt, ...json };
        last = { ok: false, status: resp.status, error: String(json.error || `http-${resp.status}`), attempts: attempt };
        if (resp.status < 500) return last;
      } catch (e) {
        last = { ok: false, status: 0, error: `network: ${String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e).slice(0, 160)}`, attempts: attempt };
      }
      if (attempt === 1) await sleep(RETRY_PAUSE_MS);
    }
    return last;
  }

  function post(op, payload) {
    const body = JSON.stringify({ orgId, op, ...payload });
    return send(() => {
      const { signature, timestamp } = signPayload(secret, body, now());
      return {
        url: writeUrl,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-bosun-signature': signature, 'x-bosun-timestamp': timestamp },
          body,
        },
      };
    });
  }

  const refuse = (error) => Promise.resolve({ ok: false, status: 0, error, local: true });

  return {
    upsertGoal({ goalId, title, target = '', order = 0, status = 'open' }) {
      if (!ID_RE.test(String(goalId || ''))) return refuse('invalid_goalId');
      if (!String(title || '').trim()) return refuse('missing_title');
      if (!GOAL_STATUSES.includes(status)) return refuse('invalid_status');
      return post('upsert_goal', { goalId, title, target, order, status });
    },

    upsertItem(item) {
      const { externalId, goalId, title, why = '', unblocks = '', steps = [], assigneeUid = null, assigneeName = null, dueAt = null, proofRequired = false, status } = item || {};
      if (!String(externalId || '').trim()) return refuse('missing_externalId');
      if (!ID_RE.test(String(goalId || ''))) return refuse('invalid_goalId');
      if (!String(title || '').trim()) return refuse('missing_title');
      if (!Array.isArray(steps)) return refuse('invalid_steps');
      if (status != null && !ITEM_STATUSES.includes(status)) return refuse('invalid_status');
      return post('upsert_item', {
        externalId, goalId, title, why, unblocks, steps, assigneeUid, assigneeName, dueAt, proofRequired: proofRequired === true,
        ...(status != null ? { status } : {}),
      });
    },

    /** One update on an item. `updateId` is required here (the platform allows it optional) so a repeat never doubles. */
    addUpdate({ itemId, externalId, text, updateId }) {
      if (!itemId && !externalId) return refuse('missing_item');
      if (!String(text || '').trim()) return refuse('missing_text');
      if (!String(updateId || '').trim()) return refuse('missing_updateId');
      return post('add_update', { ...(itemId ? { itemId } : {}), ...(externalId ? { externalId } : {}), text, updateId });
    },

    /** Developer item tied to a GitHub issue. Not live on the platform yet (#2232): `unsupported: true` then. */
    async linkDev({ goalId, externalId, issueNumber, title }) {
      if (!ID_RE.test(String(goalId || ''))) return refuse('invalid_goalId');
      if (!String(externalId || '').trim()) return refuse('missing_externalId');
      if (!Number.isInteger(Number(issueNumber)) || Number(issueNumber) <= 0) return refuse('invalid_issueNumber');
      const r = await post('link_dev', { goalId, externalId, issueNumber: Number(issueNumber), title });
      if (!r.ok && (r.status === 400 || r.status === 404) && r.error === 'unknown_op') return { ...r, unsupported: true };
      return r;
    },

    /** Goals and items changed after `sinceMs`. `asOf` is the platform's clock at the read: store it as the next cursor. */
    async listItemsSince(sinceMs = 0) {
      const since = Math.max(0, Math.floor(Number(sinceMs) || 0));
      const r = await send(() => {
        const { signature, timestamp } = signPayload(secret, 'work-items', now());
        return { url: `${readUrl}?since=${since}`, init: { method: 'GET', headers: { 'x-bosun-signature': signature, 'x-bosun-timestamp': timestamp } } };
      });
      if (!r.ok) return r;
      return { ...r, goals: Array.isArray(r.goals) ? r.goals : [], items: Array.isArray(r.items) ? r.items : [], asOf: Number(r.asOf) || 0 };
    },
  };
}
