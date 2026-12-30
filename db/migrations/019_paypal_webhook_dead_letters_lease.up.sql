-- Per-row lease so two retry workers cannot process the same dead letter
-- at once. The lease expires on its own if a worker dies mid-run.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;

CREATE INDEX IF NOT EXISTS paypal_webhook_dead_letters_lease_idx
  ON paypal_webhook_dead_letters (lease_expires_at)
  WHERE status = 'PENDING';