-- Store the PayPal dispute status and outcome so a saved finding and a later
-- reminder show why a closed or seller-won dispute was not auto-revoked.
ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS dispute_status text,
  ADD COLUMN IF NOT EXISTS dispute_outcome text;
