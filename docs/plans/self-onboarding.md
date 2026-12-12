# Self-onboarding (first draft, for founder review)

Status: DRAFT. Nothing here is deployed. Branch `feat/self-onboarding`. The founder asked for a
"Bosun self onboarding page" with no further spec, so this is the smallest safe version.
Related: the operator checklist "b10. Onboarding checklist for a new org" in
`docs/plans/multi-client-justdial-plan.md` (that file is not yet committed on `main`).

## Who signs up

A small business owner (India) who has found Bosun and signs in with Google or email at `/auth`.
They get a Firebase user (`ensureUser`) but no organisation, so the dashboard says "Your account isn't
set up yet". Today the operator then does b10 steps 1 to 9 by hand.

## What the client does themselves (this draft)

1. Signs in, opens `/onboarding` (linked from the "account isn't set up yet" notice on the dashboard).
2. Fills: business name, contact person, mobile, city, which lanes they want (tick list), optional note.
3. Sends. One request per person (document id is their uid). They then see "Request received".
4. Later sees "approved" (and must sign out and in so the new org claim is picked up) or "rejected".

## What the operator still does (unchanged, by hand)

- Reviews the request in Admin, "Onboarding requests", and presses Approve or Reject.
- Approve runs the existing `adminCreateOrg` (name = business name) then `adminSetUserOrg`
  (the requester's email), then `adminResolveOnboardingRequest` to close the request and record the org id.
  That is b10 step 1 only.
- Everything else in b10 stays manual: client's own Apify account and token (steps 2 to 3),
  `adminConfigureLocalBiz` (4), `adminAddCredits` and checking `walletStatus` sits above the stop line (5),
  dry run and first live run (6 to 8), the client's sign-off on the data and scraper-operator wording (9).
- A new org starts with balance 0, so the stop line (below Rs 700 blocks all new work) already prevents
  any work until the operator adds credits.

## Data written

`onboardingRequests/{uid}` (new collection). Fields, and nothing else:
`userId, email, businessName, contactName, phone, city, lanes[], notes?, status, createdAt`.
Client creates with `status:'pending'`. Operator close-out (Admin SDK) adds
`resolvedBy, resolvedAt, note, orgId` and flips `status` to `approved` or `rejected`.
No other collection is written by the client. No org, wallet, transaction, invoice or `users` write happens
on submit. Approve writes only through the two existing admin callables plus the request doc.

The request holds a phone number and email (personal data). It is readable only by its owner and the
operator (callable). Retention is an open question below.

## Security

- `firestore.rules`: `onboardingRequests/{uid}`: read only if `request.auth.uid == uid`; create only if
  uid matches, the field set is exactly the allow-list above, `status == 'pending'`, `email` equals the
  email on the caller's own token, `createdAt == request.time`, strings and list lengths bounded, lanes
  from the fixed list. `update, delete: false`. Everything else stays default-deny.
- This is a deliberate exception to "clients write nothing directly" in CLAUDE.md: it is user-owned,
  non-financial data (the rule's own carve-out). No money field can be set because the field allow-list
  rejects any unknown key. If you prefer zero client writes, the alternative is a `submitOnboardingRequest`
  callable (server validation, rate limit); the rest of the design is unchanged.
- Operator callables `adminListOnboardingRequests` / `adminResolveOnboardingRequest` call `requireAdmin`
  (ADMIN_EMAILS allowlist). Resolve runs in a transaction and only acts on a `pending` request, so a double
  click cannot approve twice; approve checks the org exists.
- Limits live once in `shared/onboarding.js`; the rules mirror them and `validate-onboarding.mjs` fails if
  they drift. The rules themselves are NOT executed by any test (no emulator test setup in this repo):
  run `firebase emulators:start --only firestore` and try a hostile write before deploying.
- Known limits: nothing stops someone signing up with a throwaway Google account and filing a request;
  the operator is the filter, and each person is capped at one request. Approve is non-atomic across the
  three calls (org create, assign, resolve); a failure part-way leaves a zero-balance org and a pending
  request, which the operator can see and finish by hand.

## Out of scope (deliberately not built)

Automatic org creation or approval; any wallet credit or free trial credit; payment or UPI collection;
GST/invoice details collection; Apify token entry or any vault write; scraping, dry runs or any agent run;
email/WhatsApp notification to client or operator; editing or re-submitting after rejection; GitHub
repo connection; the localBiz admin callables from the multi-client plan (not in this branch).

## Open questions for the founder

1. Should the client be able to write the request directly (this draft, rules-gated) or only via a callable?
2. Should every request need manual approval forever, or may some be auto-approved later (for example after
   a Rs 1000 first top-up)? This draft never auto-approves.
3. Opening credit: does the operator add it at approval, or must the client pay first (UPI) and credit follow?
4. Which lanes should be selectable? Draft list: fix, feature, design, website assistant, sourcing, reels, other.
   Should the justdial local-business lane appear (needs the client to bring their own Apify token)?
5. Should the form collect GSTIN and billing address now (needed for the SW/ invoices on first top-up)?
6. Where should this be linked publicly (landing page button)? Draft links only from the dashboard notice.
7. Notification: should you get a WhatsApp or email when a request arrives? Today you only see it in Admin.
8. Retention: delete rejected or stale pending requests after how many days (phone and email stored)?
9. After rejection may the person re-apply? Today the doc is create-only, so it needs a manual delete.
10. Do you want the client's consent text (no data kept by Bosun; they operate the scraper) shown at sign-up
    rather than at b10 step 9?
