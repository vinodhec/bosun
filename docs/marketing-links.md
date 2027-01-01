# Marketing links: naming convention

Every ad, post, poster QR and WhatsApp link to the customer's site is made by
`functions/utils/marketingLinks.js`. Do not type UTM tags by hand: a link without our campaign
prefix is not counted as ours.

| Tag | Rule | Example |
| --- | --- | --- |
| `utm_source` | where it is seen; fixed per channel | `poster` |
| `utm_medium` | the kind of link; fixed per channel | `qr` |
| `utm_campaign` | `mk-<goal>-<name>`; the name is the task's slug, the ad's name or the draft's topic | `mk-g1-owner-posters` |
| `utm_content` | the one piece; every poster has its own | `erode-bus-stand` |

| Channel | source | medium |
| --- | --- | --- |
| `meta_ad` | meta | paid_social |
| `google_ad` | google | cpc |
| `facebook`, `instagram`, `youtube`, `google_business` | same name | social |
| `blog` | blog | content |
| `whatsapp` | whatsapp | message |
| `whatsapp_status` | whatsapp | status |
| `poster` | poster | qr |
| `other` | shared_link | link |

- Lower case, words joined by hyphens, at most 60 characters. A longer name is cut and ends in a short hash.
- Tags are public (they are in the link and saved on the listing). No names, phone numbers, prices or offers.
- Default page: `/post-property` for owners (G1), `/properties` for buyers (G2).
- Keep the `mk-` prefix for these links only.

Example:
`https://www.maadiveedu.com/post-property?utm_source=poster&utm_medium=qr&utm_campaign=mk-g1-owner-posters&utm_content=erode-bus-stand`

## How results are counted

Each autopilot run report (`functions/utils/marketingGoalReport.js`) splits owners and buyers into
**tagged** (campaign starts with `mk-`), **unknown** (no tag) and **other tags** (someone else's, such
as `chatgpt.com`, which ChatGPT adds itself). The three always add up to the total.

The site's weekly report splits by source and by campaign, not by content, so results for a single
poster are not in the run report. To compare places there, give each its own campaign.
