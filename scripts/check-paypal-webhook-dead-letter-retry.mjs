#!/usr/bin/env node
import '../src/load-env.mjs';

import { closePostgresClients } from '../src/data/postgres-store.mjs';
import { checkDeadLetterRetryWatchdog } from '../src/financial/paypal-webhook-dead-letter-watchdog.mjs';

/**
 * Alert support when pending or stuck dead letters exist and the retry run is
 * missing or stale. Exit codes: 0 fresh or no rows, 2 stale with alert sent or
 * throttled, 1 error or alert could not be sent.
 */

const HELP = `Alert support when PayPal webhook dead letters still need retry.

Usage:
  node scripts/check-paypal-webhook-dead-letter-retry.mjs [options]

Options:
  --json   Machine-readable report
  --help   This help

Env:
  PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES
    Minutes before a missing retry run alerts (default 30)
  PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_WATCHDOG_COOLDOWN_MS
    Alert cooldown in milliseconds (default 24 hours)
  PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS
    Days to keep RESOLVED rows; cleanup runs on every check (default 90)

Exit codes: 0 fresh or no rows, 2 stale with alert sent or throttled,
1 error, the support alert failed, or dead letter cleanup failed.`;

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help')) return console.log(HELP);

  const report = await checkDeadLetterRetryWatchdog();

  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!report.stale) {
    console.log(report.pending + report.stuck === 0
      ? `No pending or stuck PayPal webhook dead letters (last retry: ${report.last_retry_at || 'none'}).`
      : `PayPal webhook dead-letter retry is current (last retry: ${report.last_retry_at || 'none'}; pending ${report.pending}, stuck ${report.stuck}).`);
  } else {
    const status = report.alert?.reason === 'THROTTLED'
      ? 'cooldown (already sent within the cooldown)'
      : report.alert?.ok
        ? 'sent'
        : `failed (${report.alert?.reason || 'unknown'})`;
    console.log(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE [high] Last completed retry run: ` +
      `${report.last_retry_at || 'none'}. Pending: ${report.pending}; stuck: ${report.stuck}. ` +
      `Support alert: ${status}.`
    );
  }

  if (report.stale && report.alert?.reason === 'THROTTLED') {
    process.exitCode = 2;
  } else if (report.stale && report.alert?.ok !== true) {
    process.exitCode = 1;
  } else if (report.stale) {
    process.exitCode = 2;
  }
  if (report.cleanup?.error || (report.cleanup_alert?.attempted && report.cleanup_alert?.ok !== true)) {
    process.exitCode = 1;
  }
  if (Array.isArray(report.escalation_config_issues) && report.escalation_config_issues.length > 0) {
    process.exitCode = 1;
  }
  // The escalation finding is already written by the alert code on failure.
  if (report.escalation_alert?.attempted && report.escalation_alert.ok !== true) {
    process.exitCode = 1;
  }
  await closePostgresClients();
}

main().catch((error) => {
  console.error(`check-paypal-webhook-dead-letter-retry: ${error.message}`);
  process.exit(1);
});
