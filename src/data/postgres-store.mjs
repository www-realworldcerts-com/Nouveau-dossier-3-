import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Postgres store for the checkout order record.
 *
 * The JSON ledger keeps its place on a single host, but it cannot show one
 * order to two instances and it has no unique constraint. This store is the
 * shared record: one row per signed checkout quote, written before PayPal is
 * asked to create the order.
 *
 * The driver is loaded only when a URL is set, so a host without a database
 * never needs `pg` installed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMA_FILE = path.resolve(here, '..', '..', 'db', 'schema.sql');

export function postgresUrlFromEnv(env = process.env) {
  return String(env.DATABASE_URL || '').trim() || null;
}

export function readSchemaSql(file = DEFAULT_SCHEMA_FILE) {
  return fs.readFileSync(file, 'utf8');
}

export async function createPostgresPool(url = postgresUrlFromEnv()) {
  const { default: pg } = await import('pg');
  // `pg` reads sslmode from the URL; only "disable" needs a word here.
  return new pg.Pool({ connectionString: url, ssl: /sslmode=disable/i.test(url) ? false : undefined });
}

/**
 * The store over an injected client (a `pg` pool or a test fake). It never
 * opens a connection itself, so it is testable without a database.
 */
export function createPostgresStore({ client } = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('createPostgresStore requires a client with query()');
  }
  const query = (text, params) => client.query(text, params);

  return {
    /** Apply db/schema.sql. Safe on every boot: every statement is IF NOT EXISTS. */
    async ensureSchema() {
      await query(readSchemaSql());
    },

    /**
     * Write the order before PayPal is called. The quote id is unique, so a
     * retry writes nothing and never creates a second order.
     */
    async beginOrder({ quoteId, productId, amountCents, currency, requestId = null }) {
      await query(
        `INSERT INTO orders (quote_id, product_id, amount_cents, currency, request_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (quote_id) DO NOTHING`,
        [String(quoteId), String(productId), Number(amountCents), String(currency).toUpperCase(), requestId]
      );
    },

    /** Attach the provider order id once PayPal has created the order. */
    async markOrderCreated({ quoteId, providerOrderId }) {
      await query(
        `UPDATE orders
            SET provider_order_id = $2, status = 'created', updated_at = now()
          WHERE quote_id = $1`,
        [String(quoteId), String(providerOrderId)]
      );
    }
  };
}
