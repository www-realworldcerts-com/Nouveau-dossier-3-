import { getPostgresClient } from '../data/postgres-store.mjs';

const BASELINE_NAME = 'paypal_webhook_metrics';

async function resolveClient(client, env) {
  if (client) return client;
  try {
    return await getPostgresClient(env);
  } catch {
    return null;
  }
}

/**
 * Last PayPal webhook failure counters seen by the silent-failure audit.
 * Stored in Postgres so a fresh CI checkout and a local run compare against
 * the same baseline. Returns null when Postgres is not configured.
 */
export async function loadWebhookMetricsBaseline({ env = process.env, client = null } = {}) {
  const pg = await resolveClient(client, env);
  if (!pg) return null;
  try {
    const result = await pg.query(
      'SELECT value FROM silent_failure_baseline WHERE name = $1',
      [BASELINE_NAME]
    );
    const value = result?.rows?.[0]?.value;
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Save the baseline so the next audit compares against this reading. */
export async function saveWebhookMetricsBaseline(baseline, { env = process.env, client = null } = {}) {
  const pg = await resolveClient(client, env);
  if (!pg) return false;
  try {
    await pg.query(
      `INSERT INTO silent_failure_baseline (name, value, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (name) DO UPDATE
          SET value = EXCLUDED.value,
              updated_at = now()`,
      [BASELINE_NAME, JSON.stringify(baseline)]
    );
    return true;
  } catch (error) {
    process.stderr.write(
      `silent-failure: could not save webhook metrics baseline: ${error?.message ?? error}\n`
    );
    return false;
  }
}
