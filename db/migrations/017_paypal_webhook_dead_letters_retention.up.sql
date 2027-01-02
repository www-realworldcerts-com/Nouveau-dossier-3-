-- Speed up deletion of old RESOLVED dead-letter rows.
CREATE INDEX IF NOT EXISTS paypal_webhook_dead_letters_resolved_idx
  ON paypal_webhook_dead_letters (resolved_at)
  WHERE status = 'RESOLVED';
