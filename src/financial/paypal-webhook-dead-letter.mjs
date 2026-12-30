/**
 * Durable dead letter store for failed PayPal webhook revocations.
 *
 * A revocation that fails and whose support alert also fails used to rely on a
 * PayPal webhook replay. This store keeps the full event so a retry job can
 * run the revocation again without a replay.
 */

function shortError(value) {
  if (value == null) return null;
  const text = String(value?.message ?? value).trim();
  return text ? text.slice(0, 300) : null;
}

export function postgresWebhookDeadLetterStore(pg) {
  return {
    async record({
      deadLetterKey,
      eventId = null,
      eventType = 'UNKNOWN',
      payload,
      reason,
      error = null,
      alert = null
    }) {
      const key = String(deadLetterKey ?? '').trim();
      if (!key) return false;
      await pg.query(
        `INSERT INTO paypal_webhook_dead_letters
           (dead_letter_key, event_id, event_type, payload,
            failure_reason, failure_error, alert_reason, alert_error, attempts, status)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, 1, 'PENDING')
         ON CONFLICT (dead_letter_key) DO UPDATE
            SET event_id = EXCLUDED.event_id,
                event_type = EXCLUDED.event_type,
                payload = EXCLUDED.payload,
                failure_reason = EXCLUDED.failure_reason,
                failure_error = EXCLUDED.failure_error,
                alert_reason = EXCLUDED.alert_reason,
                alert_error = EXCLUDED.alert_error,
                attempts = paypal_webhook_dead_letters.attempts + 1,
                status = 'PENDING',
                resolved_outcome = NULL,
                resolved_at = NULL,
                stuck_reason = NULL,
                stuck_at = NULL,
                updated_at = now()`,
        [
          key,
          eventId,
          String(eventType ?? 'UNKNOWN'),
          JSON.stringify(payload ?? {}),
          String(reason ?? 'UNKNOWN'),
          shortError(error),
          alert?.reason ? String(alert.reason) : null,
          shortError(alert?.error ?? null)
        ]
      );
      return true;
    },

    async counts() {
      const result = await pg.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'STUCK')::int AS stuck
           FROM paypal_webhook_dead_letters
          WHERE status IN ('PENDING', 'STUCK')`
      );
      return {
        pending: Number(result?.rows?.[0]?.pending ?? 0),
        stuck: Number(result?.rows?.[0]?.stuck ?? 0)
      };
    },

    async listPending({ limit = 10 } = {}) {
      const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
      const result = await pg.query(
        `SELECT dead_letter_key, event_id, event_type, payload, failure_reason, attempts, created_at
           FROM paypal_webhook_dead_letters
          WHERE status = 'PENDING'
          ORDER BY created_at ASC
          LIMIT $1`,
        [max]
      );
      return result?.rows ?? [];
    },

    async listStuck({ limit = 50 } = {}) {
      const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 50;
      const result = await pg.query(
        `SELECT dead_letter_key, failure_reason, attempts, stuck_reason, stuck_at, created_at
           FROM paypal_webhook_dead_letters
          WHERE status = 'STUCK'
          ORDER BY stuck_at ASC NULLS FIRST, created_at ASC
          LIMIT $1`,
        [max]
      );
      return result?.rows ?? [];
    },

    async attemptCount(deadLetterKey) {
      const result = await pg.query(
        `SELECT attempts FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1`,
        [String(deadLetterKey)]
      );
      return Number(result?.rows?.[0]?.attempts ?? 0);
    },

    async markStuck(deadLetterKey, reason = 'MAX_ATTEMPTS') {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET status = 'STUCK',
                stuck_reason = $2,
                stuck_at = now(),
                updated_at = now()
          WHERE dead_letter_key = $1 AND status = 'PENDING'`,
        [String(deadLetterKey), String(reason)]
      );
    },

    async resolve(deadLetterKey, outcome) {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET status = 'RESOLVED',
                resolved_outcome = $2,
                resolved_at = now(),
                updated_at = now()
          WHERE dead_letter_key = $1 AND status IN ('PENDING', 'STUCK')`,
        [String(deadLetterKey), String(outcome ?? 'UNKNOWN')]
      );
    },

    async noteFailure(deadLetterKey, { reason, error = null } = {}) {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET failure_reason = $2,
                failure_error = $3,
                attempts = attempts + 1,
                updated_at = now()
          WHERE dead_letter_key = $1 AND status = 'PENDING'`,
        [String(deadLetterKey), String(reason ?? 'UNKNOWN'), shortError(error)]
      );
    }
  };
}

export async function pendingPaypalWebhookDeadLetterCount(env = process.env) {
    try {
        const { getPostgresClient } = await import('../data/postgres-store.mjs');
        const pg = await getPostgresClient(env);
        if (!pg) return { available: false, pending: null, stuck: null, error: null };
        const store = postgresWebhookDeadLetterStore(pg);
        const { pending, stuck } = await store.counts();
        return { available: true, pending, stuck, error: null };
    } catch (error) {
        return { available: false, pending: null, stuck: null, error: String(error?.message ?? error).slice(0, 200) };
    }
}
