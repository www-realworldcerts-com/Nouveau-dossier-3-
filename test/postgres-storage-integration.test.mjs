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

run('Postgres order store writes one order per quote and records the PayPal id', async () => {
  const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
  const { getCheckoutOrderStore } = await import('../src/sales/checkout-order-store.mjs');
  const quoteId = `INTEGRATION-QUOTE-${Date.now()}`;
  const client = await getPostgresClient();
  const store = await getCheckoutOrderStore();
  try {
    await store.beginOrder({
      quoteId,
      productId: 'course-1',
      amountCents: 1900,
      currency: 'usd',
      requestId: 'req-1'
    });
    await store.beginOrder({
      quoteId,
      productId: 'course-2',
      amountCents: 9900,
      currency: 'eur',
      requestId: 'req-2'
    });

    const inserted = await client.query(
      'SELECT product_id, amount_cents, currency, request_id, status FROM orders WHERE quote_id = $1',
      [quoteId]
    );
    assert.equal(inserted.rows.length, 1, 'a retried quote must not write a second order');
    assert.equal(inserted.rows[0].product_id, 'course-1');
    assert.equal(Number(inserted.rows[0].amount_cents), 1900);
    assert.equal(String(inserted.rows[0].currency).trim(), 'USD');
    assert.equal(inserted.rows[0].request_id, 'req-1');
    assert.equal(inserted.rows[0].status, 'pending_paypal');

    await store.markOrderCreated({ quoteId, providerOrderId: `ORDER-${quoteId}` });
    const marked = await client.query(
      'SELECT status, provider_order_id FROM orders WHERE quote_id = $1',
      [quoteId]
    );
    assert.equal(marked.rows[0].status, 'created');
    assert.equal(marked.rows[0].provider_order_id, `ORDER-${quoteId}`);
  } finally {
    await client.query('DELETE FROM orders WHERE quote_id = $1', [quoteId]);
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
  const otherOrderId = `INTEGRATION-DRAIN-OTHER-${Date.now()}`;
  const client = await getPostgresClient();
  const queue = createPostgresFulfillmentQueue({ client });
  try {
    await queue.append({
      order_id: otherOrderId,
      status: 'PENDING_EMAIL',
      timestamp: new Date().toISOString(),
      customer_email: 'other@example.com'
    });
    await queue.append({
      order_id: orderId,
      status: 'PENDING_EMAIL',
      timestamp: new Date().toISOString(),
      customer_email: 'buyer@example.com'
    });

    const calls = [];
    const paypal = {
      getPayPalOrderDetails: async (id) => {
        calls.push(id);
        return {
          id,
          status: 'COMPLETED',
          payer: { email_address: 'buyer@example.com' },
          purchase_units: [{
            description: 'Course',
            amount: { value: '19.00', currency_code: 'USD' },
            payments: { captures: [{ id: `CAP-${id}`, status: 'COMPLETED', amount: { value: '19.00', currency_code: 'USD' } }] }
          }]
        };
      }
    };
    const report = await drainFulfillmentQueue({
      orderIds: [orderId],
      paypal,
      fulfill: async () => ({ ok: true, delivery: 'emailed', email: { ok: true, id: 'email-integration' } }),
      apply: true
    });

    assert.deepEqual(calls, [orderId], 'the drain must lookup only the scoped order');
    assert.equal(report.delivered.length, 1);
    assert.equal(report.delivered[0].order_id, orderId);
    const latest = await queue.latest(orderId);
    assert.equal(latest.status, 'DELIVERED');
    const other = await queue.latest(otherOrderId);
    assert.equal(other.status, 'PENDING_EMAIL', 'another queued order must not be marked delivered');
  } finally {
    await client.query('DELETE FROM fulfillment_queue WHERE order_id = ANY($1::text[])', [[orderId, otherOrderId]]);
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