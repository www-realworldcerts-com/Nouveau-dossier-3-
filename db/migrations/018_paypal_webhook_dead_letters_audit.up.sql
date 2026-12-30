-- Record who ran a manual requeue or resolve and why, for the audit trail.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS requeued_by text,
  ADD COLUMN IF NOT EXISTS requeue_reason text,
  ADD COLUMN IF NOT EXISTS resolved_by text,
  ADD COLUMN IF NOT EXISTS resolved_reason text;
