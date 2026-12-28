/**
 * HTTP routing for the publishing service. Hosting rewrites /api/publish/**, /oauth/** and
 * /publish-admin to the one `publishApi` function (handlers/publish.js), which calls handle().
 * Kept free of firebase-functions so tests drive it with a fake req/res and an in-memory db.
 *
 * Everything is scoped to one of bosun's organisations (organisations/{orgId}):
 *
 *   Client API: X-API-Key (an org's key; the org is resolved from it). Rate-limited per key.
 *   POST /api/publish/v1/posts                 403 PUBLISH_DISABLED when the org's switch is off
 *   GET  /api/publish/v1/posts/{id}            only the key's own org's posts
 *   GET  /api/publish/v1/posts?limit=20
 *     (the upload screen calls the same three with X-Admin-Key + ?org_id=)
 *
 *   Operator API: X-Admin-Key
 *   GET    /api/publish/v1/admin/orgs                          every org + publish summary
 *   GET    /api/publish/v1/admin/orgs/{orgId}                  one org: summary + live account status
 *   PATCH  /api/publish/v1/admin/orgs/{orgId}                  { publish_enabled, rate_limit_per_minute }
 *   PUT    /api/publish/v1/admin/orgs/{orgId}/apps/{platform}  { client_id, client_secret } (the org's app)
 *   POST   /api/publish/v1/admin/orgs/{orgId}/api-keys         { label, rate_limit_per_minute } → key, once
 *   GET    /api/publish/v1/admin/orgs/{orgId}/api-keys         prefix + metadata only
 *   DELETE /api/publish/v1/admin/orgs/{orgId}/api-keys/{keyId}
 *   GET|POST /oauth/{x|youtube|instagram|facebook}/start?org_id=  → { authorize_url } for that org
 *   GET  /oauth/{x|youtube|instagram|facebook}/callback                 the platforms redirect here
 *   GET  /publish-admin                                        the internal upload screen
 *
 *   Customer API (same X-API-Key, utils/studio/api.js): POST /api/v1/shots, GET /api/v1/shots/{id},
 *   GET /api/v1/catalogue
 */
import { safeEqual, loadKey } from './crypto.js';
import { PLATFORMS, PLATFORM_NAMES as NAMES, redirectUri, defaultRateLimit } from './config.js';
import { validatePostRequest } from './validate.js';
import {
  createPost, toApi, getPost, listPosts, createApiKey, listApiKeys, revokeApiKey, resolveApiKey,
  takeRateLimit, consumeOauthState, makeTokens, findIdempotent, authorizeUrlFor,
} from './service.js';
import {
  getOrg, isPublishEnabled, publishSummary, listOrgs, setPublishSettings, setAppCredentials,
  getAppCredentials, isValidOrgId,
} from './orgs.js';
import { renderAdminPage, renderResultPage } from './adminPage.js';
import * as X from './x.js';
import * as YT from './youtube.js';
import * as IG from './instagram.js';
import * as FB from './facebook.js';
import { customerRoute } from '../studio/api.js';

function sendJson(res, status, body) {
  res.set('Cache-Control', 'no-store');
  res.status(status).json(body);
}
const fail = (res, status, code, message, details) => {
  res.apiError = { status, code, details }; // what was refused, for the caller's log (studio/api.js)
  return sendJson(res, status, { error: { code, message, ...(details ? { details } : {}) } });
};

function sendHtml(res, status, html) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex');
  res.status(status).type('html').send(html);
}

const header = (req, name) => {
  const v = typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()];
  return typeof v === 'string' ? v.trim() : '';
};

function isAdmin(req, ctx) {
  return safeEqual(header(req, 'X-Admin-Key'), String(ctx.env.PUBLISH_ADMIN_KEY || ''));
}

/**
 * Resolve the caller to an org. An API key → its org (plus the per-key rate limit); the admin key
 * → the org named by ?org_id (the upload screen). Returns { org, keyId } or sends the error.
 */
async function authOrg(req, res, ctx) {
  const apiKey = header(req, 'X-API-Key');
  if (apiKey) {
    const k = await resolveApiKey(ctx.db, apiKey, ctx.now());
    const org = k && await getOrg(ctx.db, k.orgId);
    if (!org) { fail(res, 401, 'UNAUTHORIZED', 'Missing or invalid API key. Send it in the X-API-Key header.'); return null; }
    res.apiOrgId = org.id;
    const limit = k.rateLimitPerMinute || org.publish.rateLimitPerMinute || defaultRateLimit(ctx.env);
    const rl = await takeRateLimit(ctx.db, { keyId: k.keyId, limit, nowMs: ctx.now() });
    res.set('X-RateLimit-Limit', String(rl.limit));
    res.set('X-RateLimit-Remaining', String(rl.remaining));
    if (!rl.ok) {
      res.set('Retry-After', String(rl.retryAfterSec));
      fail(res, 429, 'RATE_LIMITED', `Too many requests: this API key allows ${rl.limit} per minute. Retry after ${rl.retryAfterSec} s.`);
      return null;
    }
    return { org, keyId: k.keyId };
  }
  if (isAdmin(req, ctx)) {
    const org = await getOrg(ctx.db, String(req.query?.org_id || ''));
    if (!org) { fail(res, 400, 'UNKNOWN_ORG', 'Pass a valid org_id with the admin key.'); return null; }
    res.apiOrgId = org.id;
    return { org, keyId: null };
  }
  fail(res, 401, 'UNAUTHORIZED', 'Missing or invalid API key. Send it in the X-API-Key header.');
  return null;
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = req.rawBody ? req.rawBody.toString('utf8') : typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return Symbol.for('invalid-json'); }
}

const cryptoKey = (ctx) => ctx.cryptoKey || (ctx.cryptoKey = loadKey(ctx.env.PUBLISH_TOKEN_KEY));
const tokensFor = (ctx) => ctx.tokens || (ctx.tokens = makeTokens({ db: ctx.db, fetch: ctx.fetch, env: ctx.env, now: ctx.now }));

// ── client API ────────────────────────────────────────────────────────────────────────────────

async function postsCreate(req, res, ctx, org) {
  const orgId = org.id;
  if (!isPublishEnabled(org)) {
    return fail(res, 403, 'PUBLISH_DISABLED', 'Publishing is switched off for this organisation. Ask Bosun to turn it on.');
  }
  const body = parseBody(req);
  if (body === Symbol.for('invalid-json')) return fail(res, 400, 'INVALID_JSON', 'Body is not valid JSON.');
  // A replay is judged as of the original request, so a CMS retrying later with the same body
  // (whose publish_at may now be in the past) still gets its post back instead of a 400.
  const prior = await findIdempotent(ctx.db, orgId, body?.idempotency_key);
  const v = validatePostRequest(body, prior ? prior.createdAt : ctx.now());
  if (!v.ok) return fail(res, 400, 'VALIDATION_FAILED', v.errors.map((e) => e.message).join(' '), v.errors);

  const runnable = prior ? [] : PLATFORMS.filter((p) => v.post.routing[p]?.run);
  const notConnected = [];
  for (const p of runnable) if (!(await tokensFor(ctx).isConnected(orgId, p))) notConnected.push(p);
  if (notConnected.length) {
    return fail(res, 409, 'PLATFORM_NOT_CONNECTED',
      `${notConnected.map((p) => NAMES[p]).join(', ')} ${notConnected.length > 1 ? 'are' : 'is'} not connected (or needs reconnecting). Remove ${notConnected.length > 1 ? 'them' : 'it'} from targets, or ask Bosun to reconnect.`,
      notConnected.map((p) => ({ field: 'targets', message: `${p} is not connected` })));
  }

  const r = await createPost(ctx.db, { orgId, post: v.post, nowMs: ctx.now() });
  if (r.conflict) {
    return fail(res, 409, 'IDEMPOTENCY_CONFLICT', `idempotency_key "${v.post.idempotencyKey}" was already used for a different request (post ${r.id}). Use a new key for a new item.`);
  }
  const d = await getPost(ctx.db, r.id);
  return sendJson(res, r.created ? 201 : 200, { ...toApi(r.id, d), idempotent_replay: !r.created });
}

async function postsGet(req, res, ctx, org, id) {
  const d = await getPost(ctx.db, id);
  if (!d || d.orgId !== org.id) return fail(res, 404, 'NOT_FOUND', `No post ${id}.`);
  return sendJson(res, 200, toApi(id, d));
}

async function postsList(req, res, ctx, org) {
  const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 20, 1), 100);
  return sendJson(res, 200, { posts: await listPosts(ctx.db, org.id, limit) });
}

// ── OAuth ─────────────────────────────────────────────────────────────────────────────────────

async function oauthStart(req, res, ctx, platform) {
  if (!isAdmin(req, ctx)) return fail(res, 401, 'UNAUTHORIZED', 'Admin key required (X-Admin-Key header).');
  const org = await getOrg(ctx.db, String(req.query?.org_id || req.body?.org_id || ''));
  if (!org) return fail(res, 400, 'UNKNOWN_ORG', 'Pass the org_id of an existing organisation.');
  let url;
  try {
    url = await authorizeUrlFor({ db: ctx.db, key: cryptoKey(ctx), env: ctx.env, nowMs: ctx.now() }, org.id, platform);
  } catch (e) {
    if (e?.code !== 'NOT_CONFIGURED') throw e;
    return fail(res, 409, 'APP_NOT_CONFIGURED', `${NAMES[platform]} app credentials are not set for ${org.name}. PUT them to /api/publish/v1/admin/orgs/${org.id}/apps/${platform} first.`);
  }
  return sendJson(res, 200, { org_id: org.id, platform, authorize_url: url, expires_in: 600 });
}

async function oauthCallback(req, res, ctx, platform) {
  const q = req.query || {};
  const st = await consumeOauthState(ctx.db, String(q.state || ''), ctx.now());
  if (!st || st.platform !== platform) {
    return sendHtml(res, 400, renderResultPage({ ok: false, title: 'Link expired', message: 'This connect link is invalid or expired. Start again from the upload screen.' }));
  }
  if (q.error || !q.code) {
    return sendHtml(res, 400, renderResultPage({ ok: false, title: `${NAMES[platform]} not connected`, message: `The platform returned: ${String(q.error_description || q.error_reason || q.error || 'no code').slice(0, 200)}` }));
  }
  const org = await getOrg(ctx.db, st.orgId);
  const creds = org && await getAppCredentials(ctx.db, cryptoKey(ctx), st.orgId, platform);
  if (!creds) return sendHtml(res, 500, renderResultPage({ ok: false, title: 'Not configured', message: `${NAMES[platform]} app credentials are missing on the server.` }));
  const args = { fetch: ctx.fetch, clientId: creds.clientId, clientSecret: creds.clientSecret, redirectUri: redirectUri(platform, ctx.env), code: String(q.code) };
  try {
    let t;
    let account = { id: null, username: null };
    if (platform === 'x') {
      t = await X.exchangeCode({ ...args, codeVerifier: st.codeVerifier });
      account = await X.getMe({ fetch: ctx.fetch, accessToken: t.accessToken });
    } else if (platform === 'youtube') {
      t = await YT.exchangeCode(args);
    } else if (platform === 'facebook') {
      // The Page token is what gets stored; the org may pin which Page (organisations/{id}.publish.facebookPageId).
      t = await FB.exchangeCode({ ...args, pageId: org.publish?.facebookPageId || null });
      account = t.account;
    } else {
      t = await IG.exchangeCode(args);
      account = await IG.getMe({ fetch: ctx.fetch, accessToken: t.accessToken }).catch(() => ({ id: t.userId, username: null }));
      if (!account.id) account.id = t.userId;
    }
    await tokensFor(ctx).save(st.orgId, platform, { ...t, account });
    const who = account.username ? ` as @${account.username}` : '';
    return sendHtml(res, 200, renderResultPage({ ok: true, title: `${NAMES[platform]} connected`, message: `${org.name} is connected to ${NAMES[platform]}${who}.` }));
  } catch (e) {
    ctx.log?.('publish:oauth-failed', { platform, error: e.message });
    return sendHtml(res, 502, renderResultPage({ ok: false, title: `${NAMES[platform]} not connected`, message: e.message }));
  }
}

// ── operator API ──────────────────────────────────────────────────────────────────────────────

function rateLimitArg(body) {
  const v = body?.rate_limit_per_minute;
  if (v === undefined) return { ok: true, value: undefined };
  if (v === null) return { ok: true, value: null };
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 10000 ? { ok: true, value: n } : { ok: false };
}

async function adminRoute(req, res, ctx, path, method) {
  if (path === '/api/publish/v1/admin/orgs') {
    if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET. Organisations are created in the bosun Admin panel.');
    return sendJson(res, 200, { orgs: await listOrgs(ctx.db) });
  }
  const m = path.match(/^\/api\/publish\/v1\/admin\/orgs\/([^/]+)(\/.*)?$/);
  if (!m) return fail(res, 404, 'NOT_FOUND', 'Unknown admin endpoint.');
  const orgId = decodeURIComponent(m[1]);
  const rest = m[2] || '';
  const org = isValidOrgId(orgId) ? await getOrg(ctx.db, orgId) : null;
  if (!org) return fail(res, 404, 'UNKNOWN_ORG', `No organisation ${orgId}.`);
  const body = parseBody(req);
  if (body === Symbol.for('invalid-json')) return fail(res, 400, 'INVALID_JSON', 'Body is not valid JSON.');
  const b = body && typeof body === 'object' ? body : {};

  if (rest === '') {
    if (method === 'GET') {
      return sendJson(res, 200, { ...publishSummary(org), accounts: await tokensFor(ctx).status(org.id) });
    }
    if (method === 'PATCH') {
      const rl = rateLimitArg(b);
      if (!rl.ok) return fail(res, 400, 'VALIDATION_FAILED', 'rate_limit_per_minute must be an integer from 1 to 10000, or null.');
      if (b.publish_enabled !== undefined && typeof b.publish_enabled !== 'boolean') {
        return fail(res, 400, 'VALIDATION_FAILED', 'publish_enabled must be true or false.');
      }
      await setPublishSettings(ctx.db, org.id, { enabled: b.publish_enabled, rateLimitPerMinute: rl.value }, ctx.now());
      ctx.log?.('publish:org-settings', { orgId: org.id, enabled: b.publish_enabled, rateLimitPerMinute: rl.value });
      return sendJson(res, 200, publishSummary(await getOrg(ctx.db, org.id)));
    }
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET or PATCH.');
  }

  let mm = rest.match(/^\/apps\/(x|youtube|instagram|facebook)$/);
  if (mm) {
    if (method !== 'PUT') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use PUT.');
    const clientId = typeof b.client_id === 'string' ? b.client_id.trim() : '';
    const clientSecret = typeof b.client_secret === 'string' ? b.client_secret.trim() : '';
    if (!clientId || !clientSecret || clientId.length > 300 || clientSecret.length > 500) {
      return fail(res, 400, 'VALIDATION_FAILED', 'client_id and client_secret are required.');
    }
    await setAppCredentials(ctx.db, cryptoKey(ctx), org.id, mm[1], { clientId, clientSecret }, ctx.now());
    ctx.log?.('publish:app-credentials-set', { orgId: org.id, platform: mm[1] });
    return sendJson(res, 200, { org_id: org.id, platform: mm[1], configured: true, redirect_uri: redirectUri(mm[1], ctx.env) });
  }

  if (rest === '/api-keys') {
    if (method === 'GET') return sendJson(res, 200, { org_id: org.id, api_keys: await listApiKeys(ctx.db, org.id) });
    if (method === 'POST') {
      const rl = rateLimitArg(b);
      if (!rl.ok) return fail(res, 400, 'VALIDATION_FAILED', 'rate_limit_per_minute must be an integer from 1 to 10000, or null.');
      const label = String(b.label || '').slice(0, 80);
      const k = await createApiKey(ctx.db, { orgId: org.id, label, rateLimitPerMinute: rl.value || null, nowMs: ctx.now() });
      ctx.log?.('publish:api-key-created', { orgId: org.id, keyId: k.keyId });
      return sendJson(res, 201, {
        org_id: org.id, key_id: k.keyId, prefix: k.prefix, label, api_key: k.apiKey,
        note: 'Shown once. Store it now; only its hash is kept.',
      });
    }
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
  }

  mm = rest.match(/^\/api-keys\/([a-f0-9]{12})$/);
  if (mm) {
    if (method !== 'DELETE') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use DELETE.');
    if (!(await revokeApiKey(ctx.db, org.id, mm[1], ctx.now()))) return fail(res, 404, 'NOT_FOUND', 'This organisation has no such key.');
    ctx.log?.('publish:api-key-revoked', { orgId: org.id, keyId: mm[1] });
    return sendJson(res, 200, { org_id: org.id, revoked: mm[1] });
  }
  return fail(res, 404, 'NOT_FOUND', 'Unknown admin endpoint.');
}

// ── router ────────────────────────────────────────────────────────────────────────────────────

export async function handle(req, res, ctx) {
  const path = String(req.path || new URL(req.url || '/', 'http://x').pathname).replace(/\/+$/, '') || '/';
  const method = req.method;
  try {
    if (path === '/publish-admin') {
      if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      return sendHtml(res, 200, renderAdminPage());
    }

    let m = path.match(/^\/oauth\/(x|youtube|instagram|facebook)\/(start|callback)$/);
    if (m) {
      if (m[2] === 'start') {
        if (method !== 'GET' && method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
        return await oauthStart(req, res, ctx, m[1]);
      }
      if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      return await oauthCallback(req, res, ctx, m[1]);
    }

    if (path.startsWith('/api/publish/v1/admin/')) {
      if (!isAdmin(req, ctx)) return fail(res, 401, 'UNAUTHORIZED', 'Admin key required (X-Admin-Key header).');
      return await adminRoute(req, res, ctx, path, method);
    }

    if (path === '/api/publish/v1/posts' || path.startsWith('/api/publish/v1/posts/')) {
      if (method !== 'GET' && method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST or GET.');
      const who = await authOrg(req, res, ctx);
      if (!who) return undefined;
      if (path === '/api/publish/v1/posts') {
        if (method === 'POST') return await postsCreate(req, res, ctx, who.org);
        if (method === 'GET') return await postsList(req, res, ctx, who.org);
        return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST or GET.');
      }
      if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      return await postsGet(req, res, ctx, who.org, decodeURIComponent(path.slice('/api/publish/v1/posts/'.length)));
    }

    if (path.startsWith('/api/v1/')) {
      const h = { fail, sendJson, parseBody, authOrg, tokensFor };
      if (await customerRoute(req, res, ctx, h, path, method)) return undefined;
    }

    return fail(res, 404, 'NOT_FOUND', 'Unknown endpoint.');
  } catch (e) {
    ctx.log?.('publish:internal-error', { path, error: e?.message || String(e) });
    return fail(res, 500, 'INTERNAL', 'Something went wrong on our side. Retry with the same idempotency_key; it is safe.');
  }
}
