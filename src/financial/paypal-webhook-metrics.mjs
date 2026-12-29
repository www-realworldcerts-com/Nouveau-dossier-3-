import { getPostgresClient } from '../data/postgres-store.mjs';

/**
 * Counters for the PayPal webhook claim, revocation, support alert and
 * outcome save steps. They live in Postgres so a serverless instance keeps
 * them and `/health` can report webhook failures without reading logs.
 */
export function postgresWebhookMetricsStore(pg) {
  return {
    /** Add one to each (metric, label) pair in one query. */
    async incrementMany(entries) {
      const totals = new Map();
      for (const [metric, label] of entries) {
        const metricName = String(metric ?? '').trim();
        const labelName = String(label ?? '').trim();
        if (!metricName || !labelName) continue;
        const key = `${metricName}\u0000${labelName}`;
        const row = totals.get(key);
        if (row) row[2] += 1;
        else totals.set(key, [metricName, labelName, 1]);
      }
      if (!totals.size) return;
      const rows = [...totals.values()];
      await pg.query(
        `INSERT INTO paypal_webhook_metrics (metric, label, value)
         SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[])
         ON CONFLICT (metric, label) DO UPDATE
            SET value = paypal_webhook_metrics.value + EXCLUDED.value,
                updated_at = now()`,
        [rows.map((row) => row[0]), rows.map((row) => row[1]), rows.map((row) => row[2])]
      );
    },

    async snapshot() {
      const result = await pg.query(
        'SELECT metric, label, value FROM paypal_webhook_metrics ORDER BY metric, label'
      );
      return result?.rows ?? [];
    }
  };
}

/** Current counter totals, grouped by metric, for `/health`. */
export async function webhookMetricsReport({
  env = process.env,
  client = null
} = {}) {
  let pg = client;
  if (!pg) {
    try {
      pg = await getPostgresClient(env);
    } catch {
      pg = null;
    }
  }
  if (!pg) return { available: false };
  try {
    const rows = await postgresWebhookMetricsStore(pg).snapshot();
    const report = {
      available: true,
      claim: {},
      revoke: {},
      revoke_failed: {},
      alert: {},
      save_outcome: {}
    };
    for (const row of rows) {
      const bucket = report[row.metric];
      if (bucket) bucket[row.label] = Number(row.value);
    }
    return report;
  } catch (error) {
    return { available: false, error: String(error?.message ?? error).slice(0, 200) };
  }
}
