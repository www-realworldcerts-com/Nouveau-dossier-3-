-- Keep only the last replay on the dead-letter row. Full replay history is
-- logged by the retry job instead of stored in a separate table.
ALTER TABLE paypal_webhook_dead_letters
  ADD COLUMN IF NOT EXISTS replayed_by text,
  ADD COLUMN IF NOT EXISTS replayed_at timestamptz,
  ADD COLUMN IF NOT EXISTS replay_result text;
