ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS resolved_reason text;
