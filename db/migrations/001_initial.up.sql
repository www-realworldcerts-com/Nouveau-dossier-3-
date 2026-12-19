-- Postgres schema for the checkout order record and durable checkout storage.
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

-- One row per money entry. entry_key is the stable id used by callers.
CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_key    text PRIMARY KEY,
  order_id     text,
  channel      text NOT NULL,
  kind         text NOT NULL,
  amount_cents bigint NOT NULL DEFAULT 0,
  currency     char(3) NOT NULL,
  status       text NOT NULL DEFAULT 'COMPLETED',
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- One revenue row and one fulfillment prepayment row per order.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_one_revenue_per_order
  ON ledger_entries (order_id) WHERE kind = 'order_revenue';
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_one_prepayment_per_order
  ON ledger_entries (order_id) WHERE kind = 'fulfillment_prepayment';

-- One row per order in the fulfillment queue.
CREATE TABLE IF NOT EXISTS fulfillment_queue (
  order_id          text PRIMARY KEY,
  capture_id        text,
  status            text NOT NULL DEFAULT 'PENDING_DELIVERY',
  payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz,
  last_reason       text,
  last_attempt_at   timestamptz,
  last_skip_at      timestamptz,
  last_skip_reason  text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One row per verified webhook. psp_id is the stable key.
CREATE TABLE IF NOT EXISTS webhook_receipts (
  psp_id          text PRIMARY KEY,
  provider        text NOT NULL DEFAULT 'paypal',
  event_id        text,
  transmission_id text,
  amount_cents    bigint,
  currency        char(3),
  verified_at     timestamptz NOT NULL DEFAULT now(),
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_receipts_event_id_idx
  ON webhook_receipts (event_id);
CREATE INDEX IF NOT EXISTS webhook_receipts_transmission_id_idx
  ON webhook_receipts (transmission_id);

-- Tracks which schema version is applied. One row per applied migration.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);