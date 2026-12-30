-- Track manual requeues so the owner command can stop repeated retries of the
-- same row with a count limit and a cooldown.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS requeue_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS requeued_at timestamptz;
