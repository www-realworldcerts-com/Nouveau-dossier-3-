#!/usr/bin/env node
import '../src/load-env.mjs';

import {
  getPayPalDisputeDetails,
  listPayPalDisputes,
  searchTransactions
} from '../src/paypal-api.mjs';
import {
  findRefundedOrdersWithLiveAccess,
  loadFulfillmentQueueEntries,
  loadPayPalRefundAndDisputeReferences
} from '../src/financial/refund-reconciliation.mjs';
import { getPostgresClient } from '../src/data/postgres-store.mjs';
import { postgresWebhookDeadLetterStore } from '../src/financial/paypal-webhook-dead-letter.mjs';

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

const HELP = `Reconcile PayPal refunds and disputes with access state and create missing dead letters.

Usage:
  node scripts/reconcile-paypal-dead-letters.mjs [options]

Options:
  --lookback-days <n>  Days of PayPal history to scan (default 30)
  --queue <file>       Fulfillment queue file (default $FULFILLMENT_QUEUE_FILE or Postgres)
  --json               Machine-readable report
  --help               This help

Exit codes: 0 clean or dead letters created, 1 error.`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);

  const lookbackDays = Number(flags['lookback-days'] || 30);
  const now = new Date();
  const from = new Date(now.getTime() - lookbackDays * 86400000);
  const to = now;

  const queue = await loadFulfillmentQueueEntries({
    queueFile: typeof flags.queue === 'string' ? flags.queue : null
  });
  const references = await loadPayPalRefundAndDisputeReferences({
    paypal: {
      searchTransactions,
      listDisputes: listPayPalDisputes,
      getDispute: getPayPalDisputeDetails
    },
    from,
    to
  });
  const { live_access: liveAccess } = findRefundedOrdersWithLiveAccess({
    references: references.refunds.concat(references.disputes || []),
    entries: queue.entries
  });

  const pg = await getPostgresClient();
  if (!pg) throw new Error('Dead letter reconciliation needs Postgres: set DATABASE_URL.');
  const store = postgresWebhookDeadLetterStore(pg);

  const created = [];
  const skipped = [];
  for (const order of liveAccess) {
    if (!order.order_id) {
      skipped.push({ reason: 'NO_ORDER_ID', order });
      continue;
    }
    const isDispute = order.kind === 'dispute';
    const refundId = order.refund_id || null;
    const disputeId = order.dispute_id || null;
    const key = isDispute
      ? (disputeId ? `dispute:${disputeId}` : `order:${order.order_id}`)
      : (refundId ? `refund:${refundId}` : `order:${order.order_id}`);
    const existing = await pg.query(
      'SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
      [key]
    );
    if (existing.rows.length && ['PENDING', 'STUCK'].includes(existing.rows[0].status)) {
      skipped.push({ reason: 'ALREADY_OPEN', dead_letter_key: key });
      continue;
    }
    const eventId = `recon-${key}`;
    const eventType = isDispute ? 'CUSTOMER.DISPUTE.CREATED' : 'PAYMENT.CAPTURE.REFUNDED';
    const payload = {
      id: eventId,
      event_type: eventType,
      create_time: new Date().toISOString(),
      resource: {
        id: isDispute ? (disputeId || order.order_id) : (refundId || order.order_id),
        ...(isDispute ? { dispute_id: disputeId || order.order_id } : {}),
        supplementary_data: { related_ids: { order_id: order.order_id } }
      }
    };
    await store.record({
      deadLetterKey: key,
      eventId,
      eventType,
      payload,
      reason: 'RECONCILIATION_MISSING_DEAD_LETTER',
      error: 'access still live after refund'
    });
    created.push({ dead_letter_key: key, order_id: order.order_id });
  }

  const report = {
    at: new Date().toISOString(),
    scanned: liveAccess.length,
    created: created.length,
    created_keys: created,
    skipped
  };

  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Dead letter reconciliation - ${report.at}`);
    console.log(`  live-access refunds: ${report.scanned}`);
    console.log(`  dead letters created: ${report.created}`);
    for (const item of created) console.log(`    ${item.dead_letter_key} (${item.order_id})`);
  }
}

main().catch((error) => {
  console.error(`reconcile-paypal-dead-letters: ${error.message}`);
  process.exit(1);
});
