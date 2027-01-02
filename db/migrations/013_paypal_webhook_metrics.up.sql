-- Durable counters for the PayPal webhook claim, revocation, support alert and
-- outcome save steps. Each (metric, label) row holds the total count.
CREATE TABLE IF NOT EXISTS paypal_webhook_metrics (
  metric      text NOT NULL,
  label       text NOT NULL,
  value       bigint NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (metric, label)
);
