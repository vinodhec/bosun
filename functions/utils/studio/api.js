/**
 * The customer API's /api/v1 endpoints (one access key covers these and /api/publish/v1):
 *
 *   POST /api/v1/shots        make a news video (utils/studio/shots.js); 202 + the shot
 *   GET  /api/v1/shots/{id}   status, video_url when ready
 *   GET  /api/v1/catalogue    the org's numbered voices, music and backgrounds
 *
 * Called from utils/publish/routes.js handle() with its helpers, so auth, rate limit and the error
 * shape are the publishing API's own. docs/CUSTOMER_API.md is the contract.
 */
import { featureOn } from '../features.js';
import { blocksNewWork, lowBalanceMessage, walletStopLineInr } from '../../shared/billing.js';
import { PLATFORMS, PLATFORM_NAMES as NAMES } from '../publish/config.js';
import { validatePostRequest } from '../publish/validate.js';
import { listAssets } from './library.js';
import { catalogueView } from './catalogue.js';
import { validateShotRequest, createShot, inFlight, shotView, SHOTS, LIMITS } from './shots.js';

const disabled = (h, res, key, label) => h.fail(res, 403, 'FEATURE_DISABLED', `${label} is not switched on for your organisation. Ask Bosun to enable it.`, [{ field: 'feature', message: key }]);

async function orgData(db, orgId) {
  return (await db.collection('organisations').doc(orgId).get()).data() || {};
}

async function catalogue(req, res, ctx, h, org) {
  const raw = await orgData(ctx.db, org.id);
  const assets = await listAssets(ctx.db, org.id);
  return h.sendJson(res, 200, catalogueView({ studio: raw.studio || {}, assets, premium: featureOn(raw, 'premiumVoices') }));
}

async function shotsCreate(req, res, ctx, h, org) {
  const raw = await orgData(ctx.db, org.id);
  if (!featureOn(raw, 'shots')) return disabled(h, res, 'shots', 'News videos');
  const body = h.parseBody(req);
  if (body === Symbol.for('invalid-json')) return h.fail(res, 400, 'INVALID_JSON', 'Body is not valid JSON.');
  const nowMs = ctx.now();
  const assets = await listAssets(ctx.db, org.id);
  const v = validateShotRequest(body, { studio: raw.studio || {}, assets, nowMs, premium: featureOn(raw, 'premiumVoices') });
  if (!v.ok) return h.fail(res, 400, 'VALIDATION_FAILED', v.errors.map((e) => `${e.field}: ${e.message}`).join(' '), v.errors);
  const shot = v.shot;

  if (shot.publish) {
    if (!featureOn(raw, 'publish')) return disabled(h, res, 'publish', 'Publishing');
    const p = validatePostRequest({ ...shot.publish, idempotency_key: 'shot', media: [{ type: 'video', url: 'https://bosun.invalid/shot.mp4' }] }, nowMs);
    const notConnected = [];
    for (const k of PLATFORMS.filter((x) => p.post.routing[x]?.run)) if (!(await h.tokensFor(ctx).isConnected(org.id, k))) notConnected.push(k);
    if (notConnected.length) {
      return h.fail(res, 409, 'PLATFORM_NOT_CONNECTED',
        `${notConnected.map((k) => NAMES[k]).join(', ')} ${notConnected.length > 1 ? 'are' : 'is'} not connected. Remove ${notConnected.length > 1 ? 'them' : 'it'} from publish.targets, or connect ${notConnected.length > 1 ? 'them' : 'it'} in the Studio.`,
        notConnected.map((k) => ({ field: 'publish.targets', message: `${k} is not connected` })));
    }
  }
  const stopLine = walletStopLineInr(raw);
  if (blocksNewWork(raw.balance, stopLine)) return h.fail(res, 402, 'LOW_BALANCE', lowBalanceMessage(stopLine));
  const n = await inFlight(ctx.db, org.id);
  if (n >= LIMITS.IN_FLIGHT) {
    res.set('Retry-After', '60');
    return h.fail(res, 429, 'TOO_MANY_IN_PROGRESS', `${n} videos are already being made for your organisation. Retry when one is ready (about a minute each).`);
  }
  const r = await createShot(ctx.db, { orgId: org.id, keyId: h.keyId, shot, nowMs });
  if (r.conflict) return h.fail(res, 409, 'IDEMPOTENCY_CONFLICT', `idempotency_key "${shot.idempotencyKey}" was already used for a different request (shot ${r.id}). Use a new key for a new video.`);
  const d = (await ctx.db.collection(SHOTS).doc(r.id).get()).data();
  return h.sendJson(res, r.created ? 202 : 200, { ...shotView(r.id, d), idempotent_replay: !r.created });
}

async function shotsGet(req, res, ctx, h, org, id) {
  const snap = /^sht_[a-f0-9]{16}$/.test(id) ? await ctx.db.collection(SHOTS).doc(id).get() : null;
  if (!snap?.exists || snap.data().orgId !== org.id) return h.fail(res, 404, 'NOT_FOUND', `No shot ${id}.`);
  return h.sendJson(res, 200, shotView(id, snap.data()));
}

// The one message that repeats free text back (publish.targets) keeps it only when it looks like a name.
const safeMessage = (m) => String(m).replace(/^Unknown target "([\s\S]*)"\. Use/, (all, t) => (/^[\w-]{1,20}$/.test(t) ? all : 'Unknown target. Use')).slice(0, 160);

/**
 * One log line per refused POST /api/v1/shots, so a customer's 400 can be explained later. Only the
 * org, the error code and the field messages: never the key, the headers or the article.
 */
function logRefusal(res, ctx) {
  const e = res.apiError;
  if (!e || e.status < 400 || e.status > 499) return;
  ctx.log?.('shots:rejected', {
    orgId: res.apiOrgId || null, status: e.status, code: e.code,
    fields: (e.details || []).slice(0, 20).map((d) => ({ field: String(d.field).slice(0, 60), message: safeMessage(d.message) })),
  });
}

/** h = { fail, sendJson, parseBody, authOrg, tokensFor }. Returns true when the path was one of ours. */
export async function customerRoute(req, res, ctx, h, path, method) {
  const handled = await route(req, res, ctx, h, path, method);
  if (path === '/api/v1/shots') logRefusal(res, ctx);
  return handled;
}

async function route(req, res, ctx, h, path, method) {
  const isShots = path === '/api/v1/shots' || path.startsWith('/api/v1/shots/');
  if (!isShots && path !== '/api/v1/catalogue') return false;
  if (path === '/api/v1/shots' ? method !== 'POST' : method !== 'GET') {
    h.fail(res, 405, 'METHOD_NOT_ALLOWED', path === '/api/v1/shots' ? 'Use POST.' : 'Use GET.');
    return true;
  }
  const who = await h.authOrg(req, res, ctx);
  if (!who) return true;
  const hh = { ...h, keyId: who.keyId };
  if (path === '/api/v1/catalogue') await catalogue(req, res, ctx, hh, who.org);
  else if (path === '/api/v1/shots') await shotsCreate(req, res, ctx, hh, who.org);
  else await shotsGet(req, res, ctx, hh, who.org, decodeURIComponent(path.slice('/api/v1/shots/'.length)));
  return true;
}
