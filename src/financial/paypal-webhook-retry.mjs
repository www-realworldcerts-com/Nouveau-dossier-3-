import crypto from 'node:crypto';

import { getPostgresClient, postgresUrlFromEnv } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun, writePendingAlertFailure, BACKLOG_ALERT_NAME } from './paypal-webhook-dead-letter.mjs';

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
export const DEAD_LETTER_LEASE_MINUTES = 5;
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
  const missingLease = ['lease_owner', 'lease_expires_at'].filter((column) => !found.has(column));
  if (missingLease.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 019_paypal_webhook_dead_letters_lease: ' +
      `paypal_webhook_dead_letters is missing ${missingLease.join(', ')}. ${MIGRATE_HINT}`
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
export function advisoryLockKey(env = process.env) {
  // Derive a stable signed 64-bit key from the app name and the database URL,
  // so unrelated jobs on the same Postgres server use different keys.
  const input = `realworldcerts:paypal-webhook-dead-letter-retry:${postgresUrlFromEnv(env) || ''}`;
  const buf = crypto.createHash('sha256').update(input).digest();
  let value = 0n;
  for (let i = 0; i < 8; i += 1) value = (value << 8n) | BigInt(buf[i]);
  if (value >= 2n ** 63n) value -= 2n ** 64n;
  return value.toString();
}

export async function retryPaypalWebhookDeadLetters({
  env = process.env,
  client = null,
  limit = 10,
  now = new Date(),
  fetchImpl = globalThis.fetch,
  lock = true
} = {}) {
  const pool = client || await getPostgresClient(env);
  if (!pool) throw new Error('Dead letter retry needs Postgres: set DATABASE_URL.');
  const maxAttempts = positiveInt(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS, DEAD_LETTER_MAX_ATTEMPTS);
  const maxAgeHours = positiveNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS, DEAD_LETTER_MAX_AGE_HOURS);
  const retentionDays = positiveNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS, DEAD_LETTER_RETENTION_DAYS);
  const advisoryKey = advisoryLockKey(env);
  // Hold a session advisory lock on one connection for the whole run. It
  // releases on its own if the process dies. Skip the lock when a test client
  // is injected, since the pool may be a single connection.
  const lockConnection = lock && !client && typeof pool.connect === 'function' ? await pool.connect() : null;
  const pg = lockConnection || pool;
  let locked = false;
  if (lockConnection) {
    const result = await lockConnection.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [advisoryKey]);
    locked = result?.rows?.[0]?.locked === true;
    if (!locked) {
      lockConnection.release?.();
      return {
        at: new Date(now).toISOString(),
        locked: true,
        pending: 0,
        resolved: [],
        still_pending: [],
        remaining_pending: 0,
        stuck: [],
        stuck_total: 0,
        limits: { max_attempts: maxAttempts, max_age_hours: maxAgeHours, retention_days: retentionDays },
        cleanup: null,
        alert: { attempted: false, ok: null, reason: 'LOCKED', id: null, to: null, pending: 0, oldest_age_hours: null, conditions: [] }
      };
    }
  }
  try {
    await assertDeadLetterSchema(pg);
  const store = postgresWebhookDeadLetterStore(pg);
  const maxAgeMs = maxAgeHours * 3600000;
  const nowMs = new Date(now).getTime();
  const before = await store.counts();
  const retryLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
  // Fetch more than the retry limit so rows that are marked STUCK do not
  // consume a retry slot. Stuck rows leave PENDING status as they are marked.
  const fetchLimit = Math.min(Math.max(retryLimit * 4, 100), 500);
  const pendingRows = await store.listPending({ limit: fetchLimit });
  const resolved = [];
  const stillPending = [];
  const newlyStuck = [];
  async function markStuck(key, reason) {
    await store.markStuck(key, reason);
    newlyStuck.push({ dead_letter_key: key, reason });
  }
  let retried = 0;
  const workerId = `pid-${process.pid}-${Date.now()}`;

  for (const row of pendingRows) {
    const key = row.dead_letter_key;
    let attempts = Number(row.attempts ?? 0);
    const createdMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
    if (Number.isFinite(createdMs) && nowMs - createdMs >= maxAgeMs) {
      await markStuck(key, 'MAX_AGE');
      continue;
    }
    if (attempts >= maxAttempts) {
      await markStuck(key, 'MAX_ATTEMPTS');
      continue;
    }
    if (retried >= retryLimit) {
      // The retry batch is full; leave this row pending for the next run.
      continue;
    }
    // Claim a per-row lease so a second worker does not retry the same row.
    const claimed = await store.claim(key, workerId, DEAD_LETTER_LEASE_MINUTES * 60000).catch(() => false);
    if (!claimed) continue;
    retried += 1;

    try {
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
        await markStuck(key, 'MAX_ATTEMPTS');
      } else {
        stillPending.push({ dead_letter_key: key, ...failure });
      }
    } finally {
      await store.releaseLease(key, workerId).catch(() => {});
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
  const usingCurrent = alertConditions.length > 0;
  let alert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: supportEmail,
    pending: after.pending,
    oldest_age_hours: oldestAgeHours,
    conditions: usingCurrent ? alertConditions : []
  };
  if (usingCurrent) {
    const fromEmail = String(env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com').trim();
    const apiKey = String(env.RESEND_API_KEY || '').trim();
    const alertSubject = 'ACTION REQUIRED: PayPal webhook dead letters need attention';
    const text = [
      'PayPal webhook dead letters need attention.',
      `Pending: ${after.pending}`,
      `Stuck: ${after.stuck}`,
      Number.isFinite(oldestAgeHours) ? `Oldest pending age: ${Number(oldestAgeHours).toFixed(2)} hours` : null,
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
      if (result.ok) {
        try { await writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, null); } catch { /* best effort */ }
      } else {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
          `Support was not emailed about the dead letter backlog (${result.reason ?? result.error ?? 'unknown'}).\n`
        );
      }
    } catch (error) {
      alert.ok = false;
      alert.id = null;
      alert.reason = String(error?.message ?? error).slice(0, 300);
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
        `Support was not emailed about the dead letter backlog: ${alert.reason}.\n`
      );
    }
    if (!alert.ok) {
      try {
        await writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, {
          ok: false,
          at: new Date(now).toISOString(),
          idempotencyKey,
          pending: after.pending,
          oldest_age_hours: oldestAgeHours,
          conditions: alertConditions
        });
      } catch { /* the finding above already reports the missed alert */ }
    }
  } else {
    // No alert needed now: clear any saved failure so it does not linger.
    try { await writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, null); } catch { /* best effort */ }
  }

  // Alert support when rows turn STUCK during this run, so a row that reached
  // the retry limit is not silent. The run still fails red (see CLI exit code).
  const stuckAlertNeeded = newlyStuck.length > 0;
  let stuckAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: supportEmail,
    keys: newlyStuck.map((item) => item.dead_letter_key),
    conditions: stuckAlertNeeded ? ['stuck'] : []
  };
  if (stuckAlertNeeded) {
    const fromEmail = String(env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com').trim();
    const apiKey = String(env.RESEND_API_KEY || '').trim();
    const stuckKeys = newlyStuck.map((item) => `${item.dead_letter_key} (${item.reason})`);
    const subject = 'ACTION REQUIRED: PayPal webhook dead letters are stuck';
    const text = [
      'PayPal webhook dead letters reached the retry limit and need manual repair.',
      `Stuck this run: ${stuckKeys.join(', ')}`,
      `Total stuck: ${after.stuck}`,
      'Run: npm run webhooks:retry-dead-letters -- --requeue <key> --owner <name> --reason "<why>"',
      'Or resolve with --resolve <key> --outcome <text>.'
    ].filter(Boolean).join('\n\n');
    const idempotencyKey = crypto.createHash('sha256').update(JSON.stringify(['stuck', stuckKeys])).digest('hex');
    stuckAlert = { ...stuckAlert, attempted: true, reason: null };
    try {
      const result = await sendResendEmail(
        { to: supportEmail, subject, text, idempotencyKey },
        { fetchImpl, apiKey, from: fromEmail }
      );
      stuckAlert.ok = result.ok === true;
      stuckAlert.id = result.id ?? null;
      stuckAlert.reason = result.ok ? null : (result.reason ?? result.error ?? 'EMAIL_FAILED');
      if (!result.ok) {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
          `Support was not emailed about stuck dead letters (${result.reason ?? result.error ?? 'unknown'}).\n`
        );
      }
    } catch (error) {
      stuckAlert.ok = false;
      stuckAlert.reason = String(error?.message ?? error).slice(0, 300);
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
        `Support was not emailed about stuck dead letters: ${stuckAlert.reason}.\n`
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
    newly_stuck: newlyStuck,
    limits: {
      max_attempts: maxAttempts,
      max_age_hours: maxAgeHours,
      retention_days: retentionDays
    },
    cleanup,
    alert,
    stuck_alert: stuckAlert
  };
  } finally {
    if (locked && lockConnection) {
      try { await lockConnection.query('SELECT pg_advisory_unlock($1::bigint)', [advisoryKey]); } catch {}
    }
    if (lockConnection) {
      try { lockConnection.release(); } catch {}
    }
  }
}
