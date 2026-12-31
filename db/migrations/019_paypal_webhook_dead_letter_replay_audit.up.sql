-- Keep the last replay on the dead-letter row for a fast read, and keep the
-- full replay history in a separate audit table.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS replayed_by text,
  ADD COLUMN IF NOT EXISTS replayed_at timestamptz,
  ADD COLUMN IF NOT EXISTS replay_result text;

CREATE TABLE IF NOT EXISTS paypal_webhook_dead_letter_replays (
  id bigserial PRIMARY KEY,
  dead_letter_key text NOT NULL REFERENCES paypal_webhook_dead_letters (dead_letter_key) ON DELETE CASCADE,
  replayed_by text NOT NULL,
  replayed_at timestamptz NOT NULL,
  result text NOT NULL
);
CREATE INDEX IF NOT EXISTS paypal_webhook_dead_letter_replays_key_idx
  ON paypal_webhook_dead_letter_replays (dead_letter_key);
