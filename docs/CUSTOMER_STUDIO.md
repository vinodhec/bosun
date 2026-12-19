# Customer Studio (org dashboard, feature switches, roles, numbered catalogue)

One org-scoped page, `/studio`, for the members of any customer organisation. Nothing in code names a
customer: everything specific to Orcatek/ETN or MaadiVeedu is per-org data (feature switches, voice
and music defaults, brand), set by an operator or the seed script. The customer API that goes with it
is `docs/CUSTOMER_API.md`.

## 1. Pieces

| Piece | Where |
|---|---|
| Page | `src/pages/Studio.jsx` (`/studio`); org switcher in `src/components/Navbar.jsx` (every page) |
| Backend | one callable `studio` (`functions/handlers/studio.js`) with an `action`; all checks and logic in `functions/utils/studio/actions.js` |
| Feature registry | `functions/utils/features.js` (the only place a feature is declared) |
| Roles | `functions/utils/studio/access.js` |
| Operator switches | `adminSetOrgFeature`, `adminSetUserOrgRole` (`handlers/admin.js` → `utils/studio/adminOps.js`), Admin page "Org features" |
| Catalogue (numbers) | `functions/utils/studio/catalogue.js` (voices, built-in music and backgrounds, numbering) |
| Library (media, uploads, defaults, costs, team) | `functions/utils/studio/library.js`, `storage.js` |
| Voices (TTS) | `functions/utils/studio/tts.js` (Gemini and ElevenLabs, one shape) |
| News videos | `utils/studio/shots.js`, `shotRender.js`, `api.js`, `handlers/shots.js` (see CUSTOMER_API.md) |
| Scripts | `scripts/studio-seed-org.mjs` + `scripts/studio-seeds/*.json`, `scripts/studio-backfill-media.mjs`, `scripts/studio-voice-samples.mjs`, `scripts/voice-pick-link.mjs` |
| Guest voice pick (no login) | `src/pages/VoicePick.jsx` (`/voices/:token`), `functions/utils/studio/voicePick.js`, `handlers/voicePick.js` (see 11) |
| Tests | `functions/test/studio/*.test.mjs` (in `cd functions && npm test`) |

## 2. Tabs and feature switches

`organisations/{orgId}.features.{key}` = true/false. The backend enforces every switch (callable:
`permission-denied` with `details.code = 'FEATURE_DISABLED'`; HTTP: `403 FEATURE_DISABLED`); the page
only shows enabled tabs.

| Key | Label | New org | Org without a `features` map (before this shipped) | Enforced in |
|---|---|---|---|---|
| studio | Studio page | on | on | every Studio action |
| media | Media library | on | on | media.list |
| voices | Voices | off | off | voice defaults |
| premiumVoices | Premium voices | off | off | voices 2, 3, 6, 7 in the catalogue, voice defaults and news shots |
| backgrounds | Music and backgrounds | off | off | uploads, deletes, music/background defaults |
| apiKeys | Access keys for your systems | off | off | key create/list/revoke |
| publish | Publishing to X, Instagram and YouTube | off | `publish.enabled` | publishing API, shots with `publish`, accounts |
| shots | News shots | off | off | `POST /api/v1/shots` |
| reels | Listing reels | off | on | `reelJobs` create |
| sourcing | Property sourcing | off | on | Studio sourcing tab only (the sourcing jobs keep their own `sourcing.enabled`) |
| callPoint | Call Point | off | on | Studio display only |
| billing | Billing | on | on | billing, costs |
| team | Team | on | on | team |

Tabs: Overview (always), Media (media), Voices & backgrounds (voices or backgrounds), Sourcing
(sourcing), Accounts & API (apiKeys, publish, or a signed-request feature), Billing (billing and
allowed to see billing), Team (team). Adding a feature is one row in `FEATURES`.

Switching is live and audited: every change writes `adminAudit` and a line in the org's activity.
`publish` keeps the older `publish.enabled` in step (both are written).

## 3. Roles (decision)

`users/{uid}.orgRoles.{orgId}` = `owner` | `admin`; any other member is `member`.

- **Members** see everything in the enabled tabs, play and download media, upload music and pictures,
  and see connected-account status and the team.
- **Owners/admins ("managers")** also create and revoke access keys, enter platform app credentials,
  connect accounts, set defaults, delete library items, rotate the signing secret, and see billing.
  Any member with the existing `canViewInvoices` grant also sees billing.
- Roles are set only by Bosun operators (`adminSetUserOrgRole`); nobody can promote themselves.
- An org that existed before roles has **no managers** until an operator names one. That is
  deliberate: an access key can publish to the org's social accounts.
- An operator (ADMIN_EMAILS) who is a member of the org acts as its admin. Operators are hidden from
  the Team list that customers see.

Why roles at all: without them any member could mint a key that publishes to the org's accounts or
rotate the secret that the org's own platform depends on.

## 4. Numbers

Every voice, music track and background has a short number that never changes and is never reused.

- Voices 1–24 are global (catalogue.js): 1 Kore, 4 Leda, 5 Charon, 8 Iapetus, 9–24 more Gemini
  voices (odd female, even male). New voices take the next number.
- **Premium voices** 2 Harini, 3 Vanishree (female), 6 Rajan, 7 Chakravarti (male) are ElevenLabs
  (`PREMIUM_VOICES`, about ₹55 a news video at cost-plus against ₹2–4 for a standard voice). Removed
  for everyone 16 Dec 2026; back 19 Dec 2026 (founder) **only for an org with the `premiumVoices`
  switch** (off for new and older orgs, so OrcaTek/ETN and every other org see what they saw).
  - Switch on: the catalogue (Studio and `GET /api/v1/catalogue`) lists them with `premium: true`,
    managers can make one the default, and a news shot with one is spoken by ElevenLabs
    (`ELEVENLABS_API_KEY`, bound to `processShotJob`).
  - Switch off: not listed; a request or default for one is the field error "Voice 2 is no longer
    offered"; a premium default saved while it was on is ignored (the built-in default is used).
  - Reels never use them: a premium voice (sent or the org default) falls back to the built-in voice of its gender (female 1 Kore, male 5 Charon).
  - The Studio marks them with a "Premium" pill and one line ("Premium voices are used in tutorial and
    full videos; reels use a standard voice."). It never shows a price for any voice.
  - Their numbers are never given to another voice.
- Music 1–4 and backgrounds 1–3 are built in. An org's uploads get numbers from 11 up, from the
  counter `organisations/{orgId}.studio.counters.{music|background}`, which only ever grows, so a
  deleted number is never handed out again. The seed script can file a track under a fixed number
  (ETN: 50, 51).
- Defaults: `studio.voices {male, female, default}`, `studio.music {default, breakingDefault}`,
  `studio.background {default, breakingDefault}`. Defaults are checked against the catalogue.

## 5. Data and storage

| Collection / path | What | Read by |
|---|---|---|
| `organisations/{orgId}.features` | switches | members (org doc) |
| `organisations/{orgId}.studio` | defaults, counters, `brand` (name, follow lines, labels, `logoPath`/`logoUrl`) | members (org doc) |
| `studioAssets/{id}` | uploaded music and backgrounds: `orgId`, `kind`, `number`, `name`, `storagePath`, `url`, `palette`, `durationSec` | members of `orgId` |
| `mediaItems/{type_id}` | the media library: `orgId`, `kind` (shot, reel), title, url, thumbnail, duration, voice, `chargedPaise`, `source`, `tags` | members of `orgId` |
| `shotJobs/{sht_…}` | news video jobs | members of `orgId` |
| `studioActivity/{id}` | the org's activity log | members of `orgId` |
| `shotIdempotency`, `adminAudit` | backend only | nobody |
| `voicePickLinks/{sha256(token)}` | guest voice-pick links: `orgId`, `expiresAtMs`, `createdBy`, `revokedAtMs`, pick counter | nobody |
| `orgSecrets/{orgId}` | platform app secrets (encrypted), signing secret | nobody (never returned) |
| Storage `studio-uploads/{orgId}/{uid}/{file}` | the browser's upload staging; music ≤ 10 MB audio, pictures ≤ 5 MB JPEG/PNG/WebP | the uploader |
| Storage `studio/{orgId}/{music,backgrounds,brand}/…` | filed library items (moved here by the callable) | members |
| Storage `shots/{orgId}/{id}/` | finished news videos and posters | members (and download-token URLs) |

All writes go through the `studio` callable, the workers or operator callables (Admin SDK). Indexes:
`mediaItems` and `studioActivity` (orgId + time desc) in `firestore.indexes.json`.

Uploading is two steps: the browser writes to its staging folder (the Storage rules check type and
size), then `asset.add` checks it again, gives it its number and moves it under `studio/{orgId}/`.

## 6. Media library

Written by the reel worker (`reelJobs` → `kind: reel`) and the shot worker (`kind: shot`), keyed
`{type}_{id}` so a retried worker never makes a duplicate. Older reels are filed with
`scripts/studio-backfill-media.mjs` (only reel jobs still inside their 30-day TTL can be found; reels
made before voices were selectable are filed with voice 1 Kore, which they used).

## 7. Accounts, keys and secrets

- **Access keys** are the publishing API's `publishApiKeys`; one key covers `/api/publish/v1` and
  `/api/v1` (shots, catalogue). Shown once at creation; listed by prefix with created / last used.
- **Platform apps**: the org enters its own X / Instagram / YouTube client id and secret; stored
  encrypted in `orgSecrets/{orgId}.publishApps` and never shown again. **Connect** builds the
  authorize URL for the caller's own org only (the org comes from the membership check, never the
  request).
- **Signing secret** (customer→Bosun signed requests: sourcing, listing reels, Call Point). Managers
  can rotate it (type ROTATE). There is **no grace period**: the old secret stops working at once, so
  the org's platform must be updated with the new one immediately. The new secret is shown once.

## 8. Billing tab

Wallet, pending and paid invoices (`invoices`, the same summary as the invoices screen), "Pay pending"
via the existing flow, and a cost table by service and by month (India time), computed in the backend
(`costBreakdown`) from the meter log and the wallet ledger.

## 9. MaadiVeedu (which flows plug in)

- **Listing reels** (`reelJobs`, signed request from the platform): the reel uses the org's default
  voice (`studio.voices`; MaadiVeedu: female voice 1 Kore, the voice every reel used before), or a
  `voice` the platform sends (`"male"`, `"female"`, a number). A premium voice (MaadiVeedu has
  `premiumVoices` on) falls back to the built-in voice of its gender (1 or 5) in reels. Each ready reel lands in the media library with its style and language (the Media filters
  Photo / Animated / English / Tamil). The `reels` switch gates new reels.
- Note: the "same listing within 24 h" reuse (`reelLatest/{org__listing__style}`) does not look at the
  voice, so after the default voice changes, a listing reel made in the last 24 h is reused as is;
  `force: true` makes a new one.
- **Sourcing** (Sellers, Buyers, Buyer checks lanes; runs from `sourcingRuns`) and **Call Point** are
  shown in the Studio; the jobs themselves are still switched by their existing settings.
- **Signing secret** status and rotation are on Accounts & API (see 7).
- **Premium voices** (`premiumVoices`, founder 19 Dec 2026): MaadiVeedu can pick voices 2, 3, 6, 7 on
  Voices & backgrounds for its tutorial and full videos; its listing reels keep a standard voice
  (voice 1 when a premium one is the default). Note: today the only Bosun video that speaks a premium
  voice is a news shot (`shots` switch, off for MaadiVeedu); reels fall back.
- Publishing is off for MaadiVeedu ("ask Bosun to switch on").

## 10. Setting up an org (operator)

Seed files live in `scripts/studio-seeds/` (per-org data only). Always dry-run first.

```bash
# Orcatek / ETN: switches, voices (female 4 Leda, male 5 Charon), brand + logo, tracks 50 and 51
node scripts/studio-seed-org.mjs scripts/studio-seeds/orcatek-etn.json --project bosun-76bba --dry-run
node scripts/studio-seed-org.mjs scripts/studio-seeds/orcatek-etn.json --project bosun-76bba
# MaadiVeedu: switches (reels, sourcing, media, billing, team, studio, voices, premiumVoices), female voice 1
node scripts/studio-seed-org.mjs scripts/studio-seeds/maadiveedu.json --project bosun-76bba --dry-run
node scripts/studio-seed-org.mjs scripts/studio-seeds/maadiveedu.json --project bosun-76bba
# File older reels in the media library
node scripts/studio-backfill-media.mjs --project bosun-76bba --dry-run
node scripts/studio-backfill-media.mjs --project bosun-76bba
```

The seed script writes the whole switch map (listed keys on, the rest off; each change audited),
uploads tracks under their fixed numbers (skipped if already there) and is safe to re-run. Then name
each org's owner on the Admin page (role selector) or with `adminSetUserOrgRole`.

Voice samples for 9–24 are in `public/studio/voices/` (made once with
`scripts/studio-voice-samples.mjs`, a paid call per voice; do not re-run without need).

## 11. Guest voice pick (tutorial videos)

A no-login page the operator sends on WhatsApp so a client can play every voice their org may use and
pick ONE for their tutorial videos (founder 19 Dec 2026; first for MaadiVeedu).

- **Link**: `https://bosun-76bba.web.app/voices/<32-hex token>`. Same token style as the invoice and
  dues links (`utils/invoiceShare.js`), but only a SHA-256 of the token is stored (the doc id of
  `voicePickLinks/{hash}`, with `orgId`, `expiresAtMs`, `createdBy`), so the URL is shown once. Links
  expire (14 days by default, up to 60) and can be revoked; a new link does not revoke older ones.
- **Make / revoke** (operators): callables `adminVoicePickLink({ orgId, days })` → `{ url, expiresAtMs }`
  and `adminVoicePickLinkRevoke({ orgId })` (every live link of the org), or the script:

  ```bash
  node scripts/voice-pick-link.mjs <orgId> [--days N] --project bosun-76bba          # prints the URL
  node scripts/voice-pick-link.mjs <orgId> --revoke --project bosun-76bba            # revoke all of the org's links
  ```
  Uses Application Default Credentials. Both write an `adminAudit` row.
- **Endpoint**: Hosting rewrites `/api/voice-pick/**` to the public function `voicePick` (same origin,
  no CORS). `GET` → `{ org_name, expires_at_ms, voices: [{ number, name, gender, tone, sample_url,
  premium }], current }`; `POST {"voice": n}` → saves and returns the same view. The voice is checked
  against `voicesFor(premiumVoices switch)`: a premium voice is refused while the switch is off. An
  unknown, expired or revoked link is a plain 404. Bodies over 512 bytes are refused; 20 picks per link
  per 10 minutes. Never cached or indexed (`X-Robots-Tag` on the API and on `/voices/**`, meta robots
  on the page).
- **What a pick writes**: `organisations/{orgId}.studio.tutorialVoice = { number, name, premium,
  pickedAtMs, via: 'guest-link' }`, an `adminAudit` row (`action: 'studio.tutorialVoice'`, before /
  after) and a line in the org's activity. It never changes `studio.voices`, so reels and news
  videos keep their defaults.
- **Page**: Female and Male groups, premium voices first with the "Premium" pill, play + Choose on
  every row, one sample at a time, the current pick shown on load and highlighted after choosing
  ("Voice N chosen. You can change it until <date>"). No price, cost or credits anywhere on the page
  or in the API it reads.
- **The org's own samples** (founder 19 Dec 2026): by default every voice plays the generic news line
  (`/studio/voices/v{n}.mp3`). An org whose `studio.voiceSampleSet` names a set hears each voice read a
  line from its own video instead, on this page and in the Studio Voices tab:
  `/studio/voices/sets/<set>/v{n}.mp3` for every voice `VOICE_SAMPLE_SETS[<set>]` lists
  (`utils/studio/catalogue.js`, `sampleUrlFor`); a voice not listed, an unknown set or no set → the
  generic sample. A test checks every listed file exists under `public/`.
  - `maadiveedu-post-property` (MaadiVeedu): all 24 voices read the opening of the Tamil "Post
    Property" tutorial, made like the tutorial's own voice-over (Gemini voices: same model, style line,
    trimming and loudness, so voice 23 Sulafat sounds as the video does; 2, 3, 6, 7: ElevenLabs as
    `tts.js` calls it). 44.1 kHz mono 96 kb/s, about −16 LUFS, 11–15 s.
  - Make clips: `node scripts/studio-voice-sample-set.mjs <set> [--only 1,4] [--premium --project bosun-76bba]`
    (the text and style live in the script's `SETS`; add the numbers to `VOICE_SAMPLE_SETS`, deploy
    functions + hosting). Point an org at a set, or back:
    ```bash
    node scripts/voice-sample-set.mjs <orgId> <set> --project bosun-76bba     # adminAudit 'studio.voiceSampleSet'
    node scripts/voice-sample-set.mjs <orgId> --clear --project bosun-76bba
    ```
- **Studio**: the Voices tab shows "Picked for tutorials: voice N (Name)" to every member once a pick
  exists (`tutorial_voice` in the `catalogue` action). Nothing renders a video from it yet: tutorial
  videos are made by Bosun with that voice.
