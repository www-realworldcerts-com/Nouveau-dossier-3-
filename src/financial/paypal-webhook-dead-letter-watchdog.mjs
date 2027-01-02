import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL } from './fulfillment-service.mjs';
import {
  postgresWebhookDeadLetterStore,
  readDeadLetterRetryRun,
  readPendingAlertFailure,
  STUCK_ESCALATION_ALERT_NAME,
  CLEANUP_ALERT_NAME,
  AUDIT_GAP_ALERT_NAME,
  nonNegativeNumber
} from './paypal-webhook-dead-letter.mjs';
import {
  DEAD_LETTER_RETENTION_DAYS,
  DEAD_LETTER_RETRY_STALE_MINUTES,
  DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS,
  DEAD_LETTER_ESCALATION_COOLDOWN_MS,
  DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS,
  DEAD_LETTER_AUDIT_GAP_ALERT_COOLDOWN_MS,
  WATCHDOG_STATE_NAME,
  positiveNumber,
  runDeadLetterAlert,
  runStuckDeadLetterNotices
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
  const [{ pending, stuck, waitingOnBackoff, nextRetryAt }, lastRun] = await Promise.all([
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
  const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
  const savedCleanupAlert = await readPendingAlertFailure(pool, CLEANUP_ALERT_NAME).catch(() => null);
  let cleanupAlert = {
    attempted: false,
    ok: null,
    reason: 'NOT_NEEDED',
    id: null,
    to: supportEmail,
    retrying: false
  };
  try {
    cleanup = await store.cleanup({ retentionDays });
    if (savedCleanupAlert != null) {
      // Cleanup works again; clear a saved failure so it does not retry.
      cleanupAlert = await runDeadLetterAlert({
        pg: pool,
        env,
        fetchImpl,
        now: at,
        stateName: CLEANUP_ALERT_NAME,
        savedState: savedCleanupAlert,
        needed: false,
        baseAlert: cleanupAlert,
        subject: 'ACTION REQUIRED: PayPal webhook dead letter cleanup failed',
        text: '',
        idempotencyKey: '',
        cooldownMs: DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS
      });
    }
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
      stateName: CLEANUP_ALERT_NAME,
      savedState: savedCleanupAlert,
      needed: true,
      baseAlert: { ...cleanupAlert, retrying: savedCleanupAlert?.ok === false },
      subject: 'ACTION REQUIRED: PayPal webhook dead letter cleanup failed',
      text,
      idempotencyKey,
      cooldownMs: DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS,
      persistOnSuccess: { last_alert_at: at.toISOString() },
      persistFailure: true,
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
  const savedAuditGapAlert = await readPendingAlertFailure(pool, AUDIT_GAP_ALERT_NAME).catch(() => null);
  const auditGapText = [
    'Resolved PayPal webhook dead letters are missing replay audit rows.',
    `Missing audit for: ${auditGaps.join(', ')}`,
    'Run: npm run webhooks:retry-dead-letters'
  ].join('\\n\\n');
  const auditGapKey = crypto
    .createHash('sha256')
    .update(JSON.stringify(['audit-gap', auditGaps]))
    .digest('hex');
  const auditGapAlert = await runDeadLetterAlert({
    pg: pool,
    env,
    fetchImpl,
    now: at,
    stateName: AUDIT_GAP_ALERT_NAME,
    savedState: savedAuditGapAlert,
    needed: auditGaps.length > 0,
    baseAlert: {
      attempted: false,
      ok: null,
      reason: 'NOT_NEEDED',
      id: null,
      to: supportEmail,
      retrying: savedAuditGapAlert?.ok === false
    },
    subject: 'ACTION REQUIRED: PayPal webhook dead letter replay audit gap',
    text: auditGapText,
    idempotencyKey: auditGapKey,
    cooldownMs: DEAD_LETTER_AUDIT_GAP_ALERT_COOLDOWN_MS,
    persistOnSuccess: { last_alert_at: at.toISOString() },
    persistFailure: true,
    notSentFinding: 'PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT',
    notSentMessage: 'Support was not emailed about the missing replay audit rows'
  });

  const {
    warning: escalationWarning,
    escalation: escalationAlert,
    configIssues: escalationConfig
  } = await runStuckDeadLetterNotices({
    pg: pool,
    env,
    fetchImpl,
    now: at
  });

  const base = {
    at: at.toISOString(),
    pending,
    stuck,
    waiting_on_backoff: waitingOnBackoff,
    next_retry_at: nextRetryAt,
    last_retry_at: lastRetryAt,
    last_retry_duration_ms: lastRun?.duration_ms ?? null,
    stale,
    cleanup,
    cleanup_failed: Boolean(cleanup?.error),
    cleanup_alert: cleanupAlert,
    audit_gaps: auditGaps,
    audit_gap_alert: auditGapAlert,
    escalation_warning: escalationWarning,
    escalation_alert: escalationAlert,
    escalation_config_issues: escalationConfig,
    alert: null
  };
  if (!stale) return base;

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
