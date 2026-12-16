/**
 * YouTube — Google OAuth (web client, offline access) and videos.insert via the resumable upload
 * protocol, plus thumbnails.set. Scope: youtube.upload only (it covers both calls).
 *
 * A vertical video of 3 minutes or less becomes a Short on its own; there is no flag for it.
 * Custom thumbnails for Shorts: thumbnails.set supports them since 3 Nov 2026, but only once
 * YouTube has finished processing the video ("If called before video processing is complete, the
 * custom thumbnail might not be applied to the Short"). Our youtube.upload scope cannot read
 * processing status (videos.list needs youtube.readonly), so for a Short we wait
 * SHORT_THUMBNAIL_DELAY_MS after the upload and then set it; a failure stays a warning.
 */
import { call, PlatformError } from './http.js';
import { chunked } from './media.js';
import { NotReadyYet } from './instagram.js';
import { isShortVideo } from './thumbnail.js';

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const YT_UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
export const YT_THUMBNAIL_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
export const YT_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
export const YT_CATEGORY_NEWS = '25'; // News & Politics
// 50 MiB since 14 Sep 2026 (was 2 MiB; still 2 MiB for the Movies category, which we never use).
export const YT_THUMBNAIL_MAX_BYTES = 50 * 1024 * 1024;
export const SHORT_THUMBNAIL_DELAY_MS = 4 * 60 * 1000;
const CHUNK = 32 * 256 * 1024; // 8 MiB, a multiple of 256 KiB as the protocol requires

export function authorizeUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: YT_SCOPE,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `${GOOGLE_AUTHORIZE_URL}?${q}`;
}

function tokenResult(data, previousRefresh = null) {
  if (!data?.access_token) throw new PlatformError('YouTube: token response had no access_token', { code: 'BAD_TOKEN_RESPONSE' });
  return { accessToken: data.access_token, refreshToken: data.refresh_token || previousRefresh, expiresIn: Number(data.expires_in) || 3600, scope: data.scope || '' };
}

export async function exchangeCode({ fetch, clientId, clientSecret, redirectUri, code }) {
  const { data } = await call(fetch, GOOGLE_TOKEN_URL, {
    method: 'POST', label: 'Google token',
    form: { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri },
  });
  const t = tokenResult(data);
  if (!t.refreshToken) throw new PlatformError('YouTube: Google returned no refresh token; reconnect (the start link forces prompt=consent)', { code: 'NO_REFRESH_TOKEN' });
  return t;
}

/** Google keeps the same refresh token; a 400 invalid_grant means it was revoked or expired. */
export async function refreshToken({ fetch, clientId, clientSecret, refreshToken: rt }) {
  try {
    const { data } = await call(fetch, GOOGLE_TOKEN_URL, {
      method: 'POST', label: 'Google refresh',
      form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId, client_secret: clientSecret },
    });
    return tokenResult(data, rt);
  } catch (e) {
    if (e instanceof PlatformError && (e.status === 400 || e.status === 401)) e.reconnect = true;
    throw e;
  }
}

export function videoResource(post) {
  const status = { selfDeclaredMadeForKids: false, embeddable: true };
  if (post.publishAtMs) {
    status.privacyStatus = 'private';
    status.publishAt = new Date(post.publishAtMs).toISOString();
  } else {
    status.privacyStatus = 'public';
  }
  const snippet = { title: post.title, description: post.description || '', categoryId: YT_CATEGORY_NEWS, defaultLanguage: 'ta' };
  if (post.tags?.length) snippet.tags = post.tags;
  return { snippet, status };
}

/** Resumable upload. Returns the new video id. */
export async function uploadVideo({ fetch, accessToken, post, item, open }) {
  const auth = { Authorization: `Bearer ${accessToken}` };
  const init = await call(fetch, `${YT_UPLOAD_URL}?uploadType=resumable&part=snippet,status`, {
    method: 'POST', label: 'YouTube upload start',
    headers: { ...auth, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(item.bytes), 'X-Upload-Content-Type': item.contentType },
    body: JSON.stringify(videoResource(post)),
  });
  const sessionUrl = init.headers.get('location');
  if (!sessionUrl) throw new PlatformError('YouTube: upload start returned no session URL', { retryable: true });

  let offset = 0;
  let last = null;
  for await (const chunk of chunked(open(), CHUNK)) {
    const end = offset + chunk.length - 1;
    last = await call(fetch, sessionUrl, {
      method: 'PUT', label: 'YouTube upload', redirect: 'manual', okStatuses: [308],
      headers: { ...auth, 'Content-Length': String(chunk.length), 'Content-Range': `bytes ${offset}-${end}/${item.bytes}`, 'Content-Type': item.contentType },
      body: chunk,
    });
    offset = end + 1;
  }
  if (!last || last.status === 308) throw new PlatformError('YouTube: upload ended without a video resource', { retryable: true });
  const id = last.data?.id;
  if (!id) throw new PlatformError('YouTube: upload returned no video id', { retryable: true });
  return id;
}

export async function setThumbnail({ fetch, accessToken, videoId, item, open }) {
  if (item.bytes > YT_THUMBNAIL_MAX_BYTES) throw new PlatformError('YouTube: thumbnail is over 50 MB', { code: 'TOO_LARGE' });
  const parts = [];
  for await (const c of open()) parts.push(c);
  await call(fetch, `${YT_THUMBNAIL_URL}?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
    method: 'POST', label: 'YouTube thumbnail',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': item.contentType },
    body: Buffer.concat(parts),
  });
}

export async function publishYouTube({ fetch, post, job, accessToken, open, save, now = Date.now }) {
  const video = post.media.find((m) => m.type === 'video');
  let videoId = job.platformId;
  if (!videoId) {
    videoId = await uploadVideo({ fetch, accessToken, post, item: video, open: () => open(video) });
    await save({ platformId: videoId, url: `https://www.youtube.com/watch?v=${videoId}` });
  }
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  let warning = null;
  if (post.thumbnail && !job.thumbnailSet && isShortVideo(video)) {
    // A Short: give YouTube time to finish processing before setting the custom thumbnail.
    const dueAt = job.thumbnailDueAt || now() + SHORT_THUMBNAIL_DELAY_MS;
    if (!job.thumbnailDueAt) await save({ thumbnailDueAt: dueAt });
    if (now() < dueAt) throw new NotReadyYet('uploaded; waiting for YouTube to finish processing the Short before setting its thumbnail', dueAt - now());
  }
  if (post.thumbnail && !job.thumbnailSet) {
    try {
      await setThumbnail({ fetch, accessToken, videoId, item: post.thumbnail, open: () => open(post.thumbnail) });
      await save({ thumbnailSet: true });
    } catch (e) {
      // The video is up; a thumbnail failure (e.g. the channel is not verified for custom
      // thumbnails) must not turn the upload into a failure or a re-upload.
      warning = `thumbnail not set: ${e.message}`;
    }
  }
  return { platformId: videoId, url, warning, state: post.publishAtMs ? 'scheduled' : 'published' };
}
