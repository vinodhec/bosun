// Tagged links: one deterministic maker for ads, posts, posters and WhatsApp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from '../publish/fakes.mjs';
import * as L from '../../utils/marketingLinks.js';
import { validateTask, DEFAULT_ASSIGNEES } from '../../utils/marketingRun.js';
import { withDraftLink } from '../../utils/marketingAgent.js';
import { makeAdsClient } from '../../utils/marketingAds.js';
import { createMarketingPost } from '../../utils/marketingPosts.js';
import { sendWhatsappTemplate } from '../../utils/marketingWhatsapp.js';

const SITE = 'https://www.site.test';
const base = { siteUrl: SITE, goalId: 'G1', campaign: 'owner-posters' };
const q = (u) => Object.fromEntries(new URL(u).searchParams);

test('buildTaggedLink: the four tags, the goal page, and the same link every time', () => {
  const args = { ...base, channel: 'poster', content: 'Erode Bus Stand' };
  const l = L.buildTaggedLink(args);
  assert.equal(l.url, `${SITE}/post-property?utm_source=poster&utm_medium=qr&utm_campaign=mk-g1-owner-posters&utm_content=erode-bus-stand`);
  assert.deepEqual(L.buildTaggedLink(args), l);
  assert.match(L.buildTaggedLink({ ...base, goalId: 'G2', channel: 'facebook' }).url, /\/properties\?utm_source=facebook&utm_medium=social&utm_campaign=mk-g2-owner-posters&utm_content=main$/);
});

test('every channel makes a link whose tags survive the weekly report (lower case, at most 60) and read as ours', () => {
  for (const channel of Object.keys(L.LINK_CHANNELS)) {
    const t = q(L.buildTaggedLink({ ...base, channel, campaign: 'A Very Long Name '.repeat(8), content: 'Place '.repeat(20) }).url);
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content']) assert.match(t[k], /^[a-z0-9_-]{1,60}$/, `${channel} ${k}`);
    assert.ok(L.isOurCampaign(t.utm_campaign));
  }
  assert.equal(L.isOurCampaign('chatgpt'), false);
});

test('long names that differ only at the end stay apart; a Tamil name still gets a tag', () => {
  const long = 'owners-in-erode-who-posted-once-and-then-never-came-back-again-';
  assert.notEqual(L.campaignFor('G1', `${long}one`), L.campaignFor('G1', `${long}two`));
  assert.match(L.campaignFor('G1', 'வீடு'), /^mk-g1-x[0-9a-f]{6}$/);
  assert.equal(L.campaignFor('G1', 'mk-g1-owner-posters'), 'mk-g1-owner-posters');
});

test('page: keeps its own query, replaces foreign utm tags, refuses other sites and private pages', () => {
  const l = L.buildTaggedLink({ ...base, channel: 'other', page: '/properties?city=erode&utm_source=x&utm_term=y' });
  assert.deepEqual(q(l.url), { city: 'erode', utm_source: 'shared_link', utm_medium: 'link', utm_campaign: 'mk-g1-owner-posters', utm_content: 'main' });
  for (const page of ['https://evil.test/a', '//evil.test/a', 'javascript:alert(1)', '/admin/marketing', '/r/token', '/api/x', '/l/abc']) {
    assert.throws(() => L.buildTaggedLink({ ...base, channel: 'other', page }), L.LinkError, page);
  }
  assert.throws(() => L.buildTaggedLink({ ...base, channel: 'tiktok' }), /channel/);
  assert.throws(() => L.buildTaggedLink({ ...base, channel: 'poster' }), /poster-content/);
});

test('tagLinksInText tags our own links only, once, and leaves emails, other sites and private pages', () => {
  const args = { ...base, channel: 'facebook', content: 'p1' };
  const once = L.tagLinksInText('See site.test/properties. Mail a@site.test, open https://www.site.test/admin/x or https://other.test/site.test/a', args);
  assert.match(once, /^See https:\/\/www\.site\.test\/properties\?utm_source=facebook\S*utm_content=p1\. Mail a@site\.test, open https:\/\/www\.site\.test\/admin\/x or https:\/\/other\.test\/site\.test\/a$/);
  assert.equal(L.tagLinksInText(once, args), once);
  assert.equal(L.tagLinksInText('Visit site.test today', args), 'Visit site.test today');
  assert.match(L.tagLinksInText('Visit site.test today', { ...args, bare: true }), /www\.site\.test\/\?utm_source/);
  assert.equal(L.tagLinksInText('site.test/a', { ...args, siteUrl: null }), 'site.test/a');
});

const ctx = { orgId: 'o', goalIds: new Set(['G1']), assignees: DEFAULT_ASSIGNEES, date: '2027-01-05', nowMs: Date.parse('2027-01-05T03:00:00Z'), allowedClaims: [], siteUrl: SITE };
const task = (o) => ({ goalId: 'G1', slug: 'owner-posters', title: 'Put up two posters', why: 'Owners near the bus stand see them daily.', steps: ['1. Print the posters', 'Stick them up'], dueTime: '17:30', minutes: 60, proofRequired: true, ...o });

test('a board task carries one ready link per piece as its first steps; no two posters share a tag', () => {
  const v = validateTask(task({ links: [{ channel: 'poster', content: 'bus-stand' }, { channel: 'poster', content: 'bus-stand' }, { channel: 'poster', content: 'market' }] }), ctx);
  assert.equal(v.ok, true);
  assert.deepEqual(v.task.links.map((l) => l.content), ['bus-stand', 'bus-stand-2', 'market']);
  assert.equal(v.task.steps.length, 5);
  assert.match(v.task.steps[0], /^1\. Ready link for the poster "bus-stand".*https:\/\/www\.site\.test\/post-property\?utm_source=poster/);
  assert.equal(v.task.steps[3], '4. Print the posters');
});

test('a task that publishes but asks for no link still gets one; a plain task gets none', () => {
  const v = validateTask(task({}), ctx);
  assert.deepEqual(v.task.links.map((l) => [l.channel, l.content]), [['poster', 'poster-2027-01-05']]);
  const calls = validateTask(task({ slug: 'owner-calls', title: 'Call 20 owners', steps: ['Open the list', 'Call each owner'] }), ctx);
  assert.deepEqual(calls.task.links, []);
  const raw = validateTask(task({ slug: 'owner-calls', title: 'Call 20 owners', steps: ['Read out site.test/post-property to them'] }), ctx);
  assert.match(raw.task.steps[0], /utm_source=shared_link&utm_medium=link&utm_campaign=mk-g1-owner-calls/);
  const faked = validateTask(task({ slug: 'owner-calls', title: 'Call 20 owners', steps: ['Read out https://www.site.test/post-property?utm_campaign=mk-g2-made-up'] }), ctx);
  assert.match(faked.task.steps[0], /utm_campaign=mk-g1-owner-calls/);
});

test('a bad link request drops the task, and a claim cannot hide in a link name', () => {
  const reason = (links, c = ctx) => validateTask(task({ links }), c).reason;
  assert.equal(reason([{ channel: 'tiktok' }]), 'links:channel');
  assert.equal(reason([{ channel: 'poster' }]), 'links:poster-content');
  assert.equal(reason([{ channel: 'facebook', page: 'https://evil.test' }]), 'links:page');
  assert.equal(reason([{ channel: 'facebook', url: 'x' }]), 'links:shape');
  assert.equal(reason('poster'), 'links:count');
  assert.equal(reason([{ channel: 'facebook' }], { ...ctx, siteUrl: null }), 'links:no-site');
  assert.match(reason([{ channel: 'poster', content: 'free-listing' }]), /^claim:offer/);
});

test('a draft ends with its own ready link', () => {
  const d = withDraftLink({ siteUrl: SITE, brief: { channel: 'instagram', town: 'Erode', topic: 'plots' }, body: 'Hello', id: 'AbC' });
  assert.match(d.body, /^Hello\n\nLink for the bio or a story sticker: https/);
  assert.deepEqual(q(d.link), { utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'mk-g2-erode-plots', utm_content: 'draft-abc' });
  assert.deepEqual(withDraftLink({ siteUrl: null, brief: {}, body: 'Hello', id: 'a' }), { body: 'Hello', link: null });
  const inline = withDraftLink({ siteUrl: SITE, brief: { channel: 'facebook', town: 'Erode', topic: 'plots' }, body: 'See https://site.test/properties?utm_campaign=mk-g2-old', id: 'b' });
  assert.match(inline.body, /^See https:\S+utm_campaign=mk-g2-erode-plots&utm_content=draft-b$/);
});

test('ads, posts and WhatsApp tag a link to the customer site before it goes out', async () => {
  const db = fakeDb();
  const conn = { ads: { mode: 'dry', adAccountId: '1234', pageId: '2' }, posting: { mode: 'dry' }, whatsapp: { mode: 'dry', dailyCap: 5 } };
  db.collection('organisations').doc('o').set({ marketing: { dataUrl: `${SITE}/api/x` }, marketingConnections: conn });
  const contentGuard = async () => ({ ok: true });
  const ads = makeAdsClient({ db, fetch: async () => { throw new Error('no call in dry'); }, getToken: async () => 't', contentGuard });
  const ad = await ads.createCreative('o', { opId: 'cr-1', goalId: 'G2', name: 'Erode plots', message: 'm', link: `${SITE}/properties`, imageHash: 'h' });
  assert.equal(ad.status, 'dry', ad.reason);
  assert.match(JSON.stringify(ad.result), /utm_source=meta&utm_medium=paid_social&utm_campaign=mk-g2-erode-plots&utm_content=cr-1/);
  const post = await createMarketingPost(db, 'o', { opId: 'p-1', platforms: ['facebook'], caption: 'See site.test', mediaUrl: 'https://cdn.test/a.jpg', goalId: 'G2', campaign: 'erode' }, { contentGuard });
  assert.match(post.result.wouldQueue.caption, /utm_source=facebook&utm_medium=social&utm_campaign=mk-g2-erode&utm_content=p-1/);
  const wa = await sendWhatsappTemplate(db, 'o', { opId: 'w-1', templateName: 'new_plots', parameters: ['Hi', `${SITE}/properties`], buttonUrlParam: 'property/a-1', phone: '919876543210' }, { contentGuard });
  const sent = wa.result.wouldPost.payload;
  assert.equal(sent.parameters[0], 'Hi');
  assert.match(sent.parameters[1], /utm_source=whatsapp&utm_medium=message&utm_campaign=mk-new-plots&utm_content=w-1/);
  assert.equal(L.tagUrlEnding('A1B2', { ...base, channel: 'whatsapp' }), 'A1B2');
  assert.match(sent.buttonUrlParam, /^property\/a-1\?utm_source=whatsapp/);
});
