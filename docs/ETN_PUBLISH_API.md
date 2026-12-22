# Erithazhal News publishing API (v1)

For OrcaTek, integrating the ETN CMS. One call publishes a news item to ETN's own **X**, **Instagram**
and **YouTube** accounts. Each platform is handled separately: if one fails, the others still go out,
and you can read the result per platform.

- Base URL: `https://practicethedeal.com/api/publish/v1`
- Format: JSON in, JSON out (`Content-Type: application/json`), UTF-8. Tamil text is fine everywhere.
- Auth: an API key in the `X-API-Key` header. Bosun gives you the key once, over a private channel.
  Keep it server-side (never in a browser or app). If it leaks, ask us to revoke it and issue a new one.
  The key belongs to ETN's organisation on Bosun: it only ever sees ETN's posts.
- Rate limit: 60 requests per minute per key unless agreed otherwise (see §8).

```
X-API-Key: bpub_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

The same key also makes news videos from text (`POST https://practicethedeal.com/api/v1/shots`, with
an optional `publish` block that hands the finished video to this API) and lists your numbered
voices, music and backgrounds (`GET /api/v1/catalogue`): see `docs/CUSTOMER_API.md`. Your team can
create and revoke keys, see connected accounts and every video in the Bosun Studio.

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
| `thumbnail_url` | https URL | no | YouTube, Instagram | Only with a video. JPEG/PNG, ≤ 8 MB. Yours always wins over ours. Leave it out and we make one (see §3, "Thumbnails"). |
| `auto_thumbnail` | boolean, default `true` | no | YouTube, Instagram | `false`: make no thumbnail when you send none (YouTube and Instagram then pick a frame themselves). |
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
optional did not work, e.g. the YouTube thumbnail). If publishing is paused for your organisation, pending
platforms stay as they are and the post carries `held_reason`; they resume when it is switched back on.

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
The thumbnail (yours or ours, below) is set as the custom thumbnail (the channel must be allowed custom
thumbnails; if not, the video still publishes and you get a `warning`). For a **Short**, YouTube only
applies a custom thumbnail once it has finished processing the video, so we upload, then wait about
4 minutes and set it: during that wait `youtube` shows `processing` with `post_id` and `url` already
filled in, then turns `published` (or `scheduled`).

**Thumbnails.** For a video post going to YouTube or Instagram:

- you send `thumbnail_url` → we use yours, unchanged (Instagram needs a JPEG cover, so a PNG gets a JPEG copy);
- you send none → we make one: a frame from about a fifth of the way in (never a black or blank
  frame; we try later points if it is), with your `title` (or the first line of `caption`) written on
  it in your organisation's style (Tamil is supported), 1080×1920 for a vertical video and 1280×720
  otherwise;
- you send `"auto_thumbnail": false` → none; the platforms choose a frame.

It is used as the YouTube custom thumbnail and as the Instagram Reel cover. `GET /posts/{id}` shows it
as `"thumbnail": { "url": "...", "source": "auto" | "yours" }`; if ours could not be made the video
still publishes and the post carries `thumbnail_warning`.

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
| 403 | `PUBLISH_DISABLED` | Publishing is switched off for your organisation (e.g. during onboarding or a pause). `GET` still works. Talk to Bosun. |
| 404 | `NOT_FOUND` | No such post (or not yours), or unknown path. |
| 405 | `METHOD_NOT_ALLOWED` | Wrong HTTP method for the path. |
| 409 | `PLATFORM_NOT_CONNECTED` | A target platform is not connected or needs reconnecting on our side. Remove it from `targets`, or tell us. |
| 409 | `IDEMPOTENCY_CONFLICT` | The `idempotency_key` was already used with a different body. |
| 429 | `RATE_LIMITED` | Over the per-key limit. Wait `Retry-After` seconds, then resend (same `idempotency_key` is safe). |
| 500 | `INTERNAL` | Our fault. Retrying with the same `idempotency_key` is safe. |

Platform-side failures are not HTTP errors on our API: they show up per platform in `GET /posts/{id}`.

## 8. Rate limit

Each API key may make a fixed number of requests per minute (default 60; counted per calendar
minute, all endpoints together). Every response carries `X-RateLimit-Limit` and
`X-RateLimit-Remaining`; a `429 RATE_LIMITED` also carries `Retry-After` (seconds).

---

## Operator notes (Bosun only)

**Organisations.** The service sits on bosun's existing organisation model; there is no separate
client table. A publishing customer is one `organisations/{orgId}` doc (created the normal way, Admin
panel / `adminCreateOrg`). Its publishing state lives on that doc under `publish`
(`enabled` on/off switch, default off; `rateLimitPerMinute`; non-secret `apps` and `accounts`
mirrors). Everything else is keyed by `orgId`: `publishApiKeys` (sha256 of the key → orgId),
`publishPosts.orgId`, `publishTokens/{orgId}__{platform}`, `publishRateLimits/{keyId}`,
media under `publish-media/{orgId}/`. Each org brings its OWN platform apps; their credentials are
stored encrypted (AES-256-GCM, `PUBLISH_TOKEN_KEY`, AAD `orgId/platform/app`) in
`orgSecrets/{orgId}.publishApps` — never in code, env or Secret Manager names.

**Onboarding an org** (the TEST org first, ETN later, same steps). Admin key in `X-Admin-Key`;
`ORG` is the org id. `functions/scripts/publish-onboard.mjs` does steps 1–3 and 5 from a terminal
(`--create-test-org` makes our internal TEST org; `--org <id> --apps apps.json --enable --new-key "label"`).

```bash
A="X-Admin-Key: $PUBLISH_ADMIN_KEY"; API=https://practicethedeal.com/api/publish/v1
# 0. Create the org in the Admin panel (or: node scripts/publish-onboard.mjs --create-test-org)
curl -sS $API/admin/orgs -H "$A"                                   # find its org_id
# 1. The org's own platform apps (one call per platform; secret stored encrypted, never echoed)
curl -sS -X PUT $API/admin/orgs/$ORG/apps/youtube -H "$A" -H "Content-Type: application/json" \
  -d '{"client_id":"...","client_secret":"..."}'                   # response gives the redirect_uri
# 2. Switch publishing on (and optionally the org's default per-key limit)
curl -sS -X PATCH $API/admin/orgs/$ORG -H "$A" -H "Content-Type: application/json" \
  -d '{"publish_enabled":true,"rate_limit_per_minute":60}'
# 3. Connect each account: /publish-admin → pick the org → Connect (or POST /oauth/{p}/start?org_id=$ORG
#    and open authorize_url); the account owner approves on the platform's screen.
# 4. Check
curl -sS $API/admin/orgs/$ORG -H "$A"
# 5. Mint the client's key (shown once; only its sha256 is stored). Optional per-key limit.
curl -sS -X POST $API/admin/orgs/$ORG/api-keys -H "$A" -H "Content-Type: application/json" \
  -d '{"label":"CMS prod","rate_limit_per_minute":60}'
curl -sS $API/admin/orgs/$ORG/api-keys -H "$A"                     # list: prefix + metadata only
curl -sS -X DELETE $API/admin/orgs/$ORG/api-keys/<key_id> -H "$A"  # revoke, effective at once
```

Errors on the operator side: `400 UNKNOWN_ORG` (start/posts without a valid `org_id`), `404
UNKNOWN_ORG` (admin path), `409 APP_NOT_CONFIGURED` (connect before the org's app is set).
The upload screen and the posts endpoints also accept `X-Admin-Key` + `?org_id=` to act as an org.

**On/off switch.** `PATCH publish_enabled:false` stops new posts at once (403) and holds the org's
queued, waiting and retrying platform jobs (`held_reason` on the post; no attempts used); turning it
back on resumes them within a minute. Caveat: a YouTube video already uploaded as private with
`publish_at` is made public by YouTube itself; switching off does not stop that.

**Rate limit.** Per key, fixed one-minute window in `publishRateLimits/{keyId}`. Limit = the key's
`rate_limit_per_minute`, else the org's, else env `PUBLISH_RATE_LIMIT_PER_MINUTE`, else 60.

**Connecting the accounts.** Each platform returns to the registered redirect URIs
`https://practicethedeal.com/oauth/{x,youtube,instagram,facebook}/callback` (register them in the org's own
apps). Tokens are stored encrypted in `publishTokens/{orgId}__{platform}`. Access tokens refresh on
use; a daily job refreshes Instagram's 60-day token when under 15 days remain and touches X/Google
weekly. If a refresh is refused (password change, revoked access), the org shows "needs reconnect".

The same screen has the upload form used for the YouTube API audit screencast (file URL, text fields,
targets, schedule, live per-platform status), run against the TEST org.

**Secret Manager names** (bound to the functions; values never in the repo): `PUBLISH_ADMIN_KEY`,
`PUBLISH_TOKEN_KEY` (32 random bytes, base64). Plain env: `PUBLISH_BASE_URL` (default
`https://practicethedeal.com`), optional `PUBLISH_MEDIA_BUCKET`, optional
`PUBLISH_RATE_LIMIT_PER_MINUTE`. Rotating `PUBLISH_TOKEN_KEY` makes stored tokens AND stored app
secrets unreadable: re-PUT every org's apps and reconnect afterwards.

**Platform prerequisites.** Google: the OAuth consent screen must be **In production** (in Testing,
refresh tokens die after 7 days), and until the YouTube API audit passes, uploads from an unverified
project are locked to private. Instagram: the account must be a Business or Creator account; the app
needs Advanced Access to `instagram_business_content_publish` for a non-tester account; Instagram
allows 100 API posts per 24 h. X: the app's plan must allow `POST /2/tweets` and media upload
volume.

Code: `functions/handlers/publish.js` (functions), `functions/utils/publish/*` (logic; `orgs.js` for
the org model), `functions/scripts/publish-onboard.mjs` (onboarding), `functions/test/publish/*`
(tests: `cd functions && npm test`).
