import assert from 'node:assert/strict';
import test from 'node:test';

const hasDatabase = Boolean(process.env.DATABASE_URL);
const run = hasDatabase ? test : test.skip;

run('Postgres storage readiness check passes', async () => {
  const { checkCheckoutStorageReadiness } = await import('../src/sales/checkout-order-store.mjs');
  const readiness = await checkCheckoutStorageReadiness();
  assert.equal(readiness.ok, true);
  assert.deepEqual(readiness.missing, []);
});

run('Postgres ledger prepays, deduplicates, and records email status', async () => {
  const { SettlementLedger } = await import('../src/financial/SettlementLedger.mjs');
  const orderId = `INTEGRATION-LEDGER-${Date.now()}`;
  const ledger = new SettlementLedger();
  try {
    const first = await ledger.prepayFulfillment({
      orderId,
      revenueAmount: 19,
      currency: 'USD',
      costCents: 200,
      productId: 'course-1',
      captureId: `CAP-${orderId}`
    });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.availableCents, 1700);

    const duplicate = await ledger.prepayFulfillment({
      orderId,
      revenueAmount: 19,
      currency: 'USD',
      costCents: 200
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);

    const marked = await ledger.markFulfillmentEmail(orderId, {
      status: 'sent',
      emailId: 'email-integration-1'
    });
    assert.equal(marked.ok, true);
  } finally {
    const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
    const client = await getPostgresClient();
    await client.query('DELETE FROM ledger_entries WHERE order_id = $1', [orderId]);
    await client.query('DELETE FROM fulfillment_queue WHERE order_id = $1', [orderId]);
  }
});

run('Postgres fulfillment queue stores and reads a queue entry', async () => {
  const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
  const { createPostgresFulfillmentQueue } = await import('../src/real/fulfillment/PostgresFulfillmentQueue.mjs');
  const orderId = `INTEGRATION-QUEUE-${Date.now()}`;
  const client = await getPostgresClient();
  const queue = createPostgresFulfillmentQueue({ client });
  try {
    await queue.append({
      order_id: orderId,
      capture_id: `CAP-${orderId}`,
      status: 'DELIVERED',
      timestamp: new Date().toISOString(),
      customer_email: 'buyer@example.com'
    });

    const latest = await queue.latest(orderId);
    assert.equal(latest.order_id, orderId);
    assert.equal(latest.status, 'DELIVERED');
    assert.equal(latest.capture_id, `CAP-${orderId}`);
  } finally {
    await client.query('DELETE FROM fulfillment_queue WHERE order_id = $1', [orderId]);
  }
});

run('Postgres drain delivers a queued paid order', async () => {
  const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
  const { createPostgresFulfillmentQueue } = await import('../src/real/fulfillment/PostgresFulfillmentQueue.mjs');
  const { drainFulfillmentQueue } = await import('../src/real/fulfillment/fulfillment-drain.mjs');
  const orderId = `INTEGRATION-DRAIN-${Date.now()}`;
  const client = await getPostgresClient();
  const queue = createPostgresFulfillmentQueue({ client });
  try {
    await queue.append({
      order_id: orderId,
      status: 'PENDING_EMAIL',
      timestamp: new Date().toISOString(),
      customer_email: 'buyer@example.com'
    });

    const paypal = {
      getPayPalOrderDetails: async () => ({
        id: orderId,
        status: 'COMPLETED',
        payer: { email_address: 'buyer@example.com' },
        purchase_units: [{
          description: 'Course',
          amount: { value: '19.00', currency_code: 'USD' },
          payments: { captures: [{ id: `CAP-${orderId}`, status: 'COMPLETED', amount: { value: '19.00', currency_code: 'USD' } }] }
        }]
      })
    };
    const report = await drainFulfillmentQueue({
      paypal,
      fulfill: async () => ({ ok: true, delivery: 'emailed', email: { ok: true, id: 'email-integration' } }),
      apply: true
    });

    assert.equal(report.delivered.length, 1);
    assert.equal(report.delivered[0].order_id, orderId);
    const latest = await queue.latest(orderId);
    assert.equal(latest.status, 'DELIVERED');
  } finally {
    await client.query('DELETE FROM fulfillment_queue WHERE order_id = $1', [orderId]);
  }
});

run('Postgres webhook registry records once and detects replays', async () => {
  const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
  const { postgresWebhookRegistry } = await import('../src/real/psp/webhook-registry.mjs');
  const pspId = `INTEGRATION-WEBHOOK-${Date.now()}`;
  const client = await getPostgresClient();
  const registry = postgresWebhookRegistry({ client });
  try {
    const first = await registry.record({
      psp_id: pspId,
      event_id: `EVENT-${pspId}`,
      transmission_id: `TX-${pspId}`,
      amount: 19,
      currency: 'USD'
    });
    assert.equal(first.recorded, true);

    const replay = await registry.record({
      psp_id: pspId,
      event_id: `EVENT-${pspId}`,
      transmission_id: `TX-${pspId}`,
      amount: 19,
      currency: 'USD'
    });
    assert.equal(replay.recorded, false);
    assert.equal(replay.reason, 'already_recorded');

    assert.equal(await registry.has(pspId), true);
    assert.equal((await registry.entries()).some((entry) => entry.psp_id === pspId), true);
  } finally {
    await client.query('DELETE FROM webhook_receipts WHERE psp_id = $1', [pspId]);
  }
});