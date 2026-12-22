# Marketing connections: setup guide

This guide is for the person at the client's office who sets up the accounts the Bosun marketing
autopilot uses: Instagram, the Facebook Page, Meta ads and WhatsApp. You do not need to be technical.
Follow the steps in order. Each step says:

- **You will see**: what is on the screen when you are in the right place.
- **Proof**: the screenshot to send to Bosun when the step is done. Crop out card numbers and
  passwords. Never send a password, a token or an OTP in a screenshot or a chat.
- **Who**: `Staff` means you can do it. `Owner` means the business owner must do it, or sit with you,
  because it involves money, legal documents or ownership of the business account.

**About the menu names.** Meta changes its screens often. "Business Manager" is now called a
**business portfolio**, and its settings screen is **Business settings** (in some accounts it opens
inside **Meta Business Suite > Settings**). Steps marked **(unconfirmed)** come from Meta help pages
we could only see in search results, or from other guides, not from a page we could open in full on
22 Dec 2026. If your screen looks different, take a screenshot of what you see and send it to Bosun
before going on.

Nothing here makes Bosun spend money. Every part starts switched **off**. Bosun first runs it in
**dry** mode (it writes down what it would do, and does nothing), and only switches to **live** when the
owner agrees in writing.

---

## Part A. Before you start

### A1. Make sure you are an admin of the business portfolio. Who: Staff (Owner if you are not an admin)

1. Open business.facebook.com and pick the business.
2. Open **Business settings > Users > People** and find your name.

- **You will see**: your name with "Full control" (older screens say "Admin").
- **Proof**: that row, showing your name and access level.
- If you only have partial access, the owner must give you full control first
  (https://www.facebook.com/business/help/2169003770027706, unconfirmed).

### A2. Note the business portfolio ID. Who: Staff

**Business settings > Business info**. The **Business portfolio ID** is a long number.

- **Proof**: the Business info screen with the ID showing.

---

## Part B. Instagram and the Facebook Page (posting)

### B1. Instagram must be a professional account linked to the Page. Who: Staff

1. In the Instagram app: **Settings > Account type and tools**. It must say **Professional account**
   (Business or Creator). If it says Personal, switch to Professional and choose Business.
2. In **Business settings > Accounts > Instagram accounts** the account should be listed, and on the
   Facebook Page's settings the Instagram account should show as linked. (Menu path unconfirmed; we
   could not open Meta's help page for linking.)

- **You will see**: the Instagram username in the business portfolio's Instagram accounts list.
- **Proof**: the Instagram account type screen, and the Instagram accounts list in Business settings.

### B2. Connect Instagram to Bosun. Who: Staff, signed in to Instagram as the business account

Bosun posts to Instagram through the client's own Meta app (the one already used for publishing).

1. In Bosun Studio, open **Accounts & API** and press **Connect** next to Instagram. (Bosun staff can do
   the same from the publishing admin screen.)
2. Instagram asks you to sign in and allow the app to "access basic info" and "publish content". Press
   **Allow**.

- **You will see**: a Bosun page that says "connected to Instagram as @yourhandle".
- **Proof**: that page, and Bosun Studio's Accounts screen showing Instagram as connected.
- Instagram allows up to 100 posts through the API in 24 hours
  (https://developers.facebook.com/docs/instagram-platform/content-publishing).
- If the app is still in development mode, only people who have a role on the app can connect.

### B3. Connect the Facebook Page to Bosun. Who: Staff with full control of the Page

There are two ways. Use **way 1** unless Bosun asks for way 2.

**Way 1: Connect button (same as Instagram).**

1. Bosun adds `https://practicethedeal.com/oauth/facebook/callback` to the app's valid OAuth redirect
   URIs (Bosun does this; it needs the app's admin).
2. In Bosun Studio **Accounts & API**, press **Connect** next to Facebook Page.
3. Facebook shows "Continue as <your name>", then a list of Pages. Tick **only** the business Page.
   Then it lists what the app may do: show a list of Pages, read Page engagement, create and manage
   content on the Page, and publish videos. Leave all ticked and press **Save** or **Continue**.

- **You will see**: a Bosun page that says "connected to Facebook Page as @<Page name>".
- **Proof**: that page.
- If you manage more than one Page and did not tick only one, Bosun refuses and asks you to try again.
  Bosun can also pin the Page by its ID.

**Way 2: system user token (no person's login involved).** See D4. A system user that has the Page
assigned gives a token, and Bosun turns it into the Page's own token. A Page token made this way does
not expire (https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived).
Bosun stores it encrypted with:
`node scripts/marketing-connect.mjs --org <orgId> --page-token <pageId> < token.txt`

---

## Part C. Meta ads: money set-up (the owner's part)

Ads cost real money. These steps decide how much Meta can ever charge. Do them before Bosun is given any
access.

### C1. Ad account in the business portfolio. Who: Owner

**Business settings > Accounts > Ad accounts.** Use the existing ad account, or **Add > Create a new ad
account**. Choose currency **Indian Rupee (INR)** and time zone **Asia/Kolkata**. Currency cannot be
changed later; Bosun's budgets are in rupees and refuse any other currency.

- **You will see**: the ad account listed with its **Ad account ID** (a number).
- **Proof**: the ad account row showing the name and ID, and its settings showing INR.

### C2. Payment method. Who: Owner

Add the card or other payment method in the ad account's **Billing & payments** (or **Payment
settings**). (We could not find Meta's current help page for this, so the menu path is unconfirmed.)

- **Proof**: the payment methods screen with only the **last 4 digits** of the card showing. Do not send
  the full card number.

### C3. GSTIN. Who: Owner

Meta asks Indian advertisers for the 15-character GSTIN before the first ad purchase. It must match the
GST registration (https://www.facebook.com/business/help/1848545052064215, unconfirmed).

- **Proof**: the business information or tax screen in billing showing the GSTIN, without other
  personal details.

### C4. Account spending limit, Rs 60,000. Who: Owner

This is the hard stop. Meta itself stops all ads in the account once total spend reaches this limit,
whatever happens in Bosun.

1. Ad account **Billing & payments > Payment settings > Account spending limit > Set limit**
   (some screens: Business settings > Accounts > Ad accounts > the account > Payment settings).
   (Menu path unconfirmed.)
2. Enter **60,000** (rupees) and save.

- The limit counts all spend from now on, not per month. It takes about 15 minutes to apply, and it
  cannot be set below what is already spent (unconfirmed). When it is reached, the owner raises or
  resets it on purpose.
- Bosun checks every 2 hours that a limit is set and pauses every ad if the limit is reached. Bosun will
  report "error: no account spending limit is set" until this step is done.
- **You will see**: "Account spending limit: Rs 60,000" with the amount spent so far.
- **Proof**: that screen.

### C5. Business verification (only if Meta asks). Who: Owner

Bosun's recommended set-up (D1) does not need verification. Meta may still ask for it, for example for
WhatsApp messaging limits. If it does: **Business settings > Security Centre > Start verification**
(unconfirmed path). Documents must show the legal business name and full address, for example the GST
certificate; a utility bill can support it if it shows the business name. Meta says it can take up to
14 business days (https://www.facebook.com/business/help/2058515294227817, search snippet only,
unconfirmed).

- **Proof**: the Security Centre screen showing "Verified" or "In review".

---

## Part D. Give Bosun access to the ads, the Page and Instagram

### D1. Which way, and why

**Recommended: the client's own app and a system user in the client's own business portfolio.** The
app, the system user, the Page, Instagram and the ad account all belong to one business. An app working
only on its own business's assets needs only **Limited** access (Meta renamed Standard access to
Limited, and Advanced to Full, in 2026). Limited access needs **no App Review and no business
verification**, so there is no wait for Meta
(https://developers.facebook.com/documentation/development/release/access-verification).

The other way, where Bosun's own app manages the client's ad account, counts as managing another
business's assets and needs **Full** access. That means App Review (usually 3 to 7 business days,
sometimes weeks), business verification (up to 14 business days) and a history of 500 successful API
calls in 15 days (https://developers.facebook.com/docs/resp-plat-initiatives/app-review; times are
from search snippets and unconfirmed). Do not use it unless Bosun asks.

Adding Bosun's business portfolio as a **partner** (D5) is only needed if Bosun staff should see the
accounts in their own Business settings. It is optional.

### D2. The app is in the client's business portfolio. Who: Staff (Owner to approve)

The Meta app already used for Instagram publishing must be owned by the client's business portfolio.
**Business settings > Accounts > Apps**: the app should be listed. If not, the app's admin adds it there.

- **Proof**: the Apps list showing the app name and app ID.

### D3. Create a system user. Who: Staff with full control

1. **Business settings > Users > System users > Add**. (Some businesses do not have system users
   available; Meta says you must own an app linked to the portfolio, so do D2 first.)
2. Name it `bosun-marketing`. Role: **Employee** (not Admin).
3. **Assign assets**: the Facebook Page (task: content, insights; or "Full control" if that is the only
   choice), the Instagram account, and the ad account (task: **Manage campaigns**, not Full control).
   Also assign the app.

- **You will see**: the system user with its assigned assets listed.
- **Proof**: the system user's assets screen.
- Paths from https://developers.facebook.com/documentation/ads-commerce/marketing-api/collaborative-ads/managed-partner-ads/api-guide/prerequisites/generate-access-token-system-user
  and https://www.facebook.com/business/help/503306463479099 (the help page is unconfirmed).

### D4. Generate the token and hand it over safely. Who: Staff

1. On the system user, press **Generate new token**. Pick the app. Token expiry: **Never** (if asked).
2. Tick only these permissions: `ads_management`, `ads_read`,
   `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`.
3. Copy the token. Meta shows it once.
4. Do **not** paste it into WhatsApp, email or a screenshot. Give it to Bosun the way Bosun tells you
   (a one-time secure note, or type it on the Bosun operator's screen). Bosun stores it encrypted:
   `node scripts/marketing-connect.mjs --org <orgId> --ads-token < token.txt`, then deletes the file.

- **Proof**: a screenshot of the permission list you ticked, taken **before** pressing Generate (so no
  token shows).

### D5. Optional: add Bosun as a partner. Who: Owner

**Business settings > Users > Partners > Add > Give a partner access to your assets.** Enter Bosun's
business portfolio ID (Bosun gives it to you). Choose the Page, the Instagram account and the ad account
with partial access (ad account: manage campaigns). (https://www.facebook.com/business/help/1717412048538897,
unconfirmed.)

- **Proof**: the Partners screen with Bosun listed and the assets shared.

### D6. Bosun's check. Who: Bosun

Bosun sets the ad account ID, the Page ID, a daily budget ceiling and a daily allowance, with every part
still in `off` or `dry` mode, then runs the connection check:
`node scripts/marketing-connect.mjs --org <orgId>`. It makes one read-only call per connection and saves
the result as `connected`, `not_connected` or `error`, with a reason.

- **Proof**: Bosun sends you the four lines it printed.

---

## Part E. WhatsApp

Bosun never holds the WhatsApp keys or anyone's phone number. The client's own site sends the messages.
Bosun asks the site to send an approved template, and the site checks opt-in, opt-out and the daily
limit. The site route for this is a separate ticket on the client's side
(`/api/ingest/whatsapp-send`). Until it is live, WhatsApp stays off in Bosun.

### E1. Opt-in wording. Who: Owner

WhatsApp's business policy says people must agree to get messages from you before you send them
marketing. The owner approves the exact sentence people agree to, for example on the enquiry form:
"Send me new listings that match my search on WhatsApp. I can reply STOP at any time."

- **Proof**: the approved wording, in writing.

### E2. Submit the message templates. Who: Staff

In **WhatsApp Manager > Message templates > Create template**:

- Category: **Marketing** for listing alerts and offers. Do not choose Utility for promotional
  messages; WhatsApp will move them to Marketing anyway
  (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization).
- Name: lowercase letters, numbers and `_` only, for example `new_listing_alert`.
- Variables are written `{{1}}`, `{{2}}` in order. The message cannot start or end with a variable.
  Each variable needs a sample value (**Add sample**).
- Add a footer like "Reply STOP to stop these messages".
- Review usually takes up to 24 hours
  (https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-review/).

Suggested first templates (English; add Tamil versions as separate languages under the same name):

1. `new_listing_alert`: "New in {{1}}: {{2}}, {{3}}. See photos and details below. Reply STOP to stop
   these messages." Button: Visit website, with the listing link.
2. `price_drop_alert`: "Price update on a home you looked at in {{1}}: now {{2}}. Reply STOP to stop these
   messages." Button: Visit website.

Every fact in a template (price, area, place) must be true for the listing it is sent about; Bosun's
content check refuses anything it cannot back up.

- **You will see**: each template with status **Approved**.
- **Proof**: the templates list showing name, category, language and status.

### E3. Messaging limit. Who: Staff (Owner if verification is needed)

**WhatsApp Manager > Overview** shows the messaging limit. New numbers start at 250 people a day; a
verified business can reach more
(https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits). Bosun's
own daily cap is set below this.

- **Proof**: the Overview screen showing the limit and quality rating.

---

## Part F. What Bosun switches on, and when

| Part | Starts as | Goes to dry when | Goes to live when |
|---|---|---|---|
| Posting (Instagram, Facebook Page) | off | B2 and B3 done | owner agrees in writing |
| Meta ads | off | C1 to C4 and D3 to D6 done | owner agrees in writing to the daily ceiling and allowance |
| WhatsApp | off | E1, E2 done and the site route is live | owner agrees in writing to the daily cap |

The owner can stop everything at once by telling Bosun "stop all marketing". Bosun turns on the kill
switch, which pauses every ad and refuses every new post, ad change and WhatsApp send until the owner
says to resume.

## Steps that need the owner

A1 (only if staff are not admins), C1 to C5, D2 approval, D5, E1, and the written go-ahead for each
switch to live.
