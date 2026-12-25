#!/usr/bin/env node
import '../src/load-env.mjs';

import {
  getPayPalDisputeDetails,
  listPayPalDisputes,
  searchTransactions
} from '../src/paypal-api.mjs';
import {
  markRefundFindingResolved,
  reconcileRefundedAccess,
  revokeRefundFinding
} from '../src/financial/refund-reconciliation.mjs';

/**
 * Scheduled refund/dispute access reconciliation.
 *
 * Reads PayPal refunds and disputes for the window, compares them with the
 * latest fulfillment_queue row, and emails support when a refunded order still
 * answers /access/<token>. Exit codes: 0 clean, 2 live-access findings, 1 error
 * or a support alert that could not be sent.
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

const HELP = `Reconcile PayPal refunds and disputes with the fulfillment queue.

Usage:
  node scripts/reconcile-refunds.mjs [options]

Options:
  --lookback-days <n>  Days of PayPal history to scan (default 30)
  --queue <file>       Fulfillment queue file (default $FULFILLMENT_QUEUE_FILE or Postgres on Vercel)
  --resolve <finding>  Mark order:<id> or reference:<id> resolved and stop reminders
  --revoke <finding>   Set the matching queue row REFUNDED with read-back confirmation
  --dry-run            With --revoke, show what would change without writing
  --no-alert           Do not email support; only report
  --json               Machine-readable report
  --help               This help

Exit codes: 0 clean or revoked/dry run, 2 live-access finding or missed/gap alert,
1 error, failed alert or failed revoke.`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);

  if (flags.revoke !== undefined) {
    if (flags.revoke === true) {
      throw new Error('--revoke needs a finding fingerprint, for example order:ORD-123.');
    }
    const revoked = await revokeRefundFinding({
      fingerprint: flags.revoke,
      queueFile: typeof flags.queue === 'string' ? flags.queue : null,
      dryRun: Boolean(flags['dry-run'])
    });
    if (flags.json) {
      console.log(JSON.stringify(revoked, null, 2));
    } else if (revoked.dry_run) {
      if (revoked.already_revoked) {
        console.log(`Dry run: ${revoked.order_id} is already REFUNDED; no change needed.`);
      } else if (revoked.current_status) {
        console.log(`Dry run: would set ${revoked.order_id}${revoked.capture_id ? ` (capture ${revoked.capture_id})` : ''} from ${revoked.current_status} to REFUNDED.`);
      } else {
        console.log(`Dry run: would add ${revoked.order_id} as REFUNDED.`);
      }
    } else if (revoked.revoked) {
      console.log(`Revoked ${revoked.fingerprint}: queue row ${revoked.order_id} confirmed REFUNDED and access blocked (${revoked.changed ? 'changed' : 'already REFUNDED'}).`);
    } else {
      process.stderr.write(`Revoke failed for ${revoked.fingerprint}: ${revoked.reason ?? 'unknown'}.\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (flags.resolve !== undefined) {
    if (flags.resolve === true) {
      throw new Error('--resolve needs a finding fingerprint, for example order:ORD-123.');
    }
    const resolved = await markRefundFindingResolved({
      fingerprint: flags.resolve,
      queueFile: typeof flags.queue === 'string' ? flags.queue : null
    });
    console.log(`Marked ${resolved.fingerprint} resolved. Reminders stopped; confirm /access returns 410.`);
    return;
  }

  const report = await reconcileRefundedAccess({
    paypal: {
      searchTransactions,
      listDisputes: listPayPalDisputes,
      getDispute: getPayPalDisputeDetails
    },
    queueFile: typeof flags.queue === 'string' ? flags.queue : null,
    lookbackDays: Number(flags['lookback-days'] || 30),
    alertSupport: !flags['no-alert']
  });

  const alertFailed = Boolean(report.alert && report.alert.ok !== true);
  if (alertFailed) {
    process.stderr.write(
      `FINDING REFUND_RECONCILIATION_ALERT_NOT_SENT [critical] Support was not emailed about ` +
      `${report.live_access_count} refunded order(s) with live access (${report.alert.reason ?? 'unknown'}).\n`
    );
  }
  const scanAlertFailed = Boolean(report.scan_error_alert && report.scan_error_alert.ok !== true);
  if (scanAlertFailed) {
    process.stderr.write(
      `FINDING REFUND_RECONCILIATION_SCAN_ALERT_NOT_SENT [critical] Support was not emailed that ` +
      `a PayPal scan source failed (${report.scan_error_alert.reason ?? 'unknown'}).\n`
    );
  }
  const runHealth = report.run_health;
  const runProblem = Boolean(runHealth && (runHealth.missed_run || runHealth.gap_exceeds_lookback));
  const runAlertFailed = Boolean(runHealth?.alert && runHealth.alert.ok !== true);
  if (runAlertFailed) {
    process.stderr.write(
      `FINDING REFUND_RECONCILIATION_RUN_ALERT_NOT_SENT [critical] Support was not emailed about ` +
      `the reconciliation scan gap (${runHealth.alert.reason ?? 'unknown'}).\n`
    );
  }

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Refund reconciliation — ${report.at}`);
    console.log(`  queue: ${report.queue}`);
    if (report.skipped === 'LOCKED') {
      console.log('  skipped: another refund reconciliation run is active.');
    }
    console.log(`  scanned ${report.scanned_refunds} refund(s) and ${report.scanned_disputes} dispute transaction(s)`);
    if (runProblem) {
      const reasons = [];
      if (runHealth.missed_run) reasons.push(`missed scheduled run (gap ${Math.round(runHealth.gap_ms / 60000)} minute(s), last success ${runHealth.last_success_at})`);
      if (runHealth.gap_exceeds_lookback) reasons.push(`gap exceeds ${runHealth.scan_window_days}-day scan window`);
      console.log(`  RUN GAP: ${reasons.join('; ')}`);
      const status = !runHealth.alert
        ? 'disabled'
        : runHealth.alert.skipped === 'ALREADY_ALERTED'
          ? 'skipped (watchdog already alerted)'
          : runHealth.alert.ok ? 'sent' : `failed (${runHealth.alert.reason || 'unknown'})`;
      console.log(`  schedule alert: ${status}`);
    }
    if (report.auto_revoked_count) {
      console.log(`  auto-revoked: ${report.auto_revoked_count} confirmed refund or dispute finding(s); queue row confirmed REFUNDED and access blocked.`);
    }
    for (const failure of report.auto_revoke_failures) {
      console.log(`  AUTO-REVOKE FAILED ${failure.order_id}: ${failure.error}`);
    }
    if (!report.live_access_count) {
      console.log('  no refunded order with live access.');
    } else {
      console.log(`  LIVE ACCESS: ${report.live_access_count}`);
      for (const order of report.live_access) {
        const subject = order.order_id || `reference ${order.reference_id}`;
        const amount = order.refund_amount
          ? ` — total refund ${order.refund_amount}${order.refund_currency ? ` ${order.refund_currency}` : ''}`
          : '';
        const disputeInfo = order.kind === 'dispute'
          ? [
              order.dispute_status ? `status ${order.dispute_status}` : null,
              order.dispute_outcome ? `outcome ${order.dispute_outcome}` : null
            ].filter(Boolean).join(', ')
          : '';
        const dispute = order.kind === 'dispute' && disputeInfo ? ` (${disputeInfo})` : '';
        const refundCount = Array.isArray(order.refund_items) ? order.refund_items.length : 0;
        const refundOf = order.kind !== 'dispute' && refundCount > 1 ? ` (1 of ${refundCount} refunds)` : '';
        console.log(`    ${subject} — ${order.status || 'unknown'} — ${order.kind} ${order.refund_id || order.dispute_id || ''}${refundOf}${dispute}${amount}`.trim());
      }
      if (report.alert) {
        const status = report.alert.skipped === 'THROTTLED'
          ? 'throttled (already sent within cooldown)'
          : report.alert.ok ? (report.alert.reminder ? 'reminder sent' : 'sent') : `failed (${report.alert.reason || 'unknown'})`;
        console.log(`  support alert: ${status}`);
      } else {
        console.log('  support alert: disabled');
      }
    }
    for (const skipped of report.skipped_disputes) {
      console.log(`  SKIPPED DISPUTE ${skipped.dispute_id}: ${skipped.error}`);
    }
    for (const error of report.errors) {
      console.log(`  ERROR ${error.source}: ${error.error}`);
    }
  }

  if (report.errors.length || alertFailed || runAlertFailed || scanAlertFailed) process.exitCode = 1;
  else if (report.live_access_count || runProblem) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`reconcile-refunds: ${error.message}`);
  process.exit(1);
});
