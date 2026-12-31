import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL } from './fulfillment-service.mjs';
import {
  postgresWebhookDeadLetterStore,
  readDeadLetterRetryRun,
  readPendingAlertFailure,
  STUCK_ESCALATION_ALERT_NAME
} from './paypal-webhook-dead-letter.mjs';
import {
  DEAD_LETTER_RETENTION_DAYS,
  DEAD_LETTER_RETRY_STALE_MINUTES,
  DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS,
  DEAD_LETTER_ESCALATION_AGE_HOURS,
  DEAD_LETTER_ESCALATION_COOLDOWN_MS,
  WATCHDOG_STATE_NAME,
  positiveNumber,
  nonNegativeNumber,
  runDeadLetterAlert
} from './paypal-webhook-retry.mjs';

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
  const [{ pending, stuck }, lastRun] = await Promise.all([
    store.counts(),
    readDeadLetterRetryRun(pool)
  ]);
  const lastRetryAt = lastRun?.at ?? null;
  // Clean the table on every check, so old RESOLVED rows and payloads do not
  // wait for someone to run the manual retry command.
  const retentionDays = positiveNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS,
    DEAD_LETTER_RETENTION_DAYS
  );
  let cleanup = null;
  let cleanupAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim()
  };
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
      `${error?.message ?? error}\\n`
    );
    const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
    const text = [
      'PayPal webhook dead letter cleanup failed.',
      `Error: ${error?.message ?? error}`,
      'Run: npm run webhooks:retry-dead-letters:watchdog'
    ].join('\\n\\n');
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(JSON.stringify(['cleanup', String(error?.message ?? error)]))
      .digest('hex');
    cleanupAlert = await runDeadLetterAlert({
      pg: pool,
      env,
      fetchImpl,
      now: at,
      stateName: null,
      savedState: null,
      needed: true,
      baseAlert: {
        attempted: false,
        ok: null,
        reason: 'NOT_NEEDED',
        id: null,
        to: supportEmail
      },
      subject: 'ACTION REQUIRED: PayPal webhook dead letter cleanup failed',
      text,
      idempotencyKey,
      cooldownMs: 0,
      persistOnSuccess: null,
      persistFailure: false,
      notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT',
      notSentMessage: 'Support was not emailed about the failed cleanup'
    });
  }
  const staleAfterMin = positiveNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES,
    DEAD_LETTER_RETRY_STALE_MINUTES
  );
  const lastMs = Date.parse(lastRetryAt ?? '');
  const stale = pending + stuck > 0 &&
    (!Number.isFinite(lastMs) || at.getTime() - lastMs > staleAfterMin * 60000);
  // Check that every resolved dead letter has at least one audit row. A missing
  // audit row means a replay happened outside the tracked paths.
  let auditGaps = [];
  try {
    const result = await pool.query(
      `SELECT dead_letter_key
         FROM paypal_webhook_dead_letters
        WHERE status = 'RESOLVED'
          AND replayed_by IS NULL`
    );
    auditGaps = (result?.rows ?? []).map((row) => row.dead_letter_key);
  } catch (error) {
    auditGaps = [];
  }
  let auditGapAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim()
  };
  if (auditGaps.length > 0) {
    const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
    const text = [
      'Resolved PayPal webhook dead letters are missing replay audit rows.',
      `Missing audit for: ${auditGaps.join(', ')}`,
      'Run: npm run webhooks:retry-dead-letters'
    ].join('\\n\\n');
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(JSON.stringify(['audit-gap', auditGaps]))
      .digest('hex');
    auditGapAlert = await runDeadLetterAlert({
      pg: pool,
      env,
      fetchImpl,
      now: at,
      stateName: null,
      savedState: null,
      needed: true,
      baseAlert: {
        attempted: false,
        ok: null,
        reason: 'NOT_NEEDED',
        id: null,
        to: supportEmail
      },
      subject: 'ACTION REQUIRED: PayPal webhook dead letter replay audit gap',
      text,
      idempotencyKey,
      cooldownMs: 0,
      persistOnSuccess: null,
      persistFailure: false,
      notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT',
      notSentMessage: 'Support was not emailed about the missing replay audit rows'
    });
  }

  // Escalate stuck rows that have been stuck beyond the SLA, even when the
  // retry job is stale or not running.
  const escalationAgeHours = nonNegativeNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS,
    DEAD_LETTER_ESCALATION_AGE_HOURS
  );
  const stuckRows = await store.listStuck().catch(() => []);
  const nowMs = at.getTime();
  const escalatedRows = escalationAgeHours > 0
    ? stuckRows.filter((row) => {
        const baseMs = row.stuck_at ? Date.parse(row.stuck_at) : (row.created_at ? Date.parse(row.created_at) : NaN);
        return Number.isFinite(baseMs) && nowMs - baseMs >= escalationAgeHours * 3600000;
      })
    : [];
  const escalationEmail = String(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL ||
      env.FULFILLMENT_SUPPORT_EMAIL ||
      DEFAULT_SUPPORT_EMAIL
  ).trim();
  const savedEscalation = await readPendingAlertFailure(pool, STUCK_ESCALATION_ALERT_NAME).catch(() => null);
  let escalationAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: escalationEmail
  };
  if (escalatedRows.length > 0) {
    const text = [
      'PayPal webhook dead letters have been stuck beyond the SLA and need on-call attention.',
      `Stuck beyond ${escalationAgeHours} hours: ${escalatedRows
        .map((row) => `${row.dead_letter_key} (${row.stuck_reason ?? row.failure_reason ?? 'STUCK'})`)
        .join(', ')}`,
      `Total stuck: ${stuck}`,
      'Run: npm run webhooks:retry-dead-letters -- --requeue <key> --owner <name> --reason "<why>"'
    ].join('\\n\\n');
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(JSON.stringify(['watchdog-escalation', escalatedRows.map((row) => row.dead_letter_key)]))
      .digest('hex');
    escalationAlert = await runDeadLetterAlert({
      pg: pool,
      env,
      fetchImpl,
      now: at,
      stateName: STUCK_ESCALATION_ALERT_NAME,
      savedState: savedEscalation,
      needed: true,
      baseAlert: {
        attempted: false,
        ok: null,
        reason: 'NOT_NEEDED',
        id: null,
        to: escalationEmail,
        keys: escalatedRows.map((row) => row.dead_letter_key),
        conditions: ['escalation']
      },
      subject: 'ESCALATION: PayPal webhook dead letters stuck beyond SLA',
      text,
      idempotencyKey,
      cooldownMs: DEAD_LETTER_ESCALATION_COOLDOWN_MS,
      persistOnSuccess: { last_alert_at: at.toISOString() },
      persistFailure: false,
      notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_ALERT_NOT_SENT',
      notSentMessage: 'On-call was not alerted about stuck dead letters beyond the SLA'
    });
  }

  const base = {
    at: at.toISOString(),
    pending,
    stuck,
    last_retry_at: lastRetryAt,
    stale,
    cleanup,
    cleanup_failed: Boolean(cleanup?.error),
    cleanup_alert: cleanupAlert,
    audit_gaps: auditGaps,
    audit_gap_alert: auditGapAlert,
    escalation_alert: escalationAlert,
    alert: null
  };
  if (!stale) return base;

  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  const cooldownMs = nonNegativeNumber(
    env.PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS,
    DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS
  );
  const saved = await readPendingAlertFailure(pool, WATCHDOG_STATE_NAME).catch(() => null);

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
  ].join('\\n\\n');
  const idempotencyKey = crypto
    .createHash('sha256')
    .update(JSON.stringify([
      supportEmail,
      'dead-letter-retry-watchdog',
      lastRetryAt ?? null,
      saved?.last_alert_at ?? null
    ]))
    .digest('hex');
  const alert = await runDeadLetterAlert({
    pg: pool,
    env,
    fetchImpl,
    now: at,
    stateName: WATCHDOG_STATE_NAME,
    savedState: saved,
    needed: true,
    baseAlert: {
      attempted: false,
      ok: null,
      reason: 'NOT_NEEDED',
      id: null,
      to: supportEmail
    },
    subject: 'ACTION REQUIRED: PayPal webhook dead letter retry job is not running',
    text,
    idempotencyKey,
    cooldownMs,
    persistOnSuccess: { last_alert_at: at.toISOString() },
    persistFailure: false,
    notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_ALERT_NOT_SENT',
    notSentMessage: 'Support was not emailed that the dead letter retry job is not running'
  });
  return { ...base, alert };
}
