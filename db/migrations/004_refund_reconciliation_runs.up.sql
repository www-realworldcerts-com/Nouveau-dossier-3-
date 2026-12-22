-- Last successful scheduled refund reconciliation scan. The next run alerts
-- support when this timestamp is too old or the gap exceeds the lookback window.
CREATE TABLE IF NOT EXISTS refund_reconciliation_runs (
  job text PRIMARY KEY,
  last_success_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
