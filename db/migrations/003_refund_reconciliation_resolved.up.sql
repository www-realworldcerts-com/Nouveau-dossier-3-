-- Explicit resolution marker for live-access findings. Unresolved findings are
-- reminded after the alert cooldown; resolving one stops the reminder.
ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
