-- Saved PayPal refund and dispute webhook event IDs. A repeated webhook with
-- a saved event ID does not revoke access, send email or alert support again.
CREATE TABLE IF NOT EXISTS paypal_webhook_events (
  event_id     text PRIMARY KEY,
  outcome      text NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  claim_owner  text
);
