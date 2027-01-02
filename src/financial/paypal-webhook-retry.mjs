import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun, readDeadLetterRetryRun, readPendingAlertFailure, writePendingAlertFailure, STUCK_ALERT_NAME, BACKLOG_ALERT_NAME, STUCK_ESCALATION_ALERT_NAME, STUCK_ESCALATION_WARNING_ALERT_NAME, REQUEUED_FAILED_ALERT_NAME, DEAD_LETTER_ESCALATION_AGE_HOURS, DEAD_LETTER_ESCALATION_WARNING_FRACTION, isHttpUrl, escalationEmail, escalationConfigIssues, nonNegativeNumber, deadLetterAgeHours, recordDeadLetterReplay } from './paypal-webhook-dead-letter.mjs';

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
export { BACKLOG_ALERT_NAME };
export const DEAD_LETTER_RETRY_STALE_MINUTES = 30;
export const DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS = 24 * 3600000;
export const DEAD_LETTER_ESCALATION_COOLDOWN_MS = 24 * 3600000;
export const DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS = 24 * 3600000;
export const DEAD_LETTER_AUDIT_GAP_ALERT_COOLDOWN_MS = 24 * 3600000;
export const DEAD_LETTER_ESCALATION_LIST_LIMIT = 5;
export const DEAD_LETTER_LIST_COMMAND = 'npm run webhooks:retry-dead-letters -- --json';

/**
 * Send a stuck-row notice (escalation or early warning). One code path keeps
 * cooldown, persistence, list truncation and failure reporting the same.
 */
async function runStuckDeadLetterNotice({
  kind,
  pg,
  env,
  fetchImpl,
  now,
  stuckTotal,
  selection,
  thresholdHours,
  slaHours
}) {
  const at = new Date(now);
  const alertEmail = escalationEmail(env);
  const rawWebhookUrl = String(env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL || '').trim();
  // A bad URL falls back to email; escalationConfigIssues reports it.
  const webhookUrl = isHttpUrl(rawWebhookUrl) ? rawWebhookUrl : '';
  const isWarning = kind === 'warning';
  const notice = isWarning
    ? {
        stateName: STUCK_ESCALATION_WARNING_ALERT_NAME,
        subject: 'WARNING: PayPal webhook dead letters near the escalation SLA',
        lead: `PayPal webhook dead letters are close to the ${slaHours}-hour escalation SLA and need attention soon.`,
        group: `Near the SLA (warning at ${thresholdHours} hours, ${slaHours} hour limit)`,
        countField: 'near_sla_count',
        itemsField: 'near_sla',
        notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_NEAR_SLA_NOT_SENT',
        notSentMessage: 'On-call was not warned about stuck dead letters near the SLA'
      }
    : {
        stateName: STUCK_ESCALATION_ALERT_NAME,
        subject: 'ESCALATION: PayPal webhook dead letters stuck beyond SLA',
        lead: 'PayPal webhook dead letters have been stuck beyond the SLA and need on-call attention.',
        group: `Stuck beyond ${thresholdHours} hours`,
        countField: 'escalated_count',
        itemsField: 'escalated',
        notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT',
        notSentMessage: 'On-call was not alerted about stuck dead letters beyond the SLA'
      };
  const saved = await readPendingAlertFailure(pg, notice.stateName).catch(() => null);
  const baseAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: webhookUrl || alertEmail,
    retrying: saved?.ok === false
  };
  const count = Number(selection?.count ?? 0);
  if (count === 0) {
    // Nothing is due any more; clear a saved failure so it does not retry.
    if (saved != null) {
      try { await writePendingAlertFailure(pg, notice.stateName, null); } catch { /* best effort */ }
    }
    return baseAlert;
  }
  // The store gives the real count and the oldest rows, so a cap on listed
  // rows never hides rows from the alert.
  const previewItems = selection?.rows ?? [];
  const omittedCount = count - previewItems.length;
  const previewKeys = previewItems
    .map((item) => `${item.dead_letter_key} (${item.stuck_reason})`)
    .join(', ');
  const list = `${count} (${previewKeys}${omittedCount > 0 ? `, +${omittedCount} more` : ''})`;
  const text = [
    notice.lead,
    `${notice.group}: ${list}`,
    `Total stuck: ${stuckTotal}`,
    `List all stuck rows: ${DEAD_LETTER_LIST_COMMAND}`,
    'Run: npm run webhooks:retry-dead-letters -- --requeue <key> --owner <name> --reason "<why>"'
  ].join('\n\n');
  const idempotencyKey = crypto
    .createHash('sha256')
    .update(JSON.stringify([kind, count, previewItems.map((item) => item.dead_letter_key)]))
    .digest('hex');
  // Send through the webhook when configured, otherwise email. One channel keeps
  // cooldown, persistence and failure handling in one place.
  const send = webhookUrl
    ? async () => {
        const alert = { attempted: true, ok: false, reason: null, id: null, to: webhookUrl };
        try {
          const res = await fetchImpl(webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              source: 'paypal-webhook-dead-letters',
              kind,
              sla_hours: slaHours,
              threshold_hours: thresholdHours,
              [notice.countField]: count,
              [notice.itemsField]: previewItems,
              omitted_count: omittedCount,
              list_command: DEAD_LETTER_LIST_COMMAND,
              total_stuck: stuckTotal
            })
          });
          alert.ok = res?.ok === true;
          alert.id = res?.headers?.get?.('x-request-id') ?? null;
          alert.reason = alert.ok ? null : `HTTP_${res?.status ?? 'UNKNOWN'}`;
        } catch (error) {
          alert.reason = String(error?.message ?? error).slice(0, 300);
        }
        return alert;
      }
    : async ({ env, fetchImpl, subject, text, idempotencyKey }) =>
        sendSupportEmail({ env, fetchImpl, subject, text, idempotencyKey, to: alertEmail });
  return runDeadLetterAlert({
    pg,
    env,
    fetchImpl,
    now: at,
    stateName: notice.stateName,
    savedState: saved,
    needed: true,
    baseAlert,
    subject: notice.subject,
    text,
    idempotencyKey,
    cooldownMs: DEAD_LETTER_ESCALATION_COOLDOWN_MS,
    persistOnSuccess: { last_alert_at: at.toISOString() },
    // Save a failed send so the next retry or watchdog run tries again, and
    // emit a finding so the missed alert does not stay silent.
    persistFailure: true,
    notSentFinding: notice.notSentFinding,
    notSentMessage: notice.notSentMessage,
    send
  });
}

/**
 * Warn about stuck rows near the SLA and escalate rows past it. Returns the
 * alert result for each, so a large backlog warns before it escalates.
 */
export async function runStuckDeadLetterNotices({ pg, env, fetchImpl, now } = {}) {
  const at = new Date(now);
  const slaHours = nonNegativeNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS,
    DEAD_LETTER_ESCALATION_AGE_HOURS
  );
  const warnHours = nonNegativeNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS,
    slaHours * DEAD_LETTER_ESCALATION_WARNING_FRACTION
  );
  const warningActive = slaHours > 0 && warnHours > 0 && warnHours < slaHours;
  const nowMs = at.getTime();
  const escalationCutoff = slaHours > 0 ? new Date(nowMs - slaHours * 3600000).toISOString() : null;
  const warningCutoff = warningActive ? new Date(nowMs - warnHours * 3600000).toISOString() : null;
  const snapshot = await postgresWebhookDeadLetterStore(pg).stuckNoticeSummary({
    escalationCutoff,
    warningCutoff,
    previewLimit: DEAD_LETTER_ESCALATION_LIST_LIMIT
  });
  const configIssues = escalationConfigIssues(env);
  if (configIssues.length > 0) {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID [critical] ` +
      `${configIssues.map((issue) => issue.message).join(' ')}\n`
    );
  }
  const common = { pg, env, fetchImpl, now: at, stuckTotal: snapshot.stuckTotal, slaHours };
  return {
    configIssues,
    warning: await runStuckDeadLetterNotice({
      ...common,
      kind: 'warning',
      selection: snapshot.warning,
      thresholdHours: warnHours
    }),
    escalation: await runStuckDeadLetterNotice({
      ...common,
      kind: 'escalation',
      selection: snapshot.escalation,
      thresholdHours: slaHours
    })
  };
}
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
  const missingBackoff = ['next_retry_at'].filter((column) => !found.has(column));
  if (missingBackoff.length > 0) {
    throw new Error(
      'Dead letter retry needs migration 020_paypal_webhook_dead_letter_retry_backoff: ' +
      `paypal_webhook_dead_letters is missing ${missingBackoff.join(', ')}. ${MIGRATE_HINT}`
    );
  }
}

export function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function nonNegativeInt(value, fallback) {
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

function deadLetterRetryBackoffMs(attempts) {
  const baseMs = 5 * 60000;
  const maxMs = 60 * 60000;
  const n = Math.max(1, Number(attempts ?? 1));
  const delay = baseMs * Math.pow(2, Math.max(0, n - 1));
  return Math.min(delay, maxMs);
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

async function sendSupportEmail({ env, fetchImpl, subject, text, idempotencyKey, to }) {
  const supportEmail = String(to || env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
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
 * Shared tail for dead-letter support alerts: send the email, persist state on
 * success, throttle when a cooldown applies, and clear saved state when the
 * alert is no longer needed.
 */
export async function runDeadLetterAlert({
  pg,
  env,
  fetchImpl,
  now,
  stateName,
  savedState,
  needed,
  baseAlert,
  subject,
  text,
  idempotencyKey,
  cooldownMs = 0,
  persistOnSuccess = null,
  persistFailure = false,
  notSentFinding = 'PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT',
  notSentMessage,
  send = null
}) {
  if (!needed) {
    if (savedState != null) {
      try { await writePendingAlertFailure(pg, stateName, null); } catch { /* best effort */ }
    }
    return baseAlert;
  }
  const lastSuccessAt = savedState?.last_alert_at ?? null;
  if (cooldownMs > 0 && lastSuccessAt) {
    const lastMs = Date.parse(lastSuccessAt);
    const nowMs = new Date(now).getTime();
    if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
      return { ...baseAlert, reason: 'THROTTLED' };
    }
  }
  const sendResult = send
    ? await send({ env, fetchImpl, subject, text, idempotencyKey })
    : await sendSupportEmail({ env, fetchImpl, subject, text, idempotencyKey });
  if (sendResult.ok) {
    if (persistFailure && stateName) {
      try { await writePendingAlertFailure(pg, stateName, null); } catch { /* best effort */ }
    }
  } else {
    const finding = notSentFinding || 'PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT';
    const message = notSentMessage || 'Support was not emailed.';
    process.stderr.write(
      `FINDING ${finding} [critical] ${message} (${sendResult.reason ?? 'unknown'}).\n`
    );
    if (persistFailure && stateName) {
      try {
        await writePendingAlertFailure(pg, stateName, {
          ok: false,
          at: new Date(now).toISOString(),
          idempotencyKey
        });
      } catch { /* the finding above already reports the missed alert */ }
    }
  }
  const alert = { ...baseAlert, ...sendResult };
  if (alert.ok === true && persistOnSuccess != null) {
    try { await writePendingAlertFailure(pg, stateName, persistOnSuccess); } catch { /* best effort */ }
  }
  return alert;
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
  const startedAt = Date.now();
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
      duration_ms: Math.max(0, Date.now() - startedAt),
      locked: true,
      pending: 0,
      resolved: [],
      still_pending: [],
      remaining_pending: 0,
      waiting_on_backoff: 0,
      next_retry_at: null,
      skipped_due_to_limit: 0,
      stuck: [],
      stuck_total: 0,
      limits: { max_attempts: maxAttempts, max_age_hours: maxAgeHours },
      alert: { attempted: false, ok: null, reason: 'LOCKED', id: null, to: null, pending: 0, oldest_age_hours: null, conditions: [] },
      requeued_failed_alert: { attempted: false, ok: null, reason: 'LOCKED', id: null, to: null, keys: [], count: 0, omitted_count: 0, conditions: [] }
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
  let skippedDueToLimit = 0;
  async function markStuck(key, reason) {
    await store.markStuck(key, reason);
    newlyStuck.push({ dead_letter_key: key, reason });
    await audit(key, `STUCK:${reason}`);
  }
  async function audit(key, result) {
    try {
      await recordDeadLetterReplay(pg, key, { by: 'paypal-webhook-retry', at: now, result });
    } catch {
      // Audit is best effort; the row already carries its outcome.
    }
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
      skippedDueToLimit += 1;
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
        await store.noteFailure(key, { ...failure, retryAfterMs: deadLetterRetryBackoffMs(attempts + 1) });
      } catch {
        // The row stays pending; the next run tries again or marks it stuck.
      }
      await audit(key, 'RETRY_FAILED');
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
      await audit(key, result.reason);
      continue;
    }

    // The handler recorded its own attempt when it failed without throwing.
    if (!failure) failure = { reason: result?.reason ?? 'UNKNOWN', error: result?.error ?? null };
    attempts = await store.attemptCount(key).catch(() => attempts + 1);
    if (attempts >= maxAttempts) {
      await markStuck(key, 'MAX_ATTEMPTS');
    } else {
      stillPending.push({ dead_letter_key: key, ...failure });
      await audit(key, failure?.reason ?? 'PENDING');
      try {
        await store.scheduleRetry(key, deadLetterRetryBackoffMs(attempts));
      } catch { /* best effort */ }
    }
  }

  const [after, stuck] = await Promise.all([
    store.counts(),
    store.listStuck()
  ]);
  // Notify support when the backlog is large or old. The retry run is the
  // natural place for this: it already knows the counts and the oldest row.
  const { pendingLimit, ageHours, cooldownMs } = deadLetterAlertPolicy(env);
  const oldestAgeHours = deadLetterAgeHours(after.oldestPending?.created_at, nowMs);
  const alertConditions = [];
  if (pendingLimit > 0 && after.pending >= pendingLimit) alertConditions.push('pending_count');
  if (ageHours > 0 && Number.isFinite(oldestAgeHours) && oldestAgeHours >= ageHours) {
    alertConditions.push('age');
  }
  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  const savedBacklogAlert = await readPendingAlertFailure(pg, BACKLOG_ALERT_NAME).catch(() => null);
  const backlogText = [
    'PayPal webhook dead letters need attention.',
    `Pending: ${after.pending}`,
    `Stuck: ${after.stuck}`,
    Number.isFinite(oldestAgeHours) ? `Oldest pending age: ${Number(oldestAgeHours).toFixed(2)} hours` : null,
    `Alert limits: pending ${pendingLimit}, age ${ageHours} hours`,
    'Run: npm run webhooks:retry-dead-letters'
  ].filter(Boolean).join('\n\n');
  const backlogIdempotencyKey = crypto
    .createHash('sha256')
    .update(JSON.stringify([
      supportEmail,
      'dead-letter-backlog',
      after.pending,
      after.oldestPending?.dead_letter_key ?? null,
      alertConditions,
      savedBacklogAlert?.last_alert_at ?? null
    ]))
    .digest('hex');
  const alert = await runDeadLetterAlert({
    pg,
    env,
    fetchImpl,
    now,
    stateName: BACKLOG_ALERT_NAME,
    savedState: savedBacklogAlert,
    needed: alertConditions.length > 0,
    baseAlert: {
      attempted: false,
      ok: null,
      reason: 'NOT_NEEDED',
      id: null,
      to: supportEmail,
      pending: after.pending,
      oldest_age_hours: oldestAgeHours,
      conditions: alertConditions
    },
    subject: 'ACTION REQUIRED: PayPal webhook dead letters need attention',
    text: backlogText,
    idempotencyKey: backlogIdempotencyKey,
    notSentMessage: 'Support was not emailed about the dead letter backlog',
    cooldownMs,
    persistOnSuccess: { last_alert_at: new Date(now).toISOString() },
    persistFailure: true
  });

  // Alert support when rows turn STUCK during this run, so a row that reached
  // the retry limit is not silent. If that email failed, retry it on later
  // runs while stuck rows remain. The run still fails red (see CLI exit code).
  const savedStuckAlertFailure = await readPendingAlertFailure(pg, STUCK_ALERT_NAME).catch(() => null);
  const retryingStuckAlert = after.stuck > 0 && savedStuckAlertFailure != null;
  const stuckAlertNeeded = newlyStuck.length > 0 || retryingStuckAlert;
  // Use the real stuck count and the oldest rows, so a backlog over the list
  // cap cannot hide rows from the stuck alert.
  const stuckSummary = stuckAlertNeeded
    ? await store.stuckAlertSummary({ limit: DEAD_LETTER_ESCALATION_LIST_LIMIT }).catch(() => ({ count: after.stuck, rows: [] }))
    : { count: after.stuck, rows: [] };
  const stuckAlertItems = stuckSummary.rows.map((row) => ({
    dead_letter_key: row.dead_letter_key,
    reason: row.stuck_reason
  }));
  const stuckOmitted = Math.max(0, stuckSummary.count - stuckAlertItems.length);
  const stuckKeys = stuckAlertItems.map((item) => `${item.dead_letter_key} (${item.reason})`);
  const stuckText = [
    'PayPal webhook dead letters reached the retry limit and need manual repair.',
    `Stuck rows: ${stuckSummary.count} (${stuckKeys.join(', ')}${stuckOmitted > 0 ? `, +${stuckOmitted} more` : ''})`,
    'Run: npm run webhooks:retry-dead-letters -- --requeue <key> --owner <name> --reason "<why>"',
    'Or resolve with --resolve <key> --outcome <text>.'
  ].filter(Boolean).join('\n\n');
  const stuckIdempotencyKey = crypto.createHash('sha256').update(JSON.stringify(['stuck', stuckSummary.count, stuckKeys])).digest('hex');
  const stuckAlert = await runDeadLetterAlert({
    pg,
    env,
    fetchImpl,
    now,
    stateName: STUCK_ALERT_NAME,
    savedState: savedStuckAlertFailure,
    needed: stuckAlertNeeded,
    baseAlert: {
      attempted: false,
      ok: null,
      reason: 'NOT_NEEDED',
      id: null,
      to: supportEmail,
      keys: stuckAlertItems.map((item) => item.dead_letter_key),
      count: stuckSummary.count,
      omitted_count: stuckOmitted,
      conditions: stuckAlertNeeded ? ['stuck'] : []
    },
    subject: 'ACTION REQUIRED: PayPal webhook dead letters are stuck',
    text: stuckText,
    idempotencyKey: stuckIdempotencyKey,
    notSentMessage: 'Support was not emailed about stuck dead letters',
    cooldownMs: 0,
    persistOnSuccess: null,
    persistFailure: true
  });

  // Alert support when a requeued row fails again, so an incomplete manual
  // repair is visible. Use the real count and oldest rows, like the stuck alert.
  const requeuedSummary = await store
    .requeuedFailedSummary({ limit: DEAD_LETTER_ESCALATION_LIST_LIMIT })
    .catch(() => ({ count: 0, rows: [] }));
  const savedRequeuedAlert = await readPendingAlertFailure(pg, REQUEUED_FAILED_ALERT_NAME).catch(() => null);
  const requeuedItems = requeuedSummary.rows;
  const requeuedOmitted = Math.max(0, requeuedSummary.count - requeuedItems.length);
  const requeuedKeys = requeuedItems.map((item) => `${item.dead_letter_key} (${item.reason})`);
  const requeuedText = [
    'PayPal webhook dead letters that were requeued failed again; the manual repair looks incomplete.',
    `Requeued rows that failed: ${requeuedSummary.count} (${requeuedKeys.join(', ')}${requeuedOmitted > 0 ? `, +${requeuedOmitted} more` : ''})`,
    'Run: npm run webhooks:retry-dead-letters -- --json',
    'Repair the cause, then run --resolve or --requeue with --owner and --reason.'
  ].join('\n\n');
  const requeuedIdempotencyKey = crypto
    .createHash('sha256')
    .update(JSON.stringify(['requeued-failed', requeuedSummary.count, requeuedKeys, savedRequeuedAlert?.last_alert_at ?? null]))
    .digest('hex');
  const requeuedAlert = await runDeadLetterAlert({
    pg,
    env,
    fetchImpl,
    now,
    stateName: REQUEUED_FAILED_ALERT_NAME,
    savedState: savedRequeuedAlert,
    needed: requeuedSummary.count > 0,
    baseAlert: {
      attempted: false,
      ok: null,
      reason: 'NOT_NEEDED',
      id: null,
      to: supportEmail,
      keys: requeuedItems.map((item) => item.dead_letter_key),
      count: requeuedSummary.count,
      omitted_count: requeuedOmitted,
      conditions: requeuedSummary.count > 0 ? ['requeued_failed'] : []
    },
    subject: 'ACTION REQUIRED: requeued PayPal webhook dead letters failed again',
    text: requeuedText,
    idempotencyKey: requeuedIdempotencyKey,
    cooldownMs,
    persistOnSuccess: { last_alert_at: new Date(now).toISOString() },
    persistFailure: true,
    notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUED_FAILED_ALERT_NOT_SENT',
    notSentMessage: 'Support was not emailed that requeued dead letters failed again'
  });

  const {
    warning: escalationWarning,
    escalation: escalationAlert,
    configIssues: escalationConfig
  } = await runStuckDeadLetterNotices({
    pg,
    env,
    fetchImpl,
    now
  });

  const durationMs = Math.max(0, Date.now() - startedAt);
  try {
    await recordDeadLetterRetryRun(pg, {
      at: now,
      resolved: resolved.length,
      stuck: newlyStuck.length,
      pending: stillPending.length,
      duration_ms: durationMs
    });
  } catch (error) {
    // The retry work still ran; the next audit will report the stale run time.
    process.stderr.write(`paypal-webhook-retry: could not record last run: ${error?.message ?? error}\n`);
  }

  return {
    at: new Date(now).toISOString(),
    duration_ms: durationMs,
    pending: before.pending,
    resolved,
    still_pending: stillPending,
    remaining_pending: after.pending,
    waiting_on_backoff: after.waitingOnBackoff,
    next_retry_at: after.nextRetryAt,
    stuck,
    stuck_total: after.stuck,
    newly_stuck: newlyStuck,
    skipped_due_to_limit: skippedDueToLimit,
    limits: {
      max_attempts: maxAttempts,
      max_age_hours: maxAgeHours
    },
    alert,
    stuck_alert: stuckAlert,
    requeued_failed_alert: requeuedAlert,
    escalation_warning: escalationWarning,
    escalation_alert: escalationAlert,
    escalation_config_issues: escalationConfig
  };
  } finally {
    await lockHandle.release();
  }
}

export const WATCHDOG_STATE_NAME = 'paypal_webhook_dead_letter_retry_watchdog';

