# Erithazhal News publishing API (v1)

For OrcaTek, integrating the ETN CMS. One call publishes a news item to ETN's own **X**, **Instagram**
and **YouTube** accounts. Each platform is handled separately: if one fails, the others still go out,
and you can read the result per platform.

- Base URL: `https://practicethedeal.com/api/publish/v1`
- Format: JSON in, JSON out (`Content-Type: application/json`), UTF-8. Tamil text is fine everywhere.
- Auth: an API key in the `X-API-Key` header. Bosun gives you the key once, over a private channel.
  Keep it server-side (never in a browser or app). If it leaks, ask us to revoke it and issue a new one.

```
X-API-Key: etnpub_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

The accounts themselves are connected once by Bosun (OAuth with ETN's own X, Google and Instagram
apps). You never send platform tokens.

## 1. Create a post

`POST /posts`

| Field | Type | Required | Used by | Notes |
|---|---|---|---|---|
| `idempotency_key` | string, ≤ 200 chars | yes | all | Your unique id for this item, e.g. the CMS article id. Re-sending the same key never posts twice (see §4). |
| `targets` | array of `"x"`, `"instagram"`, `"youtube"` | yes | | Where to publish. |
| `text` | string | X (if no media) | X | The post text. |
| `caption` | string | no | Instagram | |
| `title` | string | YouTube | YouTube | |
| `description` | string | no | YouTube | |
| `tags` | array of strings | no | YouTube | A leading `#` is removed. |
| `media` | array of `{ "url", "type": "image" \| "video" }` | no | all | Public **https** URLs we can download. Either 1–10 images, or exactly 1 video. |
| `thumbnail_url` | https URL | no | YouTube | Only with a video. JPEG/PNG, ≤ 2 MB. |
| `publish_at` | ISO 8601 time **with timezone** | no | all | Schedule. Leave out to publish now. Example `2026-12-20T18:30:00+05:30`. |

We first copy your media to our storage (so your URL only has to work for a few minutes after the
call), then publish. The call returns at once with `201` and the post `id`; publishing happens in the
background. Poll `GET /posts/{id}` for the result.

```bash
curl -sS -X POST https://practicethedeal.com/api/publish/v1/posts \
  -H "X-API-Key: $ETN_PUBLISH_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "idempotency_key": "article-18342",
    "targets": ["x", "instagram", "youtube"],
    "text": "ஈரோட்டில் கனமழை: பள்ளிகளுக்கு இன்று விடுமுறை https://erithazhal.example/18342",
    "caption": "ஈரோட்டில் கனமழை. பள்ளிகளுக்கு இன்று விடுமுறை. #Erode #Rain #ETN",
    "title": "ஈரோட்டில் கனமழை: பள்ளிகளுக்கு விடுமுறை",
    "description": "முழு செய்தி: https://erithazhal.example/18342",
    "tags": ["Erode", "Rain", "Tamil News"],
    "media": [{ "url": "https://cdn.erithazhal.example/v/18342.mp4", "type": "video" }],
    "thumbnail_url": "https://cdn.erithazhal.example/v/18342.jpg"
  }'
```

Response `201 Created`:

```json
{
  "id": "pst_Q2xh1nV4kq9r",
  "idempotency_key": "article-18342",
  "status": "in_progress",
  "created_at": "2026-12-15T10:00:00.000Z",
  "updated_at": "2026-12-15T10:00:00.000Z",
  "publish_at": null,
  "targets": ["x", "instagram", "youtube"],
  "platforms": {
    "x":         { "status": "queued", "format": "video", "post_id": null, "url": null, "error": null, "attempts": 0, "next_attempt_at": null, "published_at": null },
    "instagram": { "status": "queued", "format": "reel",  "post_id": null, "url": null, "error": null, "attempts": 0, "next_attempt_at": null, "published_at": null },
    "youtube":   { "status": "queued", "format": "video", "post_id": null, "url": null, "error": null, "attempts": 0, "next_attempt_at": null, "published_at": null }
  },
  "idempotent_replay": false
}
```

## 2. Read a post's status

`GET /posts/{id}`

```bash
curl -sS https://practicethedeal.com/api/publish/v1/posts/pst_Q2xh1nV4kq9r -H "X-API-Key: $ETN_PUBLISH_API_KEY"
```

```json
{
  "id": "pst_Q2xh1nV4kq9r",
  "idempotency_key": "article-18342",
  "status": "partially_failed",
  "created_at": "2026-12-15T10:00:00.000Z",
  "updated_at": "2026-12-15T10:03:41.000Z",
  "publish_at": null,
  "targets": ["x", "instagram", "youtube"],
  "platforms": {
    "x": { "status": "published", "format": "video", "post_id": "1868301234567890123", "url": "https://x.com/etnnewstamil/status/1868301234567890123", "error": null, "attempts": 0, "next_attempt_at": null, "published_at": "2026-12-15T10:01:12.000Z" },
    "instagram": { "status": "failed", "format": "reel", "post_id": null, "url": null, "error": "Instagram could not process the media (ERROR: The video's aspect ratio is not supported)", "attempts": 1, "next_attempt_at": null, "published_at": null },
    "youtube": { "status": "published", "format": "video", "post_id": "AbCdEfGhIjK", "url": "https://www.youtube.com/watch?v=AbCdEfGhIjK", "error": null, "attempts": 0, "next_attempt_at": null, "published_at": "2026-12-15T10:03:40.000Z" }
  }
}
```

A platform may also carry `reason` (why it was skipped) and `warning` (published, but something
optional did not work, e.g. the YouTube thumbnail).

`GET /posts?limit=20` lists your most recent posts (newest first, `limit` 1–100) as `{ "posts": [...] }`.

Suggested polling: every 10–30 s for a few minutes after creating; videos take longer than images.

## 3. What goes where (routing)

| You send | X | Instagram | YouTube |
|---|---|---|---|
| No media | Text post (`text` required) | `skipped` — "Instagram needs an image or a video" | `skipped` — "YouTube needs a video" |
| 1 image | Post with the image | Image post | `skipped` — "YouTube needs a video" |
| 2–4 images | Post with all images | Carousel | `skipped` — "YouTube needs a video" |
| 5–10 images | **400** (X takes at most 4) — remove `x` from `targets` or send ≤ 4 | Carousel | `skipped` |
| 1 video | Post with the video | **Reel** (also shown in the feed) | Video, category News & Politics, language Tamil |
| images and a video together, or 2+ videos | **400** | | |

YouTube details: with `publish_at`, the video is uploaded at once as **private** and YouTube makes it
public at `publish_at` (status `scheduled`); without it, it is **public** immediately. A **vertical
video of 3 minutes or less becomes a YouTube Short automatically**; there is nothing extra to send.
`thumbnail_url` is set as the custom thumbnail (the channel must be allowed custom thumbnails; if not,
the video still publishes and you get a `warning`).

Scheduling: X and Instagram have no scheduling in their APIs, so we hold those posts and publish them
at `publish_at` (within about a minute). Until then they show `waiting`.

## 4. Idempotency and retries

- Same `idempotency_key` + same body → `200 OK` with the **existing** post and `"idempotent_replay": true`.
  Nothing is posted again. So if your call times out, just send it again.
- Same `idempotency_key` + a **different** body → `409 IDEMPOTENCY_CONFLICT`. Use a new key for a new item
  (or a correction: e.g. `article-18342-v2`).
- Temporary platform failures (network, rate limits, platform outages) are retried by us automatically with
  growing gaps (1, 2, 4, 8 minutes; 5 attempts). While that happens the platform shows `retrying` with
  `next_attempt_at`. Permanent errors (e.g. text rejected, unsupported video) fail at once with the
  platform's message in `error`.

## 5. Limits (checked before anything is published)

Any of these returns **400 VALIDATION_FAILED**, with one entry per problem in `error.details`.

| Platform | Limit |
|---|---|
| X | `text` ≤ 280, counted as X does: a URL counts 23, an emoji 2, Tamil and Latin letters 1 each. At most 4 images. |
| Instagram | `caption` ≤ 2,200 characters and ≤ 30 hashtags. At most 10 images (carousel). |
| YouTube | `title` 1–100 characters, no `<` or `>`. `description` ≤ 5,000 **bytes** (a Tamil letter is 3 bytes, so about 1,650 Tamil letters), no `<` or `>`. `tags` ≤ 500 characters in total. |
| Media | https only. Images: JPEG, PNG, WebP or GIF, ≤ 20 MB to us (X: ≤ 5 MB per image, 15 MB GIF; Instagram: ≤ 8 MB, non-JPEG images are converted to JPEG for Instagram). Video: MP4 or MOV, ≤ 1 GB to us (X ≤ 512 MB, Instagram Reel ≤ 300 MB). |
| General | `publish_at` needs a timezone and must not be in the past (within a minute of now = publish now). `idempotency_key` ≤ 200 characters. |

Platform rules we cannot check up front (video length, aspect ratio, codec, X duplicate-text rule) come
back as a `failed` platform with the platform's own message. For Reels: 9:16 vertical, 3 s – 15 min,
H.264/AAC MP4 is safest. For X video: ≤ 140 s on a standard account.

## 6. Status values

Per platform (`platforms.<name>.status`):

| Status | Meaning |
|---|---|
| `queued` | Accepted, about to run. |
| `waiting` | Held until `publish_at` (X and Instagram). |
| `processing` | Uploading, or the platform is still processing the media. |
| `retrying` | A temporary error; next try at `next_attempt_at`. |
| `published` | Live. `post_id` and `url` are set. |
| `scheduled` | YouTube only: uploaded as private, YouTube publishes it at `publish_at`. `post_id` and `url` are set. |
| `failed` | Gave up. `error` says why. |
| `skipped` | Not applicable to this media; `reason` says why (e.g. "YouTube needs a video"). |

Whole post (`status`): `in_progress` (something still pending), `succeeded` (everything targeted is
published or scheduled, skipped ones aside), `partially_failed`, `failed` (nothing went out), `skipped`
(nothing applicable).

## 7. Errors

Every error has the same shape:

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "text is 291 characters as X counts them (URLs count 23, emoji 2); X allows 280.",
             "details": [{ "field": "text", "message": "text is 291 characters as X counts them (URLs count 23, emoji 2); X allows 280." }] } }
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `INVALID_JSON` | The body is not valid JSON. |
| 400 | `VALIDATION_FAILED` | A field is missing or over a limit; see `details[].field`. |
| 401 | `UNAUTHORIZED` | Missing, wrong or revoked `X-API-Key`. |
| 404 | `NOT_FOUND` | No such post (or not yours), or unknown path. |
| 405 | `METHOD_NOT_ALLOWED` | Wrong HTTP method for the path. |
| 409 | `PLATFORM_NOT_CONNECTED` | A target platform is not connected or needs reconnecting on our side. Remove it from `targets`, or tell us. |
| 409 | `IDEMPOTENCY_CONFLICT` | The `idempotency_key` was already used with a different body. |
| 500 | `INTERNAL` | Our fault. Retrying with the same `idempotency_key` is safe. |

Platform-side failures are not HTTP errors on our API: they show up per platform in `GET /posts/{id}`.

---

## Operator notes (Bosun only)

**Connecting the accounts.** Open `https://practicethedeal.com/publish-admin`, enter the admin key,
and press Connect for each platform; sign in as ETN's account on the platform's consent screen. The
platform returns to the registered redirect URIs:
`https://practicethedeal.com/oauth/{x,youtube,instagram}/callback`. Tokens are stored encrypted
(AES-256-GCM) in Firestore `publishTokens/etn__{platform}`. Access tokens refresh on use; a daily job
refreshes Instagram's 60-day token when under 15 days remain and touches X/Google weekly. If a
refresh is refused (password change, revoked access), the screen shows "Reconnect needed".

The same screen has the upload form used for the YouTube API audit screencast (file URL, text fields,
targets, schedule, live per-platform status).

**API keys** (admin key in `X-Admin-Key`):

```bash
# Mint a key for ETN (shown once; only its hash is stored)
curl -sS -X POST https://practicethedeal.com/api/publish/v1/admin/api-keys \
  -H "X-Admin-Key: $PUBLISH_ADMIN_KEY" -H "Content-Type: application/json" -d '{"label":"OrcaTek CMS"}'
# Revoke by key_id
curl -sS -X DELETE https://practicethedeal.com/api/publish/v1/admin/api-keys/<key_id> -H "X-Admin-Key: $PUBLISH_ADMIN_KEY"
# Connection status
curl -sS https://practicethedeal.com/api/publish/v1/admin/accounts -H "X-Admin-Key: $PUBLISH_ADMIN_KEY"
```

**Secret Manager names** (bound to the functions; values never in the repo):
`PUBLISH_ADMIN_KEY`, `PUBLISH_TOKEN_KEY` (32 random bytes, base64), `ETN_X_CLIENT_ID`,
`ETN_X_CLIENT_SECRET`, `ETN_YOUTUBE_CLIENT_ID`, `ETN_YOUTUBE_CLIENT_SECRET`,
`ETN_INSTAGRAM_CLIENT_ID`, `ETN_INSTAGRAM_CLIENT_SECRET`. Plain env: `PUBLISH_BASE_URL` (default
`https://practicethedeal.com`), optional `PUBLISH_MEDIA_BUCKET`. Rotating `PUBLISH_TOKEN_KEY` makes
stored tokens unreadable: reconnect all three afterwards.

**Platform prerequisites.** Google: the OAuth consent screen must be **In production** (in Testing,
refresh tokens die after 7 days), and until the YouTube API audit passes, uploads from an unverified
project are locked to private. Instagram: the account must be a Business or Creator account; the app
needs Advanced Access to `instagram_business_content_publish` for a non-tester account; Instagram
allows 100 API posts per 24 h. X: the app's plan must allow `POST /2/tweets` and media upload
volume.

**Adding another client.** One entry in `CLIENTS` (`functions/utils/publish/clients.js`), its six
`<PREFIX>_<PLATFORM>_CLIENT_ID/_SECRET` secrets added to `PUBLISH_SECRETS`, the same redirect URIs
registered in its apps, then connect with `?client_id=<id>` on the start endpoints.

Code: `functions/handlers/publish.js` (functions), `functions/utils/publish/*` (logic),
`functions/test/publish/*` (tests: `cd functions && npm test`).
