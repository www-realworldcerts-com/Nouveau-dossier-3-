import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

const useRealPostgres = Boolean(process.env.DATABASE_URL && !/pglite/i.test(process.env.DATABASE_URL));

let PGlite, setPostgresPoolFactory, resetPostgresRuntimeForTests, getPostgresClient;
let db;
let pool;

if (useRealPostgres) {
  ({ setPostgresPoolFactory, resetPostgresRuntimeForTests } = await import('../src/data/postgres-store.mjs'));
  ({ getPostgresClient } = await import('../src/data/postgres-store.mjs'));
  const realClient = await getPostgresClient();
  pool = {
    async query(text, params = []) { return realClient.query(text, params); },
    async connect() {
      const c = await realClient.connect();
      return { async query(t, p) { return c.query(t, p); }, release() { c.release(); } };
    }
  };
  setPostgresPoolFactory(() => pool);
  resetPostgresRuntimeForTests();
  db = { query: (t, p) => realClient.query(t, p) };
} else {
  ({ PGlite } = await import('@electric-sql/pglite'));
  ({ setPostgresPoolFactory, resetPostgresRuntimeForTests } = await import('../src/data/postgres-store.mjs'));
  process.env.DATABASE_URL = 'postgres://pglite-claim/test';
  db = new PGlite();
  const MIGRATIONS_DIR = new URL('../db/migrations/', import.meta.url);
  const migrations = fs.readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
    .sort();
  for (const name of migrations) {
    await db.exec(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
  }
  pool = {
    async query(text, params = []) { return db.query(text, params); },
    async connect() {
      return {
        async query(text, params = []) { return db.query(text, params); },
        release() {}
      };
    }
  };
  setPostgresPoolFactory(() => pool);
  resetPostgresRuntimeForTests();
}

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_ENABLED = 'true';
process.env.FULFILLMENT_ACCESS_SECRET = 'pglite-claim-secret';
process.env.RESEND_API_KEY = 're_test_pglite';
process.env.FULFILLMENT_SUPPORT_EMAIL = 'support@realworldcerts.com';
process.env.FULFILLMENT_FROM_EMAIL = 'billing@realworldcerts.com';
process.env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS = '1';
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://pglite-claim/test';

delete process.env.FULFILLMENT_QUEUE_FILE;

test.after(async () => {
  setPostgresPoolFactory();
  resetPostgresRuntimeForTests();
  if (db && typeof db.close === 'function') await db.close();
});

const { processPayPalRevocationEvent, isOrderRevoked } = await import('../src/financial/access-revocation.mjs');
const { reconcileRefundedAccess } = await import('../src/financial/refund-reconciliation.mjs');

async function insertQueueRow(orderId, captureId) {
  const payload = { order_id: orderId, capture_id: captureId, status: 'DELIVERED', timestamp: '2026-12-26T00:00:00.000Z' };
  await db.query(
    `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET capture_id = EXCLUDED.capture_id, status = EXCLUDED.status, payload = EXCLUDED.payload`,
    [orderId, captureId, 'DELIVERED', JSON.stringify(payload)]
  );
}

function fakePaypal({ refunds = [], disputes = [] } = {}) {
  return {
    searchTransactions: async () => ({
      transaction_details: refunds.map((refund) => ({
        transaction_info: {
          transaction_id: refund.refund_id,
          transaction_status: 'S',
          transaction_event_code: refund.code || 'T1107',
          paypal_reference_id: refund.reference_id,
          transaction_initiation_date: refund.created_at || '2026-12-20T09:00:00.000Z',
          ...(refund.amount || refund.currency
            ? { transaction_amount: { value: refund.amount, currency_code: refund.currency } }
            : {})
        }
      }))
    }),
    listDisputes: async () => ({
      items: disputes.map((dispute) => ({ dispute_id: dispute.dispute_id }))
    }),
    getDispute: async (id) => {
      const dispute = disputes.find((item) => item.dispute_id === id);
      return {
        dispute_id: id,
        create_time: '2026-12-20T09:00:00.000Z',
        status: dispute?.status || 'OPEN',
        ...(dispute?.dispute_outcome ? { dispute_outcome: dispute.dispute_outcome } : {}),
        disputed_transactions: disputes
          .filter((item) => item.dispute_id === id)
          .map((item) => ({ seller_transaction_id: item.reference_id }))
      };
    }
  };
}

test('a real Postgres claim is reclaimed after expiry and the event is processed', async () => {
  await insertQueueRow('ORDER-PG-RECLAIM-1', 'CAP-PG-RECLAIM-1');

  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, recorded_at)
     VALUES ('refund:REF-PG-RECLAIM-1', 'PROCESSING', 'old-owner', now() - interval '30 minutes')`
  );

  const result = await processPayPalRevocationEvent({
    id: 'WH-PG-RECLAIM-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-PG-RECLAIM-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-PG-RECLAIM-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PG-RECLAIM-1' }
      ]
    }
  }, {
    env: process.env,
    now: new Date('2026-12-22T10:00:00.000Z')
  });

  assert.equal(result.deduped, undefined);
  assert.equal(result.applied, true);
  assert.equal(result.reason, 'REVOKED');

  const saved = await db.query(
    "SELECT outcome, claim_owner FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-RECLAIM-1'"
  );
  assert.equal(saved.rows[0].outcome, 'REVOKED');
  assert.equal(saved.rows[0].claim_owner, null);

  const row = await db.query(
    "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-PG-RECLAIM-1'"
  );
  assert.equal(row.rows[0].status, 'REFUNDED');
  assert.equal(await isOrderRevoked('ORDER-PG-RECLAIM-1'), true);
});

test('a real Postgres claim completes and a repeat is deduped', async () => {
  await insertQueueRow('ORDER-PG-DEDUPE-1', 'CAP-PG-DEDUPE-1');

  const event = {
    id: 'WH-PG-DEDUPE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-PG-DEDUPE-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-PG-DEDUPE-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PG-DEDUPE-1' }
      ]
    }
  };

  const first = await processPayPalRevocationEvent(event, { env: process.env, now: new Date('2026-12-22T10:00:00.000Z') });
  assert.equal(first.reason, 'REVOKED');

  const second = await processPayPalRevocationEvent(event, { env: process.env, now: new Date('2026-12-22T10:05:00.000Z') });
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.saved_outcome, 'REVOKED');
});

test('a real Postgres claim is released on failure and a retry can act', async (t) => {
  await insertQueueRow('ORDER-PG-RELEASE-1', 'CAP-PG-RELEASE-1');

  const originalQuery = db.query.bind(db);
  t.after(() => { db.query = originalQuery; pool.query = originalQuery; });
  const fetchImpl = async (url, init) => {
    return new Response(JSON.stringify({ id: 'email-release' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const failingQuery = async (text, params) => {
    const sql = String(text).replace(/\s+/g, ' ').trim().toUpperCase();
    if (sql.includes('FULFILLMENT_QUEUE') && (sql.startsWith('INSERT') || sql.startsWith('UPDATE'))) {
      throw new Error('queue write failed');
    }
    if (sql.includes('PAYPAL_WEBHOOK_EVENTS') && sql.startsWith('UPDATE')) {
      throw new Error('outcome write failed');
    }
    return originalQuery(text, params);
  };
  db.query = failingQuery;
  pool.query = failingQuery;
  pool.connect = async () => ({
    async query(text, params) { return failingQuery(text, params); },
    release() {}
  });

  const event = {
    id: 'WH-PG-RELEASE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-RELEASE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PG-RELEASE-1' }]
    }
  };

  const first = await processPayPalRevocationEvent(event, { env: process.env, fetchImpl });
  assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
  assert.equal(first.alert.ok, true);

  const released = await db.query(
    "SELECT event_id FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-RELEASE-1'"
  );
  assert.equal(released.rows.length, 0, 'the failed claim is released');

  db.query = originalQuery;
  pool.query = originalQuery;
  pool.connect = async () => ({
    async query(text, params) { return originalQuery(text, params); },
    release() {}
  });

  const retryEvent = { ...event, id: 'WH-PG-RELEASE-2' };
  const second = await processPayPalRevocationEvent(retryEvent, { env: process.env, fetchImpl });
  assert.equal(second.reason, 'REVOKED');
});

test('reconciliation reopens a seller-won finding through real Postgres SQL', async () => {
  await insertQueueRow('ORD-CHANGED-WON-PG', 'CAP-CHANGED-WON-PG');

  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
     VALUES ('dispute_resolved:PP-D-CHANGED-WON-PG', 'REFUND_REVOCATION_KEPT', now())`
  );

  await db.query(
    `INSERT INTO refund_reconciliation_state
       (fingerprint, status, kind, capture_id, resolved_at, resolved_reason,
        order_id, dispute_id, dispute_status, dispute_outcome, updated_at, last_event_at)
     VALUES ('order:ORD-CHANGED-WON-PG', 'DELIVERED', 'dispute', 'CAP-CHANGED-WON-PG',
       now(), 'settled_before_revocation', 'ORD-CHANGED-WON-PG',
       'PP-D-CHANGED-WON-PG', 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', now(), now())`
  );

  const env = {
    ...process.env,
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
  };

  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-CHANGED-WON-PG',
        reference_id: 'CAP-CHANGED-WON-PG',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    env,
    client: pool,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-changed-pg' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(report.live_access_count, 1);

  const state = await db.query(
    "SELECT resolved_at, resolved_reason FROM refund_reconciliation_state WHERE fingerprint = 'order:ORD-CHANGED-WON-PG'"
  );
  assert.equal(state.rows[0].resolved_at, null);
});

test('reconciliation detects a stuck PROCESSING claim through real Postgres SQL', async () => {
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
     VALUES ('refund:REF-STUCK-PG-1', 'PROCESSING', now() - interval '30 minutes')`
  );
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
     VALUES ('refund:REF-FRESH-PG-1', 'PROCESSING', now() - interval '1 minute')`
  );
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
     VALUES ('refund:REF-DONE-PG-1', 'REVOKED', now() - interval '30 minutes')`
  );

  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    env: { ...process.env, PAYPAL_WEBHOOK_STUCK_PROCESSING_MS: '900000' },
    client: pool,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(report.stuck_webhook_event_count, 1);
  assert.equal(report.stuck_webhook_events[0].event_id, 'refund:REF-STUCK-PG-1');
  assert.equal(report.stuck_webhook_alert.ok, true);
  assert.equal(sent.length, 1);
});

test('two identical PayPal webhooks at once are deduped in the file store', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-concurrent-file-'));
  const queueFile = path.join(dir, 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-CONCURRENT-FILE-1',
    capture_id: 'CAP-WH-CONCURRENT-FILE-1',
    status: 'DELIVERED',
    access_revoked: false
  }) + '\n');
  const event = {
    id: 'WH-CONCURRENT-FILE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-CONCURRENT-FILE-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-CONCURRENT-FILE-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-CONCURRENT-FILE-1' }
      ]
    }
  };
  const env = { FULFILLMENT_QUEUE_FILE: queueFile };
  const results = await Promise.all([
    processPayPalRevocationEvent(event, { env, queueFile, now: new Date('2026-12-22T10:00:00.000Z') }),
    processPayPalRevocationEvent(event, { env, queueFile, now: new Date('2026-12-22T10:00:00.001Z') })
  ]);
  assert.equal(results.filter((r) => r.reason === 'REVOKED').length, 1);
  assert.equal(results.filter((r) => r.deduped === true).length, 1);
  const rows = fs.readFileSync(queueFile, 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
  const latest = rows.filter((row) => row.order_id === 'ORDER-WH-CONCURRENT-FILE-1').at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('two identical PayPal webhooks at once are deduped in the Postgres store', async () => {
  await insertQueueRow('ORDER-WH-CONCURRENT-PG-1', 'CAP-WH-CONCURRENT-PG-1');
  const event = {
    id: 'WH-CONCURRENT-PG-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-CONCURRENT-PG-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-CONCURRENT-PG-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-CONCURRENT-PG-1' }
      ]
    }
  };
  const results = await Promise.all([
    processPayPalRevocationEvent(event, { env: process.env, now: new Date('2026-12-22T10:00:00.000Z') }),
    processPayPalRevocationEvent(event, { env: process.env, now: new Date('2026-12-22T10:00:00.001Z') })
  ]);
  assert.equal(results.filter((r) => r.reason === 'REVOKED').length, 1);
  assert.equal(results.filter((r) => r.deduped === true).length, 1);
  const row = await db.query(
    "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-WH-CONCURRENT-PG-1'"
  );
  assert.equal(row.rows[0].status, 'REFUNDED');
  assert.equal(await isOrderRevoked('ORDER-WH-CONCURRENT-PG-1'), true);
});