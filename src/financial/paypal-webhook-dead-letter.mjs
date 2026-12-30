/**
 * Durable dead letter store for failed PayPal webhook revocations.
 *
 * A revocation that fails and whose support alert also fails used to rely on a
 * PayPal webhook replay. This store keeps the event fields a retry needs so a
 * retry job can run the revocation again without a replay. Other payload
 * fields, such as buyer details, are removed before the row is saved.
 */
import { isDeepStrictEqual } from 'node:util';

function shortError(value) {
  if (value == null) return null;
  const text = String(value?.message ?? value).trim();
  return text ? text.slice(0, 300) : null;
}

function auditFields({ owner, reason } = {}) {
  const by = String(owner ?? '').trim();
  const why = String(reason ?? '').trim();
  if (!by) throw new Error('Owner actions need an owner.');
  if (!why) throw new Error('Owner actions need a reason.');
  return { by, why };
}

function pickAmount(amount) {
  if (!amount || typeof amount !== 'object') return undefined;
  const out = {};
  for (const key of ['value', 'currency_code', 'currency']) {
    if (amount[key] !== undefined) out[key] = amount[key];
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Keep only the webhook fields that a dead-letter retry needs. The retry runs
 * through the normal revocation handler, which reads these fields and no
 * others. Buyer details and free-text fields are removed.
 */
export function redactWebhookPayload(payload) {
  const evt = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const out = {};
  for (const key of ['id', 'event_type', 'create_time']) {
    if (evt[key] !== undefined) out[key] = evt[key];
  }
  const resource = evt.resource;
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return out;
  const kept = {};
  for (const key of ['id', 'dispute_id', 'seller_transaction_id']) {
    if (resource[key] !== undefined) kept[key] = resource[key];
  }
  for (const key of ['amount', 'dispute_amount']) {
    const amount = pickAmount(resource[key]);
    if (amount) kept[key] = amount;
  }
  const total = pickAmount(resource.seller_payable_breakdown?.total_refunded_amount);
  if (total) kept.seller_payable_breakdown = { total_refunded_amount: total };
  if (resource.dispute_outcome?.outcome_code !== undefined) {
    kept.dispute_outcome = { outcome_code: resource.dispute_outcome.outcome_code };
  }
  if (Array.isArray(resource.disputed_transactions)) {
    kept.disputed_transactions = resource.disputed_transactions.map((transaction) => {
      const entry = {};
      if (transaction?.seller_transaction_id !== undefined) {
        entry.seller_transaction_id = transaction.seller_transaction_id;
      }
      const amount = pickAmount(transaction?.seller_amount);
      if (amount) entry.seller_amount = amount;
      return entry;
    });
  }
  const orderId = resource.supplementary_data?.related_ids?.order_id;
  if (orderId !== undefined) kept.supplementary_data = { related_ids: { order_id: orderId } };
  if (Array.isArray(resource.links)) {
    kept.links = resource.links
      .filter((link) => link && typeof link === 'object' && link.rel !== undefined && link.href !== undefined)
      .map((link) => ({ rel: link.rel, href: link.href }));
  }
  out.resource = kept;
  return out;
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
                resolved_by = NULL,
                resolved_reason = NULL,
                stuck_reason = NULL,
                stuck_at = NULL,
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = now()`,
        [
          key,
          eventId,
          String(eventType ?? 'UNKNOWN'),
          JSON.stringify(redactWebhookPayload(payload ?? {})),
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
            AND (lease_expires_at IS NULL OR lease_expires_at < now())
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

    async claim(deadLetterKey, owner, leaseMs = 5 * 60000) {
      const result = await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET lease_owner = $2,
                lease_expires_at = now() + ($3::double precision * interval '1 millisecond'),
                updated_at = now()
          WHERE dead_letter_key = $1
            AND status = 'PENDING'
            AND (lease_expires_at IS NULL OR lease_expires_at < now())
          RETURNING dead_letter_key`,
        [String(deadLetterKey), String(owner), leaseMs]
      );
      return (result?.rows?.length ?? 0) > 0;
    },

    async releaseLease(deadLetterKey, owner) {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = now()
          WHERE dead_letter_key = $1 AND lease_owner = $2`,
        [String(deadLetterKey), String(owner)]
      );
    },

    async markStuck(deadLetterKey, reason = 'MAX_ATTEMPTS') {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET status = 'STUCK',
                stuck_reason = $2,
                stuck_at = now(),
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = now()
          WHERE dead_letter_key = $1 AND status = 'PENDING'`,
        [String(deadLetterKey), String(reason)]
      );
    },

    async resolve(deadLetterKey, outcome, audit = {}) {
      const { by, why } = auditFields(audit);
      const result = await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET status = 'RESOLVED',
                resolved_outcome = $2,
                resolved_by = $3,
                resolved_reason = $4,
                resolved_at = now(),
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = now()
          WHERE dead_letter_key = $1 AND status IN ('PENDING', 'STUCK')
          RETURNING dead_letter_key`,
        [String(deadLetterKey), String(outcome ?? 'UNKNOWN'), by, why]
      );
      return (result?.rows?.length ?? 0) > 0;
    },

    async requeue(deadLetterKey, { maxRequeues = 3, cooldownMs = 360 * 60000, ...audit } = {}) {
      // Give the row a fresh attempts and age window so the retry job will
      // try it again after an operator fixed the cause. Stop repeated manual
      // requeues with a count limit and a cooldown since the last requeue.
      const { by, why } = auditFields(audit);
      const key = String(deadLetterKey);
      const result = await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET status = 'PENDING',
                attempts = 0,
                stuck_reason = NULL,
                stuck_at = NULL,
                created_at = now(),
                updated_at = now(),
                requeue_count = requeue_count + 1,
                requeued_at = now(),
                requeued_by = $4,
                requeue_reason = $5,
                lease_owner = NULL,
                lease_expires_at = NULL
          WHERE dead_letter_key = $1 AND status = 'STUCK'
            AND requeue_count < $2
            AND (requeued_at IS NULL OR requeued_at <= now() - ($3::double precision * interval '1 millisecond'))
          RETURNING requeue_count`,
        [key, maxRequeues, cooldownMs, by, why]
      );
      if (result?.rows?.length > 0) {
        return { ok: true, requeueCount: Number(result.rows[0].requeue_count) };
      }
      const row = (await pg.query(
        `SELECT status, requeue_count,
                CASE WHEN requeued_at IS NULL THEN 0 ELSE
                  GREATEST(CEIL(EXTRACT(EPOCH FROM
                    (requeued_at + ($2::double precision * interval '1 millisecond') - now()))), 0)::int
                END AS cooldown_left_seconds
           FROM paypal_webhook_dead_letters
          WHERE dead_letter_key = $1`,
        [key, cooldownMs]
      ))?.rows?.[0];
      if (!row || row.status !== 'STUCK') return { ok: false, reason: 'NOT_STUCK' };
      const requeueCount = Number(row.requeue_count ?? 0);
      if (requeueCount >= maxRequeues) {
        return { ok: false, reason: 'MAX_REQUEUES', requeueCount, maxRequeues };
      }
      // The guarded update failed while the row is STUCK and below the limit,
      // so the cooldown blocked it. Keep at least 1 second in case the cooldown
      // ends between the update and this read.
      const cooldownSeconds = Math.max(1, Number(row.cooldown_left_seconds ?? 0));
      return { ok: false, reason: 'COOLDOWN', cooldownSeconds };
    },

    /**
     * Remove old RESOLVED rows and redact payloads to the fields a retry
     * needs. RESOLVED rows no longer need a payload, so it becomes empty.
     */
    async cleanup({ retentionDays = 90, batchSize = 500 } = {}) {
      const days = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0
        ? Number(retentionDays)
        : 90;
      const deleted = (await pg.query(
        `DELETE FROM paypal_webhook_dead_letters
          WHERE status = 'RESOLVED'
            AND resolved_at IS NOT NULL
            AND resolved_at < now() - ($1::double precision * interval '1 day')
          RETURNING dead_letter_key`,
        [days]
      ))?.rows ?? [];
      let redacted = 0;
      let after = '';
      for (;;) {
        const rows = (await pg.query(
          `SELECT dead_letter_key, status, payload
             FROM paypal_webhook_dead_letters
            WHERE dead_letter_key > $1
            ORDER BY dead_letter_key
            LIMIT $2`,
          [after, batchSize]
        ))?.rows ?? [];
        if (!rows.length) break;
        for (const row of rows) {
          const next = row.status === 'RESOLVED' ? {} : redactWebhookPayload(row.payload);
          if (!isDeepStrictEqual(next, row.payload)) {
            await pg.query(
              `UPDATE paypal_webhook_dead_letters
                  SET payload = $2::jsonb,
                      updated_at = now()
                WHERE dead_letter_key = $1`,
              [row.dead_letter_key, JSON.stringify(next)]
            );
            redacted += 1;
          }
          after = row.dead_letter_key;
        }
        if (rows.length < batchSize) break;
      }
      return { deleted: deleted.length, redacted, retention_days: days };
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

const RETRY_RUN_NAME = 'paypal_webhook_dead_letter_retry';

/** Record that the dead-letter retry job completed a run at `at`. */
export async function recordDeadLetterRetryRun(pg, at = new Date()) {
  const iso = new Date(at).toISOString();
  await pg.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (name) DO UPDATE
        SET value = EXCLUDED.value,
            updated_at = now()`,
    [RETRY_RUN_NAME, JSON.stringify({ at: iso })]
  );
  return iso;
}

export const BACKLOG_ALERT_NAME = 'paypal_webhook_dead_letter_backlog_alert';

/** Read a saved pending alert failure, if the last email did not go out. */
export async function readPendingAlertFailure(pg, name) {
  const result = await pg.query(
    'SELECT value FROM silent_failure_baseline WHERE name = $1',
    [name]
  );
  const value = result?.rows?.[0]?.value;
  return value && typeof value === 'object' ? value : null;
}

/** Save or clear a pending alert failure. */
export async function writePendingAlertFailure(pg, name, value) {
  if (value == null) {
    await pg.query('DELETE FROM silent_failure_baseline WHERE name = $1', [name]);
    return;
  }
  await pg.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (name) DO UPDATE
        SET value = EXCLUDED.value,
            updated_at = now()`,
    [name, JSON.stringify(value)]
  );
}

// Backwards-compatible names used by the retry flow.
export const readBacklogAlertFailure = (pg) => readPendingAlertFailure(pg, BACKLOG_ALERT_NAME);
export const writeBacklogAlertFailure = (pg, value) => writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, value);

async function readDeadLetterRetryRun(pg) {
  const result = await pg.query(
    'SELECT value FROM silent_failure_baseline WHERE name = $1',
    [RETRY_RUN_NAME]
  );
  const at = result?.rows?.[0]?.value?.at;
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function pendingPaypalWebhookDeadLetterCount(env = process.env) {
    try {
        const { getPostgresClient } = await import('../data/postgres-store.mjs');
        const pg = await getPostgresClient(env);
        if (!pg) return { available: false, pending: null, stuck: null, last_retry_at: null, error: null };
        const store = postgresWebhookDeadLetterStore(pg);
        const [{ pending, stuck }, lastRetryAt] = await Promise.all([
            store.counts(),
            readDeadLetterRetryRun(pg)
        ]);
        return { available: true, pending, stuck, last_retry_at: lastRetryAt, error: null };
    } catch (error) {
        return { available: false, pending: null, stuck: null, last_retry_at: null, error: String(error?.message ?? error).slice(0, 200) };
    }
}
