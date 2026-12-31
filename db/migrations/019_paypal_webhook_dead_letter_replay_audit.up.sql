-- Audit trail for dead-letter replays: who replayed a row, when, and the result.
CREATE TABLE IF NOT EXISTS paypal_webhook_dead_letter_replays (
  id bigserial PRIMARY KEY,
  dead_letter_key text NOT NULL,
  replayed_by text NOT NULL,
  replayed_at timestamptz NOT NULL DEFAULT now(),
  result text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS paypal_webhook_dead_letter_replays_key_idx
  ON paypal_webhook_dead_letter_replays (dead_letter_key, replayed_at);

ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS replayed_by text,
  ADD COLUMN IF NOT EXISTS replayed_at timestamptz,
  ADD COLUMN IF NOT EXISTS replay_result text,
  ADD COLUMN IF NOT EXISTS last_replayed_by text,
  ADD COLUMN IF NOT EXISTS last_replayed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_replay_result text,
  ADD COLUMN IF NOT EXISTS replay_outcome text;