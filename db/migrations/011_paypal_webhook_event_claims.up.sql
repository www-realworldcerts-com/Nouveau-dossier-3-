-- Claim owners and claim times let a stopped PROCESSING claim expire and be
-- recovered without letting the old request complete or release the new claim.
ALTER TABLE paypal_webhook_events
  ADD COLUMN IF NOT EXISTS claim_owner text;
ALTER TABLE paypal_webhook_events
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
UPDATE paypal_webhook_events
   SET claimed_at = recorded_at
 WHERE outcome = 'PROCESSING' AND claimed_at IS NULL;
