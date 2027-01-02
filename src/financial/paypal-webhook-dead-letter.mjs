/**
 * Durable dead letter store for failed PayPal webhook revocations.
 *
 * A revocation that fails and whose support alert also fails makes the route
 * return 503 so PayPal retries the webhook. This store also keeps the event
 * fields a manual retry needs when PayPal does not replay it, and a successful
 * replay resolves the row. Other payload fields, such as buyer details, are
 * removed before the row is saved.
 */
import { isDeepStrictEqual } from 'node:util';

import { DEFAULT_SUPPORT_EMAIL } from './fulfillment-service.mjs';

export const DEAD_LETTER_ESCALATION_AGE_HOURS = 24;
export const DEAD_LETTER_ESCALATION_WARNING_FRACTION = 0.75;

export function isHttpUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function nonNegativeNumber(value, fallback) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** On-call email address. Blank values fall through to the default address. */
export function escalationEmail(env = process.env) {
  const clean = (value) => String(value ?? '').trim();
  return clean(env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL) ||
    clean(env.FULFILLMENT_SUPPORT_EMAIL) ||
    DEFAULT_SUPPORT_EMAIL;
}

/**
 * Report bad escalation settings, so a typo or a warning point at or above
 * the SLA cannot quietly turn every escalation into a silent miss.
 */
export function escalationConfigIssues(env = process.env) {
  const issues = [];
  const rawWebhookUrl = String(env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL || '').trim();
  if (rawWebhookUrl && !isHttpUrl(rawWebhookUrl)) {
    issues.push({ key: 'webhook_url', message: 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL is not a valid http(s) URL; alerts fall back to email.' });
  }
  const slaHours = nonNegativeNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS, DEAD_LETTER_ESCALATION_AGE_HOURS);
  const warningHours = nonNegativeNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS, slaHours * DEAD_LETTER_ESCALATION_WARNING_FRACTION);
  if (slaHours > 0 && warningHours > 0 && warningHours >= slaHours) {
    issues.push({ key: 'warning_hours', message: `PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS (${warningHours}) must be below PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS (${slaHours}).` });
  }
  for (const name of ['PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL', 'FULFILLMENT_SUPPORT_EMAIL']) {
    const value = String(env[name] || '').trim();
    if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      issues.push({ key: 'alert_email', message: `${name} is not a valid email address.` });
    }
  }
  return issues;
}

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
                replayed_by = NULL,
                replayed_at = NULL,
                replay_result = NULL,
                next_retry_at = NULL,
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
        `SELECT
           COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
           COUNT(*) FILTER (WHERE status = 'STUCK')::int AS stuck,
           COUNT(*) FILTER (WHERE status = 'PENDING' AND next_retry_at > now())::int AS waiting_on_backoff,
           MIN(next_retry_at) FILTER (WHERE status = 'PENDING' AND next_retry_at > now()) AS next_retry_at,
           (SELECT jsonb_build_object('dead_letter_key', dead_letter_key, 'created_at', created_at)
              FROM paypal_webhook_dead_letters
             WHERE status = 'PENDING'
             ORDER BY created_at ASC
             LIMIT 1) AS oldest_pending
         FROM paypal_webhook_dead_letters
        WHERE status IN ('PENDING', 'STUCK')`
      );
      const row = result?.rows?.[0] ?? {};
      const nextMs = row.next_retry_at ? new Date(row.next_retry_at).getTime() : NaN;
      return {
        pending: Number(row.pending ?? 0),
        stuck: Number(row.stuck ?? 0),
        waitingOnBackoff: Number(row.waiting_on_backoff ?? 0),
        nextRetryAt: Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : null,
        oldestPending: row.oldest_pending ?? null
      };
    },

    async listPending({ limit = 10 } = {}) {
      const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
      const result = await pg.query(
        `SELECT dead_letter_key, event_id, event_type, payload, failure_reason, attempts, created_at
           FROM paypal_webhook_dead_letters
          WHERE status = 'PENDING'
            AND (next_retry_at IS NULL OR next_retry_at <= now())
          ORDER BY created_at ASC
          LIMIT $1`,
        [max]
      );
      return result?.rows ?? [];
    },

    /**
     * Stuck-row counts and the oldest rows for the near-SLA warning and the
     * escalation, so a large backlog is not hidden by a row cap.
     */
    async stuckNoticeSummary({ escalationCutoff = null, warningCutoff = null, previewLimit = 5 } = {}) {
      const limit = Number.isFinite(Number(previewLimit)) && Number(previewLimit) > 0
        ? Math.floor(Number(previewLimit))
        : 5;
      const result = await pg.query(
        `SELECT
           COUNT(*)::int AS stuck_total,
           COUNT(*) FILTER (WHERE COALESCE(stuck_at, created_at) <= $1::timestamptz)::int AS escalation_count,
           COUNT(*) FILTER (WHERE COALESCE(stuck_at, created_at) <= $2::timestamptz
                              AND ($1::timestamptz IS NULL OR COALESCE(stuck_at, created_at) > $1::timestamptz))::int AS warning_count,
           (SELECT jsonb_agg(x) FROM (
              SELECT dead_letter_key,
                     COALESCE(stuck_reason, failure_reason, 'STUCK') AS stuck_reason,
                     COALESCE(stuck_at, created_at) AS stuck_at
                FROM paypal_webhook_dead_letters
               WHERE status = 'STUCK'
                 AND $1::timestamptz IS NOT NULL
                 AND COALESCE(stuck_at, created_at) <= $1::timestamptz
               ORDER BY COALESCE(stuck_at, created_at) ASC, dead_letter_key ASC
               LIMIT $3) x) AS escalation_rows,
           (SELECT jsonb_agg(x) FROM (
              SELECT dead_letter_key,
                     COALESCE(stuck_reason, failure_reason, 'STUCK') AS stuck_reason,
                     COALESCE(stuck_at, created_at) AS stuck_at
                FROM paypal_webhook_dead_letters
               WHERE status = 'STUCK'
                 AND $2::timestamptz IS NOT NULL
                 AND COALESCE(stuck_at, created_at) <= $2::timestamptz
                 AND COALESCE(stuck_at, created_at) > $1::timestamptz
               ORDER BY COALESCE(stuck_at, created_at) ASC, dead_letter_key ASC
               LIMIT $3) x) AS warning_rows
         FROM paypal_webhook_dead_letters
        WHERE status = 'STUCK'`,
        [escalationCutoff, warningCutoff, limit]
      );
      const row = result?.rows?.[0] ?? {};
      return {
        stuckTotal: Number(row.stuck_total ?? 0),
        escalation: { count: Number(row.escalation_count ?? 0), rows: row.escalation_rows ?? [] },
        warning: { count: Number(row.warning_count ?? 0), rows: row.warning_rows ?? [] }
      };
    },

    /**
     * Real stuck count and the oldest rows for the stuck alert, so a large
     * backlog is not hidden by a row cap.
     */
    async stuckAlertSummary({ limit = 5 } = {}) {
      const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 5;
      const result = await pg.query(
        `SELECT COUNT(*) OVER()::int AS stuck_total,
                dead_letter_key,
                COALESCE(stuck_reason, failure_reason, 'STUCK') AS stuck_reason
           FROM paypal_webhook_dead_letters
          WHERE status = 'STUCK'
          ORDER BY stuck_at ASC NULLS FIRST, created_at ASC, dead_letter_key ASC
          LIMIT $1`,
        [max]
      );
      const rows = result?.rows ?? [];
      return {
        count: Number(rows[0]?.stuck_total ?? 0),
        rows: rows.map((row) => ({
          dead_letter_key: row.dead_letter_key,
          stuck_reason: row.stuck_reason
        }))
      };
    },

    /**
     * Count and oldest rows of requeued dead letters that failed again, so an
     * incomplete manual repair is visible.
     */
    async requeuedFailedSummary({ limit = 5 } = {}) {
      const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 5;
      const result = await pg.query(
        `SELECT COUNT(*) OVER()::int AS total,
                dead_letter_key,
                COALESCE(stuck_reason, failure_reason, 'RETRY_FAILED') AS reason,
                requeue_count
           FROM paypal_webhook_dead_letters
          WHERE status IN ('PENDING', 'STUCK')
            AND requeue_count > 0
            AND (attempts > 0 OR status = 'STUCK')
          ORDER BY requeued_at ASC NULLS LAST, created_at ASC, dead_letter_key ASC
          LIMIT $1`,
        [max]
      );
      const rows = result?.rows ?? [];
      return {
        count: Number(rows[0]?.total ?? 0),
        rows: rows.map((row) => ({
          dead_letter_key: row.dead_letter_key,
          reason: row.reason,
          requeue_count: Number(row.requeue_count ?? 0)
        }))
      };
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
                next_retry_at = NULL,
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
                next_retry_at = NULL,
                updated_at = now()
          WHERE dead_letter_key = $1 AND status IN ('PENDING', 'STUCK')
          RETURNING dead_letter_key`,
        [String(deadLetterKey), String(outcome ?? 'UNKNOWN'), by, why]
      );
      return (result?.rows?.length ?? 0) > 0;
    },

    async recordReplay(deadLetterKey, { by = 'unknown', at = new Date(), result = null, log = true } = {}) {
      const key = String(deadLetterKey ?? '').trim();
      if (!key) return false;
      const actor = String(by ?? '').trim() || 'unknown';
      const iso = new Date(at).toISOString();
      const outcome = result == null ? 'UNKNOWN' : String(result);
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET replayed_by = $2,
                replayed_at = $3::timestamptz,
                replay_result = $4,
                updated_at = now()
          WHERE dead_letter_key = $1`,
        [key, actor, iso, outcome]
      );
      // Full replay history is logged instead of stored in a separate table.
      if (log) {
        process.stdout.write(
          `PAYPAL_WEBHOOK_DEAD_LETTER_REPLAY [info] key=${key} by=${actor} at=${iso} result=${outcome}\n`
        );
      }
      return true;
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
                next_retry_at = NULL,
                updated_at = now(),
                requeue_count = requeue_count + 1,
                requeued_at = now(),
                requeued_by = $4,
                requeue_reason = $5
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

    async noteFailure(deadLetterKey, { reason, error = null, retryAfterMs = null } = {}) {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET failure_reason = $2,
                failure_error = $3,
                attempts = attempts + 1,
                next_retry_at = now() + ($4::double precision * interval '1 millisecond'),
                updated_at = now()
          WHERE dead_letter_key = $1 AND status = 'PENDING'`,
        [String(deadLetterKey), String(reason ?? 'UNKNOWN'), shortError(error), retryAfterMs == null ? null : Number(retryAfterMs)]
      );
    },

    async scheduleRetry(deadLetterKey, retryAfterMs = null) {
      await pg.query(
        `UPDATE paypal_webhook_dead_letters
            SET next_retry_at = now() + ($2::double precision * interval '1 millisecond'),
                updated_at = now()
          WHERE dead_letter_key = $1 AND status = 'PENDING'`,
        [String(deadLetterKey), retryAfterMs == null ? null : Number(retryAfterMs)]
      );
    }
  };
}

const RETRY_RUN_NAME = 'paypal_webhook_dead_letter_retry';

/** Record that the dead-letter retry job completed a run. */
export async function recordDeadLetterRetryRun(pg, summary = {}) {
  const at = new Date(summary?.at ?? new Date());
  const iso = at.toISOString();
  const rawDuration = Number(summary?.duration_ms);
  const value = {
    at: iso,
    resolved: Number(summary?.resolved ?? 0),
    stuck: Number(summary?.stuck ?? 0),
    pending: Number(summary?.pending ?? 0),
    duration_ms: Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.floor(rawDuration) : 0
  };
  await pg.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (name) DO UPDATE
        SET value = EXCLUDED.value,
            updated_at = now()`,
    [RETRY_RUN_NAME, JSON.stringify(value)]
  );
  return value;
}

export const STUCK_ALERT_NAME = 'paypal_webhook_dead_letter_stuck_alert';
export const BACKLOG_ALERT_NAME = 'paypal_webhook_dead_letter_backlog_alert';
export const CLEANUP_ALERT_NAME = 'paypal_webhook_dead_letter_cleanup_alert';
export const AUDIT_GAP_ALERT_NAME = 'paypal_webhook_dead_letter_audit_gap_alert';
export const STUCK_ESCALATION_ALERT_NAME = 'paypal_webhook_dead_letter_stuck_escalation_alert';
export const STUCK_ESCALATION_WARNING_ALERT_NAME = 'paypal_webhook_dead_letter_stuck_escalation_warning';
export const REQUEUED_FAILED_ALERT_NAME = 'paypal_webhook_dead_letter_requeued_failed_alert';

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

export async function readDeadLetterRetryRun(pg) {
  const result = await pg.query(
    'SELECT value FROM silent_failure_baseline WHERE name = $1',
    [RETRY_RUN_NAME]
  );
  const value = result?.rows?.[0]?.value;
  if (!value || typeof value !== 'object') return null;
  const ms = value.at ? Date.parse(value.at) : NaN;
  if (!Number.isFinite(ms)) return null;
  const rawDuration = Number(value.duration_ms);
  return {
    at: new Date(ms).toISOString(),
    resolved: Number(value.resolved ?? 0),
    stuck: Number(value.stuck ?? 0),
    pending: Number(value.pending ?? 0),
    duration_ms: Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.floor(rawDuration) : null
  };
}

/** Normalize a raw oldest_age_hours value: null when absent or not a finite number. */
export function normalizeDeadLetterOldestAgeHours(value) {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Return the age of a dead letter in hours, or null when its creation time is unknown. */
export function deadLetterAgeHours(createdAt, now = Date.now()) {
    const createdMs = Date.parse(createdAt ?? '');
    if (!Number.isFinite(createdMs)) return null;
    const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
    return Math.max(0, (nowMs - createdMs) / 3600000);
}

export async function pendingPaypalWebhookDeadLetterCount(env = process.env) {
    try {
        const { getPostgresClient } = await import('../data/postgres-store.mjs');
        const pg = await getPostgresClient(env);
        if (!pg) return { available: false, pending: null, stuck: null, waiting_on_backoff: null, next_retry_at: null, last_retry_at: null, oldest_age_hours: null, last_run_resolved: null, last_run_stuck: null, last_run_pending: null, error: null };
        const store = postgresWebhookDeadLetterStore(pg);
        const [{ pending, stuck, oldestPending, waitingOnBackoff, nextRetryAt }, lastRun, alertRows] = await Promise.all([
            store.counts(),
            readDeadLetterRetryRun(pg),
            pg.query(
                'SELECT name, value FROM silent_failure_baseline WHERE name = ANY($1::text[])',
                [[STUCK_ESCALATION_ALERT_NAME, STUCK_ESCALATION_WARNING_ALERT_NAME, STUCK_ALERT_NAME, BACKLOG_ALERT_NAME, CLEANUP_ALERT_NAME, AUDIT_GAP_ALERT_NAME, REQUEUED_FAILED_ALERT_NAME]]
            )
        ]);
        const failedAlertStates = (alertRows?.rows ?? [])
            .filter((row) => row?.value && typeof row.value === 'object' && row.value.ok === false)
            .map((row) => row.name);
        const escalationNames = [STUCK_ESCALATION_ALERT_NAME, STUCK_ESCALATION_WARNING_ALERT_NAME];
        const oldestAgeHours = deadLetterAgeHours(oldestPending?.created_at, Date.now());
        return {
            available: true,
            pending,
            stuck,
            waiting_on_backoff: waitingOnBackoff,
            next_retry_at: nextRetryAt,
            last_retry_at: lastRun?.at ?? null,
            oldest_age_hours: oldestAgeHours,
            last_run_resolved: lastRun?.resolved ?? null,
            last_run_stuck: lastRun?.stuck ?? null,
            last_run_pending: lastRun?.pending ?? null,
            escalation_alert_failed_states: failedAlertStates.filter((name) => escalationNames.includes(name)),
            stuck_alert_failed_states: failedAlertStates.filter((name) => name === STUCK_ALERT_NAME),
            backlog_alert_failed_states: failedAlertStates.filter((name) => name === BACKLOG_ALERT_NAME),
            cleanup_alert_failed_states: failedAlertStates.filter((name) => name === CLEANUP_ALERT_NAME),
            audit_gap_alert_failed_states: failedAlertStates.filter((name) => name === AUDIT_GAP_ALERT_NAME),
            requeued_failed_alert_failed_states: failedAlertStates.filter((name) => name === REQUEUED_FAILED_ALERT_NAME),
            escalation_config_issues: escalationConfigIssues(env),
            error: null
        };
    } catch (error) {
        return { available: false, pending: null, stuck: null, waiting_on_backoff: null, next_retry_at: null, last_retry_at: null, oldest_age_hours: null, last_run_resolved: null, last_run_stuck: null, last_run_pending: null, error: String(error?.message ?? error).slice(0, 200) };
    }
}

export async function recordDeadLetterReplay(pg, deadLetterKey, { by = 'unknown', at = new Date(), result = null, log = true } = {}) {
    const store = postgresWebhookDeadLetterStore(pg);
    return store.recordReplay(deadLetterKey, { by, at, result, log });
}
