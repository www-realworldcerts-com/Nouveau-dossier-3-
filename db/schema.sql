-- Postgres schema for the checkout order record.
--
-- The order row is written before PayPal is asked to create the order, so a
-- crash between the two leaves a pending order to reconcile, never a PayPal
-- order with no local record. quote_id is unique, so a retried request cannot
-- write a second order, and provider_order_id is unique, so two rows cannot
-- name the same PayPal order.

CREATE TABLE IF NOT EXISTS orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id          text NOT NULL UNIQUE,
  product_id        text NOT NULL,
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  currency          char(3) NOT NULL,
  status            text NOT NULL DEFAULT 'pending_paypal',
  provider_order_id text UNIQUE,
  request_id        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
