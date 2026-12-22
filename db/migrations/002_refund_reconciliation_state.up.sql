-- Last alerted event timestamp per refund reconciliation finding, so a
-- persistent live-access finding is not emailed on every scheduled run.
CREATE TABLE IF NOT EXISTS refund_reconciliation_state (
  fingerprint   text PRIMARY KEY,
  last_event_at timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
