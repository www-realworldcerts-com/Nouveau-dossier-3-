import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test, { beforeEach } from 'node:test';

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
  let connectionLock = Promise.resolve();
  pool = {
    async query(text, params = []) { return db.query(text, params); },
    async connect() {
      let releaseLock;
      const previous = connectionLock;
      connectionLock = new Promise((resolve) => { releaseLock = resolve; });
      await previous;
      let released = false;
      return {
        async query(text, params = []) { return db.query(text, params); },
        release() {
          if (released) return;
          released = true;
          releaseLock();
        }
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
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://pglite-claim/test';

delete process.env.FULFILLMENT_QUEUE_FILE;

test.after(async () => {
  setPostgresPoolFactory();
  resetPostgresRuntimeForTests();
  if (db && typeof db.close === 'function') await db.close();
});

const { processPayPalRevocationEvent, isOrderRevoked } = await import('../src/financial/access-revocation.mjs');
const { postgresWebhookDeadLetterStore } = await import('../src/financial/paypal-webhook-dead-letter.mjs');
const { reconcileRefundedAccess } = await import('../src/financial/refund-reconciliation.mjs');
const { runSilentFailureAudit } = await import('../src/resilience/silent-failure.mjs');

async function insertQueueRow(orderId, captureId) {
  const payload = { order_id: orderId, capture_id: captureId, status: 'DELIVERED', timestamp: '2026-12-26T00:00:00.000Z' };
  await db.query(
    `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET capture_id = EXCLUDED.capture_id, status = EXCLUDED.status, payload = EXCLUDED.payload`,
    [orderId, captureId, 'DELIVERED', JSON.stringify(payload)]
  );
}

beforeEach(async () => {
  await db.query(
    `TRUNCATE TABLE fulfillment_queue, paypal_webhook_events, paypal_webhook_dead_letters,
       paypal_webhook_metrics, silent_failure_baseline, refund_reconciliation_state,
       refund_reconciliation_runs, refund_reconciliation_watchdog`
  );
});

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

test('a saved PROCESSING row is deduped and not reclaimed', async () => {
  await insertQueueRow('ORDER-PG-RECLAIM-1', 'CAP-PG-RECLAIM-1');

  await db.query(
    `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
     VALUES ('refund:REF-PG-RECLAIM-1', 'PROCESSING', now() - interval '30 minutes')`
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

  assert.equal(result.deduped, true);
  assert.equal(result.reason, 'ALREADY_PROCESSED');
  assert.equal(result.saved_outcome, 'PROCESSING');

  const saved = await db.query(
    "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'refund:REF-PG-RECLAIM-1'"
  );
  assert.equal(saved.rows[0].outcome, 'PROCESSING');

  const row = await db.query(
    "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-PG-RECLAIM-1'"
  );
  assert.equal(row.rows[0].status, 'DELIVERED');
  assert.equal(await isOrderRevoked('ORDER-PG-RECLAIM-1'), false);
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

test('seller-won dispute resolutions keep their open dispute count in the claim transaction', async () => {
  await insertQueueRow('ORDER-PG-MULTI-DISPUTE-1', 'CAP-PG-MULTI-DISPUTE-1');
  const created = (id, disputeId) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: disputeId,
      disputed_transactions: [{ seller_transaction_id: 'CAP-PG-MULTI-DISPUTE-1' }]
    }
  });
  const resolved = (id, disputeId) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.RESOLVED',
    resource: {
      dispute_id: disputeId,
      dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
      disputed_transactions: [{ seller_transaction_id: 'CAP-PG-MULTI-DISPUTE-1' }]
    }
  });

  const options = { env: process.env, now: new Date('2026-12-22T10:00:00.000Z') };
  assert.equal((await processPayPalRevocationEvent(created('WH-PG-MULTI-CREATE-1', 'PP-D-MULTI-1'), options)).reason, 'REVOKED');
  assert.equal((await processPayPalRevocationEvent(created('WH-PG-MULTI-CREATE-2', 'PP-D-MULTI-2'), options)).reason, 'REVOKED');

  const firstResolved = await processPayPalRevocationEvent(resolved('WH-PG-MULTI-RESOLVE-1', 'PP-D-MULTI-1'), options);
  assert.equal(firstResolved.reason, 'OTHER_DISPUTE_OPEN');
  assert.equal(await isOrderRevoked('ORDER-PG-MULTI-DISPUTE-1'), true);
  const repeat = await processPayPalRevocationEvent(resolved('WH-PG-MULTI-RESOLVE-1-REPEAT', 'PP-D-MULTI-1'), options);
  assert.equal(repeat.deduped, true);
  assert.equal(repeat.saved_outcome, 'OTHER_DISPUTE_OPEN');

  const secondResolved = await processPayPalRevocationEvent(resolved('WH-PG-MULTI-RESOLVE-2', 'PP-D-MULTI-2'), options);
  assert.equal(secondResolved.reason, 'RESTORED');
  assert.equal(await isOrderRevoked('ORDER-PG-MULTI-DISPUTE-1'), false);
});

test('a buyer-favour loss survives queue rewrites and blocks a later seller-favour restore', async () => {
  await insertQueueRow('ORDER-PG-BUYER-FAVOUR-1', 'CAP-PG-BUYER-FAVOUR-1');
  const created = (id, disputeId) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: disputeId,
      disputed_transactions: [{ seller_transaction_id: 'CAP-PG-BUYER-FAVOUR-1' }]
    }
  });
  const resolved = (id, disputeId, outcomeCode) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.RESOLVED',
    resource: {
      dispute_id: disputeId,
      dispute_outcome: { outcome_code: outcomeCode },
      disputed_transactions: [{ seller_transaction_id: 'CAP-PG-BUYER-FAVOUR-1' }]
    }
  });
  const payloadOf = async () => {
    const result = await db.query(
      "SELECT payload FROM fulfillment_queue WHERE order_id = 'ORDER-PG-BUYER-FAVOUR-1'"
    );
    return result.rows[0].payload;
  };

  const options = { env: process.env, now: new Date('2026-12-22T10:00:00.000Z') };
  assert.equal((await processPayPalRevocationEvent(created('WH-PG-BF-CREATE-1', 'PP-D-BF-1'), options)).reason, 'REVOKED');
  assert.equal((await processPayPalRevocationEvent(created('WH-PG-BF-CREATE-2', 'PP-D-BF-2'), options)).reason, 'REVOKED');

  const buyerWon = await processPayPalRevocationEvent(
    resolved('WH-PG-BF-RESOLVE-1', 'PP-D-BF-1', 'RESOLVED_BUYER_FAVOUR'),
    options
  );
  assert.equal(buyerWon.reason, 'DISPUTE_BUYER_FAVOUR');
  assert.equal(await isOrderRevoked('ORDER-PG-BUYER-FAVOUR-1'), true);

  // The marker survives the Postgres jsonb payload round-trip.
  let payload = await payloadOf();
  assert.equal(payload.buyer_favour_won, true);
  assert.equal(Number(payload.open_dispute_count), 1);

  // A later queue rewrite on the same order keeps the marker.
  assert.equal((await processPayPalRevocationEvent(created('WH-PG-BF-CREATE-3', 'PP-D-BF-3'), options)).reason, 'REVOKED');
  payload = await payloadOf();
  assert.equal(payload.buyer_favour_won, true);
  assert.equal(Number(payload.open_dispute_count), 2);

  const sellerWon = await processPayPalRevocationEvent(
    resolved('WH-PG-BF-RESOLVE-2', 'PP-D-BF-2', 'RESOLVED_SELLER_FAVOUR'),
    options
  );
  assert.equal(sellerWon.reason, 'BUYER_FAVOUR_WON');
  assert.equal(await isOrderRevoked('ORDER-PG-BUYER-FAVOUR-1'), true);
  assert.equal((await payloadOf()).buyer_favour_won, true);
});

test('the webhook metrics baseline survives a fresh audit root through Postgres', async (t) => {
  const gate = (revokeFailed, alertFailed) => ({
    url: 'https://checkout.example/health',
    status: 200,
    reported: true,
    blocks: false,
    money: { reported: true, can_take_paid_order: true, missing: [] },
    webhookMetrics: { reported: true, revoke_failed: revokeFailed, alert_failed: alertFailed }
  });
  const firstRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-'));
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-'));
  t.after(() => {
    fs.rmSync(firstRoot, { recursive: true, force: true });
    fs.rmSync(secondRoot, { recursive: true, force: true });
  });
  const engine = { evaluate: () => ({ triggered: [] }) };

  const first = await runSilentFailureAudit({
    root: firstRoot,
    now: new Date('2026-12-22T10:00:00.000Z'),
    env: process.env,
    checkoutGate: gate({ QUEUE_WRITE_FAILED: 1 }, 0),
    write: true,
    engine
  });
  assert.equal(first.findings.some((item) => item.code.startsWith('PAYPAL_WEBHOOK_')), false);

  // A second root has no silent-state.json, like a fresh CI checkout.
  assert.equal(fs.existsSync(path.join(secondRoot, 'data', 'resilience', 'silent-state.json')), false);
  const second = await runSilentFailureAudit({
    root: secondRoot,
    now: new Date('2026-12-22T10:15:00.000Z'),
    env: process.env,
    checkoutGate: gate({ QUEUE_WRITE_FAILED: 1 }, 1),
    write: true,
    engine
  });
  const finding = second.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_ALERT_FAILED');
  assert.ok(finding, 'the baseline from the first run is read from Postgres');
  assert.equal(finding.evidence.previous, 0);
  assert.equal(finding.evidence.rise, 1);
});

test('runSilentFailureAudit reads pending PayPal dead letters from Postgres', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-letter-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, alert_reason, attempts, status)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, 1, 'PENDING')`,
    ['refund:AUDIT-1', 'EV-1', 'PAYMENT.CAPTURE.REFUNDED', '{}', 'REVOCATION_FAILED', 'ALERT_FAILED']
  );
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, alert_reason, attempts, status, stuck_reason, stuck_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, 10, 'STUCK', 'MAX_ATTEMPTS', now())`,
    ['refund:AUDIT-2', 'EV-2', 'PAYMENT.CAPTURE.REFUNDED', '{}', 'REVOCATION_FAILED', 'ALERT_FAILED']
  );

  const first = await runSilentFailureAudit({ root, now: new Date(), write: false, env: process.env });
  const pending = first.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING');
  assert.ok(pending, 'a pending dead letter row is a finding');
  assert.equal(pending.evidence.pending, 1);
  assert.equal(pending.evidence.stuck, 1);
  const stuck = first.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK');
  assert.ok(stuck, 'a stuck dead letter row gets its own finding');
  assert.equal(stuck.evidence.stuck, 1);
  const stale = first.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE');
  assert.ok(stale, 'no recorded retry run is a stale-retry finding');
  assert.equal(stale.evidence.last_retry_at, null);

  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at)
     VALUES ('paypal_webhook_dead_letter_retry', $1::jsonb, now())
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ at: new Date().toISOString() })]
  );
  const fresh = await runSilentFailureAudit({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'dead-letter-audit-fresh-')), now: new Date(), write: false, env: process.env });
  assert.equal(
    fresh.findings.some((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE'),
    false,
    'a fresh retry run clears the stale-retry finding'
  );
  assert.ok(fresh.findings.some((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING'));

  await db.query(
    `UPDATE paypal_webhook_dead_letters SET status = 'RESOLVED', resolved_outcome = 'REVOKED', resolved_at = now()
      WHERE dead_letter_key IN ($1, $2)`,
    ['refund:AUDIT-1', 'refund:AUDIT-2']
  );

  const second = await runSilentFailureAudit({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'dead-letter-audit-2-')), now: new Date(), write: false, env: process.env });
  assert.equal(
    second.findings.some((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING' || item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK' || item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE'),
    false,
    'resolving the rows clears all dead-letter findings'
  );
});

test('the STUCK finding clears after the requeue and resolve owner actions', async (t) => {
  const roots = [];
  t.after(() => roots.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const audit = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-letter-owner-'));
    roots.push(root);
    return runSilentFailureAudit({ root, now: new Date(), write: false, env: process.env });
  };
  const insertStuck = (key) => db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, alert_reason, attempts, status, stuck_reason, stuck_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, 10, 'STUCK', 'MAX_ATTEMPTS', now())`,
    [key, `EV-${key}`, 'PAYMENT.CAPTURE.REFUNDED', '{}', 'REVOCATION_FAILED', 'ALERT_FAILED']
  );

  await insertStuck('refund:OWNER-1');
  await insertStuck('refund:OWNER-2');
  const store = postgresWebhookDeadLetterStore(db);

  const before = await audit();
  assert.equal(before.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK')?.evidence.stuck, 2);

  assert.equal((await store.requeue('refund:OWNER-1', { owner: 'alice', reason: 'fixed queue' })).ok, true);
  const afterRequeue = await audit();
  assert.equal(
    afterRequeue.findings.find((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK')?.evidence.stuck,
    1,
    'requeue removes the row from the STUCK finding'
  );

  assert.equal(await store.resolve('refund:OWNER-2', 'MANUAL_REPAIR', { owner: 'alice', reason: 'manual repair' }), true);
  const afterResolve = await audit();
  assert.equal(
    afterResolve.findings.some((item) => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK'),
    false,
    'resolve clears the last STUCK finding'
  );
});

test('a real Postgres claim is released on failure and a retry can act', async (t) => {
  await insertQueueRow('ORDER-PG-RELEASE-1', 'CAP-PG-RELEASE-1');

  const originalQuery = db.query.bind(db);
  const originalConnect = pool.connect.bind(pool);
  t.after(() => { db.query = originalQuery; pool.query = originalQuery; pool.connect = originalConnect; });
  const fetchImpl = async (url, init) => {
    return new Response(JSON.stringify({ id: 'email-release' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const guard = (run) => async (text, params) => {
    const sql = String(text).replace(/\s+/g, ' ').trim().toUpperCase();
    if (sql.includes('FULFILLMENT_QUEUE') && (sql.startsWith('INSERT') || sql.startsWith('UPDATE'))) {
      throw new Error('queue write failed');
    }
    if (sql.includes('PAYPAL_WEBHOOK_EVENTS') && sql.includes('DO UPDATE')) {
      throw new Error('outcome write failed');
    }
    return run(text, params);
  };
  db.query = guard(originalQuery);
  pool.query = guard(originalQuery);
  pool.connect = async () => {
    const connection = await originalConnect();
    return {
      query: guard((text, params) => connection.query(text, params)),
      release: () => connection.release()
    };
  };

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
  pool.connect = originalConnect;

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

test('webhook counters record claim, revoke, alert and outcome save results', async (t) => {
  await insertQueueRow('ORDER-PG-METRICS-1', 'CAP-PG-METRICS-1');
  const event = {
    id: 'WH-PG-METRICS-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-METRICS-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PG-METRICS-1' }]
    }
  };
  const first = await processPayPalRevocationEvent(event, { env: process.env });
  assert.equal(first.reason, 'REVOKED');
  const second = await processPayPalRevocationEvent(event, { env: process.env });
  assert.equal(second.reason, 'ALREADY_PROCESSED');

  await insertQueueRow('ORDER-PG-METRICS-2', 'CAP-PG-METRICS-2');
  const originalQuery = db.query.bind(db);
  const originalConnect = pool.connect.bind(pool);
  t.after(() => { db.query = originalQuery; pool.query = originalQuery; pool.connect = originalConnect; });
  const guard = (run) => async (text, params) => {
    const sql = String(text).replace(/\s+/g, ' ').trim().toUpperCase();
    if (sql.includes('FULFILLMENT_QUEUE') && (sql.startsWith('INSERT') || sql.startsWith('UPDATE'))) {
      throw new Error('queue write failed');
    }
    return run(text, params);
  };
  db.query = guard(originalQuery);
  pool.query = guard(originalQuery);
  pool.connect = async () => {
    const connection = await originalConnect();
    return {
      query: guard((text, params) => connection.query(text, params)),
      release: () => connection.release()
    };
  };
  const failed = await processPayPalRevocationEvent({
    id: 'WH-PG-METRICS-2',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REF-PG-METRICS-2',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PG-METRICS-2' }]
    }
  }, {
    env: process.env,
    fetchImpl: async () => new Response(JSON.stringify({ id: 'email-metrics' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  assert.equal(failed.reason, 'QUEUE_WRITE_FAILED');
  assert.equal(failed.alert.ok, true);
  db.query = originalQuery;
  pool.query = originalQuery;
  pool.connect = originalConnect;

  const counters = await db.query('SELECT metric, label, value FROM paypal_webhook_metrics');
  const count = (metric, label) => Number(
    counters.rows.find((row) => row.metric === metric && row.label === label)?.value ?? 0
  );
  assert.ok(count('claim', 'claimed') >= 2);
  assert.ok(count('claim', 'deduped') >= 1);
  assert.ok(count('revoke', 'REVOKED') >= 1);
  assert.ok(count('revoke', 'QUEUE_WRITE_FAILED') >= 1);
  assert.ok(count('revoke_failed', 'QUEUE_WRITE_FAILED') >= 1);
  assert.ok(count('alert', 'sent') >= 1);
  assert.ok(count('save_outcome', 'saved') >= 2);
});

test('many identical PayPal webhooks at once are deduped under load', async () => {
  await insertQueueRow('ORDER-WH-LOAD-PG-1', 'CAP-WH-LOAD-PG-1');
  const event = {
    id: 'WH-LOAD-PG-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REF-LOAD-PG-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-LOAD-PG-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-LOAD-PG-1' }
      ]
    }
  };
  const N = 10;
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      processPayPalRevocationEvent(event, {
        env: process.env,
        now: new Date(`2026-12-22T10:00:00.${String(i).padStart(3, '0')}Z`)
      })
    )
  );
  assert.equal(results.filter((r) => r.reason === 'REVOKED').length, 1);
  assert.equal(results.filter((r) => r.deduped === true).length, N - 1);
  const row = await db.query(
    "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-WH-LOAD-PG-1'"
  );
  assert.equal(row.rows[0].status, 'REFUNDED');
  assert.equal(await isOrderRevoked('ORDER-WH-LOAD-PG-1'), true);
});
