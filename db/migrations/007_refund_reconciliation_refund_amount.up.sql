-- Store the refund amount and currency so a saved finding and a later reminder
-- alert show whether the refund is full or partial.
ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS refund_amount text,
  ADD COLUMN IF NOT EXISTS refund_currency text;
