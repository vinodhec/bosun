/**
 * X (Twitter) — OAuth 2.0 user context (confidential client + PKCE) and posting through the v2 API.
 * Media goes through the v2 chunked upload (initialize → append → finalize → status), which needs
 * the media.write scope; the post through POST /2/tweets.
 */
import { call, PlatformError, sleep as realSleep } from './http.js';
import { chunked } from './media.js';

export const X_AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
export const X_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
export const X_API = 'https://api.x.com/2';
export const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'];

export const X_MAX_BYTES = { image: 5 * 1024 * 1024, gif: 15 * 1024 * 1024, video: 512 * 1024 * 1024 };
const CHUNK = 4 * 1024 * 1024;

export function authorizeUrl({ clientId, redirectUri, state, codeChallenge }) {
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: X_SCOPES.join(' '), state, code_challenge: codeChallenge, code_challenge_method: 'S256',
  });
  return `${X_AUTHORIZE_URL}?${q}`;
}

const basic = (id, secret) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;

function tokenResult(data) {
  if (!data?.access_token) throw new PlatformError('X: token response had no access_token', { code: 'BAD_TOKEN_RESPONSE' });
  return { accessToken: data.access_token, refreshToken: data.refresh_token || null, expiresIn: Number(data.expires_in) || 7200, scope: data.scope || '' };
}

export async function exchangeCode({ fetch, clientId, clientSecret, redirectUri, code, codeVerifier }) {
  const { data } = await call(fetch, X_TOKEN_URL, {
    method: 'POST', label: 'X token', headers: { Authorization: basic(clientId, clientSecret) },
    form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier, client_id: clientId },
  });
  return tokenResult(data);
}

/** X rotates the refresh token on every refresh: the new one MUST be stored. */
export async function refreshToken({ fetch, clientId, clientSecret, refreshToken: rt }) {
  try {
    const { data } = await call(fetch, X_TOKEN_URL, {
      method: 'POST', label: 'X refresh', headers: { Authorization: basic(clientId, clientSecret) },
      form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId },
    });
    return tokenResult(data);
  } catch (e) {
    if (e instanceof PlatformError && (e.status === 400 || e.status === 401)) e.reconnect = true;
    throw e;
  }
}

export async function getMe({ fetch, accessToken }) {
  const { data } = await call(fetch, `${X_API}/users/me`, { label: 'X users/me', headers: { Authorization: `Bearer ${accessToken}` } });
  return { id: data?.data?.id || null, username: data?.data?.username || null };
}

function categoryFor(contentType) {
  if (contentType === 'image/gif') return { category: 'tweet_gif', max: X_MAX_BYTES.gif };
  if (contentType.startsWith('video/')) return { category: 'tweet_video', max: X_MAX_BYTES.video };
  return { category: 'tweet_image', max: X_MAX_BYTES.image };
}

/**
 * Chunked upload of one stored media item. `open()` returns an async iterable of Buffers.
 * @returns media id string
 */
export async function uploadMedia({ fetch, accessToken, item, open, sleep = realSleep, maxWaitMs = 300_000 }) {
  const auth = { Authorization: `Bearer ${accessToken}` };
  const { category, max } = categoryFor(item.contentType);
  if (item.bytes > max) {
    throw new PlatformError(`X: file is ${(item.bytes / 1048576).toFixed(1)} MB; X allows ${max / 1048576} MB for ${category.replace('tweet_', '')}s`, { code: 'TOO_LARGE' });
  }
  const init = await call(fetch, `${X_API}/media/upload/initialize`, {
    method: 'POST', label: 'X media initialize', headers: auth,
    json: { media_type: item.contentType, total_bytes: item.bytes, media_category: category },
  });
  const mediaId = init.data?.data?.id;
  if (!mediaId) throw new PlatformError('X: media initialize returned no id', { retryable: true });

  let segment = 0;
  for await (const chunk of chunked(open(), CHUNK)) {
    const form = new FormData();
    form.append('segment_index', String(segment));
    form.append('media', new Blob([chunk], { type: 'application/octet-stream' }), 'chunk');
    await call(fetch, `${X_API}/media/upload/${mediaId}/append`, { method: 'POST', label: 'X media append', headers: auth, body: form });
    segment += 1;
  }

  const fin = await call(fetch, `${X_API}/media/upload/${mediaId}/finalize`, { method: 'POST', label: 'X media finalize', headers: auth });
  let info = fin.data?.data?.processing_info;
  const started = Date.now();
  while (info && info.state !== 'succeeded') {
    if (info.state === 'failed') {
      throw new PlatformError(`X: media processing failed (${info.error?.message || info.error?.name || 'unknown'})`, { code: 'MEDIA_FAILED' });
    }
    if (Date.now() - started > maxWaitMs) throw new PlatformError('X: media still processing after 5 minutes', { retryable: true, code: 'MEDIA_TIMEOUT' });
    await sleep(Math.max(1, Number(info.check_after_secs) || 2) * 1000);
    const st = await call(fetch, `${X_API}/media/upload?media_id=${encodeURIComponent(mediaId)}&command=STATUS`, { label: 'X media status', headers: auth });
    info = st.data?.data?.processing_info;
  }
  return mediaId;
}

export async function createPost({ fetch, accessToken, text, mediaIds }) {
  const json = {};
  if (text) json.text = text;
  if (mediaIds?.length) json.media = { media_ids: mediaIds };
  const { data } = await call(fetch, `${X_API}/tweets`, {
    method: 'POST', label: 'X create post', headers: { Authorization: `Bearer ${accessToken}` }, json,
  });
  const id = data?.data?.id;
  if (!id) throw new PlatformError('X: create post returned no id', { code: 'BAD_RESPONSE' });
  return id;
}

/**
 * Publisher used by the runner. `job` is this platform's state on the post; `save(patch)` persists
 * progress so a retry never posts twice.
 */
export async function publishX({ fetch, post, job, accessToken, account, open, save, sleep }) {
  if (job.platformId) return { platformId: job.platformId, url: job.url };
  const mediaIds = [];
  for (const item of post.media.slice(0, 4)) {
    mediaIds.push(await uploadMedia({ fetch, accessToken, item, open: () => open(item), sleep }));
  }
  const id = await createPost({ fetch, accessToken, text: post.text, mediaIds });
  const url = `https://x.com/${account?.username || 'i/web'}/status/${id}`;
  await save({ platformId: id, url });
  return { platformId: id, url };
}
