# PayPal Webhook Claim and Support Alert Runbook

Use this runbook when a verified PayPal refund, capture reversal or dispute
webhook leaves a claim in `PROCESSING`, or when access revocation or its support
alert fails.

## Stores

The webhook uses one of two stores. Check the deployment first.

- Postgres: used on Vercel, or locally when `DATABASE_URL` is set and
  `FULFILLMENT_QUEUE_FILE` is empty. Claims live in
  `paypal_webhook_events`.
- File store: used in local development. The queue file is
  `$FULFILLMENT_QUEUE_FILE`, or `logs/fulfillment_queue.log` by default.
  Saved outcomes are in `<queue file>.webhook-events.json`.
  Claim files are in `<queue file>.webhook-events.claims/`.

Run `npm run db:migrate` before using the Postgres claim columns. Migration 011
adds `claim_owner` and `claimed_at`.

## Claim lifecycle

1. A verified webhook claims a dedupe key before revocation or alert.
2. The key is the refund ID, dispute ID, capture ID or order ID when one is
   available. The event ID is used only as a fallback.
3. The claim starts as `PROCESSING`.
4. If revocation succeeds, or the support alert succeeds, the claim is saved
   with that outcome.
5. If the alert fails, the claim is released so a retry can act.
6. A `PROCESSING` claim older than the TTL can be recovered. The default TTL is
   15 minutes. Set `PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS` to change it.
7. A live claim is not displaced.

## Findings

- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED [warning]`: a request took
  over an expired `PROCESSING` claim.
- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_LOST [warning]`: an older request could
  not save or release because a newer claim owns the event.
- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_FAILED [warning]`: the event store could
  not be claimed. The webhook continues without event dedupe.
- `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning]`: the outcome
  could not be saved. The claim is released for retry.
- `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_NOT_RELEASED [critical]`: a failed
  claim could not be released. A repeat webhook may skip the event.
- `FINDING ACCESS_NOT_REVOKED [critical]`: revocation did not write a
  `REFUNDED` queue row.
- `FINDING ACCESS_REVOCATION_ALERT_NOT_SENT [critical]`: support was not
  emailed about the failed revocation.

## Inspect Postgres claims

List stuck claims:

```sql
SELECT event_id, outcome, claim_owner, claimed_at, recorded_at
FROM paypal_webhook_events
WHERE outcome = 'PROCESSING'
ORDER BY claimed_at NULLS LAST, recorded_at;
```

List saved outcomes for one event:

```sql
SELECT event_id, outcome, recorded_at
FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
ORDER BY recorded_at;
```

A claim is expired when `claimed_at` is older than the TTL. If `claimed_at` is
null, use `recorded_at`.

## Inspect file claims

Set the queue file path first:

```bash
QUEUE="${FULFILLMENT_QUEUE_FILE:-logs/fulfillment_queue.log}"
```

List claim files:

```bash
ls -la "$QUEUE.webhook-events.claims"
```

Read saved outcomes:

```bash
cat "$QUEUE.webhook-events.json"
```

Get the claim file name for a dedupe key:

```bash
node -e "console.log(require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex') + '.claim')" "$DEDUPE_KEY"
```

## Recover a stuck or expired claim

### Postgres

1. Wait for the TTL before acting. A live claim must not be removed.
2. If the claim is expired, delete only the `PROCESSING` row:

```sql
DELETE FROM paypal_webhook_events
WHERE event_id = '<dedupe-key>'
  AND outcome = 'PROCESSING'
  AND (
        (claimed_at IS NOT NULL AND claimed_at <= now() - interval '15 minutes')
        OR (claimed_at IS NULL AND recorded_at <= now() - interval '15 minutes')
      );
```

Use the configured TTL instead of 15 minutes when it differs.
3. Replay the PayPal webhook, or wait for PayPal to retry it.
4. Confirm that the event row now has a saved outcome such as `REVOKED`,
   `PARTIAL`, `ORDER_NOT_FOUND`, or `QUEUE_WRITE_FAILED`.

### File store

1. Wait for the TTL before acting.
2. If a claim file is expired, or its saved outcome already exists, remove only
   that claim file:

```bash
rm "$QUEUE.webhook-events.claims/<hash>.claim"
```

3. Replay the PayPal webhook.
4. Confirm that `<queue file>.webhook-events.json` now has the saved outcome.

Do not delete saved outcomes unless you intend to reprocess the event and accept
duplicate revocation or alert risk.

## Failed support alerts

A failed revocation sends a support alert. The alert idempotency key is stable
for the same recipient and event ID. A retry with the same event and recipient
reuses that key.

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
5. If the claim was released, replay the webhook after the release. If the claim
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

Use `--lookback-days <n>` for a longer scan. The job can auto-revoke confirmed
findings and email support.

## Safety rules

- Do not delete a live claim. Wait for the TTL first.
- Do not delete saved outcomes to force a retry unless you accept duplicate
  revocation and alert risk.
- Do not delete a claim file whose owner belongs to a live worker.
- After manual recovery, confirm both the queue row and `/access/<token>`.
- Keep `articles/` untracked. Do not stage or commit it.
