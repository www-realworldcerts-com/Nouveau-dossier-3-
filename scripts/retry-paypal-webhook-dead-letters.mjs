#!/usr/bin/env node
import '../src/load-env.mjs';

import { retryPaypalWebhookDeadLetters } from '../src/financial/paypal-webhook-retry.mjs';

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
  --limit <n>  Most pending events to retry in one run (default 10)
  --json       Machine-readable report
  --help       This help

Exit codes: 0 every pending event was resolved, 1 some events are still
pending or Postgres is unavailable. Re-running is safe: the normal claim and
dedupe rules apply to each retried event.`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);

  const limitRaw = flags.limit === undefined || flags.limit === true ? undefined : Number(flags.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined;
  const report = await retryPaypalWebhookDeadLetters({ ...(limit ? { limit } : {}) });

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`PayPal webhook dead letter retry — ${report.at}`);
    console.log(`  pending ${report.pending}; resolved ${report.resolved.length}; still pending ${report.still_pending.length}`);
    for (const item of report.resolved) {
      console.log(`    RESOLVED ${item.dead_letter_key} (${item.reason})`);
    }
    for (const item of report.still_pending) {
      console.log(`    PENDING ${item.dead_letter_key}: ${item.reason}${item.error ? ` — ${item.error}` : ''}`);
    }
  }

  if (report.still_pending.length > 0) {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_PENDING [critical] ${report.still_pending.length} ` +
      'PayPal webhook revocation(s) still need a retry or manual revocation.\\n'
    );
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`retry-paypal-webhook-dead-letters: ${error.message}`);
  process.exit(1);
});
