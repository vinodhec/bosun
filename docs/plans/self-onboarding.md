# Self-onboarding (first draft, for founder review)

Status: DRAFT, revised 2026-12-13 with the founder's decisions (see "Decisions" at the end). Nothing here is deployed. Branch `feat/self-onboarding`. The founder asked for a
"Bosun self onboarding page" with no further spec, so this is the smallest safe version.
Related: the operator checklist "b10. Onboarding checklist for a new org" in
`docs/plans/multi-client-justdial-plan.md` (that file is not yet committed on `main`).

## Who signs up

A small business owner (India) who has found Bosun and signs in with Google or email at `/auth`.
They get a Firebase user (`ensureUser`) but no organisation, so the dashboard says "Your account isn't
set up yet". Today the operator then does b10 steps 1 to 9 by hand.

## What the client does themselves

1. Signs in and opens `/onboarding` by direct URL or from the "account isn't set up yet" notice on the dashboard (no public link anywhere).
2. Fills: business name, contact person, mobile, city, billing address, optional GSTIN, optional note. No service/lane picking (future).
3. Reads the consent text above the button and ticks it. Sends via the `submitOnboardingRequest` callable. One request per person (document id is their uid).
4. Later sees "approved" (sign out and in so the new org claim is picked up) or "rejected".

## What the operator does

- Reviews the request in Admin, "Onboarding requests". Approval is always manual; nothing auto-approves.
- Approve (Admin page): `adminCreateOrg`, `adminSetUserOrg`, then `adminResolveOnboardingRequest` with the org id and an **opening credit amount** the operator types (0 allowed).
- If the credit is above 0, `resolveRequest` credits the wallet inside the same Firestore transaction that closes the request, using the existing `writeWalletCredit` helper (the one `adminAddCredits` and auto top-up use): balance bump, `credit` transaction, gapless SW/ invoice, issued **unpaid**. The request records `creditGranted`, `invoiceStatus: 'pending'`, `invoiceId`, `invoiceNumber`. The client pays the invoice later; no payment gateway, UPI or top-up flow exists in this PR. Cap per approval: Rs 100000.
- The request's GSTIN and billing address seed the org's `billing` profile (only if the org has none) so the invoice buyer block is right.
- Everything else in b10 stays manual: client's Apify account (2 to 3), `adminConfigureLocalBiz` (4), checking `walletStatus` above the stop line (5), dry run and first live run (6 to 8), sign-off (9).

## Data written

`onboardingRequests/{uid}`. Fields: `userId, email, businessName, contactName, phone, city, billingAddress, gstin?, notes?, consentVersion, status, createdAt`;
operator close-out adds `resolvedBy, resolvedAt, note` and for approvals `orgId, creditGranted, invoiceStatus ('pending' | 'none'), invoiceId?, invoiceNumber?`.
Written only by the Admin SDK: the submit callable and the operator callables. Approving with credit also writes `organisations`, `transactions`, `invoices`, `counters/invoices` via the existing wallet-credit helper.
The request holds phone, email, GSTIN and address (personal data); readable only by its owner and the operator.

## Security

- `firestore.rules`: `onboardingRequests/{uid}` is read-own-only; create, update, delete are `false`. The cardinal rule ("clients write nothing directly") is now intact with no exception.
- `submitOnboardingRequest`: signed-in only, re-validates with `shared/onboarding.js`, stores only validated fields plus server-set identity, status and timestamp. Rate limit = one request per uid (`create` on `{uid}` fails with `already-exists`). It never touches orgs, wallets or claims.
- Operator callables use `requireAdmin`. Resolve runs in a transaction and only acts on a `pending` request, so a double click cannot approve or credit twice.
- Limits live once in `shared/onboarding.js`; `validate-onboarding.mjs` checks the validator, submit, approve with and without credit, retention, and that the rules give clients no write.
- Rules and callables are NOT run against the emulator or real Firebase (no emulator test setup in this repo).
- Known limits: a throwaway Google account can still file one request each; the operator is the filter. Approve is non-atomic across org create, assign and resolve (credit plus close-out are atomic); a failure part-way leaves a zero-balance org and a pending request which the operator can finish by hand.

## Retention

`purgeOnboardingRequests` (scheduled daily 03:30 IST) deletes rejected requests 30 days after resolution and pending requests 60 days after creation. Approved requests are kept as the record of the credit and invoice.

## Out of scope (deliberately not built)

Auto-approval; any payment gateway, UPI or wallet top-up flow (a later, separate piece: Razorpay or Cashfree on the founder's account); Apify token entry or vault writes; scraping or agent runs; email/WhatsApp notification to the client; re-apply after rejection; service/lane picking; a public link; GitHub repo connection.

## TODO

- Telegram ping to the operator on a new request (decision 7). The repo has `sendTelegram` in `functions/handlers/buyerChecks.js`, but its chat id and bot token are per-org config (`orgSecrets`), and no operator-level Telegram config exists, so nothing is sent. A TODO sits in `submitOnboardingRequest`. Needs: an operator chat id and a bot token stored as a secret (never in the repo).

## Decisions (founder, 13 Dec 2026) - all questions answered

1. ANSWERED: submit via a `submitOnboardingRequest` callable (server validation, one request per uid); no direct client write; rules are read-own-only.
2. ANSWERED: approval is manual by the operator in Admin, always for now. No auto-approve.
3. ANSWERED: the operator enters the opening credit at approval; invoice left unpaid for the client (`invoiceStatus: 'pending'`). Payment gateway is a later, separate piece.
4. ANSWERED: lane/service picking removed from the form and data (future).
5. ANSWERED: GSTIN (optional, 15-char validated) and billing address collected at sign-up.
6. ANSWERED: no public link; direct URL or dashboard notice only until the founder has tried it.
7. ANSWERED, NOT BUILT: Telegram ping to the operator; see TODO above.
8. ANSWERED: rejected requests deleted after 30 days, pending after 60 (scheduled function).
9. ANSWERED: re-apply after rejection is out of scope for now.
10. ANSWERED: consent text shown at sign-up above the submit button.
