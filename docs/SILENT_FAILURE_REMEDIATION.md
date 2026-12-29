# Silent failure ("faillite silencieuse") — remediation and mitigation protocol

> Protocol id: `faillite-silencieuse/remediation-v1`

Silent failure is the failure mode this repository has already lived through:
the autonomous loop stopped on 2026-01-04, nothing recorded it, no alarm fired,
and the absence of a signal was read as the absence of a problem. The same shape
reappears whenever the loop ticks but is blocked on credentials, when a customer
order sits in a queue, or when a delivery is recorded without proof.

**Definition.** A silent failure exists whenever a component's health signal is
missing, stale, blocked or decoupled from the obligation it is supposed to
produce — revenue, delivery, fulfillment or audit evidence.

The protocol is implemented, not just documented:

| Phase | What happens | Where |
| --- | --- | --- |
| Detect | Heartbeat, revenue, procurement, fulfillment, audit and source scans | `src/resilience/silent-failure.mjs` |
| Contain | Findings classified `low → critical`; payout/settlement freeze when revenue stalls | `src/resilience/redress.mjs`, `src/real/money-moved-gate.mjs` |
| Remediate | Every finding carries a remedy, owner action, SLA and verification step | `FINDING_CATALOG` |
| Redress | Incident record with obligations, exposure and evidence | `data/resilience/incidents/` (gitignored) + `audits/autonomous/` |
| Prevent | Silence budget, dead-man switch, error-swallow ban, delivery gate | below |
| Verify | Re-audit must return below `--fail-on`; each finding states its verification | CLI |

No part of this protocol moves money. Monetary compensation requires explicit
owner authorization and is never inferred by the swarm.

## Detection matrix

| Finding | Severity | Trigger |
| --- | --- | --- |
| `LOOP_HEARTBEAT_MISSING` | critical | No heartbeat has ever been written |
| `LOOP_HEARTBEAT_STALE` | critical | Heartbeat older than `--max-silence-min` (default 90) |
| `LOOP_BLOCKED` | high | Fresh heartbeat but `blocked`/`ok:false` or missing live env |
| `REVENUE_STALL` | high | Latest financial record older than `--stall-days` (default 7) |
| `PROCUREMENT_DELIVERY_STALL` | high | POs placed/shipped longer than the stall window |
| `DELIVERY_UNVERIFIED` | medium | Delivered/on-hold POs without completed verification |
| `FULFILLMENT_BACKLOG` | high | Orders whose latest queue line is `PENDING_DELIVERY`, older than the stall window |
| `FULFILLMENT_QUEUE_STALLED` | high | Drain-tracked orders (`PENDING_EMAIL` etc.) whose latest queue line has not moved for the stall window; an aged `PENDING_DELIVERY` order is the backlog row above |
| `FULFILLMENT_DELIVERY_EXHAUSTED` | critical | The fulfilment drain recorded `DELIVERY_EXHAUSTED` as an order's latest queue line |
| `REVENUE_REVERSED_AFTER_FULFILLMENT` | high | A refund/reversal/dispute row in the local revenue ledger or the Base44 ledger names a capture whose fulfilment queue line is `DELIVERED`, within the reversal window (default 30 days) |
| `REVENUE_SETTLEMENT_BLOCKED` | critical | The PayPal webhook matched a successful payout item to a revenue row and the money-moved gate refused to mark it `paid_out`, with no later settlement of the same row closing the block |
| `SILENT_EXCEPTION_SWALLOW` | medium | Empty (or comment-only) `catch` blocks in `src/`, `scripts/` |
| `AUDIT_BLINDSPOT` | medium | No audit entry for 7 days while heartbeats keep arriving |
| `PAYMENT_WEBHOOK_UNREACHABLE` | critical | Public webhook probe returns anything but `400 invalid_json` |
| `CHECKOUT_GATE_BLOCKED` | critical | The deployed `/health` reports `blocks_checkout=true` |
| `PAYPAL_WEBHOOK_REVOCATION_FAILED` | critical | The deployed `/health` reports more failed PayPal webhook revocations or restorations than the previous audit |
| `PAYPAL_WEBHOOK_ALERT_FAILED` | high | The deployed `/health` reports more failed PayPal webhook support alerts than the previous audit |
| `STOREFRONT_NOT_TRANSACTIONAL` | critical | An origin 200 response proves static HTML with no application runtime/API |
| `STOREFRONT_UNREACHABLE` | warning | DNS/timeout/connection failure or persistent 502/503/504 after retries |
| `STOREFRONT_HTTP_ERROR` | warning | The origin answered with an unexpected 4xx/5xx status |
| `PAYPAL_UNFULFILLED_ORDERS` | critical | A dry-run reconciliation finds captured orders missing from the queue |
| `PAYPAL_ORDER_PRICE_DRIFT` | high | A captured order amount differs from the canonical catalog price |
| `PAYPAL_RECONCILIATION_UNAVAILABLE` | medium | The reconciliation itself failed, so drift is unknown |
| `SHOPIFY_PRICE_DRIFT` | high | Edge, cache-busted edge, origin, quote or Shopify price differs from the catalog |
| `SHOPIFY_PRICE_DRIFT_UNCHECKED` | medium | A price source or the direct checkout origin could not be verified |

Findings that stay unresolved past the **silence budget** (`--silence-budget-hours`,
default 24) are escalated to `critical` with an audit trail. Silence is never
treated as success a second time.

### Drift identity and resolution

Price-drift findings carry a stable fingerprint per affected course or captured
order. `data/resilience/silent-state.json` keeps each open drift under `drifts`
with its own `first_seen`, `last_seen`, `occurrences`, `escalated`,
`escalated_at` and severity. A new course or order is therefore reported in the
finding's `new_drifts` array and does not inherit an old drift's escalation.

A drift moves to `resolved_drifts` only after a complete price audit confirms it
is gone. If the audit is unavailable, unchecked, or was not run, the prior drift
stays open with `unchecked_at` set; absence of evidence is never treated as
resolution. Resolution history is capped at the most recent 200 entries.

The Shopify audit compares the exact buyer-facing `/data/store-prices.json`
route, a cache-busted request to that same edge route, and a cache-busted request
to `CHECKOUT_PRICE_ORIGIN_URL`. The origin must be public HTTPS on a host
distinct from the CDN; the audit rejects non-HTTPS or malformed URLs, CDN
hosts/`www` aliases, private hosts, redirects, HTTP 401/403/407/511 protection
challenges, SSO/login pages, authentication cookies, HTML responses and CDN
cache hits. It reports `edge.stale_vs_fresh` when the buyer edge differs from
the cache-busted edge, `edge.differs_from_origin` when the two routes disagree,
and `origin.differs_from_fresh` when the direct origin is not the cache-busted
payload. A missing, invalid, protected or otherwise unverifiable origin is
`SHOPIFY_PRICE_DRIFT_UNCHECKED`, not a clean result from the edge alone. The
cache-busted edge must prove a cache miss with an explicit
`MISS`/`BYPASS`/`DYNAMIC` status and no positive `Age`; a hit, stale, revalidated,
aged, or status-less response also leaves freshness unchecked. The
audit also requests a synthetic quote for every catalog product and verifies its
amount, currency, catalog digest, expiry, product and bound redirects. An
unavailable quote endpoint or a contract mismatch is also unchecked; a wrong
quoted amount is drift.

### Payment webhook (P8)

PayPal reconciliation also raises `PAYPAL_QUOTE_METADATA_DRIFT` (high) when a
captured order has missing, malformed or stale quote metadata. Legacy orders can
be allowlisted by id or by `PAYPAL_QUOTE_REQUIRED_AFTER`; malformed or stale
metadata cannot be suppressed. The finding is read-only and never changes
prices or PayPal metadata.

A paid order whose webhook never arrives is silent revenue loss: the buyer is
charged, fulfilment never runs, and PayPal stops retrying. `--webhook-url`
(or `PAYMENT_WEBHOOK_URL`) sends one `not-json` POST from this host and expects
`400 invalid_json`:

| Status | Verdict |
| --- | --- |
| 400 | reachable and configured |
| 404 | route not deployed on that host |
| 401/403/302/307 | deployment protection blocks PayPal |
| 503 | route present, webhook id or credentials missing |
| 5xx | server failure, fulfilment unproven |

`--checkout-health-url` (or `CHECKOUT_HEALTH_URL`, then `<APP_ORIGIN>/health`)
reads the same `/health` and records `CHECKOUT_GATE_BLOCKED` (critical) when the
deployment reports `blocks_checkout=true`: every order then answers 503, which
was otherwise visible only as a red tick run. A response that carries no gate
verdict is not read as open, and an unset URL probes nothing.

```bash
npm run resilience -- audit \
  --webhook-url https://<public-host>/api/webhooks/paypal --fail-on high
```

Any status other than 400 is `PAYMENT_WEBHOOK_UNREACHABLE` (critical). A bare
`--webhook-url` with no value is a usage error (exit 1), and a non-http(s) value
is rejected before any request is made. The probe is read-only and sends no
order or buyer data.

### Storefront capability

The storefront probe checks `https://www.realworldcerts.com` by default, so the
CI sentinel and `npm start` raise `STOREFRONT_NOT_TRANSACTIONAL` with no extra
configuration. `--storefront-url` or `STOREFRONT_URL` overrides the domain. It
loads the homepage, looks for an application runtime (`_next`/`__NEXT_DATA__`)
and probes `/api/healthz`, then `/health`, then `/api/webhooks/paypal`, stopping
at the first non-404. A 200 page with neither runtime nor any API route is
`STOREFRONT_NOT_TRANSACTIONAL` (critical): the deployed directory has no API
routes, so checkout and webhooks cannot work regardless of application code
elsewhere.

Transport is classified separately. Request failures (`ECONNRESET`,
`ETIMEDOUT`, `ENOTFOUND`, aborts, `fetch failed`) and 502/503/504 are retried
twice with 500ms/1000ms backoff; if they persist the finding is a warning
(`STOREFRONT_UNREACHABLE`), never a critical static-build claim. A deterministic
200 is never retried, so a real static deployment still fails fast and loud.

```bash
# production domain (default)
npm run resilience -- audit --fail-on high
# staging override
STOREFRONT_URL=https://staging.example npm run resilience -- audit --fail-on high
```

### Paid-but-unfulfilled orders

`--reconcile-paypal` runs the idempotent reconciliation in dry-run mode as part
of the audit (and therefore in the tick workflow): it scans PayPal reporting
transactions, verifies a `COMPLETED` capture, and compares each order id with
`logs/fulfillment_queue.log`. Any captured order missing from the queue is
`PAYPAL_UNFULFILLED_ORDERS` (critical). The same read-only pass compares each
captured amount with the canonical catalog; a difference is
`PAYPAL_ORDER_PRICE_DRIFT` (high). The report lists the order, product, capture,
expected amount, actual amount and delta. It never changes a catalog, Shopify or
PayPal price; refunds or collections remain owner decisions. If the check itself
cannot run, it is `PAYPAL_RECONCILIATION_UNAVAILABLE` (medium) — never a silent
"0 missing". Without PayPal credentials the step prints a skip message and
records the skip in evidence; the loop-blocked finding already covers that
state.

```bash
npm run resilience -- audit --reconcile-paypal --fail-on high
npm run reconcile:paypal -- --apply     # replay after reviewing the finding
```

### Fulfilment queue that stops advancing

The queue is append-only and the drain writes a line for every attempt it makes
— a success (`DELIVERED`), a failure with `drain.attempts`/`drain.last_reason`,
or the next `next_attempt_at` — plus a throttled skip record for an order PayPal
reports as unpaid. So an undelivered order whose latest line has not
moved for the stall window (`--stall-days`, default 7) is not merely slow:
nothing is advancing it, and no later tick will. `FULFILLMENT_QUEUE_STALLED`
(high) reports those orders with their last status, their recorded attempt
count, when the queue last advanced, and the retry time the drain promised.

The two fulfilment findings are disjoint. `FULFILLMENT_BACKLOG` owns orders
whose latest line is `PENDING_DELIVERY` and older than the window;
`FULFILLMENT_QUEUE_STALLED` covers the states that only the drain writes —
`PENDING_EMAIL`, `PENDING_ACCESS_SECRET` and any other non-terminal line — so an
order raises one finding, not both. Backlog says a buyer has waited too long;
stalled says a delivery the drain already took on has had no attempt, retry or
outcome since. Terminal lines (`DELIVERED`, `DELIVERY_EXHAUSTED`) are excluded —
they are done, and an exhausted order is already
`FULFILLMENT_DELIVERY_EXHAUSTED`. A retry line younger than the stall window
clears the stall finding on the next audit.

When the drain re-checks an order and PayPal reports it as not captured, it
skips delivery as `not_paid` and records that skip on the order's latest line at
most once an hour (`drain.last_skip_at` and `drain.last_skip_reason`; the drain's
`skipped` list marks whether the line was written with `recorded`). The line
copies the delivery state and the original `timestamp`, so the order keeps aging
into `FULFILLMENT_BACKLOG` — a skip is not progress, and a human still has to
record a `DELIVERED` line or a refund. What it buys is liveness: the audit
exposes `evidence.fulfillment.last_skip_at`, `skip_age_hours` and
`not_paid_skips`, so "the drain ran two hours ago and found nothing paid" is a
statement the queue supports, instead of looking identical to a drain that never
ran. A dry run writes no skip line, and a queue line without a parsable
timestamp cannot be aged and is ignored rather than reported as stalled forever.

### A reversal on a delivered order

`reversals.mjs` writes the negative row when PayPal refunds, reverses or
disputes a capture, but nothing read those rows back: a buyer who received
access and then had the payment returned looked like ordinary, slightly smaller
revenue. The audit reads reversals from both ledgers that carry them and matches every
one to the fulfilment queue on the capture id a delivered order records. `REVENUE_REVERSED_AFTER_FULFILLMENT`
(high) lists the order, capture, reversal type, amount, when the money was
returned and when the order was delivered, for reversals inside the last 30 days
(`DEFAULT_REVERSAL_WINDOW_DAYS`). A refund after delivery may be an owner
decision; a dispute or reversal is a chargeback the provider already took back
and which has to be answered with delivery evidence. Either way the buyer kept
the product, so the redress is a recorded decision per order — accept the refund
or contest the dispute — not a silent write-off.

Production reversals mostly do not live in the local ledger at all: the
webhook writes them into Base44 through `createBase44RevenueReversal`, so a
local-only audit was blind to the source that matters. `readBase44RevenueReversals`
now reads those rows and normalises them to the same shape the audit joins on —
`metadata.reversal_of` becomes the capture key, and `metadata.reversal_type`
becomes `status` (`refunded`, `reversed`, `disputed`), because a Base44 reversal
row's own status column is `VERIFIED`. The two sources are merged by
`mergeRevenueReversals`, deduplicated by reversal event id (falling back to the
capture and amount), with the Base44 row winning when the same refund appears in
both. The audit CLI does this automatically: it reads Base44 when
`BASE44_APP_ID` and `BASE44_SERVICE_TOKEN` exist, and when they do not it still
runs on the local ledger and records `evidence.reversals.base44.status` as
`unavailable` with the missing names, so a clean result is never mistaken for a
complete one.

The limits are stated rather than hidden. Reversals outside the window are not
re-raised (the ledger row remains). A reversal whose date cannot be parsed is
counted in `evidence.fulfillment.undated_reversals` instead of being given an
invented date. Only queue lines that carry a `capture_id` can be joined. Every
line `fulfillPaidOrder` writes now carries it, and the drain preserves it when
it appends `DELIVERED` or a retry, so a delivery made since this change is
covered; lines written before it cannot be joined, and that gap is visible in
the evidence rather than reported as a clean result. A reversal whose capture is
missing from the ledger is already `REVENUE_REVERSAL_WITHOUT_CAPTURE` at write
time and is not reported twice. The Base44 read is newest-first and paged to
the end of the ledger, so a ledger larger than any fixed row cap is still read
in full and `evidence.reversals.base44.scanned` says how many rows it read. A
Base44 read that fails is `status: error` with the message, not an empty
result.

### A payout that succeeded while its revenue row did not settle

`applyPayoutItemUpdate` marks a revenue row `paid_out` only after
`authorizeRevenueSettlement` passes, and a refusal writes nothing. That refusal
used to reach the process's stderr and nothing else: on a serverless host no one
reads stderr, and PayPal had already paid the recipient, so the payout was gone
while the revenue row still counted as unpaid. The webhook now appends every
refused settlement to `data/resilience/settlement-blocks.ndjson` (override with
`SETTLEMENT_BLOCK_LOG`); the file is created by the first block, so a
deployment that has never refused one keeps no file at all. A later settlement
of the same revenue row appends a closing line — from the webhook, or from
`ledger-sync.mjs` when the payout-batch sync settles the row. Both writers key
the line on the revenue row id, so refusal and close always meet. The audit
reads the log back and raises
`REVENUE_SETTLEMENT_BLOCKED` (critical) for every row whose latest line is still
a block, listing the revenue row, the payout transaction, the gate's reason and
how long ago it was refused. The latest line wins, so a PayPal webhook replay
adds no second finding and a later settlement clears it.

Two limits are stated rather than hidden. The log is a file on the instance's
disk, so the finding is only visible to an audit running where that file lives —
the same boundary the verified-webhook registry and the evidence chain have. And
the recorder never throws: if the disk refuses the append the result says
`recorded: false`, the webhook still returns what PayPal needs, and the refusal
is again only on stderr. That case is the reason this section is not titled
"solved".

## Redress: what "full" means here

Each incident (`data/resilience/incidents/SF-YYYYMMDD-xxxxxxxx.json`) contains:

- the findings, severity, first-seen, silent hours and occurrences;
- the obligation that is not being met and the owner action that satisfies it;
- an SLA deadline (`sla_hours` per finding);
- quantified exposure: stalled PO value (MAD), unverified PO value, pending
  fulfillments, stalled revenue days, swallowed exceptions;
- postconditions and residual risk;
- the full mitigation list.

Redress is complete only when every obligation has a completed owner action, the
verification step passes, and a re-audit is clear. The incident and audit entry
are retained as evidence; the protocol never deletes its own history.

## Mitigations (implemented)

1. **Heartbeat contract** — every tick writes `data/swarm-heartbeat.json`; a
   missing signal is a failure, not a default-healthy state.
2. **Dead-man switch** — the scheduled workflow fails when no heartbeat was
   written for 90 minutes.
3. **Silence budget** — persistent findings escalate to critical after 24h.
4. **Fail-loud sentinel** — the audit exits `2` at or above `--fail-on`
   (default `high`); CI cannot stay green through a silent failure.
5. **Error-swallow ban** — static scan for empty catch blocks.
6. **Delivery verification gate** — no PO closes without POD evidence and a
   3-way match (see `PROCUREMENT.md`).
7. **Pre-paid invariant** — owner-initiated procurement is pre-paid by the
   swarm; recipients never disburse.
8. **Owner-gated freeze release** — clearing a stale money freeze requires
   `--ack-owner` and writes an audit record.
9. **Self-redress engine** — four reversible actions, persisted to
   `data/resilience/redress.json`:
   - `velocity_breaker` — no confirmed revenue for the stall window while ticks
     succeed → halt new settlements for 300s and require a capital audit;
   - `log_monotony_entropy` — >70% duplicate tick outcomes → shift 15% of
     publish routing to a backup channel for 5 minutes;
   - `cannibalistic_global_lock` — duplicate settlements on a cycle → 10-minute
     mutex on that cycle;
   - `context_hydration` — re-inject the frozen prompt genesis (objective,
     KPIs, safety boundaries), rate-limited to once per hour.
10. **Settlement freeze gate** — `MoneyMovedGate` rejects settlement assertions
    while the velocity breaker is active (`MONEY_GATE_FAIL: settlement_frozen_…`).
11. **Audit trail** — every trigger and clear is appended to
    `audits/autonomous/<date>.jsonl`.
12. **Owner-gated money** — no code path here transfers funds or promises
    compensation.

## Operating it

```bash
# Detect and print the full plan (no state written)
node scripts/silent-failure.mjs audit

# Record the incident, audit entry and redress evaluation
node scripts/silent-failure.mjs redress

# Machine-readable; exit 2 on high/critical findings
node scripts/silent-failure.mjs audit --json --fail-on high

# Mitigation controls
node scripts/silent-failure.mjs mitigations
node scripts/silent-failure.mjs status
node scripts/silent-failure.mjs trigger velocity_breaker --reason "9d without revenue"
node scripts/silent-failure.mjs trigger cannibalistic_global_lock --cycle cycle-A
node scripts/silent-failure.mjs clear all --audit-done
node scripts/silent-failure.mjs check-settlements   # exit 3 when frozen
```

The sentinel runs in `.github/workflows/swarm-tick.yml` right after the loop
liveness check, and uploads `data/resilience/incidents/*.json` as evidence. The
local supervisor (`npm start`) drains the fulfilment queue and then runs the
same audit after every tick via `src/swarm/tick-audit.mjs` (`SWARM_TICK_AUDIT=false`
disables it), so a VM deployment raises the same findings as CI and an order
that just exhausted its delivery retries is recorded in that same tick.
Set the repository **variable** `PAYMENT_WEBHOOK_URL` (comma-separated for
several hosts) to enable the P8 probe on every tick; leaving it empty skips the
probe. While live credentials are missing, the step is expected to fail: a
fresh heartbeat that cannot earn is exactly the silent failure this protocol
exists to expose.

Registered hosts for the P8 probe (verified 2026-11-12):

```
https://www.realworldcerts.com/api/webhooks/paypal          -> 404
https://supply-chain-swarm.vercel.app/api/webhooks/paypal   -> 401
https://swarm-ops-project.vercel.app/api/webhooks/paypal    -> 401
```

The `401` hosts are protected, not healthy: PayPal cannot authenticate through
deployment protection. A probe that returns 401 must not be read as "route
alive".

## Current limitations

- The linked repository `younestsouli2019-bot/Nouveau-dossier-3-` is not
  publicly readable, so this implementation is based on the connected repository
  and the public self-redress design in `swarm-ops-project`.
- Revenue evidence is read from local runtime data (`data/finance/events`,
  `data/sales`, `data/commerce`). In a fresh CI checkout there is no such data,
  so `REVENUE_STALL` is not asserted where revenue cannot be observed — absence
  of evidence is reported separately instead of being invented.
- Mitigations gate behaviour; they do not repair external systems. Placing
  supplier orders, paying carriers and refunding customers still require owner
  accounts and authorization.

## Tests

```bash
npm run test:resilience
```

Covers detection for every signal, the silence-budget escalation, incident
persistence, the four redress actions (trigger, expiry, persistence, dedupe,
rate limit), the settlement gate and the completeness of each finding's
remediation contract.
