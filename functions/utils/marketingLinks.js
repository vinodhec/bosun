/**
 * Tagged links for everything the marketing agent hands out: ads, posts, poster QR codes, WhatsApp.
 * The one place a link gets its UTM tags. Pure code: a model may name the channel, the page and a
 * short word for the piece, never the link itself. Naming convention: docs/marketing-links.md.
 *
 * Every link we make has a utm_campaign that starts with CAMPAIGN_PREFIX. That is how
 * marketingGoalReport.js tells our results from other tagged visits (ChatGPT adds its own
 * utm_source; the site's own alerts use `notify`). The site's weekly report lower-cases a tag and
 * cuts it at 60 characters, so every value here is already lower case and no longer than that.
 */
import crypto from 'node:crypto';

export const CAMPAIGN_PREFIX = 'mk-';
export const TAG_MAX = 60;

/** channel → utm_source and utm_medium. The site counts `paid_social` and `cpc` as paid ads. */
export const LINK_CHANNELS = {
  meta_ad: { source: 'meta', medium: 'paid_social', label: 'the Meta ad' },
  google_ad: { source: 'google', medium: 'cpc', label: 'the Google ad' },
  facebook: { source: 'facebook', medium: 'social', label: 'the Facebook post' },
  instagram: { source: 'instagram', medium: 'social', label: 'Instagram (bio link or story sticker)' },
  youtube: { source: 'youtube', medium: 'social', label: 'the YouTube description' },
  google_business: { source: 'google_business', medium: 'social', label: 'the Google Business Profile post' },
  blog: { source: 'blog', medium: 'content', label: 'the blog post' },
  whatsapp: { source: 'whatsapp', medium: 'message', label: 'the WhatsApp message' },
  whatsapp_status: { source: 'whatsapp', medium: 'status', label: 'the WhatsApp status' },
  poster: { source: 'poster', medium: 'qr', label: 'the poster' },
  other: { source: 'shared_link', medium: 'link', label: 'sharing' },
};

/** Where a link goes when no page is named. */
const DEFAULT_PAGES = { G1: '/post-property', G2: '/properties' };
/** Staff pages, APIs and links that are personal or carry their own tag: never tagged, never handed out. */
const PRIVATE_PAGE = /^\/(admin|api|org|dashboard|debug|design-system|act-as|r|l|u|complete|renew|seller-buyers|unsubscribe|wa-debug|test-[^/]*)(\/|$)/i;

export class LinkError extends Error {}

const shortHash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 6);

/**
 * Lower-case words joined by hyphens. Too long: cut, with a short hash so two long names stay apart.
 * No Latin letter or digit at all (a Tamil name): the short hash stands in for it.
 */
export function tagSlug(text, max = TAG_MAX) {
  const s = String(text ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) return String(text ?? '').trim() ? `x${shortHash(String(text))}` : '';
  return s.length <= max ? s : `${s.slice(0, max - 7).replace(/-+$/, '')}-${shortHash(s)}`;
}

/** `mk-<goal>-<name>`, for example mk-g1-owner-posters. A name that already is one is kept. */
export function campaignFor(goalId, name) {
  const slug = tagSlug(name, 200);
  if (!slug) throw new LinkError('campaign');
  return tagSlug(slug.startsWith(CAMPAIGN_PREFIX) ? slug : [CAMPAIGN_PREFIX.slice(0, -1), tagSlug(goalId, 20), slug].filter(Boolean).join('-'));
}

export const isOurCampaign = (campaign) => String(campaign || '').toLowerCase().startsWith(CAMPAIGN_PREFIX);

/** The customer's public site, from the addresses the org already has. Null when neither is set. */
export function orgSiteUrl(org) {
  for (const u of [org?.marketing?.autopilot?.boardBaseUrl, org?.marketing?.dataUrl]) {
    try { if (u) return new URL(u).origin; } catch { /* try the next one */ }
  }
  return null;
}

const bareHost = (h) => h.toLowerCase().replace(/^www\./, '');

/**
 * The tagged link. { siteUrl, channel, campaign, goalId?, page?, content? } → { url, channel, source,
 * medium, campaign, content }. The same input always gives the same link. Throws LinkError.
 */
export function buildTaggedLink({ siteUrl, channel, campaign, goalId = '', page = '', content = '' }) {
  const ch = Object.hasOwn(LINK_CHANNELS, channel) ? LINK_CHANNELS[channel] : null;
  if (!ch) throw new LinkError('channel');
  let site;
  let url;
  try {
    site = new URL(siteUrl);
    url = new URL(page || DEFAULT_PAGES[goalId] || '/', site);
  } catch {
    throw new LinkError('page');
  }
  if (bareHost(url.hostname) !== bareHost(site.hostname) || !/^https?:$/.test(url.protocol) || PRIVATE_PAGE.test(url.pathname)) throw new LinkError('page');
  const piece = tagSlug(content);
  if (!piece && channel === 'poster') throw new LinkError('poster-content');
  const tag = { source: ch.source, medium: ch.medium, campaign: campaignFor(goalId, campaign), content: piece || 'main' };
  for (const k of [...url.searchParams.keys()]) if (/^utm_/i.test(k)) url.searchParams.delete(k);
  for (const [k, v] of Object.entries(tag)) url.searchParams.set(`utm_${k}`, v);
  const out = new URL(url.pathname + url.search + url.hash, site);
  return { url: out.toString(), channel, ...tag };
}

/**
 * Tag one link if it is a public page of the site. Ours already, another site, or a private page:
 * unchanged. `retag` replaces our own tags too: for model text, which may carry an old or made-up one.
 */
export function ensureTagged(link, { retag = false, ...args }) {
  try {
    if (!retag && isOurCampaign(new URL(link).searchParams.get('utm_campaign'))) return link;
    return buildTaggedLink({ ...args, page: link }).url;
  } catch {
    return link;
  }
}

/** The same for the ending of a link (a WhatsApp button's "{{1}}"), which has no site in front of it. */
export function tagUrlEnding(ending, args) {
  const s = String(ending);
  if (/^https?:/i.test(s)) return ensureTagged(s, args);
  // A bare id or code may sit anywhere in the button's address; a query after it could break the link.
  if (!s.includes('/')) return ending;
  try {
    const full = new URL(s.replace(/^\/*/, '/'), args.siteUrl).toString();
    const tagged = ensureTagged(full, args);
    return tagged === full ? ending : tagged.slice(new URL(tagged).origin.length + (s.startsWith('/') ? 0 : 1));
  } catch {
    return ending;
  }
}

/**
 * Tag every link to the site inside a text. A bare "site.com" with no path is left alone unless
 * `bare` is set (it is often just the name of the site, not a link to hand out).
 */
export function tagLinksInText(text, { bare = false, ...args }) {
  if (!args.siteUrl) return text;
  const host = bareHost(new URL(args.siteUrl).hostname).replace(/\./g, '\\.');
  const re = new RegExp(`(?<![\\w@./-])(https?://)?(?:www\\.)?${host}(?![\\w-]|\\.\\w)([/?#][^\\s"'<>)\\]]*)?`, 'gi');
  return String(text ?? '').replace(re, (hit, scheme, path) => {
    if (!scheme && !path && !bare) return hit;
    const end = hit.match(/[.,;:!?*]+$/)?.[0] || '';
    const link = hit.slice(0, hit.length - end.length);
    const full = scheme ? link : `https://${link}`;
    const tagged = ensureTagged(full, args);
    return tagged === full ? hit : tagged + end;
  });
}

// ── Links on a board task ─────────────────────────────────────────────────────────────────────

export const MAX_TASK_LINKS = 20;
const SHARES = /\b(posts?|share|send|put|paste|stick|publish|upload|print|forward|hang|distribute|boost|hand out)\b/i;
const CHANNEL_WORDS = [
  ['poster', /\b(posters?|flyers?|pamphlets?|standees?|banners?|qr)\b/i],
  ['whatsapp_status', /\bwhatsapp status\b/i],
  ['whatsapp', /\bwhatsapp (message|group|broadcast|forward)s?\b/i],
  ['instagram', /\b(instagram|insta|reels?)\b/i],
  ['facebook', /\b(facebook|fb)\b/i],
  ['youtube', /\byoutube\b/i],
  ['google_business', /\bgoogle (business|maps)\b/i],
];

/** Channels a task plainly publishes on, from its own words. */
export function channelsIn(text) {
  return SHARES.test(text) ? CHANNEL_WORDS.filter(([, re]) => re.test(text)).map(([c]) => c) : [];
}

const LINK_KEYS = new Set(['channel', 'page', 'content']);

/**
 * The ready links for one task. `wanted` is what the planner asked for: [{ channel, page?, content? }].
 * A channel the task publishes on but asked no link for gets one anyway. Two pieces never share a
 * tag: a repeated content value is numbered. Throws LinkError on a request that is off-shape.
 */
export function linksForTask({ siteUrl, goalId, slug, date, text, wanted = [] }) {
  if (!Array.isArray(wanted) || wanted.length > MAX_TASK_LINKS) throw new LinkError('count');
  for (const w of wanted) {
    if (!w || typeof w !== 'object' || Array.isArray(w) || Object.entries(w).some(([k, v]) => !LINK_KEYS.has(k) || typeof v !== 'string')) throw new LinkError('shape');
  }
  if (!siteUrl) {
    if (wanted.length) throw new LinkError('no-site');
    return [];
  }
  const asked = new Set(wanted.map((w) => w.channel));
  const implied = channelsIn(text).filter((c) => !asked.has(c)).map((channel) => ({ channel, content: channel === 'poster' ? `poster-${date}` : '' }));
  const used = new Set();
  return [...wanted, ...implied].map((w) => {
    const args = { siteUrl, goalId, campaign: slug, ...w };
    let link = buildTaggedLink(args);
    const key = (l) => `${l.source}|${l.medium}|${l.content}`;
    for (let n = 2; used.has(key(link)); n += 1) link = buildTaggedLink({ ...args, content: `${tagSlug(w.content || 'main', TAG_MAX - 4)}-${n}` });
    used.add(key(link));
    return link;
  });
}

/** The board step that hands a person one link. */
export const linkStep = (l) => (l.channel === 'poster'
  ? `Ready link for the poster "${l.content}". Make its QR code from exactly this link, and use it on this poster only: ${l.url}`
  : `Ready link for ${LINK_CHANNELS[l.channel].label}${l.content === 'main' ? '' : ` "${l.content}"`}. Use exactly this link: ${l.url}`);
