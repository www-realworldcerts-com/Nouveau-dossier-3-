import { getPostgresClient } from '../data/postgres-store.mjs';

export function postgresWebhookEventStore(pg) {
  async function loadSaved(eventId) {
    const result = await pg.query(
      'SELECT outcome FROM paypal_webhook_events WHERE event_id = $1',
      [eventId]
    );
    const row = result?.rows?.[0];
    return row ? { outcome: row.outcome ?? null } : null;
  }
  return {
    get: loadSaved,

    /**
     * Insert the dedupe key as PROCESSING inside the caller's transaction. A
     * second request blocks on the primary key until the first commits or
     * rolls back, so only one request can act on a key at a time.
     */
    async claim(eventId) {
      const result = await pg.query(
        `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
         VALUES ($1, 'PROCESSING', now())
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId]
      );
      if (result?.rows?.length) return { claimed: true };
      return { claimed: false, saved: await loadSaved(eventId) };
    },

    /** Save the final outcome for the dedupe key and the raw event ID. */
    async saveOutcome(eventId, outcome, eventIdAlias = null) {
      const savedOutcome = String(outcome ?? 'UNKNOWN');
      const keys = new Set([eventId, eventIdAlias]
        .map((key) => String(key ?? '').trim())
        .filter(Boolean));
      for (const key of keys) {
        await pg.query(
          `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
           VALUES ($1, $2, now())
           ON CONFLICT (event_id) DO UPDATE
              SET outcome = EXCLUDED.outcome,
                  recorded_at = EXCLUDED.recorded_at`,
          [key, savedOutcome]
        );
      }
      return true;
    }
  };
}

export async function getSavedWebhookEventOutcome(eventId, {
  env = process.env,
  client = null
} = {}) {
  const key = String(eventId ?? '').trim();
  if (!key) return null;
  let pg = client;
  if (!pg) {
    try {
      pg = await getPostgresClient(env);
    } catch {
      pg = null;
    }
  }
  if (!pg) return null;
  const saved = await postgresWebhookEventStore(pg).get(key);
  return saved?.outcome ? String(saved.outcome) : null;
}
