/**
 * Instagram — "Instagram API with Instagram Login" (no Facebook Page needed). OAuth code → short-
 * lived token → 60-day long-lived token, refreshed before expiry (handlers/publish.js maintenance
 * job). Publishing is container → (wait until FINISHED) → media_publish; Instagram fetches the media
 * itself from a public URL, which is why the runner copies media to our storage first.
 */
import { call, PlatformError } from './http.js';

export const IG_AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
export const IG_TOKEN_URL = 'https://api.instagram.com/oauth/access_token';
export const IG_GRAPH = 'https://graph.instagram.com';
export const IG_VERSION = 'v23.0';
export const IG_SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];
export const IG_MAX_BYTES = { image: 8 * 1024 * 1024, video: 300 * 1024 * 1024 };
export const LONG_LIVED_SECONDS = 60 * 24 * 3600;

export class NotReadyYet extends Error {
  constructor(message, retryInMs = 60_000) { super(message); this.name = 'NotReadyYet'; this.retryInMs = retryInMs; }
}

export function authorizeUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: IG_SCOPES.join(','), state });
  return `${IG_AUTHORIZE_URL}?${q}`;
}

/** Code → short-lived token → long-lived (60-day) token. */
export async function exchangeCode({ fetch, clientId, clientSecret, redirectUri, code }) {
  const clean = String(code || '').replace(/#_$/, '');
  const short = await call(fetch, IG_TOKEN_URL, {
    method: 'POST', label: 'Instagram token',
    form: { client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code: clean },
  });
  const s = Array.isArray(short.data?.data) ? short.data.data[0] : short.data;
  if (!s?.access_token) throw new PlatformError('Instagram: token response had no access_token', { code: 'BAD_TOKEN_RESPONSE' });
  const long = await call(fetch, `${IG_GRAPH}/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: clientSecret, access_token: s.access_token })}`, { label: 'Instagram long-lived token' });
  if (!long.data?.access_token) throw new PlatformError('Instagram: long-lived exchange returned no token', { code: 'BAD_TOKEN_RESPONSE' });
  return { accessToken: long.data.access_token, refreshToken: null, expiresIn: Number(long.data.expires_in) || LONG_LIVED_SECONDS, userId: String(s.user_id || '') };
}

/** Refresh a long-lived token (it must be at least 24 h old and not yet expired). */
export async function refreshToken({ fetch, accessToken }) {
  try {
    const { data } = await call(fetch, `${IG_GRAPH}/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: accessToken })}`, { label: 'Instagram refresh' });
    if (!data?.access_token) throw new PlatformError('Instagram: refresh returned no token', { code: 'BAD_TOKEN_RESPONSE' });
    return { accessToken: data.access_token, refreshToken: null, expiresIn: Number(data.expires_in) || LONG_LIVED_SECONDS };
  } catch (e) {
    if (e instanceof PlatformError && (e.status === 400 || e.status === 401)) e.reconnect = true;
    throw e;
  }
}

export async function getMe({ fetch, accessToken }) {
  const { data } = await call(fetch, `${IG_GRAPH}/${IG_VERSION}/me?${new URLSearchParams({ fields: 'user_id,username', access_token: accessToken })}`, { label: 'Instagram me' });
  return { id: String(data?.user_id || data?.id || ''), username: data?.username || null };
}

async function createContainer({ fetch, accessToken, igUserId, params }) {
  const { data } = await call(fetch, `${IG_GRAPH}/${IG_VERSION}/${igUserId}/media`, {
    method: 'POST', label: 'Instagram create container', form: { ...params, access_token: accessToken },
  });
  if (!data?.id) throw new PlatformError('Instagram: container create returned no id', { retryable: true });
  return String(data.id);
}

async function containerStatus({ fetch, accessToken, id }) {
  const { data } = await call(fetch, `${IG_GRAPH}/${IG_VERSION}/${id}?${new URLSearchParams({ fields: 'status_code,status', access_token: accessToken })}`, { label: 'Instagram container status' });
  return { code: data?.status_code || 'IN_PROGRESS', detail: data?.status || '' };
}

/** Wait for containers to be FINISHED; throws NotReadyYet if Instagram is still processing at the deadline. */
async function waitFinished({ fetch, accessToken, ids, sleep, maxWaitMs }) {
  const started = Date.now();
  for (;;) {
    let pending = false;
    for (const id of ids) {
      const st = await containerStatus({ fetch, accessToken, id });
      if (st.code === 'ERROR' || st.code === 'EXPIRED') {
        throw new PlatformError(`Instagram could not process the media (${st.code}${st.detail ? `: ${st.detail}` : ''})`, { code: `CONTAINER_${st.code}` });
      }
      if (st.code !== 'FINISHED' && st.code !== 'PUBLISHED') pending = true;
    }
    if (!pending) return;
    if (Date.now() - started > maxWaitMs) throw new NotReadyYet('Instagram is still processing the media');
    await sleep(5000);
  }
}

const imageUrl = (m) => m.igUrl || m.publicUrl;

/** Instagram takes a JPEG (≤ 8 MB) as the Reel cover; anything else is left to Instagram. */
export function reelCoverUrl(t) {
  if (!t) return null;
  if (t.igUrl && (t.igBytes || 0) <= IG_MAX_BYTES.image) return t.igUrl;
  if (t.contentType === 'image/jpeg' && t.publicUrl && (t.bytes || 0) <= IG_MAX_BYTES.image) return t.publicUrl;
  return null;
}

function checkSizes(post) {
  for (const m of post.media) {
    const max = m.type === 'video' ? IG_MAX_BYTES.video : IG_MAX_BYTES.image;
    const bytes = m.type === 'image' && m.igBytes ? m.igBytes : m.bytes;
    if (bytes > max) throw new PlatformError(`Instagram: file is ${(bytes / 1048576).toFixed(1)} MB; Instagram allows ${max / 1048576} MB for ${m.type === 'video' ? 'Reels' : 'images'}`, { code: 'TOO_LARGE' });
  }
}

export async function publishInstagram({ fetch, post, job, accessToken, account, save, sleep, maxWaitMs = 240_000 }) {
  if (job.platformId) return { platformId: job.platformId, url: job.url };
  const igUserId = account?.id;
  if (!igUserId) throw new PlatformError('Instagram: connected account has no user id; reconnect', { reconnect: true });
  checkSizes(post);

  let containerId = job.containerId;
  let childIds = job.childIds || [];
  if (!containerId) {
    const kind = post.routing.instagram.kind;
    if (kind === 'reel') {
      const v = post.media[0];
      const params = { media_type: 'REELS', video_url: v.publicUrl, caption: post.caption, share_to_feed: 'true' };
      // Reel cover: our thumbnail (the client's, or the auto one), as a public JPEG. cover_url
      // beats thumb_offset, which is why we never send both.
      const cover = reelCoverUrl(post.thumbnail);
      if (cover) params.cover_url = cover;
      containerId = await createContainer({ fetch, accessToken, igUserId, params });
    } else if (kind === 'carousel') {
      childIds = [];
      for (const m of post.media) {
        childIds.push(await createContainer({ fetch, accessToken, igUserId, params: { image_url: imageUrl(m), is_carousel_item: 'true' } }));
      }
      await waitFinished({ fetch, accessToken, ids: childIds, sleep, maxWaitMs });
      containerId = await createContainer({ fetch, accessToken, igUserId, params: { media_type: 'CAROUSEL', children: childIds.join(','), caption: post.caption } });
    } else {
      containerId = await createContainer({ fetch, accessToken, igUserId, params: { image_url: imageUrl(post.media[0]), caption: post.caption } });
    }
    await save({ containerId, childIds });
  }

  await waitFinished({ fetch, accessToken, ids: [containerId], sleep, maxWaitMs });

  const pub = await call(fetch, `${IG_GRAPH}/${IG_VERSION}/${igUserId}/media_publish`, {
    method: 'POST', label: 'Instagram publish', form: { creation_id: containerId, access_token: accessToken },
  });
  const mediaId = pub.data?.id ? String(pub.data.id) : null;
  if (!mediaId) throw new PlatformError('Instagram: publish returned no media id', { retryable: true });
  let url = null;
  try {
    const { data } = await call(fetch, `${IG_GRAPH}/${IG_VERSION}/${mediaId}?${new URLSearchParams({ fields: 'permalink', access_token: accessToken })}`, { label: 'Instagram permalink' });
    url = data?.permalink || null;
  } catch { /* the post is live; the link is a nicety */ }
  await save({ platformId: mediaId, url });
  return { platformId: mediaId, url };
}
