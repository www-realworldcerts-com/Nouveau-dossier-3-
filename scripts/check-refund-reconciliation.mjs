#!/usr/bin/env node
import '../src/load-env.mjs';

import { checkRefundReconciliationWatchdog } from '../src/financial/refund-reconciliation.mjs';

/**
 * Independent watchdog for scheduled refund reconciliation.
 *
 * Reads the stored last successful scan time and emails support when it is
 * missing or older than REFUND_RECONCILIATION_MISSED_RUN_MS (default 90
 * minutes). Exit codes: 0 fresh, 2 stale with alert sent, 1 error or alert
 * could not be sent.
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

const HELP = `Alert support when scheduled refund reconciliation stops running.

Usage:
  node scripts/check-refund-reconciliation.mjs [options]

Options:
  --queue <file>  Fulfillment queue file (default $FULFILLMENT_QUEUE_FILE or Postgres on Vercel)
  --json          Machine-readable report
  --help          This help

Exit codes: 0 last scan is fresh or the check is skipped, 2 last scan is stale
and the alert was sent, 1 error or the support alert failed.`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);

  const report = await checkRefundReconciliationWatchdog({
    queueFile: typeof flags.queue === 'string' ? flags.queue : null
  });

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.skipped === 'LOCKED') {
    console.log('Refund reconciliation watchdog check skipped: another check is active.');
  } else if (report.skipped === 'SCAN_ACTIVE') {
    console.log('Refund reconciliation watchdog check skipped: a scan is active.');
  } else if (!report.stale) {
    console.log(`Refund reconciliation schedule is running (last success: ${report.last_success_at}).`);
  } else {
    const status = report.alert?.skipped === 'THROTTLED'
      ? 'cooldown (already sent within the cooldown)'
      : report.alert?.ok
        ? 'sent'
        : `failed (${report.alert?.reason || 'unknown'})`;
    console.log(
      `FINDING REFUND_RECONCILIATION_STOPPED [critical] Last successful scan: ` +
      `${report.last_success_at || 'none'}. Support alert: ${status}.`
    );
  }

  if (report.stale && report.alert?.ok !== true) {
    process.stderr.write(
      `FINDING REFUND_RECONCILIATION_ALERT_NOT_SENT [critical] Support was not emailed that ` +
      `scheduled refund reconciliation stopped (${report.alert?.reason ?? 'unknown'}).\n`
    );
    process.exitCode = 1;
  } else if (report.stale) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`check-refund-reconciliation: ${error.message}`);
  process.exit(1);
});
