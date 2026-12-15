/**
 * HTTP routing for the publishing service. Hosting rewrites /api/publish/**, /oauth/** and
 * /publish-admin to the one `publishApi` function (handlers/publish.js), which calls handle().
 * Kept free of firebase-functions so tests drive it with a fake req/res and an in-memory db.
 *
 *   POST /api/publish/v1/posts                 client API key (X-API-Key) or admin key
 *   GET  /api/publish/v1/posts/{id}            same
 *   GET  /api/publish/v1/posts?limit=20        same (recent posts, newest first)
 *   GET  /api/publish/v1/admin/accounts        admin key — connection status per platform
 *   POST /api/publish/v1/admin/api-keys        admin key — mint a client API key (shown once)
 *   DELETE /api/publish/v1/admin/api-keys/{keyId}
 *   GET|POST /oauth/{x|youtube|instagram}/start    admin key — returns { authorize_url }
 *   GET  /oauth/{x|youtube|instagram}/callback     the platforms redirect here
 *   GET  /publish-admin                        the internal upload screen
 */
import { safeEqual, pkcePair } from './crypto.js';
import { PLATFORMS, DEFAULT_CLIENT_ID, getClient, appCredentials, redirectUri } from './clients.js';
import { validatePostRequest } from './validate.js';
import {
  createPost, toApi, getPost, listPosts, createApiKey, revokeApiKey, clientForApiKey,
  saveOauthState, consumeOauthState, makeTokens, findIdempotent,
} from './service.js';
import { renderAdminPage, renderResultPage } from './adminPage.js';
import * as X from './x.js';
import * as YT from './youtube.js';
import * as IG from './instagram.js';

const NAMES = { x: 'X', instagram: 'Instagram', youtube: 'YouTube' };

function sendJson(res, status, body) {
  res.set('Cache-Control', 'no-store');
  res.status(status).json(body);
}
const fail = (res, status, code, message, details) => sendJson(res, status, { error: { code, message, ...(details ? { details } : {}) } });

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

/** Resolve the caller to a client id: API key → its client; admin key → ?client_id / body / default. */
async function authClient(req, ctx) {
  const apiKey = header(req, 'X-API-Key');
  if (apiKey) return clientForApiKey(ctx.db, apiKey);
  if (isAdmin(req, ctx)) {
    const id = String(req.query?.client_id || req.body?.client_id || DEFAULT_CLIENT_ID);
    return getClient(id) ? id : null;
  }
  return null;
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = req.rawBody ? req.rawBody.toString('utf8') : typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return Symbol.for('invalid-json'); }
}

const tokensFor = (ctx) => ctx.tokens || (ctx.tokens = makeTokens({ db: ctx.db, fetch: ctx.fetch, env: ctx.env, now: ctx.now }));

// ── client API ────────────────────────────────────────────────────────────────────────────────

async function postsCreate(req, res, ctx, clientId) {
  const body = parseBody(req);
  if (body === Symbol.for('invalid-json')) return fail(res, 400, 'INVALID_JSON', 'Body is not valid JSON.');
  // A replay is judged as of the original request, so a CMS retrying later with the same body
  // (whose publish_at may now be in the past) still gets its post back instead of a 400.
  const prior = await findIdempotent(ctx.db, clientId, body?.idempotency_key);
  const v = validatePostRequest(body, prior ? prior.createdAt : ctx.now());
  if (!v.ok) return fail(res, 400, 'VALIDATION_FAILED', v.errors.map((e) => e.message).join(' '), v.errors);

  const runnable = prior ? [] : PLATFORMS.filter((p) => v.post.routing[p]?.run);
  const notConnected = [];
  for (const p of runnable) if (!(await tokensFor(ctx).isConnected(clientId, p))) notConnected.push(p);
  if (notConnected.length) {
    return fail(res, 409, 'PLATFORM_NOT_CONNECTED',
      `${notConnected.map((p) => NAMES[p]).join(', ')} ${notConnected.length > 1 ? 'are' : 'is'} not connected (or needs reconnecting). Remove ${notConnected.length > 1 ? 'them' : 'it'} from targets, or ask Bosun to reconnect.`,
      notConnected.map((p) => ({ field: 'targets', message: `${p} is not connected` })));
  }

  const r = await createPost(ctx.db, { clientId, post: v.post, nowMs: ctx.now() });
  if (r.conflict) {
    return fail(res, 409, 'IDEMPOTENCY_CONFLICT', `idempotency_key "${v.post.idempotencyKey}" was already used for a different request (post ${r.id}). Use a new key for a new item.`);
  }
  const d = await getPost(ctx.db, r.id);
  return sendJson(res, r.created ? 201 : 200, { ...toApi(r.id, d), idempotent_replay: !r.created });
}

async function postsGet(req, res, ctx, clientId, id) {
  const d = await getPost(ctx.db, id);
  if (!d || d.clientId !== clientId) return fail(res, 404, 'NOT_FOUND', `No post ${id}.`);
  return sendJson(res, 200, toApi(id, d));
}

async function postsList(req, res, ctx, clientId) {
  const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 20, 1), 100);
  return sendJson(res, 200, { posts: await listPosts(ctx.db, clientId, limit) });
}

// ── OAuth ─────────────────────────────────────────────────────────────────────────────────────

async function oauthStart(req, res, ctx, platform) {
  if (!isAdmin(req, ctx)) return fail(res, 401, 'UNAUTHORIZED', 'Admin key required (X-Admin-Key header).');
  const clientId = String(req.query?.client_id || DEFAULT_CLIENT_ID);
  if (!getClient(clientId)) return fail(res, 400, 'UNKNOWN_CLIENT', `Unknown client ${clientId}.`);
  const creds = appCredentials(clientId, platform, ctx.env);
  if (!creds) return fail(res, 500, 'NOT_CONFIGURED', `${NAMES[platform]} app credentials are not configured for ${clientId}.`);
  const redirect = redirectUri(platform, ctx.env);
  let url;
  if (platform === 'x') {
    const { verifier, challenge } = pkcePair();
    const state = await saveOauthState(ctx.db, { clientId, platform, codeVerifier: verifier, nowMs: ctx.now() });
    url = X.authorizeUrl({ clientId: creds.clientId, redirectUri: redirect, state, codeChallenge: challenge });
  } else {
    const state = await saveOauthState(ctx.db, { clientId, platform, nowMs: ctx.now() });
    url = (platform === 'youtube' ? YT : IG).authorizeUrl({ clientId: creds.clientId, redirectUri: redirect, state });
  }
  return sendJson(res, 200, { authorize_url: url });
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
  const creds = appCredentials(st.clientId, platform, ctx.env);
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
    } else {
      t = await IG.exchangeCode(args);
      account = await IG.getMe({ fetch: ctx.fetch, accessToken: t.accessToken }).catch(() => ({ id: t.userId, username: null }));
      if (!account.id) account.id = t.userId;
    }
    await tokensFor(ctx).save(st.clientId, platform, { ...t, account });
    const who = account.username ? ` as @${account.username}` : '';
    return sendHtml(res, 200, renderResultPage({ ok: true, title: `${NAMES[platform]} connected`, message: `${getClient(st.clientId).name} is connected to ${NAMES[platform]}${who}.` }));
  } catch (e) {
    ctx.log?.('publish:oauth-failed', { platform, error: e.message });
    return sendHtml(res, 502, renderResultPage({ ok: false, title: `${NAMES[platform]} not connected`, message: e.message }));
  }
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

    let m = path.match(/^\/oauth\/(x|youtube|instagram)\/(start|callback)$/);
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
      const clientId = String(req.query?.client_id || DEFAULT_CLIENT_ID);
      if (!getClient(clientId)) return fail(res, 400, 'UNKNOWN_CLIENT', `Unknown client ${clientId}.`);
      if (path === '/api/publish/v1/admin/accounts' && method === 'GET') {
        return sendJson(res, 200, { client_id: clientId, accounts: await tokensFor(ctx).status(clientId) });
      }
      if (path === '/api/publish/v1/admin/api-keys' && method === 'POST') {
        const body = parseBody(req);
        const label = typeof body === 'object' && body ? String(body.label || '').slice(0, 80) : '';
        const { apiKey, keyId } = await createApiKey(ctx.db, { clientId, label, nowMs: ctx.now() });
        return sendJson(res, 201, { client_id: clientId, key_id: keyId, api_key: apiKey, note: 'Shown once. Store it now; only its hash is kept.' });
      }
      m = path.match(/^\/api\/publish\/v1\/admin\/api-keys\/([a-f0-9]{12})$/);
      if (m && method === 'DELETE') {
        return (await revokeApiKey(ctx.db, m[1], ctx.now())) ? sendJson(res, 200, { revoked: m[1] }) : fail(res, 404, 'NOT_FOUND', 'No such key.');
      }
      return fail(res, 404, 'NOT_FOUND', 'Unknown admin endpoint.');
    }

    if (path === '/api/publish/v1/posts' || path.startsWith('/api/publish/v1/posts/')) {
      const clientId = await authClient(req, ctx);
      if (!clientId) return fail(res, 401, 'UNAUTHORIZED', 'Missing or invalid API key. Send it in the X-API-Key header.');
      if (path === '/api/publish/v1/posts') {
        if (method === 'POST') return await postsCreate(req, res, ctx, clientId);
        if (method === 'GET') return await postsList(req, res, ctx, clientId);
        return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST or GET.');
      }
      if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      return await postsGet(req, res, ctx, clientId, decodeURIComponent(path.slice('/api/publish/v1/posts/'.length)));
    }

    return fail(res, 404, 'NOT_FOUND', 'Unknown endpoint.');
  } catch (e) {
    ctx.log?.('publish:internal-error', { path, error: e?.message || String(e) });
    return fail(res, 500, 'INTERNAL', 'Something went wrong on our side. Retry with the same idempotency_key; it is safe.');
  }
}
