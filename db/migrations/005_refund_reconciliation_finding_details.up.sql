-- Finding details so an unresolved live-access finding keeps reminding after
-- the refund or dispute leaves the PayPal lookback window.
ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS order_id text,
  ADD COLUMN IF NOT EXISTS reference_id text,
  ADD COLUMN IF NOT EXISTS capture_id text,
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS kind text,
  ADD COLUMN IF NOT EXISTS refund_id text,
  ADD COLUMN IF NOT EXISTS dispute_id text;
