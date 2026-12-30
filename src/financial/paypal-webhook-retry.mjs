import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun } from './paypal-webhook-dead-letter.mjs';

/**
 * Outcomes that mean a dead-lettered revocation no longer needs a retry: the
 * revocation worked, the support alert was sent, or another request already
 * finished the event.
 */
const SETTLED_REASONS = new Set(['REVOKED', 'PARTIAL_REFUND']);

export const DEAD_LETTER_MAX_ATTEMPTS = 10;
export const DEAD_LETTER_MAX_AGE_HOURS = 24;
export const DEAD_LETTER_MAX_REQUEUES = 3;
export const DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES = 360;
export const DEAD_LETTER_RETENTION_DAYS = 90;
export const DEAD_LETTER_ALERT_PENDING_LIMIT = 5;
export const DEAD_LETTER_ALERT_AGE_HOURS = 1;
const MIGRATE_HINT = 'Run npm run db:migrate first.';

export async function assertDeadLetterSchema(pg) {
  const result = await pg.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'paypal_webhook_dead_letters'`
  );
  const found = new Set((result?.rows ?? []).map((row) => row.column_name));
  if (found.size === 0) {
    throw new Error(
      'Dead letter retry needs migrations 012_paypal_webhook_dead_letters and ' +
      `015_paypal_webhook_dead_letters_stuck: table paypal_webhook_dead_letters is missing. ${MIGRATE_HINT}`
    );
  }
  const missingStuck = ['stuck_reason', 'stuck_at'].filter((column) => !found.has(column));
  if (missingStuck.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 015_paypal_webhook_dead_letters_stuck: ' +
      `paypal_webhook_dead_letters is missing ${missingStuck.join(', ')}. ${MIGRATE_HINT}`
    );
  }
  const missingRequeue = ['requeue_count', 'requeued_at'].filter((column) => !found.has(column));
  if (missingRequeue.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 016_paypal_webhook_dead_letters_requeue_limit: ' +
      `paypal_webhook_dead_letters is missing ${missingRequeue.join(', ')}. ${MIGRATE_HINT}`
    );
  }
  const missingAudit = ['requeued_by', 'requeue_reason', 'resolved_by', 'resolved_reason']
    .filter((column) => !found.has(column));
  if (missingAudit.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 018_paypal_webhook_dead_letters_audit: ' +
      `paypal_webhook_dead_letters is missing ${missingAudit.join(', ')}. ${MIGRATE_HINT}`
    );
  }
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumber(value, fallback) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function nonNegativeInt(value, fallback) {
  return Math.floor(nonNegativeNumber(value, fallback));
}

export function deadLetterAlertPolicy(env = process.env) {
  return {
    pendingLimit: nonNegativeInt(
      env.PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT,
      DEAD_LETTER_ALERT_PENDING_LIMIT
    ),
    ageHours: nonNegativeNumber(
      env.PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS,
      DEAD_LETTER_ALERT_AGE_HOURS
    )
  };
}

export function requeuePolicy(env = process.env) {
  return {
    maxRequeues: positiveInt(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_REQUEUES, DEAD_LETTER_MAX_REQUEUES),
    cooldownMs:
      nonNegativeNumber(
        env.PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES,
        DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES
      ) * 60000
  };
}

function isSettled(result) {
  if (!result) return false;
  if (result.deduped === true && result.reason === 'ALREADY_PROCESSED') return true;
  if (result.alert?.ok === true) return true;
  return SETTLED_REASONS.has(String(result.reason ?? ''));
}

/**
 * Re-run pending dead letter events. Each event goes through the normal
 * webhook handler, so the claim, queue write, support alert and dedupe rules
 * are the same as a PayPal replay. A row that reaches its attempts cap or age
 * limit is marked STUCK and is not retried again.
 */
export async function retryPaypalWebhookDeadLetters({
  env = process.env,
  client = null,
  limit = 10,
  now = new Date(),
  fetchImpl = globalThis.fetch
} = {}) {
  const pg = client || await getPostgresClient(env);
  if (!pg) throw new Error('Dead letter retry needs Postgres: set DATABASE_URL.');
  await assertDeadLetterSchema(pg);
  const store = postgresWebhookDeadLetterStore(pg);
  const maxAttempts = positiveInt(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS, DEAD_LETTER_MAX_ATTEMPTS);
  const maxAgeHours = positiveNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS, DEAD_LETTER_MAX_AGE_HOURS);
  const maxAgeMs = maxAgeHours * 3600000;
  const nowMs = new Date(now).getTime();
  const before = await store.counts();
  const pendingRows = await store.listPending({ limit });
  const resolved = [];
  const stillPending = [];

  for (const row of pendingRows) {
    const key = row.dead_letter_key;
    let attempts = Number(row.attempts ?? 0);
    const createdMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
    if (Number.isFinite(createdMs) && nowMs - createdMs >= maxAgeMs) {
      await store.markStuck(key, 'MAX_AGE');
      continue;
    }
    if (attempts >= maxAttempts) {
      await store.markStuck(key, 'MAX_ATTEMPTS');
      continue;
    }

    let result = null;
    let failure = null;
    try {
      result = await processPayPalRevocationEvent(row.payload, {
        env,
        client: pg,
        now,
        fetchImpl
      });
    } catch (error) {
      failure = { reason: 'RETRY_FAILED', error: String(error?.message ?? error).slice(0, 300) };
      try {
        await store.noteFailure(key, failure);
      } catch {
        // The row stays pending; the next run tries again or marks it stuck.
      }
    }

    if (result && isSettled(result)) {
      await store.resolve(key, result.reason, {
        owner: 'paypal-webhook-retry',
        reason: `automatic retry: ${result.reason}`
      });
      resolved.push({
        dead_letter_key: key,
        reason: result.reason,
        ...(result.deduped ? { deduped: true } : {})
      });
      continue;
    }

    // The handler recorded its own attempt when it failed without throwing.
    if (!failure) failure = { reason: result?.reason ?? 'UNKNOWN', error: result?.error ?? null };
    attempts = await store.attemptCount(key).catch(() => attempts + 1);
    if (attempts >= maxAttempts) {
      await store.markStuck(key, 'MAX_ATTEMPTS');
    } else {
      stillPending.push({ dead_letter_key: key, ...failure });
    }
  }

  const after = await store.counts();
  const stuck = await store.listStuck();
  try {
    await recordDeadLetterRetryRun(pg, now);
  } catch (error) {
    // The retry work still ran; the next audit will report the stale run time.
    process.stderr.write(`paypal-webhook-retry: could not record last run: ${error?.message ?? error}\n`);
  }
  const retentionDays = positiveNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS, DEAD_LETTER_RETENTION_DAYS);
  let cleanup = null;
  try {
    cleanup = await store.cleanup({ retentionDays });
  } catch (error) {
    cleanup = {
      deleted: 0,
      redacted: 0,
      retention_days: retentionDays,
      error: String(error?.message ?? error).slice(0, 200)
    };
    process.stderr.write(`paypal-webhook-retry: dead letter cleanup failed: ${error?.message ?? error}\n`);
  }

  // Notify support when the backlog is large or old. The retry run is the
  // natural place for this: it already knows the counts and the oldest row.
  const { pendingLimit, ageHours } = deadLetterAlertPolicy(env);
  const oldestPending = pendingRows[0] ?? null;
  const oldestCreatedMs = oldestPending?.created_at
    ? new Date(oldestPending.created_at).getTime()
    : NaN;
  const oldestAgeHours = Number.isFinite(oldestCreatedMs)
    ? (nowMs - oldestCreatedMs) / 3600000
    : null;
  const alertConditions = [];
  if (pendingLimit > 0 && after.pending >= pendingLimit) alertConditions.push('pending_count');
  if (ageHours > 0 && Number.isFinite(oldestAgeHours) && oldestAgeHours >= ageHours) {
    alertConditions.push('age');
  }
  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  let alert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: supportEmail,
    pending: after.pending,
    oldest_age_hours: oldestAgeHours,
    conditions: alertConditions
  };
  if (alertConditions.length > 0) {
    const fromEmail = String(env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com').trim();
    const apiKey = String(env.RESEND_API_KEY || '').trim();
    const alertSubject = 'ACTION REQUIRED: PayPal webhook dead letters need attention';
    const text = [
      'PayPal webhook dead letters need attention.',
      `Pending: ${after.pending}`,
      `Stuck: ${after.stuck}`,
      Number.isFinite(oldestAgeHours) ? `Oldest pending age: ${oldestAgeHours.toFixed(2)} hours` : null,
      `Alert limits: pending ${pendingLimit}, age ${ageHours} hours`,
      'Run: npm run webhooks:retry-dead-letters'
    ].filter(Boolean).join('\n\n');
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          supportEmail,
          'dead-letter-backlog',
          after.pending,
          oldestPending?.dead_letter_key ?? null,
          alertConditions
        ])
      )
      .digest('hex');
    alert = { ...alert, attempted: true, reason: null };
    try {
      const result = await sendResendEmail(
        { to: supportEmail, subject: alertSubject, text, idempotencyKey },
        { fetchImpl, apiKey, from: fromEmail }
      );
      alert.ok = result.ok === true;
      alert.id = result.id ?? null;
      alert.reason = result.ok ? null : (result.reason ?? result.error ?? 'EMAIL_FAILED');
      if (!result.ok) {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
          `Support was not emailed about the dead letter backlog (${result.reason ?? result.error ?? 'unknown'}).\n`
        );
      }
    } catch (error) {
      alert.ok = false;
      alert.reason = String(error?.message ?? error).slice(0, 300);
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
        `Support was not emailed about the dead letter backlog: ${alert.reason}.\n`
      );
    }
  }

  return {
    at: new Date(now).toISOString(),
    pending: before.pending,
    resolved,
    still_pending: stillPending,
    remaining_pending: after.pending,
    stuck,
    stuck_total: after.stuck,
    limits: {
      max_attempts: maxAttempts,
      max_age_hours: maxAgeHours,
      retention_days: retentionDays
    },
    cleanup,
    alert
  };
}
