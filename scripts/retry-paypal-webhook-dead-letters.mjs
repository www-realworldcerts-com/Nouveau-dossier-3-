#!/usr/bin/env node
import '../src/load-env.mjs';

import { getPostgresClient } from '../src/data/postgres-store.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterReplay } from '../src/financial/paypal-webhook-dead-letter.mjs';
import { assertDeadLetterSchema, requeuePolicy, retryPaypalWebhookDeadLetters } from '../src/financial/paypal-webhook-retry.mjs';

/**
 * Retry PayPal webhook revocations that failed and whose support alert also
 * failed. Each event runs through the normal webhook handler, so a retry
 * cannot revoke twice or send a second alert for an event that already
 * finished.
 */

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

const HELP = `Retry dead-lettered PayPal webhook revocations.

Usage:
  node scripts/retry-paypal-webhook-dead-letters.mjs [options]

Options:
  --limit <n>         Most pending events to retry in one run (default 10)
  --requeue <key>     Return a STUCK row to PENDING with a fresh retry window
  --resolve <key>     Mark a PENDING or STUCK row RESOLVED after a manual fix
  --outcome <text>    Outcome recorded by --resolve (default MANUAL_REPAIR)
  --owner <name>      Who runs the requeue or resolve (required)
  --reason <text>     Why the requeue or resolve is needed (required)
  --json              Machine-readable report
  --help              This help

Examples:
  npm run webhooks:retry-dead-letters -- --requeue refund:REF-1 --owner alice --reason "fixed queue write"
  npm run webhooks:retry-dead-letters -- --resolve refund:REF-1 --outcome REVOKED --owner alice --reason "order repaired"

Env:
  PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS   Attempts before a row is STUCK (default 10)
  PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS  Hours before a row is STUCK (default 24)
  PAYPAL_WEBHOOK_DEAD_LETTER_MAX_REQUEUES   Manual requeues allowed per row (default 3)
  PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUE_COOLDOWN_MINUTES
                                            Minutes between manual requeues (default 360)
  PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT
                                            Pending rows before support is emailed (default 5)
  PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS Hours before an old pending row emails support (default 1)
  PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_COOLDOWN_MS
                                            Backlog alert cooldown in milliseconds (default 24 hours)

Exit codes: 0 no pending or stuck events remain, 1 some events are still
pending or stuck, or Postgres is unavailable. Re-running is safe: the normal
claim and dedupe rules apply to each retried event.`;

async function ownerAction(flags) {
  const wantRequeue = flags.requeue !== undefined;
  const wantResolve = flags.resolve !== undefined;
  if (!wantRequeue && !wantResolve) return null;
  if (wantRequeue && wantResolve) throw new Error('Use either --requeue or --resolve, not both.');
  const key = String(wantRequeue ? flags.requeue : flags.resolve).trim();
  if (!key || key === 'true') throw new Error('--requeue and --resolve need a dead_letter_key.');
  const owner = flags.owner === true ? '' : String(flags.owner ?? '').trim();
  if (!owner) throw new Error('--requeue and --resolve need --owner <name>.');
  const reason = flags.reason === true ? '' : String(flags.reason ?? '').trim();
  if (!reason) throw new Error('--requeue and --resolve need --reason <text>.');
  const pg = await getPostgresClient();
  if (!pg) throw new Error('Dead letter owner actions need Postgres: set DATABASE_URL.');
  try {
    await assertDeadLetterSchema(pg);
    const store = postgresWebhookDeadLetterStore(pg);

    if (wantRequeue) {
      const requeued = await store.requeue(key, { ...requeuePolicy(), owner, reason });
      if (!requeued.ok) {
        if (requeued.reason === 'MAX_REQUEUES') {
          throw new Error(
            `${key} reached the requeue limit (${requeued.maxRequeues}). ` +
            'Mark it RESOLVED with --resolve or raise PAYPAL_WEBHOOK_DEAD_LETTER_MAX_REQUEUES.'
          );
        }
        if (requeued.reason === 'COOLDOWN') {
          const minutes = Math.max(1, Math.ceil(requeued.cooldownSeconds / 60));
          const unit = minutes === 1 ? 'minute' : 'minutes';
          throw new Error(
            `${key} was requeued recently. Try again in ${minutes} ${unit}, ` +
            'or mark it RESOLVED with --resolve.'
          );
        }
        throw new Error(`No STUCK dead letter found for ${key}.`);
      }
      return {
        action: 'REQUEUED',
        dead_letter_key: key,
        status: 'PENDING',
        requeue_count: requeued.requeueCount,
        owner,
        reason
      };
    }
    const outcome = flags.outcome === undefined || flags.outcome === true
      ? 'MANUAL_REPAIR'
      : (String(flags.outcome).trim() || 'MANUAL_REPAIR');
    if (!(await store.resolve(key, outcome, { owner, reason }))) {
      throw new Error(`No PENDING or STUCK dead letter found for ${key}.`);
    }
    // Record the replay so the watchdog does not report this repair as an
    // audit gap. Keep stdout free for the JSON and text results.
    try {
      await recordDeadLetterReplay(pg, key, { by: owner, at: new Date(), result: outcome, log: false });
    } catch {
      // Audit is best effort; the row already carries its outcome.
    }
    return { action: 'RESOLVED', dead_letter_key: key, status: 'RESOLVED', outcome, owner, reason };
  } finally {
    // The command is done, so close the pool instead of waiting for idle
    // connections to time out.
    await pg.end?.();
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);

  const action = await ownerAction(flags);
  if (action) {
    if (flags.json) {
      console.log(JSON.stringify(action, null, 2));
    } else if (action.action === 'REQUEUED') {
      console.log(
        `REQUEUED ${action.dead_letter_key} by ${action.owner} (status PENDING; the next retry run will try it). ` +
        `Reason: ${action.reason}`
      );
    } else {
      console.log(
        `RESOLVED ${action.dead_letter_key} by ${action.owner} (outcome ${action.outcome}). ` +
        `Reason: ${action.reason}`
      );
    }
    return;
  }

  const limitRaw = flags.limit === undefined || flags.limit === true ? undefined : Number(flags.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined;
  const report = await retryPaypalWebhookDeadLetters({ ...(limit ? { limit } : {}) });

  if (report.locked) {
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log('Locked: another dead-letter retry run is in progress; skipped.');
    return;
  }

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`PayPal webhook dead letter retry — ${report.at}`);
    console.log(`  pending ${report.pending}; resolved ${report.resolved.length}; pending after ${report.remaining_pending}; stuck ${report.stuck_total}`);
    if (report.waiting_on_backoff > 0) {
      console.log(`  waiting on backoff: ${report.waiting_on_backoff}; next retry ${report.next_retry_at || 'none'}`);
    }
    if (report.skipped_due_to_limit > 0) {
      console.log(`  skipped (batch limit): ${report.skipped_due_to_limit}`);
    }
    console.log(`  limits: max attempts ${report.limits.max_attempts}, max age hours ${report.limits.max_age_hours}`);
    if (report.alert?.attempted) {
      console.log(
        `  alert: ${report.alert.ok ? 'sent' : 'failed'} to ${report.alert.to} ` +
        `(${report.alert.conditions.join(', ')})`
      );
    }
    if (report.stuck_alert?.attempted) {
      console.log(
        `  stuck alert: ${report.stuck_alert.ok ? 'sent' : 'failed'} to ${report.stuck_alert.to} ` +
        `(${report.stuck_alert.conditions.join(', ')})`
      );
    }
    if (report.escalation_warning?.attempted) {
      console.log(
        `  escalation warning: ${report.escalation_warning.ok ? 'sent' : 'failed'} to ${report.escalation_warning.to}` +
        `${report.escalation_warning.retrying ? ' (retry)' : ''}`
      );
    }
    if (report.escalation_alert?.attempted) {
      console.log(
        `  escalation alert: ${report.escalation_alert.ok ? 'sent' : 'failed'} to ${report.escalation_alert.to}` +
        `${report.escalation_alert.retrying ? ' (retry)' : ''}`
      );
    }
    for (const item of report.resolved) {
      console.log(`    RESOLVED ${item.dead_letter_key} (${item.reason})`);
    }
    for (const item of report.still_pending) {
      console.log(`    PENDING ${item.dead_letter_key}: ${item.reason}${item.error ? ` — ${item.error}` : ''}`);
    }
    for (const item of report.stuck) {
      console.log(`    STUCK ${item.dead_letter_key}: ${item.stuck_reason ?? 'LIMIT'} after ${item.attempts} attempts (${item.failure_reason})`);
    }
  }

  if (report.remaining_pending > 0) {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_PENDING [critical] ${report.remaining_pending} ` +
      'PayPal webhook revocation(s) still need a retry or manual repair.\n'
    );
    process.exitCode = 1;
  }
  if (report.stuck_total > 0) {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_STUCK [critical] ${report.stuck_total} ` +
      'PayPal webhook revocation(s) reached the retry limit and need manual repair: ' +
      'run this command with --resolve <key> or --requeue <key>.\n'
    );
    process.exitCode = 1;
  }
  // The escalation finding is already written by the alert code on failure.
  if (report.escalation_alert?.attempted && report.escalation_alert.ok !== true) {
    process.exitCode = 1;
  }
  if (Array.isArray(report.escalation_config_issues) && report.escalation_config_issues.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`retry-paypal-webhook-dead-letters: ${error.message}`);
  process.exit(1);
});
