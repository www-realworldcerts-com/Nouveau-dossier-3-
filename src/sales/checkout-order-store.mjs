import {
  createPostgresPool,
  createPostgresStore,
  postgresUrlFromEnv
} from '../data/postgres-store.mjs';

/**
 * The Postgres order store for checkout, or null when no database is set.
 *
 * A host without `DATABASE_URL` keeps the JSON path untouched. A host with it
 * connects once, applies the schema once, and reuses the store.
 */
let storePromise = null;

export function getCheckoutOrderStore(env = process.env) {
  const url = postgresUrlFromEnv(env);
  if (!url) return Promise.resolve(null);
  if (storePromise) return storePromise;

  storePromise = (async () => {
    const store = createPostgresStore({ client: await createPostgresPool(url) });
    await store.ensureSchema();
    return store;
  })();

  // Do not cache a failed connection: a later request may succeed.
  storePromise.catch(() => {
    storePromise = null;
  });
  return storePromise;
}
