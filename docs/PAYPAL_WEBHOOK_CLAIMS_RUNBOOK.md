# PayPal Webhook Dedupe and Support Alert Runbook

Use this runbook when a verified PayPal refund, capture reversal or dispute
webhook cannot revoke access or send its support alert.

## Store

Dedupe keys live in the Postgres table `paypal_webhook_events`. This store is
used on Vercel and locally when `DATABASE_URL` is set. Run `npm run db:migrate`
before using it. Migration 010 creates the table.

When `DATABASE_URL` is not set, the local file store uses the same claim API
and behavior. It keeps claims and saved outcomes beside the fulfillment queue
file. Both stores block a repeat claim while a row or claim exists, and both
save or release the claim in the same way.

## Dedupe lifecycle

1. A verified webhook inserts a dedupe key before revocation or alert.
2. The key is the refund ID, dispute ID, capture ID or order ID when one is
   available. The event ID is used only as a fallback.
3. The row starts with outcome `PROCESSING`.
4. If revocation succeeds, or the support alert succeeds, the row is saved
   with that outcome.
5. If the alert fails, the row is deleted so a retry can act.
6. A repeat or concurrent webhook with the same key returns `ALREADY_PROCESSED`
   without a second revocation, email or support alert.

## Findings

- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_FAILED [warning]`: the event store
  could not be claimed. The webhook continues without event dedupe.
- `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning]`: the outcome
  could not be saved. The row is released for retry.
- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_NOT_RELEASED [critical]`: a failed
  claim could not be released. A repeat webhook may skip the event.
- `FINDING ACCESS_NOT_REVOKED [critical]`: revocation did not write a
  `REFUNDED` queue row.
- `FINDING ACCESS_REVOCATION_ALERT_NOT_SENT [critical]`: support was not
  emailed about the failed revocation.
- `FINDING PAYPAL_WEBHOOK_STUCK_CHECK_FAILED [warning]`: the reconciliation
  job could not read the claim store to check for stuck `PROCESSING` rows.

## Inspect dedupe rows

List stuck rows:

```sql
SELECT event_id, outcome, recorded_at
FROM paypal_webhook_events
WHERE outcome = 'PROCESSING'
ORDER BY recorded_at;
```

List saved outcomes for one key:

```sql
SELECT event_id, outcome, recorded_at
FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
ORDER BY recorded_at;
```

## Stuck PROCESSING reconciliation alert

The scheduled reconciliation job also checks for webhook claims that stayed
in `PROCESSING` for too long. This check runs in both stores:

- Postgres: rows in `paypal_webhook_events` with outcome `PROCESSING`, using
  the row `recorded_at` time and the database clock.
- Local file store: claim files in `<queue file>.webhook-events.claims`, using
  the `claimed_at` time in the file or the file modified time.

A claim is stuck when its age is at least the threshold. The default is
15 minutes. Set `PAYPAL_WEBHOOK_STUCK_PROCESSING_MS` to change it in
milliseconds. For example, `900000` is 15 minutes.

When a stuck claim is found, the job emails support with the subject
`ACTION REQUIRED: <n> PayPal webhook event stuck in PROCESSING`. The email
lists each event ID and its claim time. The report includes
`stuck_webhook_event_count`, `stuck_webhook_events`, and
`stuck_webhook_alert`. With `--no-alert`, the report still lists stuck claims
but sends no email.

The job also reclaims expired `PROCESSING` claims older than the lease, so a
retry can act without manual cleanup. The report includes
`reclaimed_webhook_event_count` and `reclaimed_webhook_events`.

## Recover a stuck row

A stuck claim blocks retries for its event ID. First check the webhook logs to
confirm that no live request still owns it. Remove it only when no live
request owns it.

For Postgres:

```sql
DELETE FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
  AND outcome = 'PROCESSING';
```

For the local file store, find the claim file whose JSON `event_id` matches
the stuck key and delete that `.claim` file in
`<queue file>.webhook-events.claims`. The file name is the SHA-256 hash of the
event ID with `.claim` added.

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
5. If the row was released, replay the webhook after the release. If the row
   was saved, do not replay it; the saved outcome will make the webhook return
   `ALREADY_PROCESSED`.
6. Send or resend the support email by hand if Resend is still failing.
7. Mark the finding resolved when reminders should stop:

```bash
npm run reconcile:refunds -- --resolve order:<ORDER_ID>
```

## Scheduled reconciliation fallback

Run the reconciliation job to find refunded or disputed orders that still have
live access:

```bash
npm run reconcile:refunds
```

Use `--lookback-days <n>` for a longer scan. The job can auto-revoke
confirmed findings and email support.

## Safety rules

- Do not delete a `PROCESSING` row while a live request may own it.
- Do not delete saved outcomes to force a retry unless you accept duplicate
  revocation and alert risk.
- After manual recovery, confirm both the queue row and `/access/<token>`.
- Keep `articles/` untracked. Do not stage or commit it.