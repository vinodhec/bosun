/**
 * Facebook Page publishing through the Graph API (Facebook Login on the org's own Meta app, or a
 * system-user token from the org's own business portfolio, see docs/marketing-connections-setup.md).
 *
 * Connect: OAuth code -> short user token -> long-lived user token -> the Page's own access token
 * (/me/accounts). A Page token made from a long-lived user token, and a system-user token, carry no
 * expiry, so there is nothing to refresh: a dead token is a reconnect, never a refresh.
 *
 * Publish (the runner holds a publish_at post until its time, exactly as for X and Instagram, so
 * Facebook's own scheduling is not used):
 *   no media        POST /{page-id}/feed    { message }
 *   one image       POST /{page-id}/photos  { url, message }
 *   2-10 images     POST /{page-id}/photos  { url, published=false } per image, then
 *                   POST /{page-id}/feed    { message, attached_media }
 *   one video       POST graph-video.facebook.com/{page-id}/videos  { file_url, description }
 * Sources (checked 22 Dec 2026): developers.facebook.com/docs/pages-api/posts,
 * /docs/video-api/guides/publishing, /docs/graph-api/changelog (v27.0 is current). `message` on
 * /photos is long-standing behaviour but the current posts page does not list it: unconfirmed.
 * Facebook fetches the media itself from a public URL, which is why the runner copies media to our
 * storage first. Progress (photo ids, the post id) is saved as it happens, so a retry never re-posts.
 */
import { call, PlatformError } from './http.js';

export const FB_VERSION = 'v27.0';
export const FB_GRAPH = 'https://graph.facebook.com';
export const FB_GRAPH_VIDEO = 'https://graph-video.facebook.com';
export const FB_DIALOG = 'https://www.facebook.com';
export const FB_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'publish_video'];
export const FB_MESSAGE_MAX = 63206;
/** Page tokens do not expire; stored with a ten-year horizon so the token store never refreshes. */
export const NO_EXPIRY_SECONDS = 10 * 365 * 24 * 3600;

const g = (path, params) => `${FB_GRAPH}/${FB_VERSION}/${path}${params ? `?${new URLSearchParams(params)}` : ''}`;

export function authorizeUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, response_type: 'code', scope: FB_SCOPES.join(',') });
  return `${FB_DIALOG}/${FB_VERSION}/dialog/oauth?${q}`;
}

/** Pick the Page to post to: the configured one, or the only one the person manages. */
export function choosePage(pages, wantedPageId = null) {
  const usable = (pages || []).filter((p) => p?.id && p?.access_token);
  if (wantedPageId) {
    const p = usable.find((x) => String(x.id) === String(wantedPageId));
    if (!p) throw new PlatformError(`Facebook: the signed-in person does not manage Page ${wantedPageId}, or did not tick it on the consent screen`, { code: 'PAGE_NOT_GRANTED' });
    return p;
  }
  if (usable.length === 1) return usable[0];
  if (!usable.length) throw new PlatformError('Facebook: no Page was shared on the consent screen; connect again and tick the Page', { code: 'NO_PAGE' });
  throw new PlatformError(`Facebook: ${usable.length} Pages were shared (${usable.map((p) => p.name || p.id).join(', ')}); set the org's Facebook Page id first`, { code: 'MANY_PAGES' });
}

/** Code -> long-lived user token -> the chosen Page's token. */
export async function exchangeCode({ fetch, clientId, clientSecret, redirectUri, code, pageId = null }) {
  const short = await call(fetch, g('oauth/access_token', { client_id: clientId, redirect_uri: redirectUri, client_secret: clientSecret, code: String(code || '') }), { label: 'Facebook token' });
  if (!short.data?.access_token) throw new PlatformError('Facebook: token response had no access_token', { code: 'BAD_TOKEN_RESPONSE' });
  const long = await call(fetch, g('oauth/access_token', { grant_type: 'fb_exchange_token', client_id: clientId, client_secret: clientSecret, fb_exchange_token: short.data.access_token }), { label: 'Facebook long-lived token' });
  if (!long.data?.access_token) throw new PlatformError('Facebook: long-lived exchange returned no token', { code: 'BAD_TOKEN_RESPONSE' });
  const page = await pageFromUserToken({ fetch, userToken: long.data.access_token, pageId });
  return {
    accessToken: page.accessToken, refreshToken: null, expiresIn: NO_EXPIRY_SECONDS, scope: FB_SCOPES.join(','),
    account: { id: page.id, username: page.name },
  };
}

/** A user (or system-user) token -> the chosen Page's id, name and own token, via /me/accounts. */
export async function pageFromUserToken({ fetch, userToken, pageId = null }) {
  const pages = await call(fetch, g('me/accounts', { fields: 'id,name,access_token,tasks', limit: '100', access_token: userToken }), { label: 'Facebook Pages' });
  const page = choosePage(pages.data?.data, pageId);
  return { id: String(page.id), name: page.name || null, accessToken: page.access_token };
}

/** Page tokens are not refreshed: a refresh request means the stored token is dead. */
export async function refreshToken() {
  throw new PlatformError('Facebook Page tokens do not refresh; reconnect the Page', { code: 'NO_REFRESH', reconnect: true });
}

/** Harmless read: the Page's id and name with this token. */
export async function getPage({ fetch, accessToken, pageId }) {
  const { data } = await call(fetch, g(String(pageId), { fields: 'id,name', access_token: accessToken }), { label: 'Facebook Page' });
  return { id: String(data?.id || pageId), name: data?.name || null };
}

const postUrl = (id) => (id ? `https://www.facebook.com/${id}` : null);

export async function publishFacebook({ fetch, post, job, accessToken, account, save }) {
  if (job.platformId) return { platformId: job.platformId, url: job.url };
  const pageId = account?.id;
  if (!pageId) throw new PlatformError('Facebook: connected Page has no id; reconnect', { reconnect: true });
  const message = post.caption || post.text || '';
  const kind = post.routing?.facebook?.kind || 'text';
  const form = (f) => ({ ...f, access_token: accessToken });
  let platformId;
  let url;

  if (kind === 'video') {
    const v = post.media[0];
    const { data } = await call(fetch, `${FB_GRAPH_VIDEO}/${FB_VERSION}/${pageId}/videos`, { method: 'POST', label: 'Facebook video', form: form({ file_url: v.publicUrl, description: message }) });
    if (!data?.id) throw new PlatformError('Facebook: video upload returned no id', { retryable: true });
    platformId = String(data.id);
    url = `https://www.facebook.com/${pageId}/videos/${platformId}`;
  } else if (kind === 'photo') {
    const { data } = await call(fetch, g(`${pageId}/photos`), { method: 'POST', label: 'Facebook photo', form: form({ url: post.media[0].publicUrl, message }) });
    platformId = String(data?.post_id || data?.id || '');
    if (!platformId) throw new PlatformError('Facebook: photo post returned no id', { retryable: true });
    url = postUrl(platformId);
  } else if (kind === 'album') {
    const childIds = [...(job.childIds || [])];
    for (let i = childIds.length; i < post.media.length; i++) {
      const { data } = await call(fetch, g(`${pageId}/photos`), { method: 'POST', label: 'Facebook photo upload', form: form({ url: post.media[i].publicUrl, published: 'false' }) });
      if (!data?.id) throw new PlatformError('Facebook: photo upload returned no id', { retryable: true });
      childIds.push(String(data.id));
      await save({ childIds });
    }
    const { data } = await call(fetch, g(`${pageId}/feed`), {
      method: 'POST', label: 'Facebook post',
      form: form({ message, attached_media: JSON.stringify(childIds.map((id) => ({ media_fbid: id }))) }),
    });
    if (!data?.id) throw new PlatformError('Facebook: post returned no id', { retryable: true });
    platformId = String(data.id);
    url = postUrl(platformId);
  } else {
    if (!message) throw new PlatformError('Facebook: a post without media needs text', { code: 'EMPTY' });
    const { data } = await call(fetch, g(`${pageId}/feed`), { method: 'POST', label: 'Facebook post', form: form({ message }) });
    if (!data?.id) throw new PlatformError('Facebook: post returned no id', { retryable: true });
    platformId = String(data.id);
    url = postUrl(platformId);
  }
  await save({ platformId, url });
  return { platformId, url };
}
