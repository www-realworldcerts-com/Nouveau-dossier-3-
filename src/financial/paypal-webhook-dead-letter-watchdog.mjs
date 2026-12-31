import crypto from 'node:crypto';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL } from './fulfillment-service.mjs';
import {
  postgresWebhookDeadLetterStore,
  readDeadLetterRetryRun,
  readPendingAlertFailure,
  writePendingAlertFailure
} from './paypal-webhook-dead-letter.mjs';
import {
  DEAD_LETTER_RETENTION_DAYS,
  DEAD_LETTER_RETRY_STALE_MINUTES,
  DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS,
  DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS,
  WATCHDOG_STATE_NAME,
  CLEANUP_ALERT_NAME,
  positiveNumber,
  nonNegativeNumber,
  sendSupportEmail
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
  const [{ pending, stuck }, lastRetryAt] = await Promise.all([
    store.counts(),
    readDeadLetterRetryRun(pool)
  ]);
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
    // Clear any saved cleanup alert failure once cleanup succeeds again.
    const savedCleanupFailure = await readPendingAlertFailure(pool, CLEANUP_ALERT_NAME).catch(() => null);
    if (savedCleanupFailure != null) {
      try { await writePendingAlertFailure(pool, CLEANUP_ALERT_NAME, null); } catch { /* best effort */ }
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
    const supportEmail = String(env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
    const savedCleanupFailure = await readPendingAlertFailure(pool, CLEANUP_ALERT_NAME).catch(() => null);
    const cleanupCooldownMs = nonNegativeNumber(
      env.PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS,
      DEAD_LETTER_CLEANUP_ALERT_COOLDOWN_MS
    );
    const lastCleanupAlertMs = Date.parse(savedCleanupFailure?.last_alert_at ?? '');
    if (Number.isFinite(lastCleanupAlertMs) && cleanupCooldownMs > 0 && at.getTime() - lastCleanupAlertMs < cleanupCooldownMs) {
      cleanupAlert = { ...cleanupAlert, to: supportEmail, reason: 'THROTTLED' };
    } else {
      const text = [
        'PayPal webhook dead letter cleanup failed.',
        `Error: ${error?.message ?? error}`,
        'Run: npm run webhooks:retry-dead-letters:watchdog'
      ].join('\\n\\n');
      const idempotencyKey = crypto
        .createHash('sha256')
        .update(JSON.stringify(['cleanup', String(error?.message ?? error)]))
        .digest('hex');
      cleanupAlert = {
        ...cleanupAlert,
        to: supportEmail,
        ...(await sendSupportEmail({
          env,
          fetchImpl,
          subject: 'ACTION REQUIRED: PayPal webhook dead letter cleanup failed',
          text,
          idempotencyKey
        }))
      };
      if (cleanupAlert.ok === true) {
        try { await writePendingAlertFailure(pool, CLEANUP_ALERT_NAME, { last_alert_at: at.toISOString() }); } catch { /* best effort */ }
      } else {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT [critical] ` +
          `Support was not emailed about the failed cleanup (${cleanupAlert.reason ?? 'unknown'}).\\n`
        );
        try {
          await writePendingAlertFailure(pool, CLEANUP_ALERT_NAME, {
            ok: false,
            at: new Date(at).toISOString(),
            idempotencyKey
          });
        } catch { /* the next run retries the alert */ }
      }
    }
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
    cleanup_alert: cleanupAlert,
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
      `Support was not emailed that the dead letter retry job is not running (${alert.reason ?? 'unknown'}).\\n`
    );
  }
  return { ...base, alert };
}
