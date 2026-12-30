-- A pending dead letter that reaches its attempts cap or age limit is marked
-- STUCK and is no longer retried. Keep the reason and time for the operator.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS stuck_reason text,
  ADD COLUMN IF NOT EXISTS stuck_at timestamptz;
