ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz;
