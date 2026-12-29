-- Failed PayPal webhook revocations whose support alert also failed. The full
-- event payload is kept so a retry job can run the revocation again later.
CREATE TABLE IF NOT EXISTS paypal_webhook_dead_letters (
  dead_letter_key  text PRIMARY KEY,
  event_id         text,
  event_type       text NOT NULL,
  payload          jsonb NOT NULL,
  failure_reason   text NOT NULL,
  failure_error    text,
  alert_reason     text,
  alert_error      text,
  attempts         integer NOT NULL DEFAULT 1,
  status           text NOT NULL DEFAULT 'PENDING',
  resolved_outcome text,
  resolved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS paypal_webhook_dead_letters_pending_idx
  ON paypal_webhook_dead_letters (created_at)
  WHERE status = 'PENDING';
