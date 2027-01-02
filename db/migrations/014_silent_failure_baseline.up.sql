-- Baselines shared by CI and local runs. Each row is one named JSON value,
-- such as the last PayPal webhook failure counters the audit saw.
CREATE TABLE IF NOT EXISTS silent_failure_baseline (
  name       text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
