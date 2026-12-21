#!/usr/bin/env node
import { getPayPalOrderDetails, refundPayPalCapture } from '../src/paypal-api.mjs';
import { refundPaidOrder } from '../src/financial/refund-service.mjs';
import { getPostgresFulfillmentQueue } from '../src/real/fulfillment/PostgresFulfillmentQueue.mjs';

try { await import('../src/load-env.mjs'); } catch {}

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i += 1; }
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
if (flags.help) {
  console.log('Usage: node scripts/refund-order.mjs --order-id <paypal-order-id> [--reason <text>]');
  process.exit(0);
}
const orderId = typeof flags['order-id'] === 'string' ? flags['order-id'] : (typeof flags.order === 'string' ? flags.order : null);
if (!orderId) {
  console.error('Missing --order-id');
  process.exit(1);
}

const queue = await getPostgresFulfillmentQueue();
if (!queue) {
  console.error('Postgres fulfillment queue is not available. Set DATABASE_URL.');
  process.exit(1);
}

let order;
try {
  order = await getPayPalOrderDetails(orderId);
} catch (error) {
  console.error(`Could not read PayPal order: ${error?.message ?? error}`);
  process.exit(1);
}

const result = await refundPaidOrder({
  order,
  refundImpl: async (captureId, amount, currency) =>
    refundPayPalCapture(captureId, { amount, currency }),
  queue: (entry) => queue.append(entry),
  now: new Date(),
  reason: typeof flags.reason === 'string' ? flags.reason : 'customer_request'
});

console.log(JSON.stringify(result, null, 2));
if (result.ok && result.access_revoked !== true) {
  console.error('Refund succeeded, but the order was not recorded as revoked. The buyer can still open /access/<token>. Retry the queue write before closing the ticket.');
}
process.exit(result.ok && result.access_revoked === true ? 0 : 1);