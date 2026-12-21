#!/usr/bin/env node
import { getPayPalOrderDetails, refundPayPalCapture } from '../src/paypal-api.mjs';
import { refundAdminOrder } from '../src/financial/refund-service.mjs';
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
  console.log('Usage: node scripts/refund-order.mjs --order-id <paypal-order-id> [--reason <text>] [--actor <name>]');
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

function resolveActor() {
  const flag = typeof flags.actor === 'string' ? flags.actor.trim() : '';
  if (flag) return flag;
  return String(process.env.USER || process.env.USERNAME || '').trim() || 'unknown';
}

// Checks the queue row and the PayPal order for an existing refund before it
// calls PayPal to refund again, and records who ran the refund, when and why.
const result = await refundAdminOrder({
  orderId,
  queue,
  getOrder: (id) => getPayPalOrderDetails(id),
  refundImpl: async (captureId, amount, currency) =>
    refundPayPalCapture(captureId, { amount, currency }),
  actor: resolveActor(),
  now: new Date(),
  reason: typeof flags.reason === 'string' ? flags.reason : 'customer_request'
});

console.log(JSON.stringify(result, null, 2));
if (!result.ok) {
  console.error(result.error || `Refund failed: ${result.reason}`);
} else if (result.access_revoked !== true) {
  console.error(result.action_required || 'Refund succeeded, but the order was not recorded as revoked. Revoke it by hand before closing the ticket.');
}
process.exit(result.ok && result.access_revoked === true ? 0 : 1);