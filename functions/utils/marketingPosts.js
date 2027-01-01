/**
 * The marketing agent's posting hand: put an Instagram / Facebook Page post into the existing
 * publish queue (publishPosts, run by publishPostCreated + publishWorker). It goes in directly,
 * not through the org-API-key HTTP route, and it passes the same validation as that route.
 *
 *   createMarketingPost(db, orgId, { platforms, caption, mediaUrl, mediaType, publishAt, opId },
 *                       { contentGuard, now, log })
 *
 * Rules, in order:
 *   1. opId is required; a repeat of a finished op returns the first post id (ops log
 *      marketing_ops), and the publish queue's own idempotency key `mkt:{opId}` backs that up.
 *   2. Kill switch on: refused. Mode `off` (default): refused. organisations/{id}.marketingConnections.posting.mode
 *      Links to the customer's own site in the caption get our tags (marketingLinks.js).
 *   3. The caption goes through contentGuard first. No guard in `live`: refused.
 *   4. `dry`: the post that would be queued is logged, nothing is queued.
 *   5. `live`: publishing must be on for the org and every platform connected; then the post is queued.
 */
import { validatePostRequest } from './publish/validate.js';
import { createPost } from './publish/service.js';
import { isPublishEnabled } from './publish/orgs.js';
import { TOKENS, tokenDocId } from './publish/tokens.js';
import { MarketingRefusal, checkGuard, killSwitchOn, loadOrg, modeOf, refuse, runOp } from './marketingOps.js';
import { orgSiteUrl, tagLinksInText } from './marketingLinks.js';

export const POST_PLATFORMS = { instagram: 'instagram', facebook: 'facebook', facebook_page: 'facebook' };

function normalisePlatforms(platforms) {
  const list = Array.isArray(platforms) ? platforms : [platforms];
  const out = [];
  for (const p of list) {
    const k = POST_PLATFORMS[String(p || '').toLowerCase()];
    if (!k) throw new MarketingRefusal('BAD_PLATFORM', `platform "${p}" is not one the marketing agent posts to; use instagram or facebook.`);
    if (!out.includes(k)) out.push(k);
  }
  if (!out.length) throw new MarketingRefusal('BAD_PLATFORM', 'platforms must name instagram, facebook or both.');
  return out;
}

const guessType = (url) => (/\.(mp4|mov|m4v|webm)(\?|$)/i.test(url) ? 'video' : 'image');

export function marketingPostBody({ platforms, caption, mediaUrl, mediaType, publishAt, opId }) {
  const urls = (Array.isArray(mediaUrl) ? mediaUrl : mediaUrl ? [mediaUrl] : []).filter(Boolean);
  return {
    idempotency_key: `mkt:${opId}`,
    targets: normalisePlatforms(platforms),
    caption: String(caption || ''),
    ...(urls.length ? { media: urls.map((url) => ({ url, type: mediaType || guessType(url) })) } : {}),
    ...(publishAt ? { publish_at: publishAt } : {}),
  };
}

async function connected(db, orgId, platform) {
  const s = await db.collection(TOKENS).doc(tokenDocId(orgId, platform)).get();
  return s.exists && !s.data().needsReconnect;
}

/**
 * @returns {Promise<{ status: 'done'|'dry'|'refused'|'in_progress', result: { postId, platforms }|null, reason, replay, opId }>}
 */
export async function createMarketingPost(db, orgId, rawInput = {}, { contentGuard, now = Date.now, log } = {}) {
  const opId = rawInput.opId;
  const org = await loadOrg(db, orgId);
  // Links in an Instagram caption cannot be tapped, so a shared caption is tagged as Facebook.
  const onFacebook = /facebook/i.test(String(rawInput.platforms));
  const caption = tagLinksInText(rawInput.caption, {
    siteUrl: orgSiteUrl(org), bare: onFacebook, channel: onFacebook ? 'facebook' : 'instagram', goalId: rawInput.goalId, campaign: rawInput.campaign || 'post', content: opId,
  });
  const input = { ...rawInput, caption };
  const mode = modeOf(org, 'posting');
  const request = { platforms: input.platforms, caption: input.caption, mediaUrl: input.mediaUrl, publishAt: input.publishAt || null };
  return runOp(db, { orgId, opId, kind: 'post.create', mode, request, now, log }, async () => {
    if (!org) return refuse('NO_ORG', 'organisation not found');
    if (killSwitchOn(org)) return refuse('KILL_SWITCH', 'the marketing kill switch is on for this organisation');
    if (mode === 'off') return refuse('MODE_OFF', 'posting is off for this organisation (marketingConnections.posting.mode)');

    const body = marketingPostBody({ ...input, opId });
    const v = validatePostRequest(body, now());
    if (!v.ok) return refuse('VALIDATION_FAILED', v.errors.map((e) => e.message).join(' '));

    const g = await checkGuard(contentGuard, 'contentGuard', mode, { orgId, opId, kind: 'post', texts: [v.post.caption], detail: { platforms: v.post.targets } });
    if (!g.ok) return refuse('CONTENT_REFUSED', g.reason);

    if (mode === 'dry') {
      return { status: 'dry', reason: g.guarded ? null : g.reason, result: { wouldQueue: { targets: v.post.targets, routing: v.post.routing, caption: v.post.caption, media: v.post.media, publishAtMs: v.post.publishAtMs } } };
    }
    if (!isPublishEnabled({ id: orgId, ...org })) return refuse('PUBLISH_DISABLED', 'publishing is switched off for this organisation');
    const runnable = v.post.targets.filter((p) => v.post.routing[p]?.run);
    if (!runnable.length) return refuse('NOTHING_TO_POST', Object.values(v.post.routing).map((r) => r.reason).filter(Boolean).join('; '));
    const missing = [];
    for (const p of runnable) if (!(await connected(db, orgId, p))) missing.push(p);
    if (missing.length) return refuse('NOT_CONNECTED', `${missing.join(', ')} not connected (or needs reconnecting)`);

    const r = await createPost(db, { orgId, post: v.post, nowMs: now() });
    if (r.conflict) return refuse('OP_ID_REUSED', 'this opId already queued a different post');
    return { status: 'done', result: { postId: r.id, created: r.created, platforms: runnable } };
  });
}
