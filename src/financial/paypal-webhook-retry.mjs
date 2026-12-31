import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun, readDeadLetterRetryRun, readPendingAlertFailure, writePendingAlertFailure, STUCK_ALERT_NAME } from './paypal-webhook-dead-letter.mjs';

/**
 * Outcomes that mean a dead-lettered revocation no longer needs a retry: the
 * revocation worked, the support alert was sent, or another request already
 * finished the event.
 */
const SETTLED_REASONS = new Set(['REVOKED', 'PARTIAL_REFUND']);

/**
 * Outcomes that mean a dead-lettered dispute restoration no longer needs a
 * retry. These match the handled outcomes in the restoration handler.
 */
const RESTORATION_SETTLED_REASONS = new Set([
  'RESTORED',
  'NOT_REVOKED',
  'REFUND_REVOCATION_KEPT',
  'DISPUTE_BUYER_FAVOUR',
  'BUYER_FAVOUR_WON',
  'OTHER_DISPUTE_OPEN',
  'ORDER_NOT_FOUND',
  'NO_CAPTURE'
]);

export const DEAD_LETTER_MAX_ATTEMPTS = 10;
export const DEAD_LETTER_MAX_AGE_HOURS = 24;
export const DEAD_LETTER_MAX_REQUEUES = 3;
export const DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES = 360;
export const DEAD_LETTER_RETENTION_DAYS = 90;
export const DEAD_LETTER_ALERT_PENDING_LIMIT = 5;
export const DEAD_LETTER_ALERT_AGE_HOURS = 1;
export const DEAD_LETTER_ALERT_COOLDOWN_MS = 24 * 3600000;
const BACKLOG_ALERT_NAME = 'paypal_webhook_dead_letter_backlog_alert';
export const DEAD_LETTER_RETRY_STALE_MINUTES = 30;
export const DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS = 24 * 3600000;
export const ADVISORY_LOCK_APP_NAME = 'realworldcerts:paypal-webhook-dead-letter-retry';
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
    ),
    cooldownMs: nonNegativeNumber(
      env.PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_COOLDOWN_MS,
      DEAD_LETTER_ALERT_COOLDOWN_MS
    )
  };
}

export function deadLetterRetentionDays(env = process.env) {
  return positiveNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS,
    DEAD_LETTER_RETENTION_DAYS
  );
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
  const reason = String(result.reason ?? '');
  if (String(result.event_type ?? '').trim().toUpperCase() === 'CUSTOMER.DISPUTE.RESOLVED') {
    return RESTORATION_SETTLED_REASONS.has(reason);
  }
  return SETTLED_REASONS.has(reason);
}

async function sendSupportEmail({ env, fetchImpl, subject, text, idempotencyKey }) {
  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  const fromEmail = String(env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com').trim();
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  const alert = { attempted: true, ok: false, reason: null, id: null, to: supportEmail };
  try {
    const result = await sendResendEmail(
      { to: supportEmail, subject, text, idempotencyKey },
      { fetchImpl, apiKey, from: fromEmail }
    );
    alert.ok = result.ok === true;
    alert.id = result.id ?? null;
    alert.reason = result.ok ? null : (result.reason ?? result.error ?? 'EMAIL_FAILED');
  } catch (error) {
    alert.reason = String(error?.message ?? error).slice(0, 300);
  }
  return alert;
}

async function sendDeadLetterAlert({ pg, env, fetchImpl, now, stateName = null, subject, text, idempotencyKey, description }) {
  const alert = await sendSupportEmail({ env, fetchImpl, subject, text, idempotencyKey });
  if (alert.ok) {
    if (stateName) {
      try { await writePendingAlertFailure(pg, stateName, null); } catch { /* best effort */ }
    }
  } else {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT [critical] ` +
      `Support was not emailed about ${description} (${alert.reason ?? 'unknown'}).\n`
    );
    if (stateName) {
      try {
        await writePendingAlertFailure(pg, stateName, {
          ok: false,
          at: new Date(now).toISOString(),
          idempotencyKey
        });
      } catch { /* the finding above already reports the missed alert */ }
    }
  }
  return alert;
}

/** Stable signed 64-bit key from the fixed app name and database name. */
export function advisoryLockKeyForDatabase(databaseName) {
  const name = String(databaseName ?? '').trim();
  return crypto
    .createHash('sha256')
    .update(`${ADVISORY_LOCK_APP_NAME}:${name}`)
    .digest()
    .readBigInt64BE(0)
    .toString();
}

/** Read the database name from Postgres so URL formats share one lock key. */
export async function advisoryLockKey(pg) {
  if (!pg || typeof pg.query !== 'function') {
    throw new Error('Advisory lock key needs a Postgres client.');
  }
  const result = await pg.query('SELECT current_database() AS name');
  const databaseName = String(result?.rows?.[0]?.name ?? '').trim();
  if (!databaseName) {
    throw new Error('Could not read current_database() for the dead letter retry lock.');
  }
  return advisoryLockKeyForDatabase(databaseName);
}

async function acquireAdvisoryLock(pool) {
  const conn = await pool.connect();
  try {
    const key = await advisoryLockKey(conn);
    const result = await conn.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
    if (result?.rows?.[0]?.locked !== true) {
      conn.release();
      return null;
    }
    return {
      pg: conn,
      release: async () => {
        try { await conn.query('SELECT pg_advisory_unlock($1::bigint)', [key]); } catch {}
        try { conn.release(); } catch {}
      }
    };
  } catch (error) {
    try { conn.release(); } catch {}
    throw error;
  }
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
  const pool = client || await getPostgresClient(env);
  if (!pool) throw new Error('Dead letter retry needs Postgres: set DATABASE_URL.');
  const maxAttempts = positiveInt(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS, DEAD_LETTER_MAX_ATTEMPTS);
  const maxAgeHours = positiveNumber(env.PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS, DEAD_LETTER_MAX_AGE_HOURS);
  // Hold one session advisory lock for the whole run. It releases on its own
  // if the process dies. Tests inject a client and run the work directly.
  const lockHandle = client ? { pg: pool, release: async () => {} } : await acquireAdvisoryLock(pool);
  if (!lockHandle) {
    return {
      at: new Date(now).toISOString(),
      locked: true,
      pending: 0,
      resolved: [],
      still_pending: [],
      remaining_pending: 0,
      stuck: [],
      stuck_total: 0,
      limits: { max_attempts: maxAttempts, max_age_hours: maxAgeHours },
      alert: { attempted: false, ok: null, reason: 'LOCKED', id: null, to: null, pending: 0, oldest_age_hours: null, conditions: [] }
    };
  }
  const pg = lockHandle.pg;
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
    retried += 1;

    let result = null;
    let failure = null;
    try {
      result = await processPayPalRevocationEvent(row.payload, {
        env,
        client: pg,
        now,
        fetchImpl,
        resolveDeadLetterOnSuccess: false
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
  }

  const [after, oldestPendingAfter, stuck] = await Promise.all([
    store.counts(),
    store.oldestPending(),
    store.listStuck()
  ]);
  try {
    await recordDeadLetterRetryRun(pg, now);
  } catch (error) {
    // The retry work still ran; the next audit will report the stale run time.
    process.stderr.write(`paypal-webhook-retry: could not record last run: ${error?.message ?? error}\n`);
  }
  // Notify support when the backlog is large or old. The retry run is the
  // natural place for this: it already knows the counts and the oldest row.
  const { pendingLimit, ageHours, cooldownMs } = deadLetterAlertPolicy(env);
  const oldestCreatedMs = oldestPendingAfter?.created_at
    ? new Date(oldestPendingAfter.created_at).getTime()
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
  const savedBacklogAlert = await readPendingAlertFailure(pg, BACKLOG_ALERT_NAME).catch(() => null);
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
    const lastAlertMs = Date.parse(savedBacklogAlert?.last_alert_at ?? '');
    if (Number.isFinite(lastAlertMs) && nowMs - lastAlertMs < cooldownMs) {
      alert = { ...alert, reason: 'THROTTLED' };
    } else {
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
        .update(JSON.stringify([
          supportEmail,
          'dead-letter-backlog',
          after.pending,
          oldestPendingAfter?.dead_letter_key ?? null,
          alertConditions,
          savedBacklogAlert?.last_alert_at ?? null
        ]))
        .digest('hex');
      alert = {
        ...alert,
        ...(await sendDeadLetterAlert({
          pg,
          env,
          fetchImpl,
          now,
          subject: 'ACTION REQUIRED: PayPal webhook dead letters need attention',
          text,
          idempotencyKey,
          description: 'the dead letter backlog'
        }))
      };
      if (alert.ok === true) {
        try {
          await writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, { last_alert_at: new Date(now).toISOString() });
        } catch { /* the next run can still send the alert */ }
      }
    }
  } else if (savedBacklogAlert != null) {
    try { await writePendingAlertFailure(pg, BACKLOG_ALERT_NAME, null); } catch { /* best effort */ }
  }

  // Alert support when rows turn STUCK during this run, so a row that reached
  // the retry limit is not silent. If that email failed, retry it on later
  // runs while stuck rows remain. The run still fails red (see CLI exit code).
  const savedStuckAlertFailure = await readPendingAlertFailure(pg, STUCK_ALERT_NAME).catch(() => null);
  const retryingStuckAlert = after.stuck > 0 && savedStuckAlertFailure != null;
  const stuckAlertNeeded = newlyStuck.length > 0 || retryingStuckAlert;
  const stuckAlertItems = retryingStuckAlert
    ? stuck.map((row) => ({
        dead_letter_key: row.dead_letter_key,
        reason: row.stuck_reason ?? row.failure_reason ?? 'STUCK'
      }))
    : newlyStuck;
  let stuckAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: supportEmail,
    keys: stuckAlertItems.map((item) => item.dead_letter_key),
    conditions: stuckAlertNeeded ? ['stuck'] : []
  };
  if (stuckAlertNeeded) {
    const stuckKeys = stuckAlertItems.map((item) => `${item.dead_letter_key} (${item.reason})`);
    const text = [
      'PayPal webhook dead letters reached the retry limit and need manual repair.',
      `${retryingStuckAlert ? 'Stuck rows' : 'Stuck this run'}: ${stuckKeys.join(', ')}`,
      `Total stuck: ${after.stuck}`,
      'Run: npm run webhooks:retry-dead-letters -- --requeue <key> --owner <name> --reason "<why>"',
      'Or resolve with --resolve <key> --outcome <text>.'
    ].filter(Boolean).join('\n\n');
    const idempotencyKey = crypto.createHash('sha256').update(JSON.stringify(['stuck', stuckKeys])).digest('hex');
    stuckAlert = {
      ...stuckAlert,
      ...(await sendDeadLetterAlert({
        pg,
        env,
        fetchImpl,
        now,
        stateName: STUCK_ALERT_NAME,
        subject: 'ACTION REQUIRED: PayPal webhook dead letters are stuck',
        text,
        idempotencyKey,
        description: 'stuck dead letters'
      }))
    };
  } else if (savedStuckAlertFailure != null) {
    // No stuck rows remain: clear any saved failure so it does not linger.
    try { await writePendingAlertFailure(pg, STUCK_ALERT_NAME, null); } catch { /* best effort */ }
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
      max_age_hours: maxAgeHours
    },
    alert,
    stuck_alert: stuckAlert
  };
  } finally {
    await lockHandle.release();
  }
}

const WATCHDOG_STATE_NAME = 'paypal_webhook_dead_letter_retry_watchdog';

/**
 * Email support when pending or stuck dead letters exist and the retry run is
 * missing or stale. The saved state is only the last successful alert time,
 * which drives the cooldown.
 */
export async function checkDeadLetterRetryWatchdog({
  env = process.env,
  client = null,
  now = new Date(),
  fetchImpl = globalThis.fetch
} = {}) {
  const at = new Date(now);
  const pool = client || await getPostgresClient(env);
  if (!pool) throw new Error('Dead letter retry watchdog needs Postgres: set DATABASE_URL.');
  const store = postgresWebhookDeadLetterStore(pool);
  const [{ pending, stuck }, lastRetryAt] = await Promise.all([
    store.counts(),
    readDeadLetterRetryRun(pool)
  ]);
  // Clean the table on every check, so old RESOLVED rows and payloads do not
  // wait for someone to run the manual retry command.
  const retentionDays = deadLetterRetentionDays(env);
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
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_FAILED [critical] Dead letter cleanup failed: ` +
      `${error?.message ?? error}\n`
    );
  }
  const staleAfterMin = positiveNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES,
    DEAD_LETTER_RETRY_STALE_MINUTES
  );
  const lastMs = Date.parse(lastRetryAt ?? '');
  const stale = pending + stuck > 0 &&
    (!Number.isFinite(lastMs) || at.getTime() - lastMs > staleAfterMin * 60000);
  const base = {
    at: at.toISOString(),
    pending,
    stuck,
    last_retry_at: lastRetryAt,
    stale,
    cleanup,
    cleanup_failed: Boolean(cleanup?.error),
    alert: null
  };
  if (!stale) return base;

  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  const cooldownMs = nonNegativeNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS,
    DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS
  );
  const saved = await readPendingAlertFailure(pool, WATCHDOG_STATE_NAME).catch(() => null);
  const lastAlertMs = Date.parse(saved?.last_alert_at ?? '');
  if (Number.isFinite(lastAlertMs) && at.getTime() - lastAlertMs < cooldownMs) {
    return { ...base, alert: { attempted: false, ok: null, reason: 'THROTTLED', id: null } };
  }

  const lastRunText = Number.isFinite(lastMs)
    ? `The last completed retry run was ${Math.floor(Math.max(0, at.getTime() - lastMs) / 60000)} minute(s) ago (${lastRetryAt}).`
    : 'No retry run has been recorded.';
  const text = [
    'The PayPal webhook dead-letter check found that the retry job is not running.',
    lastRunText,
    `Time limit: ${staleAfterMin} minutes.`,
    `Pending rows: ${pending}`,
    `Stuck rows: ${stuck}`,
    'Run: npm run webhooks:retry-dead-letters'
  ].join('\n\n');
  const idempotencyKey = crypto
    .createHash('sha256')
    .update(JSON.stringify([
      supportEmail,
      'dead-letter-retry-watchdog',
      lastRetryAt ?? null,
      saved?.last_alert_at ?? null
    ]))
    .digest('hex');
  const alert = await sendSupportEmail({
    env,
    fetchImpl,
    subject: 'ACTION REQUIRED: PayPal webhook dead letter retry job is not running',
    text,
    idempotencyKey
  });
  if (alert.ok === true) {
    try {
      await writePendingAlertFailure(pool, WATCHDOG_STATE_NAME, { last_alert_at: at.toISOString() });
    } catch { /* the next run retries the alert */ }
  } else {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_ALERT_NOT_SENT [critical] ` +
      `Support was not emailed that the dead letter retry job is not running (${alert.reason ?? 'unknown'}).\n`
    );
  }
  return { ...base, alert };
}
