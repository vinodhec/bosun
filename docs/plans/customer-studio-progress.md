# Customer Studio: progress

Branch `feat/customer-studio` (worktree `/home/ec2-user/apps/bosun-worktrees/customer-studio`), from `etn-publish-api` 38ea3e1.
Rules: no deploy, no push, no prod writes, no backfill on prod. TTS samples are the only paid calls (max ~20).

## Plan
1. [x] Auto thumbnails in the publish path (scope addition): frame grab + title overlay (Tamil font), Studio default frame, YouTube custom thumbnail, Instagram Reel cover, `auto_thumbnail:false`, client `thumbnail_url` wins. Own commit. DONE 5a554d5.
2. [x] Studio backend `functions/utils/studio/*` (voices, backgrounds, media, costs, roles) + callables `functions/handlers/studio.js`.
3. [x] Org roles (`users.orgRoles[orgId]`), operator callable to set them.
4. [x] API keys for members (generalised `bpub_`), platform app creds (write-only), OAuth start for own org.
5. [x] Reel jobs: `voice` / `background` params, org default voice, mediaItems write.
6. [x] Scripts: voice samples (de34820, 16 paid calls, do not re-run), media backfill + seed-org (8034d5b; emulator-checked).
7. [x] Rules, storage rules, indexes (a7c9caa).
8. [x] (91a4175) Frontend `/studio`, layout from mockup `/tmp/claude-1000/s/392107236283/scratchpad/mock/studio.src.html` (tabs Overview, Media, Voices & backgrounds, Accounts & API, Billing, Team), real Tailwind tokens.
9. [x] Docs: CUSTOMER_API.md (6a0ad81), CUSTOMER_STUDIO.md + CLAUDE.md + ARCHITECTURE (e0af8ba), ETN_PUBLISH_API.md (ca49ef4).
11. [x] Numbers (catalogue e172d4d; used by shots + reels): every voice and background (music, image/frame) gets a stable per-org number, never reused (counter on the org). ETN music keeps 50/51 from file names. API accepts `voice` male|female|number, `music` number|default|none, `background` number|default; 400 with field details.
12. [x] `POST /api/v1/shots`, `GET /api/v1/shots/{id}`, `GET /api/v1/catalogue` (bpub_ key). Firestore-triggered render worker (reelJobs pattern), port of etn_shots_20261215 (one TTS take, subtitles, frame, ducked music) to Node+ffmpeg; optional `publish:{targets,publish_at,...}` hands off to publish pipeline; meter per shot (no price -> usage only, founder decision).
13. [x] (backend 20082ce; Admin UI 91a4175) Per-org feature switches: `organisations/{orgId}.features` + registry `functions/utils/features.js` (one line per feature); flags studio, media, voices, backgrounds, apiKeys, publish (folds `publish.enabled`, backward compatible), shots, reels, sourcing, callPoint, billing, team. New org default: only studio/media/billing/team on. Admin page "Org features" section, admin callable + audit log. Backend 403 FEATURE_DISABLED. Studio shows only enabled tabs. No prod seed; write commands for Orcatek K31ehgv9HQct44al1r1f (studio, media, voices, backgrounds, apiKeys, publish, shots, billing, team) and MaadiVeedu (reels, sourcing, media, billing, team, studio, voices).
14. [x] (afab5a2) Shot price: founder's marketingAgent rule 2x cost + GST once (2x + x*GST), in shared/billing.js from metered TTS + image + render cost. Document.
15. [x] (engines 6344e46; samples de34820) Two TTS engines (Gemini, ElevenLabs; ELEVENLABS_API_KEY secret, never committed; local key ~/.config/elevenlabs_key). Voices 1-8 = 14 Dec OrcaTek set (samples reused from etn_voices_20261214/site/a), 9-24 more Gemini voices (samples via script, <=16 calls). Music 1-4 synthesised beds, client 50/51. ETN defaults female 4 Leda, male 5 Charon.
10. [x] Tests + `npm test` (functions) + `npm run build` (root).

## Log
- 2026-12-16: e172d4d catalogue (numbers), 5a554d5 auto thumbnails. 98 tests pass.
- 2026-12-16: context read; deps installed (`npm ci` root + functions).

- 2026-12-16: 20082ce features+roles, fce4a8d breaking defaults/OAuth/last-used, eb15c0f Studio callable, 6344e46 reels voices+media,
  afab5a2 shot price, 1ae1b7d shots API + worker (port verified on the Buffett take: cuts within 0.02 s, 30.9 s, ~33 s render,
  Rs 1.78 at Gemini cost), 0ce32b4 stale-functions comment fix. 118 tests pass.
- 2026-12-16: 8034d5b scripts, a7c9caa rules/indexes, 6a0ad81 API doc + shot warnings, 9b9f984 signing rotate rule, ca62e34 secret in secrets.js, e0af8ba + ca49ef4 docs. 118 tests pass.
- 2026-12-16: 7c0dcde media tags + catalogue upload ids (no direct Firestore reads in Studio), 91a4175 frontend (Studio page, org switcher, Admin features/roles). 118 tests pass; root build passes.
- NEXT: nothing in scope; final report sent. Deploy is the coordinator's/founder's call (seed/backfill commands in docs/CUSTOMER_STUDIO.md; deploy commands in the final report).

## Findings (checked 2026-12-16)
- YouTube thumbnails.set: since 3 Nov 2026 the API supports custom thumbnails for Shorts, but only AFTER video processing is complete; called earlier, it may not apply. Max size raised to 50 MB (14 Sep 2026); 2 MB still for Movies category. videos.list (to poll processing) needs youtube.readonly or wider; our scope is youtube.upload only, so we cannot poll. Plan: for a Short, defer thumbnails.set by a few minutes (NotReadyYet-style retry), keep the warning behaviour.
- Instagram REELS container: `cover_url` (public JPEG, <= 8 MB, sRGB, 9:16 recommended; centre-cropped otherwise). cover_url beats thumb_offset.

## Coordinator message 5 (founder, 16 Dec) - todo
- [x] Navbar org chip gets the org switcher (Dashboard.jsx ~327 setActiveOrg) on every page; Studio reloads per org.
- [x] MaadiVeedu Studio mockup scratchpad/mock/studio_mv.src.html: reels in Media, Sourcing tab, Accounts & API with HMAC signing secret (rotate), Publish shown off, Billing real invoices. Tabs from feature flags.
- [x] Team tab hides ADMIN_EMAILS operators from customers (library.teamList viewerIsOperator); operators who are members act as admin.
- [x] MaadiVeedu default female voice = 1 (Kore) so nothing changes; built-in default already 1; put it in the seed command.
