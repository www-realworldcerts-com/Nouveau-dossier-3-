-- Replay audit on the dead-letter row itself: one update and one read.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS replayed_by text,
  ADD COLUMN IF NOT EXISTS replayed_at timestamptz,
  ADD COLUMN IF NOT EXISTS replay_result text;
