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

export const REQUIRED_STORAGE_TABLES = Object.freeze([
  'orders',
  'ledger_entries',
  'fulfillment_queue',
  'webhook_receipts',
  'schema_migrations'
]);

export function postgresUrlFromEnv(env = process.env) {
  return String(env.DATABASE_URL || '').trim() || null;
}

export async function createPostgresPool(url = postgresUrlFromEnv()) {
  const { default: pg } = await import('pg');
  // `pg` reads sslmode from the URL; only "disable" needs a word here.
  return new pg.Pool({ connectionString: url, ssl: /sslmode=disable/i.test(url) ? false : undefined });
}

let poolFactory = createPostgresPool;

/** Replace the pool factory in tests. Production uses createPostgresPool. */
export function setPostgresPoolFactory(factory) {
  poolFactory = typeof factory === 'function' ? factory : createPostgresPool;
}

export async function openPostgresPool(url = postgresUrlFromEnv()) {
  return poolFactory(url);
}

const sharedClients = new Map();

/**
 * One pooled client per database URL. Adapters for the ledger, queue, and
 * webhook registry share this client so a deploy uses one connection pool.
 * Apply the schema separately with `npm run db:migrate`.
 */
export async function getPostgresClient(env = process.env) {
  const url = postgresUrlFromEnv(env);
  if (!url) return null;
  if (sharedClients.has(url)) return sharedClients.get(url);

  const pending = (async () => openPostgresPool(url))();
  sharedClients.set(url, pending);
  pending.catch(() => {
    if (sharedClients.get(url) === pending) sharedClients.delete(url);
  });
  return pending;
}

/**
 * True when the client hands out connections (a pool), not a single
 * connection. A `pg` PoolClient also has `connect()`, so asking for a
 * connection from it throws "Client has already been connected". A pool has
 * no `release()`, while a checked-out connection does.
 */
export function isConnectionPool(client) {
  return Boolean(client && typeof client.connect === 'function' && typeof client.release !== 'function');
}

/** Run work in one transaction on a pooled or injected client. */
export async function withPostgresTransaction(client, work) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('withPostgresTransaction requires a client with query()');
  }
  const ownsConnection = isConnectionPool(client);
  const connection = ownsConnection ? await client.connect() : client;
  try {
    await connection.query('BEGIN');
    const result = await work(connection);
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    try { await connection.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    if (ownsConnection) connection.release?.();
  }
}

/** Close every cached pool and clear the cache. */
export async function closePostgresClients() {
  const pending = [...sharedClients.values()];
  sharedClients.clear();
  await Promise.all(pending.map(async (clientPromise) => {
    try {
      const client = await clientPromise;
      await client?.end?.();
    } catch {
      // A client that failed to open has nothing to close.
    }
  }));
}

/** Test helper: clear cached clients after replacing the pool factory. */
export function resetPostgresRuntimeForTests() {
  sharedClients.clear();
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
    /** Confirm the shared checkout tables exist in the connected database. */
    async checkStorageReadiness() {
      const required = [...REQUIRED_STORAGE_TABLES];
      const present = [];
      const missing = [];
      for (const table of required) {
        try {
          await query(`SELECT 1 FROM ${table} LIMIT 0`);
          present.push(table);
        } catch (error) {
          // Only PostgreSQL's undefined_table means the table is absent. A
          // refused connection or timeout must surface as STORAGE_CHECK_FAILED,
          // not as a schema that needs migrating.
          if (error?.code !== '42P01') throw error;
          missing.push(table);
        }
      }
      return {
        ok: missing.length === 0,
        ready: missing.length === 0,
        required,
        present,
        missing
      };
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
