import { getPostgresClient } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun } from './paypal-webhook-dead-letter.mjs';

/**
 * Outcomes that mean a dead-lettered revocation no longer needs a retry: the
 * revocation worked, the support alert was sent, or another request already
 * finished the event.
 */
const SETTLED_REASONS = new Set(['REVOKED', 'PARTIAL_REFUND']);

export const DEAD_LETTER_MAX_ATTEMPTS = 10;
export const DEAD_LETTER_MAX_AGE_HOURS = 24;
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
  const missing = ['stuck_reason', 'stuck_at'].filter((column) => !found.has(column));
  if (missing.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 015_paypal_webhook_dead_letters_stuck: ' +
      `paypal_webhook_dead_letters is missing ${missing.join(', ')}. ${MIGRATE_HINT}`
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
  const pending = await store.listPending({ limit });
  const resolved = [];
  const stillPending = [];

  for (const row of pending) {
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
      await store.resolve(key, result.reason);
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
      max_age_hours: maxAgeHours
    }
  };
}
