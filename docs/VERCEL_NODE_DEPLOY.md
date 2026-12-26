# Serving the PayPal webhook server on Vercel

This repository now contains the pieces needed to run
`src/paypal-webhook-server.mjs` as a Vercel Node function:

- `api/index.mjs` — the serverless entry point.
- `vercel.json` — routes only the server-owned paths to that function.
- `src/paypal-webhook-server.mjs` — exports its handler and binds a port only
  when executed directly (and not on Vercel).

## Why the rewrites are not a catch-all

The server owns these paths:

`/health`, `/all-good`, `/revenue/*`, `/buy`, `/buy/success`, `/buy/cancel`,
`/data/store-prices.json`, `/acp/*`, `/x402/*`, `/rails/*`, `/ilp/*`,
`/paypal/webhook`, plus the `/api/webhooks/paypal` alias.

It does **not** serve static files. A catch-all rewrite would send `/` to the
server, which answers 404, and the storefront would disappear. The marketing
site therefore stays on Vercel's static output and only the routes above are
rewritten to `api/index`.

## Vercel project settings

The project must build the repository that contains these files:

| Setting | Value |
| --- | --- |
| Root Directory | repository root |
| Framework Preset | Other |
| Build Command | empty |
| Output Directory | `rank/output` (the existing static site) |
| Node.js Version | 20.x or 22.x |
| Install Command | `npm ci` (the server imports project modules only) |

Environment variables (Production, at minimum):

- `PAYPAL_CLIENT_ID`
- `PAYPAL_CLIENT_SECRET`
- `PAYPAL_WEBHOOK_ID`
- `SWARM_LIVE=true` only when the account and wallet checks are satisfied
- `PAYPAL_MODE=live`
- `NO_PLATFORM_WALLET=true` (required by the live authority check)
- `OWNER_PAYPAL_EMAIL` (or another owner declaration such as `OWNER_BANK_ACCOUNT`)
- `PAYPAL_ENABLE_ORDER_CREATE=true` after the checkout is verified

The deployment is pinned to Node 22 by `package.json` (`engines.node`).
`.vercelignore` ships only `api`, `src`, `config`, `content/authored-courses.json`,
`content/courses/*.html`, the public price payload and the package/config
files. `vercel.json` lists `content/**` in the function's `includeFiles`, so
the sellable list and the paid guides (`content/courses/<slug>.html`) travel
with the function that the checkout gate and `/access/<token>` read. The same
config excludes `data/**` and `doomsday-vault/**` from the function bundle;
without that exclusion the function exceeds Vercel's size limit and returns
`FUNCTION_INVOCATION_FAILED`.
- `PRICE_QUOTE_SECRET` and optional `PRICE_QUOTE_KEY_ID`, `RESEND_API_KEY`, `FULFILLMENT_FROM_EMAIL`
- `SETTLEMENT_LEDGER_PATH` (a durable writable path). On Vercel, the fulfillment queue and access revocation rows always use Postgres through `DATABASE_URL`; `FULFILLMENT_QUEUE_FILE` is ignored there, and local development keeps the queue file.
- `CHECKOUT_ATTEMPT_STORE_DIR` (durable, writable directory shared by every
  instance, so quote replay protection survives restarts; the config check and
  `/health` write and remove a probe file to confirm it). Vercel functions mount
  no shared filesystem, so on Vercel the server reports any configured directory
  as instance-local and warns; set it only when checkout runs on a host with a
  mounted shared volume.
- With no attempt store configured, a serverless deployment selects
  `CHECKOUT_REPLAY_PROTECTION=provider` automatically instead of refusing
  checkout. Every order creation already carries `PayPal-Request-Id` derived
  from the quote id, and the quote expires, so PayPal returns the same order for
  any retry inside the only window in which that quote can be replayed. The
  startup log and `/health` say so.
- Once a directory is configured, the measured storage decides, not the runtime
  marker: an NFS, CIFS or SMB mount is real shared storage and is used, and instance-local
  storage (including a serverless instance's own disk, or tmpfs on any host) is
  refused in production with `503 CHECKOUT_ATTEMPT_STORE_INSTANCE_LOCAL`. An
  unset directory on a non-serverless production host is refused with
  `503 CHECKOUT_ATTEMPT_STORE_NOT_DURABLE`, and an unusable one with
  `503 CHECKOUT_ATTEMPT_STORE_UNWRITABLE`. `CHECKOUT_REPLAY_PROTECTION=store`
  or `=provider` overrides the fallback explicitly. The webhook keeps running in
  all cases so money already taken is still recorded and delivered.
- Optional `CHECKOUT_ATTEMPT_CLAIM_TIMEOUT_MS` (how long a checkout waits for a
  competing creator before answering `409 CHECKOUT_IN_PROGRESS`; default 10000)
- Optional `CHECKOUT_ATTEMPT_SIGNING_SECRET` (HMAC key for stored attempt
  records; otherwise the price quote signing key from `resolvePriceQuoteKeys`,
  including its development-only fallback). A record whose signature does not
  verify is ignored, so a writable shared volume cannot swap an order id. The
  config check and `/health` report `config.checkout_attempts.signed`, and a
  configured store with no attempt or quote key raises the
  `checkout_attempt_store_unsigned` warning: without a key, anyone who can write
  to the volume can still edit a record that a replay trusts. Rotating the key
  that signs attempt records makes records written under the old key
  unverifiable for the rest of their TTL; the retry reuses the same deterministic
  `PayPal-Request-Id`, so within that window PayPal returns the existing order
  instead of creating a second one. Set `CHECKOUT_ATTEMPT_SIGNING_SECRET` to
  rotate it independently of quotes.
- Optional `CHECKOUT_RATE_LIMIT_MAX` (checkout attempts per client address per
  window before `429 CHECKOUT_RATE_LIMITED`; default 60, `0` disables) and
  `CHECKOUT_RATE_LIMIT_WINDOW_MS` (window length; default 600000). The counter is
  per function instance and keyed by client address, so buyers behind one NAT
  share an allowance: keep the default generous rather than tightening it.
- Optional legacy quote reconciliation allowlist: `PAYPAL_LEGACY_QUOTE_ORDER_IDS` (comma-separated) or `PAYPAL_QUOTE_REQUIRED_AFTER` (ISO timestamp)

The webhook must be registered in the PayPal dashboard for
`https://<domain>/api/webhooks/paypal` (or `/paypal/webhook`), using the same
webhook id that is in `PAYPAL_WEBHOOK_ID`.

## Working checkout

`/buy` is a self-contained checkout page served by the same function. It reads
the canonical catalog in `config/course-catalog.json`, creates a PayPal order
through `/acp/v1/transactions`, and sends the buyer to PayPal. `/buy/success`
captures the approved order through `POST /acp/v1/transactions/:id/capture`; a
payment is not considered complete until that capture succeeds and the order
status is `COMPLETED`.

The catalog is the only product source for checkout and Shopify:

```json
{
  "currency": "USD",
  "fulfillment_cost_cents": 200,
  "fx": { "USD": 1, "MAD": 10, "EUR": 0.92 },
  "courses": [
    { "slug": "rwc-cbe-2025", "title": "Certified Blockchain Expert (CBE) 2025", "price_cents": 1900 }
  ]
}
```

The ACP create endpoint requires a known `product_id` and uses the canonical
catalog price for the charge. Before posting the order, `/buy` requests a
short-lived signed quote from `/acp/v1/price-quote?product_id=...`. The quote
binds the product, amount, currency, catalog version and content-addressed
catalog digest; the create endpoint rejects a missing, expired, tampered or
mismatched quote with `409 PRICE_CHANGED` before creating a PayPal order. The
quote ID/version are stored in PayPal `custom_id`, and the catalog digest is
stored in `invoice_id` for reconciliation. If the page also posts the amount and
currency it displayed, they must match the catalog. Posted values never select
the charge. A quote identifies one checkout attempt: replaying it returns the
same PayPal order, and the order create call carries a deterministic
`PayPal-Request-Id` so a retry handled by another instance is deduplicated by
PayPal. Failed creations release the attempt for retry; `/buy` reuses its quote
after a lost response and fetches a new one only after expiry or a catalog price
rejection.

The signed quote also binds the PayPal return and cancel URLs. The quote
endpoint only accepts HTTPS URLs at `/buy/success` and `/buy/cancel` on an
allowed origin: `STOREFRONT_URL`, `CHECKOUT_PRICE_ORIGIN_URL`, or the origins of
`PAYPAL_RETURN_URL`/`PAYPAL_CANCEL_URL`. The transaction endpoint uses the
signed URLs and rejects a body that tries to change either one with
`409 QUOTE_REDIRECT_MISMATCH`. Configure `STOREFRONT_URL` (and the deployment
origin, if different) for every buyer-facing domain you operate.

Set `PRICE_QUOTE_SECRET` to a random value and give it a stable name in
`PRICE_QUOTE_KEY_ID` (default `primary`). Checkout attempts are idempotent per
quote: replaying a quote returns the order created by the first request. Set
`CHECKOUT_ATTEMPT_STORE_DIR` to a directory on durable storage that every
instance sees, so a replay is deduplicated after a restart or on another
instance. The store claims a creation with an exclusive lock file and publishes
the order with an atomic rename, so the volume must support atomic exclusive
create. Because a configured directory is not necessarily a usable one, `--check`
and `/health` create and remove a probe file inside it: if that write fails the
response reports `config.checkout_attempts.durable: false` with the directory and
error, and warns with `checkout_attempt_store_unwritable` (or
`checkout_attempt_store_not_durable` when the variable is unset). The same check
also reports where the directory lives (`config.checkout_attempts.storage` is
`shared`, `instance_local` or `unknown`, plus `filesystem`): an NFS, CIFS or SMB
filesystem proves sharing (9p does not: the same type also covers a sandbox's
local mounts, so it is reported as `unknown`), while a serverless runtime or a
memory-backed filesystem proves
per-instance storage and raises `checkout_attempt_store_instance_local` with
`durable: false`. On Vercel, every path is instance-local, so the directory
cannot make replay protection survive a restart there. A configured store with
neither `CHECKOUT_ATTEMPT_SIGNING_SECRET` nor `PRICE_QUOTE_SECRET` is reported as
`config.checkout_attempts.signed: false` and raises
`checkout_attempt_store_unsigned`, so an unsigned store is not mistaken for a
signed one. These are warnings, so the config check still exits `0`. While another instance still holds that claim, the create endpoint
answers `409 CHECKOUT_IN_PROGRESS` with `retryable: true`, a `retry_after_ms`
value and a `Retry-After` header instead of a `500`; the page retries the same
request with the same quote, and the retry replays the order once it is
published. Without the directory, replay protection stays in process memory and
a restart can create a second order for a reused quote. Outside `NODE_ENV=development`, the
fulfillment access secret is not used as a quote-secret fallback; without a
quote secret the endpoint fails closed with `503 PRICE_QUOTE_UNAVAILABLE` and
checkout cannot create an order.

To rotate the signing key without breaking checkout, set the new key as
`PRICE_QUOTE_KEY_ID`/`PRICE_QUOTE_SECRET` and keep the old pair in
`PRICE_QUOTE_PREVIOUS_KEY_ID`/`PRICE_QUOTE_PREVIOUS_SECRET`. Remove the previous
pair after the maximum quote TTL has elapsed. Quotes without a key ID from an
older deployment are accepted by either configured key.

## Prepaid fulfillment and access delivery

After a successful capture, the handler calls `fulfillPaidOrder`:

1. The captured amount is credited to `data/financial/settlement_ledger.json` as
   `REVENUE_PAYPAL`.
2. The product's fulfillment cost is reserved from **available swarm revenue**
   and recorded as a `FULFILLMENT` debit. The ledger entry records `prepaid_by: "swarm"` and
   `funding_source: "swarm_revenue"`.
3. If available revenue does not cover the cost, access is not released. The
   order is queued as `BLOCKED_PREPAYMENT` and the success page reports that
   fulfillment needs support.
4. Otherwise the buyer is emailed a self-contained access pass through Resend
   (`RESEND_API_KEY`, `FULFILLMENT_FROM_EMAIL`) as the attachment
   `access-<order>.html`: the signed token, the order, the amount, the product
   and support instructions, with no scripts, images or external references.
   The pass opens offline and keeps working when this app server is not
   deployed, which the emailed `/access/<token>` page cannot do. The online copy
   is added to the email only when `FULFILLMENT_ACCESS_LINK_ENABLED=true`, after
   that route has been verified live. A provider failure is queued as
   `PENDING_EMAIL`, never reported as delivered, and the queue entry records the
   attachment's `filename` and `sha256` under `access_pass`.

The settlement ledger is also the email idempotency key: retrying a capture for
an order already marked `email_status: sent` does not send a second email.

Required fulfillment variables:

- `FULFILLMENT_ENABLED=true` (set `false` only for a dry deployment)
- `FULFILLMENT_ACCESS_SECRET` — random secret for signed access links; this is
  distinct from the data encryption key
- `APP_ORIGIN=https://www.realworldcerts.com`
- `RESEND_API_KEY` and a verified `FULFILLMENT_FROM_EMAIL`
- `FULFILLMENT_ACCESS_LINK_ENABLED` — optional; `true` adds the `/access/<token>`
  online copy to the email, so only set it once that route answers
- `FULFILLMENT_SUPPORT_EMAIL` — optional; the address named in the pass
  (default `billing@realworldcerts.com`)
- `SETTLEMENT_LEDGER_PATH` pointing at durable, writable storage. On Vercel,
  the fulfillment queue and access revocation rows use Postgres (`DATABASE_URL`,
  table `fulfillment_queue`); local development keeps the queue file.

**Persistence warning:** Vercel’s local filesystem is ephemeral. A ledger or
queue written under the deployment directory disappears between invocations.
Mount durable storage or move these two paths to a persistent volume before
relying on production fulfillment. The code still fails closed: without a
writable ledger, delivery is queued/blocked rather than silently given away.

`/access/<token>` verifies the HMAC and expiry, then links to the configured
product URL or catalog slug; it is an online copy of the pass, not the delivery
itself. `FULFILLMENT_QUEUE_FILE` is an append-only audit
trail on a local development host; on Vercel the same rows live in Postgres.
`REFUNDED` is the access-revocation state, and `BLOCKED_PREPAYMENT`,
`PENDING_EMAIL`, `PENDING_ACCESS_SECRET`, and `DELIVERED` are the delivery
states.

### Manual support step for a refunded buyer's downloaded pass

The attached HTML pass is a self-contained file. It cannot be revoked or
disabled remotely after it is downloaded or saved. A refund closes the online
`/access/<token>` link, but it does not delete a file already on the buyer's
device.

When a refund succeeds:

1. Confirm the order row is `REFUNDED` with `access_revoked: true` in the
   fulfillment queue (Postgres `fulfillment_queue` on Vercel, or the local queue
   file in development).
2. Confirm `/access/<token>` returns `410` with "Access link revoked ... This
   order was refunded".
3. Email the buyer at the address on the order, quoting the order id and refund
   reference. Ask the buyer to delete the downloaded course file and to stop
   using it. State that online access is closed.
4. If the buyer refuses or the file was shared, record the case for the owner.
   There is no remote disable for the offline file.
5. If the support alert email failed, the finding is logged as
   `FINDING ACCESS_NOT_REVOKED [critical]` or
   `FINDING ACCESS_REVOCATION_ALERT_NOT_SENT [critical]`; revoke and notify the
   buyer by hand.

A verified PayPal refund or dispute webhook (refund, capture reversal or
created dispute) claims a dedupe key before any revocation or alert. The key is
the refund ID, dispute ID, capture ID, or order ID when those are available,
and the event ID only as a fallback, so two different PayPal events for the same
refund, dispute or order cannot both revoke access or alert support. The claim
is atomic: the first request inserts a `PROCESSING` row in
`paypal_webhook_events` in Postgres (migration 010; run `npm run db:migrate`) or
creates a claim file under `<queue file>.webhook-events.claims/` for a local
queue. A repeated or concurrent webhook that cannot claim the event returns
`accessRevocation.deduped: true` with `reason: 'ALREADY_PROCESSED'` and does
not revoke access, send another email or alert support again. After the
revocation succeeds or the support alert is sent, the claim outcome is saved in
`paypal_webhook_events` or `<queue file>.webhook-events.json`. If the alert
fails, the claim is released so a retry can act. If the event store cannot be
claimed, saved or released, the webhook logs a warning. A claim left in
`PROCESSING` can be recovered after 15 minutes (`PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS`
changes this). A claim younger than that limit is left alone, so a worker that
is still running is not displaced. Each claim has an owner ID. A recovered claim
gets a new owner ID, so the old request cannot complete or release it. When a
request actually takes over an expired claim, it logs
`FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED [warning]`; it does not log that
warning for a claim that is still live or when the recovery attempt loses the
race. Run `npm run db:migrate` to apply migration 011 for the claim owner and
claim time columns. See `docs/PAYPAL_WEBHOOK_CLAIMS_RUNBOOK.md` for operator
recovery steps.

### Scheduled refund and dispute reconciliation

A verified refund or dispute webhook can fail to write the `REFUNDED` row.
The `Swarm Tick` workflow (`.github/workflows/swarm-tick.yml`) runs
`node scripts/reconcile-refunds.mjs` every 15 minutes as a second check. Run
it by hand with `npm run reconcile:refunds`.

The job reads PayPal refunds, reversals and chargebacks from transaction
search, and each PayPal dispute from the disputes API, for the last 30 days
(`--lookback-days <n>` changes this). It compares them with the fulfillment
queue: Postgres `fulfillment_queue` through `DATABASE_URL` on Vercel, or the
queue file through `FULFILLMENT_QUEUE_FILE` or `--queue <file>` in local
development. A refunded or disputed order whose latest queue row is not
`REFUNDED`, or that matches no queue row at all, is a live-access finding,
because `/access/<token>` may still answer `200`. One order, or one unmatched
reference, is reported once even when PayPal shows several refunds for it. When
one order has both a refund and an open dispute, the finding uses the dispute as
its `kind` and includes `dispute_id`, `dispute_status` and `dispute_outcome`.
The partial-refund rule then does not block auto-revoke, and support sees the
dispute status in the alert.

`/access/<token>` fails closed. It answers `503` when it cannot read the queue
to check revocation, for example when Postgres is selected but `DATABASE_URL`
is missing or the query fails. It does not show the access page.

A confirmed refund (`kind: refund`) or open dispute (`kind: dispute`) that
matches a fulfillment queue row is revoked automatically, with one exception
for partial refunds: when the total refund for the order is less than the order
price in the queue row (`amount` and `currency`), the job does not auto-revoke
the order. It stays in `live_access` and triggers the support alert. The job
auto-revokes a refund only when the order price and the total refund are present
in the same currency and the total refund covers the order price. When the
order row has no amount, a currency is missing, or the refunds use a different
or mixed currency, the job cannot compare the amounts and does not auto-revoke.
The order stays in `live_access` and triggers the support alert. Reversals
(`T1106`) and chargebacks (`T1201`) are not subject to this partial-refund
rule: they are always auto-revoked and labeled `reversal` or `chargeback` in
the report and the alert. When the job revokes automatically, it appends a row
with status `REFUNDED`, `access_revoked: true`, `revoked_by:
refund_reconciliation`, `refund_id` for a refund or `dispute_id` for a dispute,
`reason` (`paypal_refund` or `paypal_dispute`) and `revoked_at`, then reads the
latest queue row back and checks that its status is `REFUNDED` and checks it
with `isRevokedRecord`, the same revoked-status rule that `/access/<token>` uses
through `isOrderRevoked`. A verified revocation is listed under `auto_revoked`
with `access_blocked: true` in the JSON report, and the CLI prints
`auto-revoked: <n> confirmed refund or dispute finding(s); queue row confirmed REFUNDED and access blocked.`
If the write fails, the read-back status is not `REFUNDED`, or the access check
still reports the order as not revoked, the finding stays in `live_access`,
appears in `auto_revoke_failures`, and still triggers the support alert.
A dispute is auto-revoked only when PayPal says it is still open: its detail
`status` is `OPEN`, `WAITING_FOR_BUYER_RESPONSE`,
`WAITING_FOR_SELLER_RESPONSE`, or `UNDER_REVIEW`, and it has no
`dispute_outcome`. A closed or seller-won dispute, such as one with `status:
RESOLVED`, `status: OTHER`, a missing status, or a `dispute_outcome` like
`RESOLVED_SELLER_FAVOUR`, is not auto-revoked. It stays a live-access finding
and a support alert, and the job does not write a `REFUNDED` queue row for it.
Refund or dispute references with no queue row are not revoked automatically;
they remain support alerts. Because the partial-refund check uses the saved
refund total, a first partial refund stays a support alert and a later refund
that brings the total to the order price can then be auto-revoked.

The job stores the time of each successful scan (`last_success_at`) in
`refund_reconciliation_runs` in Postgres (migration 004), or under
`__last_success_at` in `<queue file>.alerts.json` for a local queue. On the next
successful scan it alerts support when the gap since the last successful scan
is longer than `REFUND_RECONCILIATION_MISSED_RUN_MS` (default 90 minutes), or
longer than the scan window actually covered. The scan window is the larger of
`--lookback-days` (default 30 days) and the catch-up scan, which starts one day
before the last successful run and is capped at 90 days. The subject starts
with `ACTION REQUIRED: refund reconciliation missed scheduled runs` or
`ACTION REQUIRED: refund reconciliation scan gap exceeds scan window`. Only the
second subject and its email say that some refunds or disputes were not
scanned. The JSON report has `run_health` with `last_success_at`, `gap_ms`,
`scan_window_days`, `missed_run`, `gap_exceeds_lookback` and `alert`; the CLI
prints `RUN GAP:` and `schedule alert: sent`. A failed gap alert is retried on the next run because
`last_success_at` is updated only after the alert succeeds. A separate run-health anchor
time is stored in `refund_reconciliation_watchdog` in Postgres (job
`refund_reconciliation_run_health_anchor`) or under `__run_health_anchor_at` in
`<queue file>.alerts.json`. The gap alert idempotency key is built from the
recipient, subject and this anchor, not the changing gap text, so a retry
reuses its key even when the rounded gap in the email text changes. Each new
gap cycle gets a new key. A clean scan keeps the run-health anchor. A gap
alert does not change the exit code `2` rule, and a failed alert exits `1` with
`FINDING REFUND_RECONCILIATION_RUN_ALERT_NOT_SENT [critical]`. `--no-alert`
reports a gap without emailing or updating the run state.

An independent watchdog covers a fully stopped schedule. The reconciliation
job can report a gap only on its next successful scan, so the
`Refund Reconciliation Watchdog` workflow
(`.github/workflows/refund-reconciliation-watchdog.yml`) runs every 30 minutes
on its own schedule. It runs `node scripts/check-refund-reconciliation.mjs`
(also `npm run reconcile:refunds:watchdog`), reads the stored `last_success_at`
from `refund_reconciliation_runs` in Postgres or `<queue file>.alerts.json`,
and emails support when no successful scan is recorded or the last scan is
older than `REFUND_RECONCILIATION_MISSED_RUN_MS` (default 90 minutes). One
outage sends at most one watchdog email per
`REFUND_RECONCILIATION_ALERT_COOLDOWN_MS` (default 24 hours). The alert time is
stored in `refund_reconciliation_watchdog` in Postgres (migration 006) or under
`__watchdog_alert_at` in `<queue file>.alerts.json`. A separate watchdog anchor
time is stored in `refund_reconciliation_watchdog` in Postgres (job
`refund_reconciliation_watchdog_anchor`) or under `__watchdog_anchor_at` in
`<queue file>.alerts.json`. The watchdog alert idempotency key is built from
the recipient, subject and this anchor, not the gap text, so a retry of the
same failed send reuses its key even when the rounded gap in the email text
changes. Each new cooldown cycle gets a new key even when the alert text is
unchanged. While the cooldown holds, the report has
`alert.skipped: 'THROTTLED'` and the CLI prints `cooldown`. A successful scan
clears the watchdog alert time but keeps the anchor. When the watchdog already
emailed about the outage, the next successful scan does not send its own gap
alert: `run_health.alert` has `skipped: 'ALREADY_ALERTED'` and the CLI prints
`schedule alert: skipped (watchdog already alerted)`. The subject starts with
`ACTION REQUIRED: scheduled refund reconciliation is not running`. The CLI prints `FINDING REFUND_RECONCILIATION_STOPPED [critical]`
when the scan is stale. When the last success is stale but a reconciliation scan
currently holds the scan run lock, the watchdog skips the stale-run email so a
slow scan is not reported as a stopped schedule. The report has
`skipped: 'SCAN_ACTIVE'`, `stale: false` and `alert: null`, no alert state is
written, the CLI prints `Refund reconciliation watchdog check skipped: a scan
is active.`, and the exit code is `0`. Exit codes are `0` fresh or skipped, `2`
stale with the alert sent, and `1` error or the alert failed; a stale exit
makes the watchdog run fail too, so the schedule cannot stay silent.
`--queue <file>` checks a local state file, and `--json` prints the full
report. It uses these secrets:
`DATABASE_URL`, `RESEND_API_KEY`, `FULFILLMENT_FROM_EMAIL`, and
`FULFILLMENT_SUPPORT_EMAIL`.

A failed PayPal scan source (refunds or disputes) or a failed dispute detail
call emails support at once with subject
`ACTION REQUIRED: refund reconciliation scan failed (<sources>)`. A failed
dispute detail uses the `disputes` source. The report has `scan_error_alert`,
and a failed alert exits `1` with
`FINDING REFUND_RECONCILIATION_SCAN_ALERT_NOT_SENT [critical]`. A failed scan
source does not update `last_success_at`. Repeat failures within
`REFUND_RECONCILIATION_ALERT_COOLDOWN_MS` (default 24 hours) do not send email;
`scan_error_alert.skipped` is `'THROTTLED'`. The cooldown is per source, so a
failure of `refunds` does not suppress the alert for `disputes`, and the other
way around. When one source is in cooldown and another source fails, the email
lists only the sources that are not in cooldown. The alert times are stored
separately from the watchdog alert time: in Postgres they are rows named
`refund_reconciliation_scan_failure:<source>` (for example
`refund_reconciliation_scan_failure:refunds`) in
`refund_reconciliation_watchdog` (migration 006), and in
`<queue file>.alerts.json` they are keys named
`__scan_failure_alert_at:<source>`. A scan failure therefore does not mark the
run as already alerted by the watchdog and does not suppress the stale-run
watchdog email. A scan clears all scan-failure alert times only when it has no
scan failures and no skipped dispute details, so a new failure can email again.
Beside each alert time, the job stores an alert anchor time per source, and a
clean scan does not clear it. When a clean scan clears an alert time that has no
anchor yet, it keeps that alert time as the anchor. In Postgres the anchor is a
row named `refund_reconciliation_scan_failure_anchor:<source>` in
`refund_reconciliation_watchdog`, and in `<queue file>.alerts.json` it is a key
named `__scan_failure_anchor_at:<source>`. The alert idempotency key uses this
anchor, so a repeat failure after a clean scan or after a short cooldown gets a
new key, while a retry of the same failed send reuses its key.
The `disputes` cooldown holds across skipped dispute detail calls, because the
scan still records each successful run.

The scan uses the shared retry policy in `paypalRequest` and adds no second
retry. That policy retries an HTTP `429`, `500`, `502`, `503`, or `504`
response, and it retries a `fetch` call that fails with a network error or a
timeout. It does not retry other 4xx responses or an ordinary code `TypeError`.
It tries a request up to `PAYPAL_HTTP_RETRY_ATTEMPTS` times (default `3`,
minimum `1`), with a `PAYPAL_HTTP_TIMEOUT_MS` timeout per try (default `10`
seconds, minimum `1` second). After a failed try, the wait is the number of
seconds in a numeric `Retry-After` header when PayPal sends one. Otherwise the
wait starts at `PAYPAL_HTTP_RETRY_BASE_DELAY_MS` (default `400` ms, minimum
`50` ms), doubles on each try, and adds up to `200` ms at random. A `401`
response refreshes the cached token once and repeats the call without using a
try. If one dispute detail still fails after those tries, the job records it in
`skipped_disputes`, prints it, sends the scan-failure alert for `disputes`, keeps
the scan successful, and updates `last_success_at`. A skipped dispute can hide a
live-access order, so treat the alert as a coverage gap.

With Postgres, one reconciliation run or watchdog check holds a session
advisory lock on one connection for its full work. The scan uses the lock key
`refund_reconciliation_run`. The watchdog uses `refund_reconciliation_watchdog`,
so a scan does not block a watchdog check. Before a stale-run email, the
watchdog tries the scan run lock on the same connection. If a scan holds it,
the check stops as `skipped: 'SCAN_ACTIVE'` without an email. If no scan holds
it, the watchdog releases the probe lock and continues. The job tries the lock
with
`pg_try_advisory_lock` and releases it with `pg_advisory_unlock`. No transaction
stays open during PayPal and email calls, so a long scan does not hit an
idle-in-transaction timeout. If another job holds the same lock, the work stops
at once. The report has `skipped: 'LOCKED'`. It sends no email and writes no
run or alert state. The scan report has zero counts and `null` window, alert and
`run_health` fields. The CLI prints `skipped: another refund reconciliation run
is active.` for the scan, or `Refund reconciliation watchdog check skipped:
another check is active.` for the watchdog. A skipped job exits `0`.

Inside the lock, all database queries use the same connection that holds the
lock. This includes the alert state, run state and fulfillment queue queries.
Queries outside the lock use the pool. So a Postgres pool of size one works: the
locked work does not wait for a second connection.

The workflow step reads these secrets: `DATABASE_URL`, `PAYPAL_CLIENT_ID`,
`PAYPAL_CLIENT_SECRET`, `PAYPAL_MODE`, `RESEND_API_KEY`,
`FULFILLMENT_FROM_EMAIL`, and `FULFILLMENT_SUPPORT_EMAIL`.

When there is at least one live-access finding, the job sends a support alert
through Resend to `FULFILLMENT_SUPPORT_EMAIL` (default
`billing@realworldcerts.com`) from `FULFILLMENT_FROM_EMAIL`. The subject starts
with `ACTION REQUIRED:` and the text lists each order, its capture, the refund
or dispute id and the status, plus the manual steps: set status `REFUNDED` and
`access_revoked true` in the fulfillment queue, then confirm `/access` returns
`410`. For a refund finding, the email and the `live_access` report entry include
`refund_amount` and `refund_currency` as the total of all refund transactions
for the order (PayPal shows refunds as negative values), so support can compare
the total with the order price and tell a full refund from a partial one. One
finding is reported per order even when it has several refunds. When an order
has more than one refund, the alert and CLI mark the refund id as one of the
refunds, for example `refund REF-AMOUNT (1 of 2 refunds); total refund amount
-25.50 USD` in the email and `refund REF-AMOUNT (1 of 2 refunds) — total
refund -25.50 USD` in the CLI, so support does not read the total as the amount
of the single refund id shown. When an order has more than one refund, the
email also lists each refund on its own line with its id, amount and date, and
shows `amount unknown` when a refund has no amount. A missing amount leaves the
total unknown, so support can verify the total. The saved finding keeps each counted refund
transaction in `refund_items` (key, amount in cents, currency and PayPal
timestamp), so the item count gives the number of refunds, a refund that leaves
the scan window still counts, and a refund seen again in a later window is not
added twice. The
alert labels the summed value `total refund amount` and the CLI labels it
`total refund`. For a dispute finding,
they include `dispute_status` and `dispute_outcome` from PayPal (for example
`status RESOLVED, outcome RESOLVED_SELLER_FAVOUR`), so support can see why a
closed or seller-won dispute was not auto-revoked. `--no-alert` reports the
findings without sending email. `--json` prints the full report. Refund alert
emails include a Resend `Idempotency-Key` header built from the recipient,
subject, the alert text (except for run gap and watchdog alerts) and the previous alert time: the finding's previous successful
alert time for a live-access alert, the stored watchdog anchor time for a
watchdog alert (a successful scan does not clear it), the stored run-health
anchor time for a gap alert (a clean scan does not clear it), and the stored
scan-failure anchor time of the failing sources for a scan-failure alert (a
clean scan does not clear that anchor). A retry of the same failed alert reuses
the key, so Resend
does not send a duplicate email. A changed alert gets a new key, and each new
alert cycle gets a new key from its previous alert time, so Resend's 24-hour
idempotency window does not suppress a real reminder or repeat alert even when
`REFUND_RECONCILIATION_ALERT_COOLDOWN_MS` is shorter than 24 hours.

Support alerts are throttled per finding, using the finding's event timestamp
from the fulfillment queue (`timestamp`) when it matches a queue row, or from
PayPal (the refund `transaction_initiation_date` or dispute `create_time`) when
no queue row matches. When a finding has no usable event timestamp (the queue
row has no `timestamp` and PayPal has no valid date), the time of its first
successful alert is saved as `last_event_at` instead, so it uses the same
cooldown, reminder and idempotency key rules as a finding with a timestamp.
The workflow runner clock is not used for new-event throttling. A finding is keyed as `order:<orderId>` when it matches a queue
row, or `reference:<captureId>` when no queue row matches. When a later scan
finds a new refund transaction for a saved finding, the finding event time
advances to that refund's PayPal timestamp and the job sends a new alert with
the new total, even inside the cooldown. If that alert fails, the saved details
are kept unchanged so the next run retries with the new total. Otherwise, the
job does not email the same finding again until its event timestamp advances by
the cooldown since the last alerted event timestamp. The default cooldown is 24
hours (86400000 ms). Set `REFUND_RECONCILIATION_ALERT_COOLDOWN_MS` to override
it in milliseconds; `0` sends the alert on every run. An invalid or negative
value falls back to the 24-hour default.

An unresolved live-access finding also sends a reminder email after the same
cooldown, even when its event timestamp has not changed. With Postgres, the
reminder interval is measured on the database clock (`now()`), not the workflow
runner clock. The reminder subject starts with `ACTION REQUIRED (REMINDER):`,
the report has `alert.reminder: true`, and the CLI prints
`support alert: reminder sent`. The job stores the finding details (order or
reference, capture, status, refund or dispute id, dispute status and outcome,
refund amount and currency, and `refund_items`) in `refund_reconciliation_state`
(migration 005 adds the finding columns, migration 007 adds `refund_amount`
and `refund_currency`, migration 008 adds `dispute_status` and
`dispute_outcome`, and migration 009 adds `refund_items`). An unresolved
finding stays in state after its refund or dispute leaves the PayPal lookback
window. Each run checks its current fulfillment queue row, and reminders
continue on the cooldown until someone marks the finding resolved or the queue
row is set to `REFUNDED`. When the queue row is `REFUNDED`, the next scan
auto-resolves the stored finding by setting `resolved_at` and keeps the state
row, so reminders stop without `--resolve`. This also covers auto-revoked
findings. Reminders also stop when a finding is no longer reported, or when
someone marks the finding resolved:

```bash
npm run reconcile:refunds -- --resolve order:ORD-123
npm run reconcile:refunds -- --resolve reference:CAP-123
```

Use `--queue <file>` with `--resolve` for a local queue file. Marking a finding
resolved only stops reminders; it does not revoke access. To revoke a finding by
hand, use `--revoke`; `--dry-run` shows what would change first without writing:

```bash
npm run reconcile:refunds -- --revoke order:ORD-123 --dry-run
npm run reconcile:refunds -- --revoke order:ORD-123
npm run reconcile:refunds -- --revoke reference:CAP-123
```

Manual revoke uses the same write and read-back confirmation as auto-revoke:
status `REFUNDED`, `access_revoked: true`, `revoked_by: refund_reconciliation`,
`reason` (`paypal_refund` or `paypal_dispute`), the saved refund or dispute id,
and `revoked_at`. It reads the latest queue row back and checks it with
`isRevokedRecord`. Use the saved finding details when they exist, and mark the
saved finding resolved to stop reminders. A failed write exits `1`. A
`reference:<captureId>` finding needs a queue row with that capture id; if
none exists, add the row, then run `--revoke order:<orderId>`. Use `--queue
<file>` for a local queue file. A new or advanced
event on the same finding clears the resolution and can alert again. A new
finding alerts immediately even when another finding is still throttled, and
the email lists every live-access finding from that run. When all findings are
throttled or resolved, no email is sent: the report has
`alert.skipped: "THROTTLED"`, the CLI prints
`support alert: throttled (already sent within cooldown)`, and the exit code
stays `2`. A failed email send does not update the stored timestamp, so the
next run retries it. Alert and resolution state is stored in Postgres table
`refund_reconciliation_state` (created automatically on first use, or by
`npm run db:migrate`; migration 003 adds `resolved_at`, migration 005 adds the
finding details, migration 007 adds the refund amount and currency, and
migration 008 adds the dispute status and outcome) or in
`<queue file>.alerts.json` beside a local queue file.

Exit codes:

- `0` — no live-access finding, no PayPal read error, and no failed support
  alert.
- `2` — at least one refunded or disputed order still has live access. The alert
  was sent, throttled, or disabled with `--no-alert`. The workflow treats this
  as a failed step and fails the run.
- `1` — a PayPal source read failed, the job could not load the fulfillment
  queue (for example Postgres is unreachable, `DATABASE_URL` is missing, or the
  local queue file is missing), or the support alert could not be sent. An
  alert failure also writes
  `FINDING REFUND_RECONCILIATION_ALERT_NOT_SENT [critical]` to stderr.

The workflow step uses `continue-on-error` so later steps still run. The
final step fails the run and names `Refund and dispute access reconciliation`
when the step exits non-zero. When the alert email failed, revoke the listed
orders and contact support by hand; see the manual support step above for the
downloaded pass.

Required for live checkout: `PAYPAL_ENABLE_ORDER_CREATE=true`, `SWARM_LIVE=true`,
`NO_PLATFORM_WALLET=true`, `PAYPAL_MODE=live`, and real PayPal credentials. The
return URL is derived from the request origin, so `https://www.realworldcerts.com`
must be the origin buyers use. Set `CHECKOUT_PRICE_ORIGIN_URL` to the direct
deployment origin as a public HTTPS URL on a host distinct from the CDN (not a
`www`/CDN alias, localhost, or a URL with credentials/query/fragment) so
`shopify:price-audit` can compare the buyer-facing edge payload with a
cache-busted edge and origin response. The audit also resolves DNS for both
hosts: an origin that CNAMEs to the CDN host, shares its CNAME target, or shares
its A/AAAA address is a CDN alias and is reported as unchecked. Origins and the
buyer-facing CDN must resolve to public addresses; private, loopback, link-local
and IPv4-mapped private addresses are unchecked. The verified origin address is
pinned through the HTTPS connection, so DNS cannot change between proof and
request. Missing DNS or failed resolution is also unchecked, and an unverified
origin is never fetched.
The cache-busted edge read must prove a miss through
`x-vercel-cache`/`cf-cache-status`/`x-cache` (`MISS`, `BYPASS`, or `DYNAMIC`)
with no positive `Age`. A hit, stale or revalidated response, a non-zero `Age`,
or no cache-miss evidence marks edge freshness unchecked.

The same audit requests a synthetic read-only quote for every catalog product
from the checkout origin's `/acp/v1/price-quote` (override with
`CHECKOUT_QUOTE_URL` or `--quote-url`). It verifies the quoted amount, currency,
catalog digest, expiry, product and `/buy/success`/`/buy/cancel` redirects; an
unavailable or mismatched quote makes the audit unchecked, and a wrong amount
is drift.

The audit rejects protected/SSO, HTML, redirected, or CDN-cached origin
responses and reports them as unchecked. Use
`npm run checkout:browser-audit` for the browser-level check of the exact `/buy`
page and the amount/currency it POSTs. Register `https://www.realworldcerts.com/buy/success`
as the PayPal return URL only if using a static PayPal button; the `/buy` flow
sets its own return and cancel URLs.

`/buy` links use the catalog slug, for example
`https://www.realworldcerts.com/buy?product_id=certified-blockchain-expert-cbe-preptest-2025`.
Point course and campaign buttons at these links. The old checkout pages are
manual-instructions pages and must not be used for live sales.

## Deployment warning

The domain is currently served from `CoNrAd2525/swarm`, root `rank/`, while this
work lives in `www-realworldcerts-com/Nouveau-dossier-3-`. Pushing here does not
deploy there. Either:

1. point the Vercel project at this repository (root = repo root, output =
   `rank/output`), or
2. copy `api/index.mjs`, `vercel.json` and the server change into the deployed
   repository.

Until one of those happens, the live domain keeps returning 404 for the health
and webhook routes.

## Verification

Before deploying, run the money preflight in the target environment:

```bash
npm run doctor:money          # ordered checkout steps, exit 1 on any failure
npm run doctor:money -- --json --offline   # machine-readable, skip the network probe
```

It walks catalog → price quote → order creation → capture → attempt store →
fulfilment → the emailed access link → the funnel log → the PayPal webhook, and
names the exact env var behind every step that cannot work. Delivery is the
attached pass, so the access-link step reports `ok` while
`FULFILLMENT_ACCESS_LINK_ENABLED` is unset; with it set, the step fetches
`${APP_ORIGIN}/access/<invalid token>` and fails when it answers 404, because the
email then carries a link the buyer cannot open. Use `--offline` only when
`APP_ORIGIN` is unreachable from where you run it; the step then warns instead of
failing.

Local, without Vercel:

```bash
PORT=8787 node src/paypal-webhook-server.mjs
curl -i http://127.0.0.1:8787/health            # 200
curl -i http://127.0.0.1:8787/paypal/webhook    # 405 on GET
```

The embedded path used by Vercel:

```bash
VERCEL=1 node --input-type=module -e "
import handler from './api/index.mjs';
// invoke with a request/response pair and assert /health -> 200
"
```

Automated: `npm run test:deploy`.

After deploying:

```bash
curl -i https://www.realworldcerts.com/health
# expect 200 and JSON with ok:true
curl -i https://www.realworldcerts.com/api/webhooks/paypal
# expect 405 (route exists), not 404
node scripts/silent-failure.mjs audit --fail-on high
# storefront finding clears; webhook probe should reach invalid_json (400)
```

PayPal retries a non-2xx delivery up to 25 times over 3 days, so the health and
webhook checks must pass before relying on the endpoint.

## Raw webhook body

Signature verification needs the exact bytes PayPal sent. Vercel exposes
`request.body` as a lazy, parsed helper, so the handler must never touch it
before reading the stream. `readRawBody` therefore:

1. reads the request stream first and returns it unchanged;
2. only if the stream is already ended, falls back to `req.rawBody` or
   `req.body` when that value is a Buffer, string or byte array;
3. throws (fail closed) if the only remaining value is a parsed object, since
   re-serialising it would change whitespace and key order.

The wrapper test feeds a real `Readable` through the handler and asserts the
parsed event reaches signature verification, so an empty or reformatted body
fails the test rather than production.
