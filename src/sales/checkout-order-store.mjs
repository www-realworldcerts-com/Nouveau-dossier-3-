import {
  createPostgresStore,
  getPostgresClient,
  postgresUrlFromEnv,
  REQUIRED_STORAGE_TABLES
} from '../data/postgres-store.mjs';

export function getCheckoutOrderStore(env = process.env) {
  return (async () => {
    const client = await getPostgresClient(env);
    if (!client) return null;
    return createPostgresStore({ client });
  })();
}

function notReady(reason) {
  return {
    ok: false,
    ready: false,
    reason,
    required: [...REQUIRED_STORAGE_TABLES],
    present: [],
    missing: [...REQUIRED_STORAGE_TABLES]
  };
}

export async function checkCheckoutStorageReadiness(env = process.env) {
  const url = postgresUrlFromEnv(env);
  if (!url) return notReady('DATABASE_URL_NOT_CONFIGURED');
  try {
    const store = await getCheckoutOrderStore(env);
    const readiness = await store.checkStorageReadiness();
    return readiness.ok
      ? { ...readiness, reason: null }
      : { ...readiness, reason: 'STORAGE_TABLES_MISSING' };
  } catch (error) {
    process.stderr.write(`storage readiness check failed: ${error?.message ?? error}\n`);
    return notReady('STORAGE_CHECK_FAILED');
  }
}