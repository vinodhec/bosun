/**
 * The Studio page's backend: one callable (`studio`, handlers/studio.js) with an `action`, so the
 * page is one deploy unit and every action goes through the same gate:
 *
 *   memberContext → the caller is a member of the org (the active one, or `orgId` if they belong to
 *   it), the org has `studio` and the action's features switched on, and manager-only actions are
 *   done by an owner/admin. Billing actions also need canSeeBilling (manager, or the per-user
 *   canViewInvoices grant the invoices screen already uses).
 *
 * Secrets never go back to the browser: platform app secrets are write-only, an access key or a
 * rotated signing secret is returned once at creation and never again.
 *
 * deps: { db, storage, key: () => Buffer (PUBLISH_TOKEN_KEY), env, now: () => ms }
 */
import { memberContext, canSeeBilling, logActivity, listActivity, AccessError } from './access.js';
import { loadCatalogue, listMedia, addAsset, deleteAsset, setDefaults, costBreakdown, teamList, LibraryError, UPLOAD_RULES, stagingPrefix } from './library.js';
import { createApiKey, listApiKeys, revokeApiKey, authorizeUrlFor } from '../publish/service.js';
import { publishSummary, setAppCredentials } from '../publish/orgs.js';
import { PLATFORMS, PLATFORM_NAMES, defaultRateLimit } from '../publish/config.js';
import { invoiceSummary } from '../invoice.js';
import { generateSourcingSecret } from '../sourcing.js';
import { FEATURES } from '../features.js';
import { walletStopLineInr } from '../../shared/billing.js';

export class StudioError extends Error {
  constructor(code, message, details = undefined) { super(message); this.code = code; this.details = details; }
}
const bad = (message, field) => new StudioError('invalid-argument', message, field ? { field } : undefined);
const by = (c) => ({ uid: c.uid, email: c.email });
const toMs = (t) => (t == null ? null : typeof t === 'number' ? t : typeof t.toMillis === 'function' ? t.toMillis() : null);
const IST = 5.5 * 3600 * 1000;
const monthStartMs = (nowMs) => { const d = new Date(nowMs + IST); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); return d.getTime() - IST; };

async function invoicesFor(db, orgId) {
  const snap = await db.collection('invoices').where('orgId', '==', orgId).orderBy('issuedAtMs', 'desc').limit(100).get();
  return snap.docs.map((d) => ({ id: d.id, ...invoiceSummary(d.data()) }));
}

async function signingStatus(db, orgId) {
  const s = await db.collection('orgSecrets').doc(orgId).get();
  const sec = s.exists ? s.data()?.sourcing : null;
  return { set: !!sec?.secret, rotated_at_ms: toMs(sec?.rotatedAt ?? sec?.updatedAt ?? null) };
}

const usesSigning = (f) => !!(f.sourcing || f.reels || f.callPoint);

/** action → { features, manage, billing, run(c, data, deps) } */
export const ACTIONS = {
  // ── Overview ────────────────────────────────────────────────────────────────────────────────
  overview: {
    async run(c, _d, { db, now }) {
      const nowMs = now();
      const tabs = FEATURES.filter((f) => c.features[f.key]).map((f) => f.key);
      const out = {
        org: { id: c.orgId, name: c.org.name || c.orgId, logo_url: c.org.studio?.brand?.logoUrl || null },
        role: c.role, operator: !!c.operator, can_manage: c.role === 'owner' || c.role === 'admin',
        can_see_billing: canSeeBilling(c.role, c.user), features: c.features, on: tabs,
      };
      if (c.features.media) {
        const items = await listMedia(db, c.orgId, { limit: 200 });
        const since = monthStartMs(nowMs);
        out.media = { this_month: items.filter((m) => m.created_at_ms >= since).length, total: items.length, last_at_ms: items[0]?.created_at_ms || null };
      }
      if (c.features.publish) {
        const posts = await db.collection('publishPosts').where('orgId', '==', c.orgId).get();
        const since = monthStartMs(nowMs);
        out.published = { this_month: posts.docs.filter((p) => (toMs(p.data().createdAt) || 0) >= since && ['succeeded', 'partially_failed'].includes(p.data().status)).length };
      }
      if (out.can_see_billing && c.features.billing) {
        out.wallet = { balance_inr: Number(c.org.balance) || 0, stop_below_inr: walletStopLineInr(c.org) };
        const inv = await invoicesFor(db, c.orgId);
        const pending = inv.filter((i) => i.dueInr > 0);
        out.invoices = { pending: pending.length, pending_inr: pending.reduce((a, i) => a + i.dueInr, 0), pending_numbers: pending.map((i) => i.number) };
      }
      return out;
    },
  },
  activity: { run: async (c, d, { db }) => ({ items: await listActivity(db, c.orgId, Math.min(Number(d.limit) || 50, 200)) }) },

  // ── Media ───────────────────────────────────────────────────────────────────────────────────
  'media.list': { features: ['media'], run: async (c, d, { db }) => ({ items: await listMedia(db, c.orgId, { limit: Number(d.limit) || 60 }) }) },

  // ── Voices, music, backgrounds ──────────────────────────────────────────────────────────────
  catalogue: {
    async run(c, _d, { db }) {
      const { view } = await loadCatalogue(db, c.orgId, c.org);
      // The voice picked for tutorial videos on the guest link (utils/studio/voicePick.js), if any.
      const tv = c.org.studio?.tutorialVoice;
      return {
        ...view,
        tutorial_voice: tv?.number ? { number: tv.number, name: tv.name || null, picked_at_ms: tv.pickedAtMs || null } : null,
        upload: Object.fromEntries(Object.entries(UPLOAD_RULES).map(([k, r]) => [k, { max_bytes: r.maxBytes, types: Object.keys(r.types) }])),
        upload_prefix: stagingPrefix(c.orgId, c.uid),
      };
    },
  },
  'defaults.set': {
    manage: true,
    async run(c, d, { db }) {
      const input = {};
      if (d.voices) { if (!c.features.voices) throw featureOff('voices'); input.voices = d.voices; }
      if (d.music || d.background) { if (!c.features.backgrounds) throw featureOff('backgrounds'); input.music = d.music; input.background = d.background; }
      const { patch } = await setDefaults(db, c.orgId, input);
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'defaults.set', detail: describePatch(patch) });
      return { ok: true };
    },
  },
  'asset.add': {
    features: ['backgrounds'],
    async run(c, d, { db, storage, now }) {
      const a = await addAsset(db, storage, {
        orgId: c.orgId, uid: c.uid, kind: d.kind, uploadPath: d.uploadPath, name: d.name, palette: d.palette ?? null,
        durationSec: Number.isFinite(Number(d.durationSec)) && Number(d.durationSec) > 0 ? Math.round(Number(d.durationSec) * 10) / 10 : null,
        nowMs: now(),
      });
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'asset.add', detail: `${a.kind === 'music' ? 'Music' : 'Background'} ${a.number} · ${a.name} added` });
      return { id: a.id, number: a.number, kind: a.kind, name: a.name, url: a.url };
    },
  },
  'asset.delete': {
    features: ['backgrounds'], manage: true,
    async run(c, d, { db, now }) {
      const r = await deleteAsset(db, { orgId: c.orgId, id: d.id, nowMs: now() });
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'asset.delete', detail: `${r.kind === 'music' ? 'Music' : 'Background'} ${r.number} removed` });
      return { ok: true, number: r.number };
    },
  },

  // ── Access keys (the org's systems calling Bosun) ───────────────────────────────────────────
  'keys.list': {
    features: ['apiKeys'],
    run: async (c, _d, { db, env }) => ({ keys: await listApiKeys(db, c.orgId), rate_limit_per_minute: c.org.publish?.rateLimitPerMinute || defaultRateLimit(env) }),
  },
  'keys.create': {
    features: ['apiKeys'], manage: true,
    async run(c, d, { db, now }) {
      const label = String(d.label ?? '').trim().slice(0, 60);
      if (!label) throw bad('Give the key a name, e.g. "Newsroom CMS".', 'label');
      const live = (await listApiKeys(db, c.orgId)).filter((k) => k.active).length;
      if (live >= 10) throw new StudioError('failed-precondition', 'You already have 10 keys. Revoke one you no longer use first.');
      const k = await createApiKey(db, { orgId: c.orgId, label, nowMs: now(), createdBy: c.email || c.uid });
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'keys.create', detail: `Key "${label}" (${k.prefix}…) created` });
      return { api_key: k.apiKey, key_id: k.keyId, prefix: k.prefix, shown_once: true };
    },
  },
  'keys.revoke': {
    features: ['apiKeys'], manage: true,
    async run(c, d, { db, now }) {
      const ok = await revokeApiKey(db, c.orgId, String(d.keyId ?? ''), now());
      if (!ok) throw new StudioError('not-found', 'No such key.');
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'keys.revoke', detail: `Key ${d.keyId} revoked` });
      return { ok: true };
    },
  },

  // ── Connected accounts (the org's OWN X / Instagram / YouTube apps) ─────────────────────────
  accounts: {
    async run(c, _d, { db }) {
      const sum = publishSummary({ id: c.orgId, name: c.org.name, publish: c.org.publish || {}, features: c.org.features || null });
      const sign = await signingStatus(db, c.orgId);
      return {
        publish_on: c.features.publish,
        platforms: PLATFORMS.map((p) => ({ platform: p, name: PLATFORM_NAMES[p], app_configured: sum.apps[p].configured, client_id: c.org.publish?.apps?.[p]?.clientId || null, ...sum.accounts[p] })),
        signing_secret: usesSigning(c.features) ? sign : null,
      };
    },
  },
  'accounts.setApp': {
    features: ['publish'], manage: true,
    async run(c, d, { db, key, now }) {
      const platform = String(d.platform ?? '');
      if (!PLATFORMS.includes(platform)) throw bad('platform must be x, instagram, youtube or facebook.', 'platform');
      const clientId = String(d.clientId ?? '').trim();
      const clientSecret = String(d.clientSecret ?? '').trim();
      if (!clientId || clientId.length > 300) throw bad('Client ID is required.', 'clientId');
      if (!clientSecret || clientSecret.length > 500) throw bad('Client secret is required.', 'clientSecret');
      await setAppCredentials(db, key(), c.orgId, platform, { clientId, clientSecret }, now());
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'accounts.setApp', detail: `${PLATFORM_NAMES[platform]} app keys saved` });
      return { ok: true, platform, app_configured: true };
    },
  },
  'accounts.connect': {
    features: ['publish'], manage: true,
    async run(c, d, { db, key, env, now }) {
      const platform = String(d.platform ?? '');
      if (!PLATFORMS.includes(platform)) throw bad('platform must be x, instagram, youtube or facebook.', 'platform');
      try {
        // Always the caller's own org: the org comes from memberContext, never from the request.
        const url = await authorizeUrlFor({ db, key: key(), env, nowMs: now() }, c.orgId, platform);
        await logActivity(db, { orgId: c.orgId, by: by(c), action: 'accounts.connect', detail: `${PLATFORM_NAMES[platform]} connect started` });
        return { authorize_url: url, expires_in: 600 };
      } catch (e) {
        if (e?.code === 'NOT_CONFIGURED') throw new StudioError('failed-precondition', `Add your ${PLATFORM_NAMES[platform]} app keys first.`);
        throw e;
      }
    },
  },
  'signing.rotate': {
    // The signed-request secret is shared by every customer→Bosun call (sourcing, listing reels,
    // the Call Point), so any one of them being on is enough; `accounts` shows it on the same rule.
    manage: true,
    async run(c, d, { db, now }) {
      if (!usesSigning(c.features)) throw new StudioError('permission-denied', 'This part of the Studio is not switched on for your organisation.', { code: 'FEATURE_DISABLED', feature: 'sourcing' });
      if (d.confirm !== 'ROTATE') throw bad('Type ROTATE to confirm. Your platform stops working with Bosun until it has the new secret.', 'confirm');
      const secret = generateSourcingSecret();
      await db.collection('orgSecrets').doc(c.orgId).set({ sourcing: { secret, rotatedAt: now(), rotatedBy: c.email || c.uid } }, { merge: true });
      await logActivity(db, { orgId: c.orgId, by: by(c), action: 'signing.rotate', detail: 'Signing secret rotated' });
      return { secret, shown_once: true };
    },
  },

  // ── Sourcing ────────────────────────────────────────────────────────────────────────────────
  sourcing: {
    features: ['sourcing'],
    async run(c, d, { db }) {
      const s = c.org.sourcing || {};
      const snap = await db.collection('sourcingRuns').where('orgId', '==', c.orgId).orderBy('startedAt', 'desc').limit(Math.min(Number(d.limit) || 30, 100)).get();
      const runs = snap.docs.map((r) => {
        const x = r.data();
        return {
          id: r.id, trigger: x.trigger || 'cron', status: x.status || 'done', started_at_ms: toMs(x.startedAt), relayed: x.relayed || 0,
          amount_inr: c.features.billing && canSeeBilling(c.role, c.user) ? x.amountInr || 0 : undefined,
          localities: (x.targets || []).map((t) => t.locality).filter(Boolean).slice(0, 6),
        };
      });
      const lastOf = (pred) => runs.find(pred)?.started_at_ms || null;
      return {
        enabled: s.enabled !== false && !!s.webhookUrl,
        lanes: [
          { key: 'supply', label: 'Sellers (supply)', on: s.enabled !== false && !!s.webhookUrl, last_run_ms: lastOf((r) => !/buyer/i.test(r.trigger)) },
          { key: 'buyers', label: 'Buyers', on: s.buyerLane === true, last_run_ms: lastOf((r) => /buyer/i.test(r.trigger)) },
          { key: 'buyerChecks', label: 'Buyer checks', on: s.buyerLeads === true, last_run_ms: null },
        ],
        runs,
      };
    },
  },

  // ── Billing ─────────────────────────────────────────────────────────────────────────────────
  billing: {
    features: ['billing'], billing: true,
    async run(c, _d, { db }) {
      const inv = await invoicesFor(db, c.orgId);
      return {
        wallet: { balance_inr: Number(c.org.balance) || 0, stop_below_inr: walletStopLineInr(c.org) },
        pending: inv.filter((i) => i.dueInr > 0),
        paid: inv.filter((i) => i.dueInr <= 0).slice(0, 24),
        totals: { invoices: inv.length, pending_inr: inv.reduce((a, i) => a + i.dueInr, 0) },
      };
    },
  },
  costs: {
    features: ['billing'], billing: true,
    run: async (c, d, { db, now }) => costBreakdown(db, c.orgId, { nowMs: now(), months: Math.min(Math.max(Number(d.months) || 6, 1), 24) }),
  },

  // ── Team ────────────────────────────────────────────────────────────────────────────────────
  team: { features: ['team'], run: async (c, _d, { db }) => ({ members: await teamList(db, c.orgId, { viewerIsOperator: !!c.operator }) }) },
};

function featureOff(feature) {
  return new StudioError('permission-denied', 'This part of the Studio is not switched on for your organisation.', { code: 'FEATURE_DISABLED', feature });
}

function describePatch(patch) {
  return Object.entries(patch).filter(([k]) => k !== 'studio.updatedAtMs')
    .map(([k, v]) => `${k.replace('studio.', '').replace('.breakingDefault', ' (breaking)').replace('.default', '')} → ${v ?? 'none'}`).join(', ').slice(0, 280);
}

/**
 * Run one action for a signed-in caller. Throws StudioError / AccessError / LibraryError, all with
 * an HttpsError `code` (the handler maps them 1:1).
 */
export async function runStudioAction(deps, auth, data = {}) {
  const action = String(data.action ?? '');
  const a = ACTIONS[action];
  if (!a) throw bad(`Unknown action "${action}".`, 'action');
  const c = await memberContext(deps.db, auth, data.orgId ? String(data.orgId) : null, { features: a.features || [], manage: !!a.manage });
  if (a.billing && !canSeeBilling(c.role, c.user)) {
    throw new StudioError('permission-denied', 'Billing is visible to your organisation\'s owners and admins.', { code: 'BILLING_ONLY' });
  }
  return a.run(c, data, deps);
}

export { AccessError, LibraryError };
