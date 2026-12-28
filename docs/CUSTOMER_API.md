# Bosun customer API: news videos and catalogue (v1)

For any organisation on Bosun that has news videos switched on (first: OrcaTek for Erithazhal News).
You send a headline, the news text and picture links; Bosun makes a 1080×1920 vertical news video read
out in your chosen voice, with your music and frame, and can publish it to your X / Instagram /
YouTube accounts when it is ready.

- Base URL: `https://practicethedeal.com/api/v1`
- Same access key as the publishing API (`docs/ETN_PUBLISH_API.md`): `X-API-Key: bpub_…`. One key
  covers both; nothing changes for existing publishing calls. Members with the owner/admin role create
  and revoke keys in the Studio (Accounts & API → "Access keys for your systems").
- JSON in and out, UTF-8; Tamil text is fine everywhere.
- Same rate limit (60 requests a minute per key unless agreed), same `X-RateLimit-*` headers, same
  error shape `{ "error": { "code", "message", "details": [{ "field", "message" }] } }`.

| Method | Path | What |
|---|---|---|
| `GET` | `/catalogue` | Your numbered voices, music and backgrounds, and your defaults |
| `POST` | `/shots` | Make a news video (returns at once, `202`) |
| `GET` | `/shots/{id}` | Its status; `video_url` when ready |

## 1. Numbers: voices, music, backgrounds

Everything you can pick has a short number that never changes and is never reused. The Studio shows
them in large type; `GET /catalogue` lists them for your organisation.

**Voices** (numbers are the same for every organisation):

| No. | Name | Gender | Tone | Notes |
|---|---|---|---|---|
| 1 | Kore | female | Clear, confident | |
| 2 | Harini | female | Strong narrator | premium, only when switched on for your organisation |
| 3 | Vanishree | female | Friendly, modern | premium, only when switched on |
| 4 | Leda | female | Young, bright | |
| 5 | Charon | male | Steady, informative | |
| 6 | Rajan | male | Strong, clear | premium, only when switched on |
| 7 | Chakravarti | male | Warm narrator | premium, only when switched on |
| 8 | Iapetus | male | Clear, even | |
| 9–24 | Zephyr, Puck, Aoede, Fenrir, Autonoe, Orus, Despina, Enceladus, Erinome, Algieba, Achernar, Rasalgethi, Gacrux, Schedar, Sulafat, Achird | odd numbers female, even male | see `/catalogue` | |

Premium voices (2, 3, 6, 7) are offered only to organisations that have them switched on (ask Bosun);
`/catalogue` then lists them with `"premium": true`. Without the switch they are not listed and a
request for one is a `voice` field error ("Voice 2 is no longer offered").

Each voice has a sample at `sample_url`. Your organisation has a default female voice, a default male
voice and one of the two as the overall default (Studio → Voices & backgrounds).

**Music:** 1–4 are Bosun's own beds (1 Breaking news · fast pulse, 2 Calm bulletin · soft pads,
3 Serious · slow, low, 4 Positive · light, upbeat). Tracks you upload get numbers from 11 up (a number
can also be fixed at onboarding: Erithazhal's tracks are **50** and **51**). There is a default and a
default for breaking news.

**Backgrounds (frames):** 1 Breaking (red), 2 News (navy), 3 Charcoal. Uploaded pictures get numbers
from 11 up. There is a default and a default for breaking news.

| Field | Accepts | Left out |
|---|---|---|
| `voice` | `"male"`, `"female"`, a voice number (`4` or `"4"`) | your default voice |
| `music` | a music number, `"default"`, `"none"` | your default (breaking default when `breaking: true`) |
| `background` | a background number, `"default"` | your default (breaking default when `breaking: true`) |

An unknown number is a `400 VALIDATION_FAILED` naming the field, e.g.
`{ "field": "music", "message": "Music 52 does not exist in your library. …" }`.

```bash
curl -sS https://practicethedeal.com/api/v1/catalogue -H "X-API-Key: $BOSUN_KEY"
```

```json
{
  "voices": [{ "number": 4, "name": "Leda", "gender": "female", "tone": "Young, bright", "engine": "gemini",
               "sample_url": "/studio/voices/v4.mp3", "default_for": "female" }, "…"],
  "voice_defaults": { "male": 5, "female": 4, "default": "female" },
  "music": [{ "number": 50, "name": "ETN track 50", "builtin": false, "duration_sec": 61.2,
              "url": "https://…", "default": true, "breaking_default": false }, "…"],
  "music_default": 50, "music_breaking_default": 51,
  "backgrounds": [{ "number": 2, "name": "News", "builtin": true, "palette": "navy", "url": null,
                    "default": true, "breaking_default": false }, "…"],
  "background_default": 2, "background_breaking_default": 1
}
```

## 2. Make a news video

`POST /shots`

| Field | Type | Required | Notes |
|---|---|---|---|
| `headline` | string, ≤ 160 chars | yes | Shown in the headline band. |
| `headline_lines` | 1–2 strings, ≤ 40 chars each | no | How to break the headline over two lines. Left out: split near the middle. |
| `body` | string, ≤ 2000 chars, ≤ 40 sentences | yes | The text that is read out, sentence by sentence, with matching subtitles. Money may be written short (`ரூ.3,306 கோடி`, `₹500`, `Rs. 500`): the voice says it in full (`3,306 கோடி ரூபாய்`), the screen shows it as written. |
| `language` | `"ta"` (default) or `"en"` | no | |
| `images` | up to 6 public **https** URLs (JPEG/PNG/WebP, ≤ 8 MB each) | no | Shown in turn behind the text. A picture that cannot be fetched is skipped and listed in the video's `warnings`. With no images, or when none could be fetched, Bosun makes one picture with AI from the headline and news text (see `generate_image`) and the video says `generated_image: true`. |
| `generate_image` | boolean, default `true` | no | Make a picture with AI when the video has no usable picture. The picture is a news-photo style scene that fits the story, with no text, logos or made-up photos of real people. If it cannot be made, the video uses your frame alone and `warnings` says so; the video is never failed for it. `false`: never make one (the frame is used alone, as before). |
| `breaking` | boolean | no | Breaking-news look, and the breaking defaults for music and background. |
| `label` | string, ≤ 30 | no | Top label. Default: your organisation's section label (e.g. "செய்திகள்"), or the breaking label. |
| `category` | string, ≤ 16 | no | Small tag next to the label. |
| `date` | string, ≤ 30 | no | Date line. Default: today in India, in the video's language. |
| `ticker` | string, ≤ 300 | no | Scrolling line at the bottom. |
| `voice`, `music`, `background` | see §1 | no | |
| `idempotency_key` | string, ≤ 200 | recommended | Your id for this item. Re-sending it returns the same video (`200`, `idempotent_replay: true`) and never bills twice; the same key with a different body is `409 IDEMPOTENCY_CONFLICT`. |
| `publish` | object | no | Publish the finished video. Same fields as `POST /api/publish/v1/posts` **without** `media` and `idempotency_key`: `targets`, `publish_at`, `text`, `caption`, `title`, `description`, `tags`. Needs publishing switched on and the targets connected. |

The video ends on your organisation's follow card (logo, name, "follow" line), which is also read out.

```bash
curl -sS -X POST https://practicethedeal.com/api/v1/shots \
  -H "X-API-Key: $BOSUN_KEY" -H "Content-Type: application/json" \
  -d '{
    "idempotency_key": "article-18342-video",
    "headline": "ஈரோட்டில் கனமழை: பள்ளிகளுக்கு இன்று விடுமுறை",
    "body": "ஈரோடு மாவட்டத்தில் நேற்று இரவு முதல் கனமழை பெய்து வருகிறது. இதனால் அனைத்து பள்ளிகளுக்கும் இன்று விடுமுறை அறிவிக்கப்பட்டுள்ளது. தாழ்வான பகுதிகளில் மழைநீர் தேங்கியுள்ளது.",
    "images": ["https://cdn.erithazhal.example/i/18342-1.jpg", "https://cdn.erithazhal.example/i/18342-2.jpg"],
    "voice": "female",
    "music": "default",
    "background": 2,
    "category": "மாவட்டம்"
  }'
```

Breaking news, a male voice, no music, and publish to all three when ready:

```bash
curl -sS -X POST https://practicethedeal.com/api/v1/shots \
  -H "X-API-Key: $BOSUN_KEY" -H "Content-Type: application/json" \
  -d '{
    "idempotency_key": "article-18350-video",
    "headline": "சென்னை விமான நிலையத்தில் புதிய முனையம் திறப்பு",
    "body": "சென்னை விமான நிலையத்தின் புதிய முனையம் இன்று திறக்கப்பட்டது. இது ஆண்டுக்கு இரண்டு கோடி பயணிகளைக் கையாளும்.",
    "breaking": true,
    "voice": 5,
    "music": "none",
    "publish": {
      "targets": ["x", "instagram", "youtube"],
      "text": "சென்னை விமான நிலையத்தில் புதிய முனையம் திறப்பு https://erithazhal.example/18350",
      "caption": "சென்னை விமான நிலையத்தில் புதிய முனையம். #Chennai #ETN",
      "title": "சென்னை விமான நிலையத்தில் புதிய முனையம் திறப்பு",
      "publish_at": "2026-12-20T18:30:00+05:30"
    }
  }'
```

Response `202 Accepted` (a replay of the same `idempotency_key` is `200` with the current state):

```json
{
  "id": "sht_3f9a0c21d4e5b6a7",
  "status": "queued",
  "created_at": "2026-12-16T10:00:00.000Z",
  "headline": "ஈரோட்டில் கனமழை: பள்ளிகளுக்கு இன்று விடுமுறை",
  "language": "ta",
  "breaking": false,
  "voice": { "number": 4, "name": "Leda" },
  "music": { "number": 50, "name": "ETN track 50" },
  "background": { "number": 2, "name": "News" },
  "video_url": null, "thumbnail_url": null, "duration_sec": null, "charged_inr": null,
  "generated_image": false,
  "publish": null,
  "error": null,
  "warnings": [],
  "idempotent_replay": false
}
```

## 3. Read its status

`GET /shots/{id}`. A video usually takes one to four minutes, longer for longer news. Poll every 10–15 seconds.

```bash
curl -sS https://practicethedeal.com/api/v1/shots/sht_3f9a0c21d4e5b6a7 -H "X-API-Key: $BOSUN_KEY"
```

| `status` | Meaning |
|---|---|
| `queued` | Waiting for a render slot. |
| `rendering` | Being made. |
| `ready` | `video_url` (MP4, H.264/AAC, 1080×1920) and `thumbnail_url` (JPEG) are set; `duration_sec`, `charged_inr`. With `publish`, `publish.post_id` is the publishing post: follow it with `GET /api/publish/v1/posts/{post_id}`. |
| `failed` | `error` says why in plain words. Nothing is charged. Send it again with a new `idempotency_key`. |

Other fields on a video:

| Field | Meaning |
|---|---|
| `generated_image` | `true` when the picture in the video was made by AI because the video had no usable picture; `false` otherwise. Label the video as AI-illustrated on your side if your policy needs it. |
| `warnings` | Plain notes about the video that did not stop it: `"image <url>: HTTP 404"` for a picture that could not be fetched, `"image generation failed: the video uses the frame alone"` when the AI picture could not be made. Empty when all went well. |

The video stays in your Studio media library (Studio → Media) with its voice, length and charge.

## 4. Errors

| HTTP | `code` | When |
|---|---|---|
| 400 | `INVALID_JSON` | The body is not JSON. |
| 400 | `VALIDATION_FAILED` | A field is missing, over a limit or an unknown number; every problem is in `details[]`. |
| 401 | `UNAUTHORIZED` | Missing, wrong or revoked key. |
| 402 | `LOW_BALANCE` | Your wallet is below your stop line; top up in the Studio (Billing). |
| 403 | `FEATURE_DISABLED` | News videos (or, with `publish`, publishing) are not switched on for your organisation. `details[0].message` names the switch. |
| 404 | `NOT_FOUND` | No such video for your organisation. |
| 405 | `METHOD_NOT_ALLOWED` | |
| 409 | `PLATFORM_NOT_CONNECTED` | A `publish.targets` account is not connected; connect it in the Studio or drop it. |
| 409 | `IDEMPOTENCY_CONFLICT` | The `idempotency_key` was used for a different request. |
| 429 | `RATE_LIMITED` | Over the per-key request limit (`Retry-After`). |
| 429 | `TOO_MANY_IN_PROGRESS` | 10 videos are already being made for your organisation; retry after `Retry-After`. |

## 5. Price

Each ready video is charged once from your wallet at your organisation's agreed price per video
(GST is on the top-up invoice, not on each video), returned as `charged_inr` and shown in the Studio.
A new video is refused with `LOW_BALANCE` when the wallet is below your stop line (shown in the
Studio's Billing tab). A video with a picture made by AI (`generated_image: true`) is charged at your
agreed price for such videos when one is set (OrcaTek: ₹39; a plain video is ₹36 to ₹39); send `generate_image: false`
to keep the plain price. With cost-based pricing (no agreed price per video) a video read by a
premium voice (2, 3, 6, 7) costs about **₹55**, against about ₹2 to ₹4 with a standard voice; an
agreed per-video price applies whatever the voice. Publishing the finished video is not charged
separately. A failed video costs nothing. (The Studio page itself shows no voice prices.)

## 6. Listing reels (MaadiVeedu-style platforms)

Platforms that ask Bosun for listing reels over the signed request (`reelJobs`, action `create`) may
send `voice` the same way: `"male"`, `"female"` or a voice number; left out, the organisation's default
voice is used (MaadiVeedu: voice 1, Kore, as before). Reels always use a standard voice: a premium
voice (2, 3, 6, 7, sent or the organisation's default) falls back to the standard voice of the same gender (female 1, male 5). An unknown voice, or a
premium voice for an organisation without them, is `400 { "error": "BAD_VOICE", "details": [...] }`.
Reels have no music or background choice.

---

## Operator notes (Bosun only)

- Code: `functions/utils/studio/api.js` (routes, called from `utils/publish/routes.js`),
  `utils/studio/shots.js` (validation, job, worker), `utils/studio/shotRender.js` (the frames and
  ffmpeg), `utils/studio/tts.js`, `handlers/shots.js` (`processShotJob`, Firestore trigger on
  `shotJobs/{id}`, 2 vCPU / 4 GiB / 540 s). Tests: `functions/test/studio/shots.test.mjs`.
- Hosting rewrite `/api/v1/**` → `publishApi` (firebase.json).
- Feature switch `shots` (and `publish` for `publish`); see docs/CUSTOMER_STUDIO.md.
- Price: `shared/billing.js` `shotChargePaise` = (TTS + generated images + render) × (2 + GST),
  rounded up; settled through the shared meter as service `news_shot`, idempotent on the shot id.
  Generated images = `shotImageCostUsd({ count })` at `SHOT_GENERATED_IMAGE_USD` ($0.04) a picture;
  the meter row's `extra` carries `imageCostUsd` and `generatedImages`, the job `cost.imageUsd`. An org
  with a fixed `pricing.news_shot` (OrcaTek ₹36) pays `pricing.news_shot_ai_image` (paise; OrcaTek 3900 = ₹39,
  founder 17 Dec 2026) when a picture was made, else the plain fixed price. With `pricing.news_shot_max`
  (paise, above `news_shot`) the plain price is a range: `news_shot + spreadPaise(shotId, max - news_shot)`,
  seeded by the shot id so a retry charges the same (OrcaTek 3600 to 3900 = ₹36 to ₹39, founder 20 Dec 2026).
- AI picture (founder 17 Dec 2026): `utils/studio/shotImage.js` (prompt + one `generateContent` call,
  4:3 for the frame's 1000×780 picture window, `responseModalities` TEXT+IMAGE). Model from
  `geminiImageModel()` in `utils/gemini.js`: default `gemini-nano-banana-3`, override with
  `GEMINI_IMAGE_MODEL` in the function env. Runs on `geminiClient()` (Vertex, project bosun-76bba,
  location global, the functions' service account, which has `roles/aiplatform.user`; no secret).
  Stored at `shots/{orgId}/{shotId}/generated.{jpg|png}`, recorded on the job as `generatedImage
  { url, storagePath, model }` and on the media item as `tags.generatedImage`. The model's own error
  is kept in the job's internal warnings (`picture model: …`), never shown to the customer.
- Premium voices 2, 3, 6, 7 (ElevenLabs, `utils/studio/tts.js`): removed for everyone 16 Dec 2026, back
  19 Dec 2026 behind the per-org switch `premiumVoices` (`utils/features.js`, off by default; Admin
  page "Org features"). `catalogue.js` `voicesFor(premium)` / `resolveSelection(..., { premium })`;
  the switch is read in `api.js` (catalogue, shots), `library.js` (Studio catalogue, defaults) and
  `handlers/reelJobs.js` (`reelVoice`: premium → voice 1). `ELEVENLABS_API_KEY` is bound to
  `processShotJob` (Secret Manager version 1, enabled, set 16 Dec 2026). Cost: $0.30 per 1,000
  characters (`SHOT_ELEVENLABS_USD_PER_1K_CHARS`), so about ₹55 a video at cost-plus. An org on a fixed
  `pricing.news_shot` pays that fixed price with a premium voice too: check the price before switching
  `premiumVoices` on for such an org.
- Brand (follow card, labels, logo) is per org in `organisations/{orgId}.studio.brand`, set with
  `scripts/studio-seed-org.mjs`.
