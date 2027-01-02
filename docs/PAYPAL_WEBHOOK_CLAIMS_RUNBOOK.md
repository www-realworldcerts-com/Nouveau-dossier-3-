# PayPal Webhook Dedupe and Support Alert Runbook

Use this runbook when a verified PayPal refund, capture reversal or dispute
webhook cannot revoke access or send its support alert.

## Store

Webhook claims are Postgres-only in production. Dedupe keys live in the
Postgres table `paypal_webhook_events`. Run `npm run db:migrate` before using
it. Migration 010 creates the table.

Tests use PGlite for the claim path. When Postgres is not available, the
webhook continues without event dedupe.

## Dedupe lifecycle

1. A verified webhook inserts a dedupe key before revocation or alert.
2. The key is the refund ID, dispute ID, capture ID or order ID when one is
   available. The event ID is used only as a fallback.
3. The insert and the revocation run in one transaction. The row starts with
   outcome `PROCESSING`.
4. If revocation succeeds, the row is saved with that outcome in the same
   transaction.
5. If revocation fails, the transaction rolls back and the claim row is gone,
   so a retry can act. The support alert runs after the rollback. If the alert
   succeeds, the failed outcome is saved. If the alert fails, the route returns
   `503` so PayPal retries and saves the event to the dead letter queue. A
   successful replay resolves that row.
6. A repeat or concurrent webhook with the same key returns `ALREADY_PROCESSED`
   without a second revocation, email or support alert.

## Counters

Postgres keeps counters in `paypal_webhook_metrics` (migration 013). Each
row is a `(metric, label)` pair with a total `value`:

- `claim`: `claimed` or `deduped`.
- `revoke`: the revocation reason, such as `REVOKED`, `PARTIAL_REFUND`,
  `QUEUE_WRITE_FAILED` or `ORDER_NOT_FOUND`.
- `revoke_failed`: the reason of a revocation or restoration that failed and
  started a support alert.
- `alert`: `sent` or `failed`.
- `save_outcome`: `saved` or `failed`.

The deployment `/health` endpoint reports the totals in
`paypal_webhook_metrics`. The silent-failure audit reads `/health`, compares
the `revoke_failed` total and the `alert` `failed` total with the previous run
saved in the Postgres table `silent_failure_baseline` (migration 014), and
raises `PAYPAL_WEBHOOK_REVOCATION_FAILED` or `PAYPAL_WEBHOOK_ALERT_FAILED`
when a total rises. CI and local runs share this baseline, so a fresh CI
checkout still compares with the last run. A host without Postgres falls back
to `data/resilience/silent-state.json`. The first reading sets the baseline,
so an old failure is not reported again on every run.

```sql
SELECT metric, label, value FROM paypal_webhook_metrics ORDER BY metric, label;
```

## Findings

- `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning]`: the outcome
  could not be saved after the support alert. A repeat webhook can act again.
- `FINDING ACCESS_NOT_REVOKED [critical]`: revocation did not write a
  `REFUNDED` queue row.
- `FINDING ACCESS_REVOCATION_ALERT_NOT_SENT [critical]`: support was not
  emailed about the failed revocation.
- `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_WRITE_FAILED [critical]`: the failed
  revocation could not be saved to the dead letter queue. A repeat webhook can
  still act.
- `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID [critical]`:
  the dead-letter escalation settings are invalid. See the dead letter
  escalation section.

## Inspect dedupe rows

List in-flight claims:

```sql
SELECT event_id, outcome, recorded_at
FROM paypal_webhook_events
WHERE outcome = 'PROCESSING'
ORDER BY recorded_at;
```

The current code does not commit `PROCESSING` rows. Old rows from an earlier
version may still appear here.

List saved outcomes for one key:

```sql
SELECT event_id, outcome, recorded_at
FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
ORDER BY recorded_at;
```

## Claims and transactions

A claim and its revocation run in one database transaction. If the request
fails, the transaction rolls back and no `PROCESSING` row remains, so a retry
can act without manual cleanup. No `PROCESSING` row is ever committed by the
current code. If an old `PROCESSING` row remains from an earlier version, a
repeat webhook returns `ALREADY_PROCESSED`. Delete that row only when no live
request owns it:

```sql
DELETE FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
  AND outcome = 'PROCESSING';
```

A failed revocation that sends its support alert saves the event outcome. A
retry then returns `ALREADY_PROCESSED` without a second revocation or alert.

1. Replay the PayPal webhook, or wait for PayPal to retry it.
2. Confirm that the row now has a saved outcome such as `REVOKED`,
   `PARTIAL`, `ORDER_NOT_FOUND`, or `QUEUE_WRITE_FAILED`.

Do not delete saved outcomes unless you intend to reprocess the event and
accept duplicate revocation or alert risk.

## Failed support alerts

A failed revocation sends a support alert. The alert idempotency key is
stable for the same recipient and event ID. A retry with the same event and
recipient reuses that key.

When `ACCESS_REVOCATION_ALERT_NOT_SENT` appears:

1. Read the finding and note the order ID, capture ID and reason.
2. Check `RESEND_API_KEY` and `FULFILLMENT_SUPPORT_EMAIL`.
3. Revoke the order by hand:

```bash
npm run reconcile:refunds -- --revoke order:<ORDER_ID>
```

4. Confirm access is closed:

```bash
curl -i https://<host>/access/<token>
```

The response should be `410`.
5. If the event is in the dead letter queue, see the next section. Otherwise
   replay the webhook. If an outcome was saved, do not replay it; the saved
   outcome will make the webhook return `ALREADY_PROCESSED`.
6. Send or resend the support email by hand if Resend is still failing.
7. Mark the finding resolved when reminders should stop:

```bash
npm run reconcile:refunds -- --resolve order:<ORDER_ID>
```

## Dead letter queue for failed revocations

When a revocation or a seller-favour dispute restoration fails and its support
alert also fails, the route returns HTTP `503` with `Retry-After: 60` and
`retryable: true`. PayPal retries the webhook, and a successful replay clears
the row. The event is also saved to the Postgres table
`paypal_webhook_dead_letters` (migration 012). The row keeps the fields a retry
needs, the failure reason and the alert error, with status `PENDING`.

A successful PayPal replay resolves the row with `resolved_by` set to
`paypal-webhook-replay`. No scheduled local retry job is required; PayPal's
retry is the primary path. The retry command remains for manual use when
PayPal does not replay the event:

```bash
npm run webhooks:retry-dead-letters
```

Use `--limit <n>` for more events in one run, and `--json` for a machine
report. Each retry run holds one Postgres advisory lock keyed by the database
name and app name, so two retry runs do not overlap. There is no per-row lease.
Each retry runs through the normal webhook handler, so the claim, dedupe, queue
write and alert rules are the same as a PayPal replay. A retry that revokes
access or sends the support alert marks the row `RESOLVED`. A retry that fails
again keeps the row `PENDING` and increments `attempts`.

A failed retry sets `next_retry_at` so the row waits before the next try. The
delay doubles with each attempt, from 5 minutes up to 1 hour. A row that waits
is not listed as due and is not retried early. The report has
`waiting_on_backoff` (the number of pending rows that wait) and
`next_retry_at` (the earliest next try among them, or null). The CLI prints a
`waiting on backoff` line when `waiting_on_backoff` is above 0:

```bash
npm run webhooks:retry-dead-letters -- --json
```

A pending row is marked `STUCK` when it reaches the attempts cap (default 10)
or the age limit (default 24 hours). A stuck row is no longer retried. The
audit and `/health` count it separately from pending rows, the audit raises
`PAYPAL_WEBHOOK_DEAD_LETTER_STUCK`, and the retry command prints the same
finding and exits 1.

The `/health` endpoint also reports `waiting_on_backoff` and
`next_retry_at` for pending dead letters, so operators can see how many rows
wait on backoff and when the earliest next try is, without running the retry
command.
Set `PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS` or
`PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS` to change the limits.

Each retry run records its time in `silent_failure_baseline` (name
`paypal_webhook_dead_letter_retry`). When pending or stuck rows exist and
the last run is missing or older than 30 minutes, the audit raises
`PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE`. Set
`PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES` to change the limit. A
successful PayPal replay resolves the row, and the scheduled watchdog cleanup
removes old resolved rows.

The independent `PayPal Dead-Letter Retry Watchdog` workflow
(`.github/workflows/dead-letter-retry-watchdog.yml`) runs on its own schedule
and emails support when pending or stuck rows exist and the last retry run is
missing or stale. Run it by hand with
`npm run webhooks:retry-dead-letters:watchdog`. The alert repeats at most once
per `PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS` (default 24 hours).
Each scheduled watchdog run cleans the dead-letter table, even when no retry
command runs. If cleanup fails, the watchdog emails support and exits
non-zero. A sent cleanup alert waits 24 hours before it sends again, and a
failed send is saved for retry. The next section has the details.

The watchdog report also includes `waiting_on_backoff` and `next_retry_at`
for pending rows that wait on backoff, so operators can tell a row that is
waiting from a broken retry job.

After a manual repair, clear a stuck row with the owner command:

```bash
# Mark the row RESOLVED with the outcome you recorded
npm run webhooks:retry-dead-letters -- --resolve <dead_letter_key> --outcome REVOKED --owner <name> --reason "<why>"

# Or return it to PENDING with a fresh attempts and age window
npm run webhooks:retry-dead-letters -- --requeue <dead_letter_key> --owner <name> --reason "<why>"
```

`--owner` and `--reason` are required for both actions. The CLI stores the
owner and reason with the row and prints them in the result. A requeue writes
`requeued_by` and `requeue_reason`. A resolve writes `resolved_by` and
`resolved_reason`. These fields are the audit record for each manual change.

Requeue is limited so a row that keeps failing cannot be requeued in an
endless loop. A row allows 3 manual requeues and must wait 360 minutes after
each requeue before it can be requeued again. Set
`PAYPAL_WEBHOOK_DEAD_LETTER_MAX_REQUEUES` or
`PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES` to change these limits.
Set the cooldown to 0 to turn it off. A row at the limit must be repaired and
marked `--resolve`.

When a requeued row fails again, the retry run emails support with the row
key, reason and requeue count, and reports `requeued_failed_alert` and
`requeued_failed_alert.count` in the report. This makes an incomplete repair
visible. A failed email is saved and retried on the next run, and the audit
raises `PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUED_FAILED_ALERT_NOT_SENT` while the
failure is saved.

Inspect pending and stuck rows:

```sql
SELECT dead_letter_key, event_type, failure_reason, alert_reason, attempts,
       status, stuck_reason, stuck_at, requeue_count, requeued_at,
       requeued_by, requeue_reason, resolved_by, resolved_reason, created_at
FROM paypal_webhook_dead_letters
WHERE status IN ('PENDING', 'STUCK')
ORDER BY created_at;
```

If the retry log shows `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_WRITE_FAILED`, the
row could not be saved. A PayPal webhook replay can still act because the
claim transaction rolled back. If a row is `STUCK` or stays `PENDING` after
several runs, repair the order by hand with the steps in the failed support
alert section, then clear the row with `--resolve` or `--requeue` above.

## Retention and payload cleanup

The scheduled watchdog run cleans the dead-letter table, so old rows and
payloads are handled even when no one runs the manual retry command. The manual
retry command does not clean the table. RESOLVED rows older than 90 days are
deleted. Set
`PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS` to change the retention. Stored
payloads keep only the fields the retry needs. Buyer details and other unused
fields are removed when a row is saved, and old rows are redacted on the next
cleanup. RESOLVED rows keep an empty payload because they are never retried.

## Cleanup and audit-gap alerts

The watchdog sends two more alerts. Each alert uses its own saved state in
`silent_failure_baseline`, and each one keeps a 24-hour cooldown.

- **Cleanup failed alert.** When the watchdog cleanup throws, it prints
  `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_FAILED [critical]`, emails
  support, and exits 1. A successful send saves `last_alert_at` under
  `paypal_webhook_dead_letter_cleanup_alert`. The alert then waits 24 hours
  before it sends again. When cleanup works again, the watchdog clears that
  saved state.
- **Audit-gap alert.** When a `RESOLVED` dead letter has no `replayed_by`
  value, the watchdog prints `FINDING
  PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT [critical]` when the email
  fails, emails support, and reports `audit_gaps` and `audit_gap_alert`. A
  successful send saves `last_alert_at` under
  `paypal_webhook_dead_letter_audit_gap_alert`. The alert then waits 24 hours
  before it sends again. When no audit gaps remain, the watchdog clears that
  saved state.

If either alert email fails, the watchdog saves the failure with `ok: false`.
A failed send starts no cooldown. The next watchdog run tries the send again
before the cooldown applies, and the run report marks the alert with
`retrying: true`. The run also prints
`PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT` or
`PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT` as a critical finding.
The health check reports the saved failure in `cleanup_alert_failed_states` or
`audit_gap_alert_failed_states`. The silent-failure audit raises the same
finding while the failure is saved.

To retry a failed alert by hand, run:

```bash
npm run webhooks:retry-dead-letters:watchdog
```

## Dead letter backlog alert

Each retry run also checks the pending backlog. Support is emailed when the
pending count reaches `PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT` (default
5) or when the oldest row still pending after the run is at least
`PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS` hours old (default 1). A backlog
that this run clears does not send an age alert. The email goes to
`FULFILLMENT_SUPPORT_EMAIL` through Resend. The run report includes an `alert`
object with `attempted`, `ok`, `to`, `pending`, `oldest_age_hours` and
`conditions`. A backlog alert is throttled for
`PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_COOLDOWN_MS` (default 24 hours) after a
successful send, so a lasting backlog does not email on every run. A failed
send starts no cooldown and is retried on the next run.

Set `PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT` to 0 to turn off the
count check. Set `PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS` to 0 to turn off
the age check. Set `PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_COOLDOWN_MS` to 0 to turn
off the cooldown.

## Dead letter escalation and near-SLA warning

The retry job and the watchdog also alert on-call about stuck rows. There are
two alerts:

- The **near-SLA warning** fires when a stuck row is at least 75% of the way to
the escalation SLA, so on-call has time to act before the limit. With the
default 24-hour SLA, the warning fires at 18 hours. Set
`PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS` to change the warning
point. The warning only covers rows still below the SLA.
- The **escalation** fires when a stuck row is at or past the SLA, measured from
`stuck_at` (or `created_at` when `stuck_at` is empty). Set
`PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS` to change the SLA (default
24 hours). Set it to 0 to turn off escalation.

Both alerts use the same channel. When
`PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL` is set and is a valid
http(s) URL, the alert is a JSON POST to that URL. The POST body has `kind`
(`warning` or `escalation`), `sla_hours`, `threshold_hours`, `escalated_count`
or `near_sla_count`, `escalated` or `near_sla` (up to 5 rows), `omitted_count`,
`total_stuck`, and `list_command`. When no webhook URL is set, the alert is an
email sent through Resend to `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL`,
then `FULFILLMENT_SUPPORT_EMAIL`, then the default support address. A blank
value skips to the next address.

Each alert reads the real stuck count and the oldest rows from the database.
It does not use the 50-row cap of the retry list. So a backlog of more than 50
stuck rows cannot hide rows from the warning or the escalation. The warning
still counts near-SLA rows when older rows are already past the SLA.

The email and webhook list only a count and the oldest 5 keys so a large
backlog does not make a huge payload. `omitted_count` is the count minus the
rows listed. `total_stuck` is all stuck rows, including those past the SLA.
The alert names the CLI for the full list:

```bash
npm run webhooks:retry-dead-letters -- --json
```

The retry job and the watchdog check the escalation settings on every run. A
bad setting prints `FINDING
PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID [critical]`, the audit
raises the same finding, and the run report has an `escalation_config_issues`
list. Each issue has a `key` and a `message`:

- `webhook_url`: `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL` is set
  but is not a valid http(s) URL. The alert falls back to email.
- `warning_hours`: `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS` is at
  or above the SLA. The near-SLA warning does not fire until the value is
  below the SLA.
- `alert_email`: `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL` or
  `FULFILLMENT_SUPPORT_EMAIL` is set but is not a valid email address. The
  alert falls back to the next address or the default support address.

Fix the value, then run the watchdog or the retry command to check again.

A successful send starts a 24-hour cooldown for that alert. A failed email or
webhook send starts no cooldown and is saved in `silent_failure_baseline`. The
next retry or watchdog run tries the failed send again before the cooldown
applies. On failure the process prints `FINDING
PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT` (or
`PAYPAL_WEBHOOK_DEAD_LETTER_NEAR_SLA_NOT_SENT` for the warning), the audit
raises `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT` as its own finding,
and the CLI exits 1. The run report has `escalation_warning` and
`escalation_alert` objects with `attempted`, `ok`, `reason`, `to`, and
`retrying` (true while a saved failure is retried). To retry a failed send by
hand, run `npm run webhooks:retry-dead-letters:watchdog` or
`npm run webhooks:retry-dead-letters`.

## Scheduled reconciliation fallback

Run the reconciliation job to find refunded or disputed orders that still have
live access:

```bash
npm run reconcile:refunds
```

Use `--lookback-days <n>` for a longer scan. The job can auto-revoke
confirmed findings and email support.

## Running tests against a live Postgres

Set `DATABASE_URL` to a Postgres 16 instance. The webhook claim, dead-letter
and reconciliation tests then use that database instead of PGlite:

```bash
DATABASE_URL='postgres://user:pass@host:5432/db' npm run test:webhook-claims
```

Migrations run automatically and are idempotent. Use a throwaway database.

To start a local Postgres 16 on port 55433, apply migrations and run the same
suite as CI:

```bash
npm run pg:local -- test
```

Set `PG_BIN` to the PostgreSQL 16 bin directory when `initdb` and `pg_ctl`
are not on `PATH`. Stop the server with `npm run pg:local -- stop`.

## Safety rules

- Do not delete a `PROCESSING` row while a live request may own it.
- Do not delete saved outcomes to force a retry unless you accept duplicate
  revocation and alert risk.
- After manual recovery, confirm both the queue row and `/access/<token>`.
- Keep `articles/` untracked. Do not stage or commit it.