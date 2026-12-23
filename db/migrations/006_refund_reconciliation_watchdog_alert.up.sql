-- Last time the independent refund reconciliation watchdog emailed support about
-- a stopped schedule. The watchdog uses this time for its alert cooldown, and a
-- successful scan clears it so the next outage can alert again at once.
CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog (
  job text PRIMARY KEY,
  last_alert_at timestamptz NOT NULL
);
