import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';

import {
  checkRefundReconciliationWatchdog,
  markRefundFindingResolved,
  reconcileRefundedAccess
} from '../src/financial/refund-reconciliation.mjs';
import { createPayPalRevocationEventProcessor, isOrderRevoked, processPayPalRevocationEvent } from '../src/financial/access-revocation.mjs';
import {
  appendFulfillmentQueueEntry,
  createPostgresFulfillmentQueue
} from '../src/real/fulfillment/PostgresFulfillmentQueue.mjs';

const MIGRATIONS_DIR = new URL('../db/migrations/', import.meta.url);

async function openMigratedDb(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const migrations = fs.readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
    .sort();
  for (const name of migrations) {
    await db.exec(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
  }
  return { db, client: { query: (text, params = []) => db.query(text, params) } };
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

function busyLockClient(client) {
  return {
    query: (text, params = []) => {
      if (/pg_try_advisory_lock/.test(text)) return Promise.resolve({ rows: [{ locked: false }] });
      return client.query(text, params);
    }
  };
}

function singleConnectionPool(client, onQuery = () => {}) {
  let held = false;
  const query = (text, params = []) => {
    onQuery(String(text).trim());
    return client.query(text, params);
  };
  return {
    async query(text, params = []) {
      if (held) throw new Error('pool exhausted while the lock connection is held');
      return query(text, params);
    },
    async connect() {
      if (held) throw new Error('pool exhausted');
      held = true;
      return {
        query,
        release: () => { held = false; }
      };
    }
  };
}

function emailCapture() {
  const sent = [];
  return {
    sent,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
}

async function insertQueueRow(db, { orderId, captureId, status = 'DELIVERED', amount = null, currency = null }) {
  const payload = {
    order_id: orderId,
    capture_id: captureId,
    status,
    timestamp: '2026-12-20T09:00:00.000Z',
    ...(amount !== null ? { amount } : {}),
    ...(currency !== null ? { currency } : {})
  };
  await db.query(
    `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET
       capture_id = EXCLUDED.capture_id,
       status = EXCLUDED.status,
       payload = EXCLUDED.payload`,
    [orderId, captureId, status, JSON.stringify(payload)]
  );
}

const env = {
  VERCEL: '1',
  DATABASE_URL: 'postgres://test',
  RESEND_API_KEY: 're_test',
  REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000'
};

test('Postgres reminder continues for an unresolved finding after the PayPal lookback window', async (t) => {
  const { db, client: baseClient } = await openMigratedDb(t);
  const client = {
    async query(text, params = []) {
      if (/^\s*INSERT INTO fulfillment_queue\b/i.test(String(text))) {
        throw new Error('queue write failed');
      }
      return baseClient.query(text, params);
    }
  };
  await insertQueueRow(db, { orderId: 'ORD-REMIND', captureId: 'CAP-REMIND' });
  const { sent, fetchImpl } = emailCapture();

  const first = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{ dispute_id: 'PP-D-REMIND', reference_id: 'CAP-REMIND' }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  const stored = (await db.query(
    `SELECT status, kind, capture_id, resolved_at FROM refund_reconciliation_state WHERE fingerprint = 'order:ORD-REMIND'`
  )).rows[0];
  assert.equal(stored.status, 'DELIVERED');
  assert.equal(stored.kind, 'dispute');
  assert.equal(stored.capture_id, 'CAP-REMIND');
  assert.equal(stored.resolved_at, null);

  await db.query(
    `UPDATE refund_reconciliation_state SET updated_at = now() - interval '2 days' WHERE fingerprint = 'order:ORD-REMIND'`
  );
  const reminder = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    env,
    client,
    fetchImpl
  });
  assert.equal(reminder.scanned_disputes, 0);
  assert.equal(reminder.live_access_count, 1);
  assert.equal(reminder.live_access[0].order_id, 'ORD-REMIND');
  assert.equal(reminder.alert.reminder, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /order:ORD-REMIND/);

  await markRefundFindingResolved({ fingerprint: 'order:ORD-REMIND', env, client });
  await db.query(
    `UPDATE refund_reconciliation_state SET updated_at = now() - interval '2 days' WHERE fingerprint = 'order:ORD-REMIND'`
  );
  const afterResolve = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    env,
    client,
    fetchImpl
  });
  assert.equal(afterResolve.live_access_count, 0);
  assert.equal(afterResolve.alert, null);
  assert.equal(sent.length, 2, 'a resolved finding does not remind');

  await db.query(`UPDATE fulfillment_queue SET status = 'REFUNDED' WHERE order_id = 'ORD-REMIND'`);
  const fixed = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    env,
    client,
    fetchImpl
  });
  assert.equal(fixed.live_access_count, 0);
  const remaining = await db.query(
    `SELECT resolved_at FROM refund_reconciliation_state WHERE fingerprint = 'order:ORD-REMIND'`
  );
  assert.equal(remaining.rows.length, 1, 'a REFUNDED queue row keeps the resolved finding');
  assert.ok(remaining.rows[0].resolved_at);
});

test('Postgres auto-resolves a finding when its fulfillment_queue row becomes REFUNDED', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, {
    orderId: 'ORD-AUTO',
    captureId: 'CAP-AUTO',
    amount: 30,
    currency: 'USD'
  });
  const { sent, fetchImpl } = emailCapture();

  const first = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{ refund_id: 'REF-AUTO', reference_id: 'CAP-AUTO', amount: '-5.00', currency: 'USD' }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(first.live_access_count, 1);
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  await db.query(`UPDATE fulfillment_queue SET status = 'REFUNDED' WHERE order_id = 'ORD-AUTO'`);
  const fixed = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    env,
    client,
    fetchImpl
  });
  assert.equal(fixed.live_access_count, 0);
  assert.equal(fixed.alert, null);
  assert.equal(sent.length, 1, 'no alert is sent for an auto-resolved finding');
  const row = (await db.query(
    `SELECT resolved_at FROM refund_reconciliation_state WHERE fingerprint = 'order:ORD-AUTO'`
  )).rows[0];
  assert.ok(row?.resolved_at, 'the finding is auto-resolved');
});

test('Postgres stores refund amount and currency on an unresolved finding and shows them in the alert', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [
        { refund_id: 'REF-AMOUNT', reference_id: 'CAP-AMOUNT', amount: '-7.50', currency: 'EUR' },
        { refund_id: 'REF-AMOUNT-2', reference_id: 'CAP-AMOUNT', amount: '-4.50', currency: 'EUR' }
      ]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(report.live_access_count, 1);
  assert.equal(report.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /refund REF-AMOUNT \(1 of 2 refunds\); total refund amount -12\.00 EUR/);
  const row = (await db.query(
    `SELECT refund_amount, refund_currency, refund_items FROM refund_reconciliation_state
     WHERE fingerprint = 'reference:CAP-AMOUNT'`
  )).rows[0];
  assert.equal(row.refund_amount, '-12.00');
  assert.equal(row.refund_currency, 'EUR');
  assert.equal(row.refund_items.length, 2);
});

test('Postgres carries saved refunds forward across scan windows without double counting', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();
  const oldRefund = {
    refund_id: 'REF-PG-OLD',
    reference_id: 'CAP-PG-WINDOW',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-09-25T10:00:00.000Z'
  };
  const newRefund = {
    refund_id: 'REF-PG-NEW',
    reference_id: 'CAP-PG-WINDOW',
    amount: '-6.50',
    currency: 'USD',
    created_at: '2026-12-02T10:00:00.000Z'
  };

  const first = await reconcileRefundedAccess({
    paypal: fakePaypal({ refunds: [oldRefund] }),
    env,
    client,
    fetchImpl
  });
  assert.equal(first.live_access[0].refund_amount, '-19.00');

  const second = await reconcileRefundedAccess({
    paypal: fakePaypal({ refunds: [newRefund] }),
    env,
    client,
    fetchImpl
  });
  assert.equal(second.live_access[0].refund_amount, '-25.50');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /refund REF-PG-NEW \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  let row = (await db.query(
    `SELECT refund_amount, refund_currency, refund_items FROM refund_reconciliation_state
     WHERE fingerprint = 'reference:CAP-PG-WINDOW'`
  )).rows[0];
  assert.equal(row.refund_amount, '-25.50');
  assert.equal(row.refund_currency, 'USD');
  assert.equal(row.refund_items.length, 2);

  const third = await reconcileRefundedAccess({
    paypal: fakePaypal({ refunds: [oldRefund, newRefund] }),
    env,
    client,
    fetchImpl
  });
  assert.equal(third.live_access[0].refund_amount, '-25.50', 'an overlapping window does not count a refund twice');
  assert.equal(third.live_access[0].refund_id, 'REF-PG-OLD');
  assert.equal(third.live_access[0].refund_items.length, 2);
  row = (await db.query(
    `SELECT refund_amount, refund_items FROM refund_reconciliation_state
     WHERE fingerprint = 'reference:CAP-PG-WINDOW'`
  )).rows[0];
  assert.equal(row.refund_amount, '-25.50');
  assert.equal(row.refund_items.length, 2);
});

test('Postgres re-alerts when a new refund arrives on a saved finding inside the cooldown', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-REALERT', captureId: 'CAP-REALERT', amount: 30, currency: 'USD' });
  const { sent, fetchImpl } = emailCapture();

  const first = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        refund_id: 'REF-PG-ONE',
        reference_id: 'CAP-REALERT',
        amount: '-19.00',
        currency: 'USD',
        created_at: '2026-12-20T09:05:00.000Z'
      }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  const second = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        refund_id: 'REF-PG-TWO',
        reference_id: 'CAP-REALERT',
        amount: '-6.50',
        currency: 'USD',
        created_at: '2026-12-20T10:05:00.000Z'
      }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(second.alert.ok, true);
  assert.equal(second.alert.skipped, undefined);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /refund REF-PG-TWO \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  const row = (await db.query(
    `SELECT last_event_at, refund_amount, refund_items FROM refund_reconciliation_state
     WHERE fingerprint = 'order:ORD-REALERT'`
  )).rows[0];
  assert.equal(new Date(row.last_event_at).toISOString(), '2026-12-20T10:05:00.000Z');
  assert.equal(row.refund_amount, '-25.50');
  assert.equal(row.refund_items.length, 2);
});

test('Postgres auto-revoke marks a confirmed refund REFUNDED and the read-back blocks access', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, {
    orderId: 'ORD-AUTO',
    captureId: 'CAP-AUTO',
    amount: 19,
    currency: 'USD'
  });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{ refund_id: 'REF-AUTO', reference_id: 'CAP-AUTO', amount: '-19.00', currency: 'USD' }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.auto_revoked[0].access_blocked, true);
  assert.equal(report.live_access_count, 0);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0);

  const row = (await db.query(
    `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORD-AUTO'`
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
  assert.equal(row.payload.access_revoked, true);
  assert.equal(row.payload.revoked_by, 'refund_reconciliation');
  assert.equal(row.payload.refund_id, 'REF-AUTO');
  assert.equal(row.payload.reason, 'paypal_refund');
  assert.ok(row.payload.revoked_at);
  assert.equal(await isOrderRevoked('ORD-AUTO', { env, client }), true);
});

test('Postgres auto-revoke marks a matched dispute REFUNDED and the read-back blocks access', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-DISPUTE', captureId: 'CAP-DISPUTE' });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-AUTO',
        reference_id: 'CAP-DISPUTE',
        status: 'WAITING_FOR_SELLER_RESPONSE'
      }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.auto_revoked[0].access_blocked, true);
  assert.equal(report.auto_revoked[0].dispute_id, 'PP-D-AUTO');
  assert.equal(report.live_access_count, 0);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0);

  const row = (await db.query(
    `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORD-DISPUTE'`
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
  assert.equal(row.payload.access_revoked, true);
  assert.equal(row.payload.revoked_by, 'refund_reconciliation');
  assert.equal(row.payload.dispute_id, 'PP-D-AUTO');
  assert.equal(row.payload.refund_id, null);
  assert.equal(row.payload.reason, 'paypal_dispute');
  assert.ok(row.payload.revoked_at);
  assert.equal(await isOrderRevoked('ORD-DISPUTE', { env, client }), true);
});

test('Postgres does not auto-revoke a partial refund and keeps it as a live-access finding', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, {
    orderId: 'ORD-PARTIAL',
    captureId: 'CAP-PARTIAL',
    amount: 19,
    currency: 'USD'
  });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        refund_id: 'REF-PARTIAL',
        reference_id: 'CAP-PARTIAL',
        amount: '-7.50',
        currency: 'USD'
      }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(report.auto_revoked_count, 0);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].refund_amount, '-7.50');
  assert.equal(report.live_access[0].refund_currency, 'USD');
  assert.equal(report.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /total refund amount -7\.50 USD/);
  const row = (await db.query(
    `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORD-PARTIAL'`
  )).rows[0];
  assert.equal(row.status, 'DELIVERED');
  assert.equal(row.payload.access_revoked, undefined);
});

test('Postgres does not auto-revoke a closed or seller-won dispute', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-CLOSED', captureId: 'CAP-CLOSED' });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-CLOSED',
        reference_id: 'CAP-CLOSED',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    env,
    client,
    fetchImpl
  });
  assert.equal(report.auto_revoked_count, 0);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].dispute_status, 'RESOLVED');
  assert.equal(report.live_access[0].dispute_outcome, 'RESOLVED_SELLER_FAVOUR');
  assert.equal(report.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /dispute PP-D-CLOSED \(status RESOLVED, outcome RESOLVED_SELLER_FAVOUR\)/);
  const row = (await db.query(
    `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORD-CLOSED'`
  )).rows[0];
  assert.equal(row.status, 'DELIVERED');
  assert.equal(row.payload.access_revoked, undefined);
  const state = (await db.query(
    `SELECT dispute_status, dispute_outcome FROM refund_reconciliation_state
     WHERE fingerprint = 'order:ORD-CLOSED'`
  )).rows[0];
  assert.equal(state.dispute_status, 'RESOLVED');
  assert.equal(state.dispute_outcome, 'RESOLVED_SELLER_FAVOUR');
});

test('REFUNDED is terminal in both queue stores', async (t) => {
  const orderId = 'ORD-TERMINAL';
  const { client } = await openMigratedDb(t);
  const queue = createPostgresFulfillmentQueue({ client });
  await queue.append({ order_id: orderId, capture_id: 'CAP-TERMINAL', status: 'DELIVERED' });
  await queue.append({ order_id: orderId, status: 'REFUNDED', access_revoked: true });
  await queue.append({ order_id: orderId, status: 'PENDING_EMAIL' });
  assert.equal((await queue.latest(orderId)).status, 'REFUNDED');
  assert.equal(await isOrderRevoked(orderId, { env, client }), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-terminal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueFile = path.join(dir, 'fulfillment_queue.log');
  appendFulfillmentQueueEntry(queueFile, { order_id: orderId, status: 'DELIVERED' });
  appendFulfillmentQueueEntry(queueFile, { order_id: orderId, status: 'REFUNDED', access_revoked: true });
  assert.equal(
    appendFulfillmentQueueEntry(queueFile, { order_id: orderId, status: 'DELIVERED' }),
    false,
    'a late DELIVERED write is ignored after REFUNDED'
  );
  const lastLine = JSON.parse(fs.readFileSync(queueFile, 'utf8').trim().split('\n').at(-1));
  assert.equal(lastLine.status, 'REFUNDED');
  assert.equal(await isOrderRevoked(orderId, { env: {}, queueFile }), true);
});

test('the Postgres run lock works with a connection pool of size one', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, {
    orderId: 'ORD-POOL1',
    captureId: 'CAP-POOL1',
    amount: 19,
    currency: 'USD'
  });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{ refund_id: 'REF-POOL1', reference_id: 'CAP-POOL1', amount: '-19.00', currency: 'USD' }]
    }),
    env,
    client: singleConnectionPool(client),
    fetchImpl
  });

  assert.equal(report.skipped, undefined);
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.live_access_count, 0);
  assert.equal(sent.length, 0);
});

test('the Postgres run lock holds a session lock without a transaction during a long scan', async (t) => {
  const { client } = await openMigratedDb(t);
  const statements = [];
  let statementsAtPaypal = 0;
  const pool = singleConnectionPool(client, (sql) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) {
      throw new Error(`unexpected transaction statement: ${sql}`);
    }
    statements.push(sql);
  });
  const { fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: {
      searchTransactions: async () => {
        statementsAtPaypal = statements.length;
        return { transaction_details: [] };
      },
      listDisputes: async () => ({ items: [] })
    },
    env,
    client: pool,
    fetchImpl
  });

  assert.equal(report.skipped, undefined);
  const lockIndex = statements.findIndex((sql) => sql.startsWith('SELECT pg_try_advisory_lock'));
  const unlockIndex = statements.findIndex((sql) => sql.startsWith('SELECT pg_advisory_unlock'));
  assert.ok(lockIndex >= 0 && lockIndex < statementsAtPaypal, 'the session lock is held before the PayPal call');
  assert.ok(unlockIndex > statementsAtPaypal, 'the session lock is released after the scan work');
});

test('a second Postgres run skips while another run holds the lock', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-LOCK', captureId: 'CAP-LOCK' });
  const { sent, fetchImpl } = emailCapture();

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{ dispute_id: 'PP-D-LOCK', reference_id: 'CAP-LOCK' }]
    }),
    env,
    client: busyLockClient(client),
    fetchImpl
  });

  assert.equal(report.skipped, 'LOCKED');
  assert.equal(sent.length, 0, 'the locked-out run sends no email');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM refund_reconciliation_state')).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM refund_reconciliation_runs')).rows[0].n, 0);
});

test('a second Postgres watchdog check skips while another check holds the lock', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();

  const report = await checkRefundReconciliationWatchdog({
    env: { ...env, REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '0' },
    client: busyLockClient(client),
    fetchImpl
  });

  assert.equal(report.skipped, 'LOCKED');
  assert.equal(sent.length, 0, 'the locked-out watchdog sends no stale-run email');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM refund_reconciliation_watchdog')).rows[0].n, 0);
});

test('Postgres watchdog skips the stale-run email while a scan holds the run lock', async (t) => {
  const { db, client: dbClient } = await openMigratedDb(t);
  await db.query(
    `INSERT INTO refund_reconciliation_runs (job, last_success_at)
     VALUES ('refund_reconciliation', now() - interval '2 hours')`
  );
  const scanLockedClient = {
    async query(text, params = []) {
      const sql = String(text);
      if (/pg_try_advisory_lock/.test(sql)) {
        return { rows: [{ locked: params[0] !== 'refund_reconciliation_run' }] };
      }
      if (/pg_advisory_unlock/.test(sql)) return { rows: [{ pg_advisory_unlock: true }] };
      return dbClient.query(text, params);
    }
  };
  const { sent, fetchImpl } = emailCapture();
  const watchdogEnv = { ...env, REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '0' };

  const skipped = await checkRefundReconciliationWatchdog({
    env: watchdogEnv,
    client: scanLockedClient,
    fetchImpl
  });
  assert.equal(skipped.skipped, 'SCAN_ACTIVE');
  assert.equal(skipped.stale, false);
  assert.equal(skipped.alert, null);
  assert.equal(sent.length, 0, 'a scan holding the run lock suppresses the stale-run email');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM refund_reconciliation_watchdog')).rows[0].n, 0);

  const stale = await checkRefundReconciliationWatchdog({ env: watchdogEnv, client: dbClient, fetchImpl });
  assert.equal(stale.stale, true);
  assert.equal(stale.alert.ok, true);
  assert.equal(sent.length, 1, 'the watchdog emails again once the scan lock is free');
});

test('Postgres watchdog alerts support when the reconciliation schedule is stale', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();
  const watchdogEnv = { ...env, REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '0' };

  const missing = await checkRefundReconciliationWatchdog({ env: watchdogEnv, client, fetchImpl });
  assert.equal(missing.stale, true);
  assert.equal(missing.last_success_at, null);
  assert.equal(missing.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /scheduled refund reconciliation is not running/);

  await db.query(
    `INSERT INTO refund_reconciliation_runs (job, last_success_at)
     VALUES ('refund_reconciliation', now() - interval '2 hours')`
  );
  const stale = await checkRefundReconciliationWatchdog({ env: watchdogEnv, client, fetchImpl });
  assert.equal(stale.stale, true);
  assert.equal(stale.alert.ok, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /last successful scan was 2 hours ago/);

  await db.query(`UPDATE refund_reconciliation_runs SET last_success_at = now() WHERE job = 'refund_reconciliation'`);
  const fresh = await checkRefundReconciliationWatchdog({ env: watchdogEnv, client, fetchImpl });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.alert, null);
  assert.equal(sent.length, 2, 'a fresh scan sends no alert');
});

test('Postgres run-health gap alert retry reuses its key and a clean scan keeps the anchor', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const requests = [];
  let failNext = true;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  await db.query(
    `INSERT INTO refund_reconciliation_runs (job, last_success_at)
     VALUES ('refund_reconciliation', now() - interval '2 hours')`
  );

  const failed = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(failed.run_health.alert.ok, false);
  const retried = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(retried.run_health.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers['Idempotency-Key'], requests[0].headers['Idempotency-Key'], 'a retry reuses the gap alert key');
  const anchor = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog
     WHERE job = 'refund_reconciliation_run_health_anchor'`
  );
  assert.equal(anchor.rows[0].n, 1, 'a sent gap alert stores the run-health anchor');

  const clean = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(clean.run_health.alert, null);
  const kept = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog
     WHERE job = 'refund_reconciliation_run_health_anchor'`
  );
  assert.equal(kept.rows[0].n, 1, 'a clean scan keeps the run-health anchor');

  await db.query(
    `UPDATE refund_reconciliation_runs SET last_success_at = now() - interval '2 hours'
     WHERE job = 'refund_reconciliation'`
  );
  const nextCycle = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(nextCycle.run_health.alert.ok, true);
  assert.equal(requests.length, 3);
  assert.notEqual(requests[2].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key'], 'a new gap cycle gets a new key');
});

test('Postgres saves a PayPal webhook event ID and skips a repeated refund webhook', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-1', captureId: 'CAP-WH-PG-1' });
  const { fetchImpl } = emailCapture();
  const event = {
    id: 'WH-PG-EVENT-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-PG-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-PG-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-1' }
      ]
    }
  };

  const first = await processPayPalRevocationEvent(event, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:00:00.000Z')
  });
  assert.equal(first.applied, true);
  assert.equal(first.reason, 'REVOKED');
  const second = await processPayPalRevocationEvent(event, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:05:00.000Z')
  });
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');

  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'WH-PG-EVENT-1'"
  );
  assert.equal(saved.rows[0].outcome, 'REVOKED');
  const row = (await db.query(
    "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORD-WH-PG-1'"
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
  assert.equal(row.payload.revoked_at, '2026-12-22T10:00:00.000Z', 'a repeated webhook does not write a second revocation');
});

test('Postgres saves a webhook event after its support alert and the repeat does not revoke or alert again', async (t) => {
  const { db, client: baseClient } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-ALERT-1', captureId: 'CAP-WH-PG-ALERT-1' });
  let queueQueries = 0;
  let emailRequests = 0;
  const client = {
    async query(text, params = []) {
      const sql = String(text);
      if (sql.includes('fulfillment_queue')) queueQueries += 1;
      if (/^\s*INSERT INTO fulfillment_queue\b/.test(sql)) throw new Error('connection lost');
      return baseClient.query(text, params);
    }
  };
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    return new Response(JSON.stringify({ id: `email-${emailRequests}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const event = {
    id: 'WH-PG-EVENT-ALERT-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-ALERT-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-ALERT-1' }]
    }
  };

  const first = await processPayPalRevocationEvent(event, { env, client, fetchImpl });
  assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
  assert.equal(first.alert.ok, true);
  assert.equal(emailRequests, 1);
  assert.ok(queueQueries > 0, 'the first webhook tried to revoke');
  const queueQueriesAfterFirst = queueQueries;

  const second = await processPayPalRevocationEvent(event, { env, client, fetchImpl });
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.saved_outcome, 'QUEUE_WRITE_FAILED');
  assert.equal(second.alert, undefined, 'a repeated webhook does not alert support again');
  assert.equal(queueQueries, queueQueriesAfterFirst, 'a repeated webhook does not attempt to revoke again');
  assert.equal(emailRequests, 1, 'a repeated webhook does not send a second email');
  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'WH-PG-EVENT-ALERT-1'"
  );
  assert.equal(saved.rows[0].outcome, 'QUEUE_WRITE_FAILED');
});

test('Postgres lets only one concurrent webhook revoke or alert for the same event', async (t) => {
  const { db, client: baseClient } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-RACE-1', captureId: 'CAP-WH-RACE-1' });
  let queueWrites = 0;
  let emailRequests = 0;
  const client = {
    async query(text, params = []) {
      if (/^\s*INSERT INTO fulfillment_queue\b/.test(String(text))) queueWrites += 1;
      return baseClient.query(text, params);
    }
  };
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ id: `email-${emailRequests}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const refundEvent = {
    id: 'WH-PG-RACE-REFUND-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-RACE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-RACE-1' }]
    }
  };

  let releaseRefundClaim;
  const refundClaimGate = new Promise((resolve) => { releaseRefundClaim = resolve; });
  let markFirstRefundClaimStarted;
  const firstRefundClaimStarted = new Promise((resolve) => { markFirstRefundClaimStarted = resolve; });
  const beforeRefundClaim = async () => {
    markFirstRefundClaimStarted();
    await refundClaimGate;
  };
  const processFirstRefund = createPayPalRevocationEventProcessor({ beforeClaim: beforeRefundClaim });
  const firstRefund = processFirstRefund(refundEvent, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T11:00:00.000Z')
  });
  await firstRefundClaimStarted;
  const processSecondRefund = createPayPalRevocationEventProcessor({ afterClaim: () => releaseRefundClaim() });
  const secondRefundPromise = processSecondRefund(refundEvent, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T11:00:00.001Z')
  });
  const firstRefundResult = await firstRefund;
  const secondRefundResult = await secondRefundPromise;
  const refundResults = [firstRefundResult, secondRefundResult];
  assert.equal(refundResults.filter((result) => result.reason === 'REVOKED').length, 1);
  assert.equal(refundResults.filter((result) => result.deduped === true).length, 1);
  assert.equal(queueWrites, 1, 'only one concurrent webhook writes a revocation');
  assert.equal(emailRequests, 0);

  const disputeEvent = {
    id: 'WH-PG-RACE-DISPUTE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-PG-RACE-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-PG-RACE-UNKNOWN' }]
    }
  };
  let releaseDisputeClaim;
  const disputeClaimGate = new Promise((resolve) => { releaseDisputeClaim = resolve; });
  let markFirstDisputeClaimStarted;
  const firstDisputeClaimStarted = new Promise((resolve) => { markFirstDisputeClaimStarted = resolve; });
  const beforeDisputeClaim = async () => {
    markFirstDisputeClaimStarted();
    await disputeClaimGate;
  };
  const processFirstDispute = createPayPalRevocationEventProcessor({ beforeClaim: beforeDisputeClaim });
  const firstDispute = processFirstDispute(disputeEvent, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T11:05:00.000Z')
  });
  await firstDisputeClaimStarted;
  const processSecondDispute = createPayPalRevocationEventProcessor({ afterClaim: () => releaseDisputeClaim() });
  const secondDisputePromise = processSecondDispute(disputeEvent, {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T11:05:00.001Z')
  });
  const firstDisputeResult = await firstDispute;
  const secondDisputeResult = await secondDisputePromise;
  const disputeResults = [firstDisputeResult, secondDisputeResult];
  assert.equal(disputeResults.filter((result) => result.alert?.ok === true).length, 1);
  const skipped = disputeResults.find((result) => result.deduped === true);
  assert.equal(skipped?.reason, 'ALREADY_PROCESSED');
  assert.equal(skipped?.saved_outcome, 'PROCESSING');
  assert.equal(emailRequests, 1, 'only one concurrent webhook sends the alert email');
  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'WH-PG-RACE-DISPUTE-1'"
  );
  assert.equal(saved.rows[0].outcome, 'ORDER_NOT_FOUND');
});

test('Postgres recovers an expired PROCESSING webhook claim so a retry can revoke', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-EXPIRE-1', captureId: 'CAP-WH-PG-EXPIRE-1' });
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, claimed_at)
     VALUES ('refund:REF-PG-EXPIRE-1', 'PROCESSING', 'stopped-process', now() - interval '1 hour')`
  );
  const event = {
    id: 'WH-PG-EXPIRE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-EXPIRE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-EXPIRE-1' }]
    }
  };

  const result = await processPayPalRevocationEvent(event, {
    env,
    client,
    fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
  });

  assert.equal(result.reason, 'REVOKED');
  const saved = await db.query(
    "SELECT outcome, claim_owner, claimed_at FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-EXPIRE-1'"
  );
  assert.equal(saved.rows[0].outcome, 'REVOKED');
  assert.equal(saved.rows[0].claim_owner, null);
  assert.equal(saved.rows[0].claimed_at, null);
  const row = (await db.query(
    "SELECT status FROM fulfillment_queue WHERE order_id = 'ORD-WH-PG-EXPIRE-1'"
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
});

test('Postgres old request cannot complete a newer recovered webhook claim', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const event = {
    id: 'WH-PG-OWNER-COMPLETE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-OWNER-COMPLETE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-OWNER-COMPLETE-1' }]
    }
  };
  let emailRequests = 0;
  let markFirstAlertStarted;
  const firstAlertStarted = new Promise((resolve) => { markFirstAlertStarted = resolve; });
  let releaseFirstAlert;
  const firstAlertGate = new Promise((resolve) => { releaseFirstAlert = resolve; });
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    if (emailRequests === 1) {
      markFirstAlertStarted();
      await firstAlertGate;
    }
    return new Response(JSON.stringify({ id: `email-${emailRequests}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const first = processPayPalRevocationEvent(event, { env, client, fetchImpl });
  await firstAlertStarted;
  await db.query(
    "UPDATE paypal_webhook_events SET claimed_at = now() - interval '1 hour' WHERE event_id = 'refund:REF-PG-OWNER-COMPLETE-1'"
  );
  await insertQueueRow(db, {
    orderId: 'ORD-WH-PG-OWNER-COMPLETE-1',
    captureId: 'CAP-WH-PG-OWNER-COMPLETE-1'
  });

  const second = await processPayPalRevocationEvent(event, { env, client, fetchImpl });
  assert.equal(second.reason, 'REVOKED');
  releaseFirstAlert();
  const firstResult = await first;
  assert.equal(firstResult.reason, 'ORDER_NOT_FOUND');
  assert.equal(firstResult.alert.ok, true);

  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-OWNER-COMPLETE-1'"
  );
  assert.equal(saved.rows[0].outcome, 'REVOKED', 'the old request does not overwrite the newer outcome');
});

test('Postgres old request cannot release a newer recovered webhook claim', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const event = {
    id: 'WH-PG-OWNER-RELEASE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-PG-OWNER-RELEASE-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-PG-OWNER-RELEASE-UNKNOWN' }]
    }
  };
  let emailRequests = 0;
  let markFirstAlertStarted;
  const firstAlertStarted = new Promise((resolve) => { markFirstAlertStarted = resolve; });
  let releaseFirstAlert;
  const firstAlertGate = new Promise((resolve) => { releaseFirstAlert = resolve; });
  let markSecondAlertStarted;
  const secondAlertStarted = new Promise((resolve) => { markSecondAlertStarted = resolve; });
  let releaseSecondAlert;
  const secondAlertGate = new Promise((resolve) => { releaseSecondAlert = resolve; });
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    if (emailRequests === 1) {
      markFirstAlertStarted();
      await firstAlertGate;
      return new Response(JSON.stringify({ message: 'temporary failure' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    markSecondAlertStarted();
    await secondAlertGate;
    return new Response(JSON.stringify({ id: 'email-second-ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const first = processPayPalRevocationEvent(event, { env, client, fetchImpl });
  await firstAlertStarted;
  const oldOwner = (await db.query(
    "SELECT claim_owner FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-PG-OWNER-RELEASE-1'"
  )).rows[0].claim_owner;
  await db.query(
    "UPDATE paypal_webhook_events SET claimed_at = now() - interval '1 hour' WHERE event_id = 'dispute:PP-D-PG-OWNER-RELEASE-1'"
  );

  const second = processPayPalRevocationEvent(event, { env, client, fetchImpl });
  await secondAlertStarted;
  const newOwner = (await db.query(
    "SELECT claim_owner FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-PG-OWNER-RELEASE-1'"
  )).rows[0].claim_owner;
  assert.notEqual(newOwner, oldOwner, 'the recovered claim has a new owner');

  releaseFirstAlert();
  const firstResult = await first;
  assert.equal(firstResult.alert.ok, false);
  const afterOldRelease = await db.query(
    "SELECT outcome, claim_owner FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-PG-OWNER-RELEASE-1'"
  );
  assert.equal(afterOldRelease.rows.length, 1, 'the old request does not release the newer claim');
  assert.equal(afterOldRelease.rows[0].outcome, 'PROCESSING');
  assert.equal(afterOldRelease.rows[0].claim_owner, newOwner);

  releaseSecondAlert();
  const secondResult = await second;
  assert.equal(secondResult.alert.ok, true);
  const saved = await db.query(
    "SELECT outcome, claim_owner FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-PG-OWNER-RELEASE-1'"
  );
  assert.equal(saved.rows[0].outcome, 'ORDER_NOT_FOUND');
  assert.equal(saved.rows[0].claim_owner, null);
});

test('Postgres dedupes different refund events for the same refund ID', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-REFUND-ID-1', captureId: 'CAP-WH-PG-REFUND-ID-1' });
  const { fetchImpl } = emailCapture();
  const event = (id) => ({
    id,
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-PG-SAME-ID-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-PG-SAME-ID-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-REFUND-ID-1' }
      ]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-PG-REFUND-ID-A'), {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:00:00.000Z')
  });
  const second = await processPayPalRevocationEvent(event('WH-PG-REFUND-ID-B'), {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:05:00.000Z')
  });

  assert.equal(first.reason, 'REVOKED');
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.saved_outcome, 'REVOKED');

  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-SAME-ID-1'"
  );
  assert.equal(saved.rows[0].outcome, 'REVOKED');
  const row = (await db.query(
    "SELECT status FROM fulfillment_queue WHERE order_id = 'ORD-WH-PG-REFUND-ID-1'"
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
});

test('Postgres dedupes different dispute events for the same dispute ID', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();
  const event = (id) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-PG-SAME-ID-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-PG-DISPUTE-ID-UNKNOWN' }]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-PG-DISPUTE-ID-A'), { env, client, fetchImpl });
  const second = await processPayPalRevocationEvent(event('WH-PG-DISPUTE-ID-B'), { env, client, fetchImpl });

  assert.equal(first.reason, 'ORDER_NOT_FOUND');
  assert.equal(first.alert.ok, true);
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.alert, undefined);
  assert.equal(sent.length, 1);

  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-PG-SAME-ID-1'"
  );
  assert.equal(saved.rows[0].outcome, 'ORDER_NOT_FOUND');
});

test('Postgres dedupes different refund events without a refund ID by order', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-ORDER-KEY-1', captureId: 'CAP-WH-PG-ORDER-KEY-1' });
  const { fetchImpl } = emailCapture();
  const event = (id) => ({
    id,
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-ORDER-KEY-1' }]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-PG-ORDER-KEY-A'), {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:00:00.000Z')
  });
  const second = await processPayPalRevocationEvent(event('WH-PG-ORDER-KEY-B'), {
    env,
    client,
    fetchImpl,
    now: new Date('2026-12-22T10:05:00.000Z')
  });

  assert.equal(first.reason, 'REVOKED');
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');

  const row = (await db.query(
    "SELECT status FROM fulfillment_queue WHERE order_id = 'ORD-WH-PG-ORDER-KEY-1'"
  )).rows[0];
  assert.equal(row.status, 'REFUNDED');
});

test('Postgres throttles scan failures per source and clears the alerts after a successful scan', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();
  await db.query(
    `INSERT INTO refund_reconciliation_runs (job, last_success_at)
     VALUES ('refund_reconciliation', now())`
  );
  const failedPaypal = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };

  const first = await reconcileRefundedAccess({ paypal: failedPaypal, env, client, fetchImpl });
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(sent.length, 1);

  const bothFailed = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => { throw new Error('disputes down'); }
  };
  const disputes = await reconcileRefundedAccess({ paypal: bothFailed, env, client, fetchImpl });
  assert.equal(disputes.scan_error_alert.ok, true);
  assert.equal(sent.length, 2, 'a disputes failure emails even while refunds is in cooldown');
  assert.match(sent[1].subject, /\(disputes\)/);

  const repeat = await reconcileRefundedAccess({ paypal: bothFailed, env, client, fetchImpl });
  assert.equal(repeat.scan_error_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 2, 'no third scan-failure email within the cooldown');

  const recovered = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(recovered.errors.length, 0);
  const cleared = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog WHERE job LIKE 'refund_reconciliation_scan_failure:%'`
  );
  assert.equal(cleared.rows[0].n, 0);
  const anchors = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog WHERE job LIKE 'refund_reconciliation_scan_failure_anchor:%'`
  );
  assert.equal(anchors.rows[0].n, 2, 'a clean scan keeps the scan-failure anchors');
});

test('Postgres alerts for a skipped dispute detail, keeps the scan successful, and clears the alert on a clean scan', async (t) => {
  const { db, client } = await openMigratedDb(t);
  const { sent, fetchImpl } = emailCapture();
  await db.query(
    `INSERT INTO refund_reconciliation_runs (job, last_success_at)
     VALUES ('refund_reconciliation', now() - interval '5 minutes')`
  );
  const skippedDetailPaypal = {
    searchTransactions: async () => ({ transaction_details: [] }),
    listDisputes: async () => ({ items: [{ dispute_id: 'PP-D-SKIP' }] }),
    getDispute: async () => { throw new Error('detail down'); }
  };

  const first = await reconcileRefundedAccess({ paypal: skippedDetailPaypal, env, client, fetchImpl });
  assert.equal(first.errors.length, 0);
  assert.equal(first.skipped_disputes.length, 1);
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /\(disputes\)/);
  assert.match(sent[0].text, /PP-D-SKIP/);
  assert.match(sent[0].text, /detail down/);
  const updated = await db.query(
    `SELECT (last_success_at > now() - interval '1 minute') AS recent
     FROM refund_reconciliation_runs WHERE job = 'refund_reconciliation'`
  );
  assert.equal(updated.rows[0].recent, true, 'a skipped dispute detail still marks the scan successful');
  const alertRows = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog
     WHERE job = 'refund_reconciliation_scan_failure:disputes'`
  );
  assert.equal(alertRows.rows[0].n, 1, 'the scan keeps the disputes cooldown after a successful run');

  const repeat = await reconcileRefundedAccess({ paypal: skippedDetailPaypal, env, client, fetchImpl });
  assert.equal(repeat.scan_error_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1, 'no second alert for a skipped dispute detail within the cooldown');

  const clean = await reconcileRefundedAccess({ paypal: fakePaypal({}), env, client, fetchImpl });
  assert.equal(clean.scan_error_alert, null);
  const cleared = await db.query(
    `SELECT count(*)::int AS n FROM refund_reconciliation_watchdog
     WHERE job LIKE 'refund_reconciliation_scan_failure:%'`
  );
  assert.equal(cleared.rows[0].n, 0, 'a clean scan clears the disputes cooldown');
});


test('Postgres logs the recovery warning once for an expired claim', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await insertQueueRow(db, { orderId: 'ORD-WH-PG-WARN-EXPIRE-1', captureId: 'CAP-WH-PG-WARN-EXPIRE-1' });
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, claimed_at)
     VALUES ('refund:REF-PG-WARN-EXPIRE-1', 'PROCESSING', 'stopped-process', now() - interval '1 hour')`
  );
  const event = {
    id: 'WH-PG-WARN-EXPIRE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-WARN-EXPIRE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-WARN-EXPIRE-1' }]
    }
  };
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...args) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...args);
  };
  try {
    const result = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
    });
    assert.equal(result.reason, 'REVOKED');
  } finally {
    process.stderr.write = originalWrite;
  }
  const warnings = stderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 1, 'recovery logs one warning');
});

test('Postgres skips a live claim without logging a recovery warning', async (t) => {
  const { db, client } = await openMigratedDb(t);
  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, claimed_at)
     VALUES ('refund:REF-PG-WARN-LIVE-1', 'PROCESSING', 'live-worker', now())`
  );
  const event = {
    id: 'WH-PG-WARN-LIVE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-WARN-LIVE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PG-WARN-LIVE-1' }]
    }
  };
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...args) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...args);
  };
  try {
    const result = await processPayPalRevocationEvent(event, { env, client });
    assert.equal(result.deduped, true);
    assert.equal(result.saved_outcome, 'PROCESSING');
  } finally {
    process.stderr.write = originalWrite;
  }
  const warnings = stderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 0, 'a live claim does not log recovery');
});

test('Postgres recovers a claim after a worker process is killed', async (t) => {
  const { spawn } = await import('node:child_process');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-crash-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const migrationsDir = path.resolve('db/migrations');
  const event = {
    id: 'WH-PG-CRASH-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-CRASH-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-PG-CRASH-UNKNOWN' }]
    }
  };
  const env = {
    ...process.env,
    DATABASE_URL: 'postgres://test',
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '1',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com',
    PG_DATA_DIR: dataDir,
    MIGRATIONS_DIR: migrationsDir,
    EVENT_JSON: JSON.stringify(event)
  };

  const firstScript = `
const { PGlite } = await import('@electric-sql/pglite');
const fs = await import('node:fs');
const path = await import('node:path');
const { processPayPalRevocationEvent } = await import('./src/financial/access-revocation.mjs');
const db = new PGlite(process.env.PG_DATA_DIR);
await db.waitReady;
const migrationsDir = process.env.MIGRATIONS_DIR;
const files = fs.readdirSync(migrationsDir).filter((name) => /^\\d+_.*\\.up\\.sql$/.test(name)).sort();
for (const name of files) await db.exec(fs.readFileSync(path.join(migrationsDir, name), 'utf8'));
const client = { query: (text, params = []) => db.query(text, params) };
const event = JSON.parse(process.env.EVENT_JSON);
const workerEnv = { ...process.env };
const fetchImpl = async () => {
  process.stdout.write('ALERT_STARTED\\n');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 100000));
  return new Response(JSON.stringify({ id: 'msg' }), { status: 200, headers: { 'content-type': 'application/json' } });
};
processPayPalRevocationEvent(event, { env: workerEnv, client, fetchImpl }).catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\\n');
});
await new Promise(() => {});
`;

  const first = spawn(process.execPath, ['--input-type=module', '--eval', firstScript], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let firstStdout = '';
  let firstStderr = '';
  let killed = false;
  first.stdout.on('data', (chunk) => {
    firstStdout += String(chunk);
    if (!killed && firstStdout.includes('ALERT_STARTED')) {
      killed = true;
      setTimeout(() => first.kill('SIGKILL'), 50);
    }
  });
  first.stderr.on('data', (chunk) => { firstStderr += String(chunk); });
  await new Promise((resolve, reject) => {
    first.on('exit', () => resolve());
    setTimeout(() => {
      first.kill('SIGKILL');
      reject(new Error('first worker did not start an alert'));
    }, 15000);
  });
  await new Promise((resolve) => setTimeout(resolve, 100));

  const secondScript = `
const { PGlite } = await import('@electric-sql/pglite');
const fs = await import('node:fs');
const path = await import('node:path');
const { processPayPalRevocationEvent } = await import('./src/financial/access-revocation.mjs');
const db = new PGlite(process.env.PG_DATA_DIR);
await db.waitReady;
const migrationsDir = process.env.MIGRATIONS_DIR;
const files = fs.readdirSync(migrationsDir).filter((name) => /^\\d+_.*\\.up\\.sql$/.test(name)).sort();
for (const name of files) await db.exec(fs.readFileSync(path.join(migrationsDir, name), 'utf8'));
const client = { query: (text, params = []) => db.query(text, params) };
const event = JSON.parse(process.env.EVENT_JSON);
const workerEnv = { ...process.env };
const fetchImpl = async () => new Response(JSON.stringify({ id: 'msg' }), { status: 200, headers: { 'content-type': 'application/json' } });
const result = await processPayPalRevocationEvent(event, { env: workerEnv, client, fetchImpl });
process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
await db.close();
`;

  const second = spawn(process.execPath, ['--input-type=module', '--eval', secondScript], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let secondStdout = '';
  let secondStderr = '';
  second.stdout.on('data', (chunk) => { secondStdout += String(chunk); });
  second.stderr.on('data', (chunk) => { secondStderr += String(chunk); });
  const secondExit = await new Promise((resolve) => {
    second.on('exit', (code) => resolve(code));
    setTimeout(() => {
      second.kill('SIGKILL');
      resolve(-1);
    }, 30000);
  });
  assert.equal(secondExit, 0, secondStderr);
  const match = secondStdout.match(/RESULT (.*)/);
  assert.ok(match, secondStdout);
  const result = JSON.parse(match[1]);
  assert.equal(result.alert?.ok, true, secondStdout + '\n' + secondStderr);
  const warnings = secondStderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 1, 'the second worker recovers the expired claim once');

  const verifyDb = new (await import('@electric-sql/pglite')).PGlite(dataDir);
  await verifyDb.waitReady;
  const saved = await verifyDb.query(
    "SELECT outcome, claim_owner, claimed_at FROM paypal_webhook_events WHERE event_id = 'dispute:PP-D-CRASH-1'"
  );
  await verifyDb.close();
  assert.equal(saved.rows[0].outcome, result.reason);
  assert.equal(saved.rows[0].claim_owner, null);
  assert.equal(saved.rows[0].claimed_at, null);
});
