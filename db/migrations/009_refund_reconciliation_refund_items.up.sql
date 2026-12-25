-- Store each counted refund transaction so a later scan window can add new
-- refunds without counting the overlap twice.
ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS refund_items jsonb;
