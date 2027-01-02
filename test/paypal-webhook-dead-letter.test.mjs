import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const useRealPostgres = Boolean(process.env.DATABASE_URL && !/pglite/i.test(process.env.DATABASE_URL));
const MIGRATIONS_DIR = new URL('../db/migrations/', import.meta.url);
const migrations = fs.readdirSync(MIGRATIONS_DIR)
  .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
  .sort();

let db;
let pglite;
let connectReal = null;

if (useRealPostgres) {
  const { getPostgresClient } = await import('../src/data/postgres-store.mjs');
  const realClient = await getPostgresClient();
  db = { query: (text, params = []) => realClient.query(text, params) };
  connectReal = () => realClient.connect();
  for (const name of migrations) {
    await realClient.query(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
  }
  await realClient.query(
    `TRUNCATE TABLE fulfillment_queue, paypal_webhook_dead_letters,
       paypal_webhook_events, paypal_webhook_metrics`
  );
} else {
  const { PGlite } = await import('@electric-sql/pglite');
  pglite = new PGlite();
  for (const name of migrations) {
    await pglite.exec(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
  }
  db = { query: (text, params = []) => pglite.query(text, params) };
}

test.after(async () => {
  if (pglite) await pglite.close();
});

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_ENABLED = 'true';
process.env.FULFILLMENT_ACCESS_SECRET = 'dead-letter-secret';
process.env.RESEND_API_KEY = 're_test_dead_letter';
process.env.FULFILLMENT_SUPPORT_EMAIL = 'support@realworldcerts.com';
process.env.FULFILLMENT_FROM_EMAIL = 'billing@realworldcerts.com';
process.env.DATABASE_URL ||= 'postgres://pglite-dead-letter/test';
delete process.env.FULFILLMENT_QUEUE_FILE;

const { processPayPalRevocationEvent } = await import('../src/financial/access-revocation.mjs');
const { postgresWebhookDeadLetterStore, recordDeadLetterRetryRun, recordDeadLetterReplay, redactWebhookPayload, pendingPaypalWebhookDeadLetterCount } = await import('../src/financial/paypal-webhook-dead-letter.mjs');
const { retryPaypalWebhookDeadLetters, deadLetterAlertPolicy, advisoryLockKey, advisoryLockKeyForDatabase } = await import('../src/financial/paypal-webhook-retry.mjs');
const { checkDeadLetterRetryWatchdog } = await import('../src/financial/paypal-webhook-dead-letter-watchdog.mjs');

const env = { ...process.env };
test.beforeEach(async () => {
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query('DELETE FROM fulfillment_queue');
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_backlog_alert'");
});
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const retryCli = fileURLToPath(new URL('../scripts/retry-paypal-webhook-dead-letters.mjs', import.meta.url));
const watchdogCli = fileURLToPath(new URL('../scripts/check-paypal-webhook-dead-letter-retry.mjs', import.meta.url));

function runRetryCli(args, extraEnv = {}) {
  return spawnSync(process.execPath, [retryCli, ...args], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL, ...extraEnv },
    encoding: 'utf8'
  });
}

async function insertQueueRow(orderId, captureId) {
  const payload = { order_id: orderId, capture_id: captureId, status: 'DELIVERED', timestamp: '2026-12-26T00:00:00.000Z' };
  await db.query(
    `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (order_id) DO UPDATE SET capture_id = EXCLUDED.capture_id, status = EXCLUDED.status, payload = EXCLUDED.payload`,
    [orderId, captureId, 'DELIVERED', JSON.stringify(payload)]
  );
}

function refundEvent({ eventId, refundId, captureId }) {
  return {
    id: eventId,
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-27T10:00:00.000Z',
    resource: {
      id: refundId,
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: `https://api.paypal.com/v2/payments/refunds/${refundId}` },
        { rel: 'up', href: `https://api.paypal.com/v2/payments/captures/${captureId}` }
      ]
    }
  };
}

function queuedPool({ failQueueWrites }) {
  const guard = (run) => async (text, params = []) => {
    const sql = String(text).replace(/\s+/g, ' ').trim();
    if (failQueueWrites() && /^(INSERT|UPDATE) INTO fulfillment_queue\b/i.test(sql)) {
      throw new Error('connection lost');
    }
    return run(text, params);
  };
  const pool = {
    async query(text, params = []) { return guard((t, p) => db.query(t, p))(text, params); }
  };
  pool.connect = async () => {
    if (!connectReal) {
      return {
        query: guard((text, params) => db.query(text, params)),
        release() {}
      };
    }
    const connection = await connectReal();
    return {
      query: guard((text, params) => connection.query(text, params)),
      release: () => connection.release()
    };
  };
  return pool;
}

function emailFetch(status) {
  return async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    return new Response(JSON.stringify(status >= 400 ? { message: 'alert down' } : { id: 'email-1' }), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  };
}

for (const mode of useRealPostgres ? ['real-postgres'] : ['pglite']) {
  test(`[${mode}] a failed revocation with a failed alert is saved and a retry revokes and resolves it`, async () => {
    await insertQueueRow('ORDER-DLQ-1', 'CAP-DLQ-1');
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    const event = refundEvent({ eventId: 'WH-DLQ-1', refundId: 'REF-DLQ-1', captureId: 'CAP-DLQ-1' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(first.alert.ok, false);
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-1');

    const saved = (await db.query(
      "SELECT * FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-1'"
    )).rows[0];
    assert.equal(saved.status, 'PENDING');
    assert.equal(saved.attempts, 1);
    assert.equal(saved.failure_reason, 'QUEUE_WRITE_FAILED');
    assert.equal(saved.event_id, 'WH-DLQ-1');
    assert.ok(saved.alert_reason);
    assert.equal(saved.payload.id, 'WH-DLQ-1');
    const claim = await db.query(
      "SELECT event_id FROM paypal_webhook_events WHERE event_id = 'refund:REF-DLQ-1'"
    );
    assert.equal(claim.rows.length, 0, 'the failed claim is released for the retry');

    failQueue = false;
    const report = await retryPaypalWebhookDeadLetters({
      env,
      client,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(report.pending, 1);
    assert.equal(report.resolved.length, 1);
    assert.equal(report.resolved[0].reason, 'REVOKED');
    assert.equal(report.still_pending.length, 0);
    const run = (await db.query(
      "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'"
    )).rows[0];
    assert.equal(run.value.at, report.at, 'the retry run time is recorded');
    assert.equal(report.cleanup, undefined, 'the manual retry leaves cleanup to the scheduled watchdog');
    const resolved = (await db.query(
      "SELECT status, resolved_outcome, resolved_by, resolved_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-1'"
    )).rows[0];
    assert.equal(resolved.status, 'RESOLVED');
    assert.equal(resolved.resolved_by, 'paypal-webhook-retry');
    assert.equal(resolved.resolved_reason, 'automatic retry: REVOKED');
    assert.equal(resolved.resolved_outcome, 'REVOKED');
    const order = (await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-1'"
    )).rows[0];
    assert.equal(order.status, 'REFUNDED');
  });

  test(`[${mode}] a failed dispute restoration with a failed alert is saved and a retry restores and resolves it`, async () => {
    const orderId = 'ORDER-DLQ-RESTORE-1';
    const captureId = 'CAP-DLQ-RESTORE-1';
    const disputeId = 'PP-D-DLQ-RESTORE-1';
    const queuePayload = {
      order_id: orderId,
      capture_id: captureId,
      status: 'REFUNDED',
      reason: 'CUSTOMER.DISPUTE.CREATED',
      previous_status: 'DELIVERED',
      dispute_id: disputeId,
      open_dispute_count: 1,
      access_revoked: true,
      timestamp: '2026-12-26T00:00:00.000Z'
    };
    await db.query(
      `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (order_id) DO UPDATE SET capture_id = EXCLUDED.capture_id, status = EXCLUDED.status, payload = EXCLUDED.payload`,
      [orderId, captureId, 'REFUNDED', JSON.stringify(queuePayload)]
    );
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    const event = {
      id: 'WH-DLQ-RESTORE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-27T10:00:00.000Z',
      resource: {
        dispute_id: disputeId,
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: captureId }]
      }
    };

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(first.alert.ok, false);
    assert.equal(first.dead_letter_key, `dispute_resolved:${disputeId}`);

    const saved = (await db.query(
      'SELECT * FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
      [`dispute_resolved:${disputeId}`]
    )).rows[0];
    assert.equal(saved.status, 'PENDING');
    assert.equal(saved.event_type, 'CUSTOMER.DISPUTE.RESOLVED');
    assert.equal(saved.failure_reason, 'QUEUE_WRITE_FAILED');
    assert.equal(saved.payload.resource.dispute_id, disputeId);
    assert.equal(saved.payload.resource.dispute_outcome.outcome_code, 'RESOLVED_SELLER_FAVOUR');
    assert.equal(saved.payload.resource.disputed_transactions[0].seller_transaction_id, captureId);

    failQueue = false;
    const report = await retryPaypalWebhookDeadLetters({
      env,
      client,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    const resolvedItem = report.resolved.find((item) => item.dead_letter_key === `dispute_resolved:${disputeId}`);
    assert.equal(resolvedItem?.reason, 'RESTORED', 'the retry restores access and settles the row');
    const resolved = (await db.query(
      'SELECT status, resolved_outcome, resolved_by FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
      [`dispute_resolved:${disputeId}`]
    )).rows[0];
    assert.equal(resolved.status, 'RESOLVED');
    assert.equal(resolved.resolved_outcome, 'RESTORED');
    assert.equal(resolved.resolved_by, 'paypal-webhook-retry');
    const order = (await db.query(
      'SELECT status, payload FROM fulfillment_queue WHERE order_id = $1',
      [orderId]
    )).rows[0];
    assert.equal(order.status, 'DELIVERED');
    assert.equal(order.payload.access_restored, true);
    assert.equal(order.payload.access_revoked, false);
  });

  test(`[${mode}] a successful PayPal replay resolves the dead letter without a retry job`, async () => {
    await insertQueueRow('ORDER-DLQ-REPLAY', 'CAP-DLQ-REPLAY');
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    const event = refundEvent({ eventId: 'WH-DLQ-REPLAY', refundId: 'REF-DLQ-REPLAY', captureId: 'CAP-DLQ-REPLAY' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(first.alert.ok, false);
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-REPLAY');

    failQueue = false;
    const replay = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(200),
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(replay.reason, 'REVOKED');
    assert.equal(replay.applied, true);
    const resolved = (await db.query(
      "SELECT status, resolved_outcome, resolved_by FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-REPLAY'"
    )).rows[0];
    assert.equal(resolved.status, 'RESOLVED');
    assert.equal(resolved.resolved_outcome, 'REVOKED');
    assert.equal(resolved.resolved_by, 'paypal-webhook-replay');
  });

  test(`[${mode}] a dead letter retry that fails again stays pending and counts the attempt`, async () => {
    await insertQueueRow('ORDER-DLQ-2', 'CAP-DLQ-2');
    const client = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-2', refundId: 'REF-DLQ-2', captureId: 'CAP-DLQ-2' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-2');

    const report = await retryPaypalWebhookDeadLetters({
      env,
      client,
      fetchImpl: emailFetch(500),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(report.resolved.length, 0);
    assert.ok(report.still_pending.some((item) => item.dead_letter_key === 'refund:REF-DLQ-2'));

    const row = (await db.query(
      "SELECT status, attempts FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-2'"
    )).rows[0];
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 2);
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-2'"
    )).rows[0].status, 'DELIVERED');
  });

  test(`[${mode}] a dead letter for an event that a replay already processed resolves without a second revocation`, async () => {
    await insertQueueRow('ORDER-DLQ-3', 'CAP-DLQ-3');
    const client = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-3', refundId: 'REF-DLQ-3', captureId: 'CAP-DLQ-3' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-3');

    await db.query(
      `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
       VALUES ('refund:REF-DLQ-3', 'REVOKED', now())
       ON CONFLICT (event_id) DO UPDATE SET outcome = 'REVOKED'`
    );
    const report = await retryPaypalWebhookDeadLetters({
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    const resolved = report.resolved.find((item) => item.dead_letter_key === 'refund:REF-DLQ-3');
    assert.ok(resolved);
    assert.equal(resolved.reason, 'ALREADY_PROCESSED');
    assert.equal(resolved.deduped, true);
    const row = (await db.query(
      "SELECT status, resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-3'"
    )).rows[0];
    assert.equal(row.status, 'RESOLVED');
    assert.equal(row.resolved_outcome, 'ALREADY_PROCESSED');
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-3'"
    )).rows[0].status, 'DELIVERED', 'the replay counts as done and no second revocation runs');
  });

  test(`[${mode}] a successful PayPal webhook replay resolves a STUCK dead-letter row`, async () => {
    await insertQueueRow('ORDER-DLQ-STUCK-REPLAY', 'CAP-DLQ-STUCK-REPLAY');
    const failing = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-STUCK-REPLAY', refundId: 'REF-DLQ-STUCK-REPLAY', captureId: 'CAP-DLQ-STUCK-REPLAY' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client: failing,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-STUCK-REPLAY');
    await postgresWebhookDeadLetterStore(db).markStuck('refund:REF-DLQ-STUCK-REPLAY', 'MAX_ATTEMPTS');
    assert.equal((await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-STUCK-REPLAY'"
    )).rows[0].status, 'STUCK');

    const replay = await processPayPalRevocationEvent(event, {
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.equal(replay.reason, 'REVOKED');
    const row = (await db.query(
      "SELECT status, resolved_outcome, resolved_by, replayed_by, replay_result FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-STUCK-REPLAY'"
    )).rows[0];
    assert.equal(row.status, 'RESOLVED');
    assert.equal(row.resolved_outcome, 'REVOKED');
    assert.equal(row.resolved_by, 'paypal-webhook-replay');
    assert.equal(row.replayed_by, 'paypal-webhook-replay');
    assert.equal(row.replay_result, 'REVOKED');
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-STUCK-REPLAY'"
    )).rows[0].status, 'REFUNDED');
  });

  test(`[${mode}] replaying a resolved dead-letter event does not revoke access a second time`, async () => {
    await insertQueueRow('ORDER-DLQ-IDEM', 'CAP-DLQ-IDEM');
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    const event = refundEvent({ eventId: 'WH-DLQ-IDEM', refundId: 'REF-DLQ-IDEM', captureId: 'CAP-DLQ-IDEM' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-IDEM');

    failQueue = false;
    const report = await retryPaypalWebhookDeadLetters({
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(report.resolved[0].reason, 'REVOKED');

    const before = (await db.query(
      "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-IDEM'"
    )).rows[0];
    assert.equal(before.status, 'REFUNDED');

    const replay = await processPayPalRevocationEvent(event, {
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.equal(replay.reason, 'ALREADY_PROCESSED');
    assert.equal(replay.deduped, true);

    const after = (await db.query(
      "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-IDEM'"
    )).rows[0];
    assert.equal(after.status, 'REFUNDED');
    assert.equal(after.payload.revoked_at, before.payload.revoked_at, 'access is revoked only once');
  });

  test(`[${mode}] retrying the same dead letter twice revokes access exactly once`, async () => {
    await insertQueueRow('ORDER-DLQ-DOUBLE', 'CAP-DLQ-DOUBLE');
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    const event = refundEvent({ eventId: 'WH-DLQ-DOUBLE', refundId: 'REF-DLQ-DOUBLE', captureId: 'CAP-DLQ-DOUBLE' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.reason, 'QUEUE_WRITE_FAILED');

    failQueue = false;
    const retryClient = queuedPool({ failQueueWrites: () => false });
    const firstRetry = await retryPaypalWebhookDeadLetters({
      env,
      client: retryClient,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(firstRetry.resolved[0].reason, 'REVOKED');
    const afterFirst = (await db.query(
      "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-DOUBLE'"
    )).rows[0];
    assert.equal(afterFirst.status, 'REFUNDED');

    const secondRetry = await retryPaypalWebhookDeadLetters({
      env,
      client: retryClient,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.equal(secondRetry.resolved.length, 0, 'the resolved dead letter is not retried again');
    const afterSecond = (await db.query(
      "SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-DOUBLE'"
    )).rows[0];
    assert.equal(afterSecond.status, 'REFUNDED');
    assert.equal(afterSecond.payload.revoked_at, afterFirst.payload.revoked_at, 'access is revoked exactly once');
  });

  test(`[${mode}] a dead letter that reaches the attempts cap is marked stuck and stops retrying`, async () => {
    await insertQueueRow('ORDER-DLQ-4', 'CAP-DLQ-4');
    const client = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-4', refundId: 'REF-DLQ-4', captureId: 'CAP-DLQ-4' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-4');

    const report = await retryPaypalWebhookDeadLetters({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '2' },
      client,
      fetchImpl: emailFetch(500),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    assert.equal(report.still_pending.length, 0);
    const stuck = report.stuck.find((item) => item.dead_letter_key === 'refund:REF-DLQ-4');
    assert.ok(stuck, 'the row is reported as stuck');
    assert.equal(stuck.stuck_reason, 'MAX_ATTEMPTS');
    assert.equal(report.limits.max_attempts, 2);

    const row = (await db.query(
      "SELECT status, attempts, stuck_reason, next_retry_at FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-4'"
    )).rows[0];
    assert.equal(row.status, 'STUCK');
    assert.equal(row.attempts, 2);
    assert.equal(row.stuck_reason, 'MAX_ATTEMPTS');
    assert.equal(row.next_retry_at, null, 'a stuck row clears its next retry time');
    assert.equal(report.stuck_total, 1, 'the report counts stuck rows separately');
    const counts = await postgresWebhookDeadLetterStore(db).counts();
    assert.equal(counts.pending, 0);
    assert.equal(counts.stuck, 1);

    const again = await retryPaypalWebhookDeadLetters({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '2' },
      client,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.equal(again.resolved.length, 0);
    assert.ok(again.stuck.some((item) => item.dead_letter_key === 'refund:REF-DLQ-4'));
    const after = (await db.query(
      "SELECT status, attempts FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-4'"
    )).rows[0];
    assert.equal(after.attempts, 2, 'a stuck row is not retried again');
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-4'"
    )).rows[0].status, 'DELIVERED');
  });

  test(`[${mode}] a dead letter older than the age limit is marked stuck and reported`, async () => {
    await insertQueueRow('ORDER-DLQ-5', 'CAP-DLQ-5');
    const client = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-5', refundId: 'REF-DLQ-5', captureId: 'CAP-DLQ-5' });

    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-5');
    await db.query(
      "UPDATE paypal_webhook_dead_letters SET created_at = now() - interval '2 days' WHERE dead_letter_key = 'refund:REF-DLQ-5'"
    );

    const report = await retryPaypalWebhookDeadLetters({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS: '24' },
      client,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date()
    });
    assert.equal(report.resolved.length, 0);
    const stuck = report.stuck.find((item) => item.dead_letter_key === 'refund:REF-DLQ-5');
    assert.ok(stuck, 'the aged row is reported as stuck');
    assert.equal(stuck.stuck_reason, 'MAX_AGE');
    const row = (await db.query(
      "SELECT status, attempts, stuck_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-5'"
    )).rows[0];
    assert.equal(row.status, 'STUCK');
    assert.equal(row.attempts, 1, 'an aged row is not retried');
    assert.equal(row.stuck_reason, 'MAX_AGE');
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-5'"
    )).rows[0].status, 'DELIVERED');
  });

  test(`[${mode}] a stuck dead letter can be requeued for retry or resolved by hand`, async () => {
    const store = postgresWebhookDeadLetterStore(db);
    let failQueue = true;
    const client = queuedPool({ failQueueWrites: () => failQueue });
    await insertQueueRow('ORDER-DLQ-6', 'CAP-DLQ-6');
    await insertQueueRow('ORDER-DLQ-7', 'CAP-DLQ-7');

    for (const [orderId, captureId, eventId, refundId] of [
      ['ORDER-DLQ-6', 'CAP-DLQ-6', 'WH-DLQ-6', 'REF-DLQ-6'],
      ['ORDER-DLQ-7', 'CAP-DLQ-7', 'WH-DLQ-7', 'REF-DLQ-7']
    ]) {
      const first = await processPayPalRevocationEvent(
        refundEvent({ eventId, refundId, captureId }),
        { env, client, fetchImpl: emailFetch(500), now: new Date('2026-12-27T10:00:00.000Z') }
      );
      assert.equal(first.dead_letter_key, `refund:${refundId}`);
    }
    await retryPaypalWebhookDeadLetters({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '1' },
      client,
      fetchImpl: emailFetch(500),
      limit: 50,
      now: new Date('2026-12-27T10:05:00.000Z')
    });
    const stuck6 = (await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-6'"
    )).rows[0];
    assert.equal(stuck6.status, 'STUCK');

    const audit = { owner: 'alice', reason: 'queue fixed' };
    const firstRequeue = await store.requeue('refund:REF-DLQ-6', audit);
    assert.equal(firstRequeue.ok, true);
    assert.equal(firstRequeue.requeueCount, 1);
    const requeued = (await db.query(
      "SELECT status, attempts, stuck_reason, stuck_at, requeued_by, requeue_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-6'"
    )).rows[0];
    assert.equal(requeued.status, 'PENDING');
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.stuck_reason, null);
    assert.equal(requeued.stuck_at, null);
    assert.equal(requeued.requeued_by, 'alice');
    assert.equal(requeued.requeue_reason, 'queue fixed');

    failQueue = false;
    const report = await retryPaypalWebhookDeadLetters({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '1' },
      client,
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date()
    });
    const resolved6 = report.resolved.find((item) => item.dead_letter_key === 'refund:REF-DLQ-6');
    assert.ok(resolved6, 'a requeued row is retried and resolved');
    assert.equal(resolved6.reason, 'REVOKED');
    assert.equal((await db.query(
      "SELECT status FROM fulfillment_queue WHERE order_id = 'ORDER-DLQ-6'"
    )).rows[0].status, 'REFUNDED');
    assert.equal((await store.requeue('refund:REF-DLQ-6', audit)).reason, 'NOT_STUCK', 'only a STUCK row can be requeued');

    assert.equal(await store.resolve('refund:REF-DLQ-7', 'MANUAL_REPAIR', { owner: 'bob', reason: 'repaired by hand' }), true);
    const resolved7 = (await db.query(
      "SELECT status, resolved_outcome, resolved_by, resolved_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-7'"
    )).rows[0];
    assert.equal(resolved7.status, 'RESOLVED');
    assert.equal(resolved7.resolved_outcome, 'MANUAL_REPAIR');
    assert.equal(resolved7.resolved_by, 'bob');
    assert.equal(resolved7.resolved_reason, 'repaired by hand');
    assert.equal(await store.resolve('refund:REF-DLQ-7', 'MANUAL_REPAIR', audit), false, 'a resolved row cannot be resolved twice');
    await assert.rejects(() => store.resolve('refund:REF-DLQ-7', 'MANUAL_REPAIR'), /need an owner/);
    await assert.rejects(() => store.requeue('refund:REF-DLQ-7', { owner: 'alice' }), /need a reason/);
  });

  const cliSkip = useRealPostgres ? false : 'the retry command runs in its own process and needs a real Postgres server';
  test(`[${mode}] the retry command requeues and resolves a dead letter with clear text, JSON and exit codes`, { skip: cliSkip }, async () => {
    const keys = [
      'refund:REF-CLI-1',
      'refund:REF-CLI-2',
      'refund:REF-CLI-3',
      'refund:REF-CLI-4'
    ];
    await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
    for (const [index, key] of keys.entries()) {
      await db.query(
        `INSERT INTO paypal_webhook_dead_letters
           (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at)
         VALUES ($1, $2, 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 10, 'STUCK', 'MAX_ATTEMPTS', now())`,
        [key, `WH-CLI-${index + 1}`]
      );
    }

    const auditArgs = ['--owner', 'alice', '--reason', 'checked the queue'];
    const requeueText = runRetryCli(['--requeue', 'refund:REF-CLI-1', ...auditArgs]);
    assert.equal(requeueText.status, 0, requeueText.stderr);
    assert.equal(requeueText.stderr, '');
    assert.equal(
      requeueText.stdout.trim(),
      'REQUEUED refund:REF-CLI-1 by alice (status PENDING; the next retry run will try it). Reason: checked the queue'
    );
    const requeued = (await db.query(
      "SELECT status, attempts, stuck_reason, stuck_at, requeued_by, requeue_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-1'"
    )).rows[0];
    assert.equal(requeued.status, 'PENDING');
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.stuck_reason, null);
    assert.equal(requeued.stuck_at, null);
    assert.equal(requeued.requeued_by, 'alice');
    assert.equal(requeued.requeue_reason, 'checked the queue');

    const resolveText = runRetryCli(['--resolve', 'refund:REF-CLI-2', ...auditArgs]);
    assert.equal(resolveText.status, 0, resolveText.stderr);
    assert.equal(resolveText.stderr, '');
    assert.equal(
      resolveText.stdout.trim(),
      'RESOLVED refund:REF-CLI-2 by alice (outcome MANUAL_REPAIR). Reason: checked the queue'
    );
    const resolvedRow = (await db.query(
      "SELECT status, resolved_outcome, resolved_by, resolved_reason, replayed_by, replay_result FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-2'"
    )).rows[0];
    assert.equal(resolvedRow.status, 'RESOLVED');
    assert.equal(resolvedRow.resolved_by, 'alice');
    assert.equal(resolvedRow.resolved_reason, 'checked the queue');
    assert.equal(resolvedRow.replayed_by, 'alice', 'a manual resolve records the replay');
    assert.equal(resolvedRow.replay_result, 'MANUAL_REPAIR');

    const requeueJson = runRetryCli(['--requeue', 'refund:REF-CLI-3', '--json', ...auditArgs]);
    assert.equal(requeueJson.status, 0, requeueJson.stderr);
    assert.equal(requeueJson.stderr, '');
    assert.deepEqual(JSON.parse(requeueJson.stdout), {
      action: 'REQUEUED',
      dead_letter_key: 'refund:REF-CLI-3',
      status: 'PENDING',
      requeue_count: 1,
      owner: 'alice',
      reason: 'checked the queue'
    });

    const resolveJson = runRetryCli(['--resolve', 'refund:REF-CLI-4', '--outcome', 'REVOKED', '--json', ...auditArgs]);
    assert.equal(resolveJson.status, 0, resolveJson.stderr);
    assert.equal(resolveJson.stderr, '');
    assert.deepEqual(JSON.parse(resolveJson.stdout), {
      action: 'RESOLVED',
      dead_letter_key: 'refund:REF-CLI-4',
      status: 'RESOLVED',
      outcome: 'REVOKED',
      owner: 'alice',
      reason: 'checked the queue'
    });
    assert.equal((await db.query(
      "SELECT resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-4'"
    )).rows[0].resolved_outcome, 'REVOKED');

    const notStuck = runRetryCli(['--requeue', 'refund:REF-CLI-1', ...auditArgs]);
    assert.equal(notStuck.status, 1);
    assert.equal(notStuck.stdout, '');
    assert.equal(
      notStuck.stderr.trim(),
      'retry-paypal-webhook-dead-letters: No STUCK dead letter found for refund:REF-CLI-1.'
    );

    const alreadyResolved = runRetryCli(['--resolve', 'refund:REF-CLI-2', ...auditArgs]);
    assert.equal(alreadyResolved.status, 1);
    assert.equal(alreadyResolved.stdout, '');
    assert.equal(
      alreadyResolved.stderr.trim(),
      'retry-paypal-webhook-dead-letters: No PENDING or STUCK dead letter found for refund:REF-CLI-2.'
    );

    const both = runRetryCli(['--requeue', 'refund:REF-CLI-1', '--resolve', 'refund:REF-CLI-2']);
    assert.equal(both.status, 1);
    assert.equal(both.stderr.trim(), 'retry-paypal-webhook-dead-letters: Use either --requeue or --resolve, not both.');

    const missingKey = runRetryCli(['--requeue']);
    assert.equal(missingKey.status, 1);
    assert.equal(missingKey.stderr.trim(), 'retry-paypal-webhook-dead-letters: --requeue and --resolve need a dead_letter_key.');

    const missingOwner = runRetryCli(['--requeue', 'refund:REF-CLI-3', '--reason', 'why']);
    assert.equal(missingOwner.status, 1);
    assert.equal(missingOwner.stderr.trim(), 'retry-paypal-webhook-dead-letters: --requeue and --resolve need --owner <name>.');

    const missingReason = runRetryCli(['--requeue', 'refund:REF-CLI-3', '--owner', 'alice']);
    assert.equal(missingReason.status, 1);
    assert.equal(missingReason.stderr.trim(), 'retry-paypal-webhook-dead-letters: --requeue and --resolve need --reason <text>.');

    await db.query(
      "UPDATE paypal_webhook_dead_letters SET status = 'STUCK', stuck_reason = 'MAX_ATTEMPTS', stuck_at = now() WHERE dead_letter_key = 'refund:REF-CLI-3'"
    );
    const cooling = runRetryCli(['--requeue', 'refund:REF-CLI-3', ...auditArgs]);
    assert.equal(cooling.status, 1);
    assert.equal(cooling.stdout, '');
    assert.match(cooling.stderr.trim(), /refund:REF-CLI-3 was requeued recently\. Try again in \d+ minutes?/);

    const capped = runRetryCli(['--requeue', 'refund:REF-CLI-3', ...auditArgs], {
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_REQUEUES: '1'
    });
    assert.equal(capped.status, 1);
    assert.equal(capped.stdout, '');
    assert.match(capped.stderr.trim(), /refund:REF-CLI-3 reached the requeue limit \(1\)/);
  });

  test(`[${mode}] repeated requeues stop at the limit and respect the cooldown`, async () => {
    const store = postgresWebhookDeadLetterStore(db);
    const key = 'refund:REF-REQUEUE-LIMIT';
    await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at)
       VALUES ($1, 'WH-RL', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 10, 'STUCK', 'MAX_ATTEMPTS', now())`,
      [key]
    );
    const policy = { maxRequeues: 2, cooldownMs: 60 * 60000 };
    const markStuck = () => db.query(
      "UPDATE paypal_webhook_dead_letters SET status = 'STUCK', stuck_reason = 'MAX_ATTEMPTS', stuck_at = now() WHERE dead_letter_key = $1",
      [key]
    );
    const ageRequeue = () => db.query(
      "UPDATE paypal_webhook_dead_letters SET requeued_at = now() - interval '2 hours' WHERE dead_letter_key = $1",
      [key]
    );

    const audit = { owner: 'alice', reason: 'retry after queue fix' };
    const first = await store.requeue(key, { ...policy, ...audit });
    assert.equal(first.ok, true);
    assert.equal(first.requeueCount, 1);

    await markStuck();
    const cooling = await store.requeue(key, { ...policy, ...audit });
    assert.equal(cooling.ok, false);
    assert.equal(cooling.reason, 'COOLDOWN');
    assert.ok(cooling.cooldownSeconds > 0, 'cooldown reports time left');

    await ageRequeue();
    const second = await store.requeue(key, { ...policy, ...audit });
    assert.equal(second.ok, true);
    assert.equal(second.requeueCount, 2);

    await markStuck();
    await ageRequeue();
    const capped = await store.requeue(key, { ...policy, ...audit });
    assert.equal(capped.ok, false);
    assert.equal(capped.reason, 'MAX_REQUEUES');
    assert.equal(capped.requeueCount, 2);
    const row = (await db.query(
      'SELECT status, requeue_count FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
      [key]
    )).rows[0];
    assert.equal(row.status, 'STUCK');
    assert.equal(row.requeue_count, 2);
  });

  test(`[${mode}] the dead letter row keeps retry fields and drops other payload fields`, async () => {
    await insertQueueRow('ORDER-DLQ-REDACT', 'CAP-DLQ-REDACT');
    const client = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-REDACT', refundId: 'REF-DLQ-REDACT', captureId: 'CAP-DLQ-REDACT' });
    event.payer = { email_address: 'buyer@example.com' };
    event.summary = 'private summary';
    event.resource.description = 'Course purchase';
    event.resource.custom_id = 'ORDER-DLQ-REDACT';
    event.resource.supplementary_data = {
      related_ids: { order_id: 'ORDER-DLQ-REDACT' },
      extra: 'drop me'
    };
    const first = await processPayPalRevocationEvent(event, {
      env,
      client,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });
    assert.equal(first.dead_letter_key, 'refund:REF-DLQ-REDACT');
    const saved = (await db.query(
      "SELECT payload FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-REDACT'"
    )).rows[0];
    assert.equal(saved.payload.id, 'WH-DLQ-REDACT');
    assert.equal(saved.payload.resource.id, 'REF-DLQ-REDACT');
    assert.equal(saved.payload.resource.amount.value, '19.00');
    assert.ok(saved.payload.resource.links.some((link) => link.rel === 'up'));
    assert.equal(saved.payload.resource.supplementary_data.related_ids.order_id, 'ORDER-DLQ-REDACT');
    assert.equal(saved.payload.payer, undefined);
    assert.equal(saved.payload.summary, undefined);
    assert.equal(saved.payload.resource.description, undefined);
    assert.equal(saved.payload.resource.custom_id, undefined);
    assert.equal(saved.payload.resource.supplementary_data.extra, undefined);
  });

  test(`[${mode}] cleanup removes old RESOLVED rows and redacts stored payloads`, async () => {
    const store = postgresWebhookDeadLetterStore(db);
    const oldKey = 'refund:REF-RET-OLD';
    const newKey = 'refund:REF-RET-NEW';
    const stuckKey = 'refund:REF-RET-STUCK';
    await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [[oldKey, newKey, stuckKey]]);
    const payload = {
      id: 'WH-RET',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      payer: { email_address: 'buyer@example.com' },
      resource: {
        id: 'REF-RET',
        amount: { value: '19.00', currency_code: 'USD' },
        description: 'private description',
        links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-RET' }]
      }
    };
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, resolved_outcome, resolved_at)
       VALUES ($1, 'WH-RET-OLD', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now() - interval '91 days'),
              ($2, 'WH-RET-NEW', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now()),
              ($3, 'WH-RET-STUCK', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'QUEUE_WRITE_FAILED', 10, 'STUCK', NULL, NULL)`,
      [oldKey, newKey, stuckKey, JSON.stringify(payload)]
    );
    await db.query(
      "UPDATE paypal_webhook_dead_letters SET stuck_reason = 'MAX_ATTEMPTS', stuck_at = now() WHERE dead_letter_key = $1",
      [stuckKey]
    );

    const result = await store.cleanup({ retentionDays: 90 });
    assert.equal(result.retention_days, 90);
    assert.ok(result.deleted >= 1);
    assert.ok(result.redacted >= 2);
    const rows = (await db.query(
      'SELECT dead_letter_key, payload FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])',
      [[oldKey, newKey, stuckKey]]
    )).rows;
    assert.deepEqual(rows.map((row) => row.dead_letter_key).sort(), [newKey, stuckKey].sort());
    const newRow = rows.find((row) => row.dead_letter_key === newKey);
    assert.deepEqual(newRow.payload, {}, 'a resolved row keeps no payload');
    const stuckRow = rows.find((row) => row.dead_letter_key === stuckKey);
    assert.equal(stuckRow.payload.payer, undefined);
    assert.equal(stuckRow.payload.resource.description, undefined);
    assert.equal(stuckRow.payload.resource.id, 'REF-RET');
    assert.ok(stuckRow.payload.resource.links.some((link) => link.rel === 'up'));

    const again = await store.cleanup({ retentionDays: 90 });
    assert.equal(again.deleted, 0);
    assert.equal(again.redacted, 0, 'cleanup is idempotent');
  });

  const advisorySkip = useRealPostgres ? false : 'advisory lock tests need a real Postgres server';

  test(`[${mode}] a second retry runner does not run while the advisory lock is held`, { skip: advisorySkip }, async () => {
    await insertQueueRow('ORDER-DLQ-LOCK-1', 'CAP-DLQ-LOCK-1');
    const setupClient = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-LOCK-1', refundId: 'REF-DLQ-LOCK-1', captureId: 'CAP-DLQ-LOCK-1' });
    await processPayPalRevocationEvent(event, {
      env,
      client: setupClient,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });

    const holder = await connectReal();
    const key = await advisoryLockKey(holder);
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [key]);
    try {
      const blocked = await retryPaypalWebhookDeadLetters({
        env,
        fetchImpl: emailFetch(200),
        limit: 50,
        now: new Date('2026-12-27T10:05:00.000Z')
      });
      assert.equal(blocked.locked, true, 'the second runner reports that it could not get the lock');
      assert.equal(blocked.pending, 0);
      assert.equal(blocked.resolved.length, 0);
      const row = (await db.query(
        "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-LOCK-1'"
      )).rows[0];
      assert.equal(row.status, 'PENDING', 'the locked runner does not touch the pending row');
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      await holder.release();
    }

    const ran = await retryPaypalWebhookDeadLetters({
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.notEqual(ran.locked, true);
    const resolvedLock = ran.resolved.find((item) => item.dead_letter_key === 'refund:REF-DLQ-LOCK-1');
    assert.ok(resolvedLock, 'the unlocked runner resolves the held row');
    const lockRow = (await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-LOCK-1'"
    )).rows[0];
    assert.equal(lockRow.status, 'RESOLVED');
    await db.query("DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-LOCK-1'");
  });

  test(`[${mode}] two retry runners that start together run only one`, { skip: advisorySkip }, async () => {
    await insertQueueRow('ORDER-DLQ-RACE-1', 'CAP-DLQ-RACE-1');
    const setupClient = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-RACE-1', refundId: 'REF-DLQ-RACE-1', captureId: 'CAP-DLQ-RACE-1' });
    await processPayPalRevocationEvent(event, {
      env,
      client: setupClient,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });

    const [a, b] = await Promise.all([
      retryPaypalWebhookDeadLetters({
        env,
        fetchImpl: emailFetch(200),
        limit: 50,
        now: new Date('2026-12-27T10:05:00.000Z')
      }),
      retryPaypalWebhookDeadLetters({
        env,
        fetchImpl: emailFetch(200),
        limit: 50,
        now: new Date('2026-12-27T10:05:00.000Z')
      })
    ]);
    const lockedCount = [a, b].filter((report) => report.locked === true).length;
    assert.equal(lockedCount, 1, 'exactly one runner is blocked by the lock');
    const ran = [a, b].find((report) => report.locked !== true);
    assert.ok(ran);
    assert.equal(ran.resolved.length, 1);
    assert.equal(ran.resolved[0].dead_letter_key, 'refund:REF-DLQ-RACE-1');
    const row = (await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-RACE-1'"
    )).rows[0];
    assert.equal(row.status, 'RESOLVED');
    await db.query("DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-RACE-1'");
  });

  test(`[${mode}] a retry lock is released when the holding process exits`, { skip: advisorySkip }, async () => {
    await insertQueueRow('ORDER-DLQ-DIE-1', 'CAP-DLQ-DIE-1');
    const setupClient = queuedPool({ failQueueWrites: () => true });
    const event = refundEvent({ eventId: 'WH-DLQ-DIE-1', refundId: 'REF-DLQ-DIE-1', captureId: 'CAP-DLQ-DIE-1' });
    await processPayPalRevocationEvent(event, {
      env,
      client: setupClient,
      fetchImpl: emailFetch(500),
      now: new Date('2026-12-27T10:00:00.000Z')
    });

    const storeModuleUrl = new URL('../src/data/postgres-store.mjs', import.meta.url).href;
    const retryModuleUrl = new URL('../src/financial/paypal-webhook-retry.mjs', import.meta.url).href;
    const script = [
      `const { getPostgresClient } = await import(${JSON.stringify(storeModuleUrl)});`,
      `const { advisoryLockKey } = await import(${JSON.stringify(retryModuleUrl)});`,
      'const pg = await getPostgresClient();',
      'const conn = await pg.connect();',
      'const key = await advisoryLockKey(conn);',
      "await conn.query('SELECT pg_advisory_lock($1::bigint)', [key]);", 
      'await new Promise((resolve) => setTimeout(resolve, 50));',
      'process.exit(0);'
    ].join('\n');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
      encoding: 'utf8',
      timeout: 10000
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);

    const report = await retryPaypalWebhookDeadLetters({
      env,
      client: queuedPool({ failQueueWrites: () => false }),
      fetchImpl: emailFetch(200),
      limit: 50,
      now: new Date('2026-12-27T10:10:00.000Z')
    });
    assert.notEqual(report.locked, true);
    assert.equal(report.resolved.length, 1);
    assert.equal(report.resolved[0].dead_letter_key, 'refund:REF-DLQ-DIE-1');
    await db.query("DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-DIE-1'");
  });
}

test('the watchdog runs cleanup and payload redaction with the retention limit', async () => {
  const oldKey = 'refund:REF-WATCHDOG-CLEAN-OLD';
  const keptKey = 'refund:REF-WATCHDOG-CLEAN-KEPT';
  const pendingKey = 'refund:REF-WATCHDOG-CLEAN-PENDING';
  const keys = [oldKey, keptKey, pendingKey];
  const clear = () => db.query(
    'DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])',
    [keys]
  );
  await clear();
  const payload = {
    id: 'WH-WATCHDOG-CLEAN',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    payer: { email_address: 'buyer@example.com' },
    resource: {
      id: 'REF-WATCHDOG-CLEAN',
      amount: { value: '19.00', currency_code: 'USD' },
      description: 'private description'
    }
  };
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, resolved_outcome, resolved_at)
     VALUES ($1, 'WH-WATCHDOG-CLEAN-OLD', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now() - interval '31 days'),
            ($2, 'WH-WATCHDOG-CLEAN-KEPT', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now() - interval '29 days'),
            ($3, 'WH-WATCHDOG-CLEAN-PENDING', 'PAYMENT.CAPTURE.REFUNDED', $4::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING', NULL, NULL)`,
    [oldKey, keptKey, pendingKey, JSON.stringify(payload)]
  );
  const now = new Date();
  await recordDeadLetterRetryRun(db, now);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS: '30' },
    client: db,
    now,
    fetchImpl: async () => { throw new Error('the watchdog should not email'); }
  });
  assert.equal(report.stale, false, 'a fresh retry run with a pending row is not stale');
  assert.equal(report.cleanup.retention_days, 30, 'the watchdog uses the retention setting');
  assert.ok(report.cleanup.deleted >= 1, 'the old RESOLVED row is deleted');
  assert.ok(report.cleanup.redacted >= 2, 'payloads are redacted without a retry run');
  const rows = (await db.query(
    'SELECT dead_letter_key, payload FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])',
    [keys]
  )).rows;
  assert.equal(rows.some((row) => row.dead_letter_key === oldKey), false, 'the expired row is gone');
  const kept = rows.find((row) => row.dead_letter_key === keptKey);
  assert.deepEqual(kept?.payload, {}, 'a recent RESOLVED row keeps no payload');
  const pending = rows.find((row) => row.dead_letter_key === pendingKey);
  assert.equal(pending?.payload.payer, undefined);
  assert.equal(pending?.payload.resource.description, undefined);
  assert.equal(pending?.payload.resource.id, 'REF-WATCHDOG-CLEAN');
  await clear();
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'");
});

test('the watchdog reports a failed cleanup, emails support, and marks cleanup_failed', async () => {
  const now = new Date();
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_cleanup_alert'");
  await recordDeadLetterRetryRun(db, now);
  const failingClient = {
    query: async (text, params = []) => {
      if (/paypal_webhook_dead_letters/i.test(text) && (/\bDELETE\b/i.test(text) || /\bpayload\b/i.test(text))) {
        throw new Error('cleanup boom');
      }
      return db.query(text, params);
    }
  };
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'cleanup-email-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS: '30' },
    client: failingClient,
    now,
    fetchImpl
  });
  assert.equal(report.cleanup_failed, true, 'a failed cleanup sets cleanup_failed');
  assert.ok(report.cleanup?.error, 'a failed cleanup sets cleanup.error');
  assert.match(report.cleanup.error, /cleanup boom/);
  assert.equal(report.cleanup_alert?.attempted, true, 'a failed cleanup emails support');
  assert.equal(report.cleanup_alert?.ok, true, 'the cleanup alert email is sent');
  assert.equal(requests.length, 1, 'one support email is sent');
  const second = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS: '30' },
    client: failingClient,
    now: new Date(now.getTime() + 5 * 60000),
    fetchImpl
  });
  assert.equal(second.cleanup_alert?.reason, 'THROTTLED', 'a sent cleanup alert waits for the cooldown');
  assert.equal(requests.length, 1, 'no second cleanup email during the cooldown');
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'");
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_cleanup_alert'");
});

test('a failed cleanup alert send is saved and retried on the next run', async () => {
  const now = new Date();
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_cleanup_alert'");
  await recordDeadLetterRetryRun(db, now);
  const failingClient = {
    query: async (text, params = []) => {
      if (/paypal_webhook_dead_letters/i.test(text) && (/\bDELETE\b/i.test(text) || /\bpayload\b/i.test(text))) {
        throw new Error('cleanup boom');
      }
      return db.query(text, params);
    }
  };
  const first = capturingFetch(500);
  const firstReport = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS: '30' },
    client: failingClient,
    now,
    fetchImpl: first.fetchImpl
  });
  assert.equal(firstReport.cleanup_alert?.attempted, true);
  assert.equal(firstReport.cleanup_alert?.ok, false);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_cleanup_alert'"
  );
  const savedValue = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.equal(savedValue?.ok, false, 'a failed cleanup alert send is saved');
  const second = capturingFetch(200);
  const secondReport = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_RETENTION_DAYS: '30' },
    client: failingClient,
    now: new Date(now.getTime() + 5 * 60000),
    fetchImpl: second.fetchImpl
  });
  assert.equal(secondReport.cleanup_alert?.attempted, true, 'the saved failure is retried on the next run');
  assert.equal(secondReport.cleanup_alert?.ok, true);
  assert.equal(secondReport.cleanup_alert?.retrying, true);
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'");
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_cleanup_alert'");
});



function capturingFetch(status = 200) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(status >= 400 ? { message: 'alert down' } : { id: 'email-1' }), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { fetchImpl, calls };
}

test('dead letter backlog alert emails support when the pending count crosses the limit', async () => {
  const keys = [
    'refund:REF-ALERT-COUNT-1',
    'refund:REF-ALERT-COUNT-2',
    'refund:REF-ALERT-COUNT-3',
    'refund:REF-ALERT-COUNT-4',
    'refund:REF-ALERT-COUNT-5'
  ];
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
  for (const key of keys) {
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
       VALUES ($1, $2, 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
      [key, key.replace('refund:', 'WH-')]
    );
  }
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '2', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:00:00.000Z')
  });
  assert.equal(report.alert.attempted, true);
  assert.equal(report.alert.ok, true);
  assert.ok(report.alert.conditions.includes('pending_count'));
  const emailCall = calls.find((call) => String(call.url).includes('api.resend.com'));
  assert.ok(emailCall, 'support was emailed');
  assert.match(emailCall.body.subject, /dead letters need attention/i);
  assert.equal(emailCall.body.to[0], 'support@realworldcerts.com');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
});

test('dead letter backlog alert emails support when a pending row is old', async () => {
  const key = 'refund:REF-ALERT-AGE-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, created_at)
     VALUES ($1, 'WH-ALERT-AGE-1', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING', now() - interval '2 days')`,
    [key]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: {
      ...env,
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS: '240',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '100',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '1'
    },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.alert.attempted, true);
  assert.equal(report.alert.ok, true);
  assert.ok(report.alert.conditions.includes('age'));
  assert.ok(calls.some((call) => String(call.url).includes('api.resend.com')));
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('a backlog age alert does not fire when this run clears the old row', async () => {
  const orderId = 'ORDER-ALERT-AGE-CLEAR-1';
  const captureId = 'CAP-ALERT-AGE-CLEAR-1';
  const event = refundEvent({ eventId: 'WH-ALERT-AGE-CLEAR-1', refundId: 'REF-ALERT-AGE-CLEAR-1', captureId });
  const key = 'refund:REF-ALERT-AGE-CLEAR-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await insertQueueRow(orderId, captureId);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, created_at)
     VALUES ($1, $2, 'PAYMENT.CAPTURE.REFUNDED', $3::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING', now() - interval '2 days')`,
    [key, event.id, JSON.stringify(event)]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: {
      ...env,
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '10',
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS: '240',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '100',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '1'
    },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.resolved.length, 1, 'this run resolved the old row');
  assert.equal(report.resolved[0].reason, 'REVOKED');
  const row = (await db.query(
    'SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
    [key]
  )).rows[0];
  assert.equal(row.status, 'RESOLVED');
  assert.equal(report.alert.attempted, false, 'no backlog alert fires when no old row is left pending');
  assert.equal(report.alert.reason, 'NOT_NEEDED');
  assert.ok(!report.alert.conditions.includes('age'), 'the resolved old row does not trigger the age alert');
  assert.equal(calls.length, 0, 'no email is sent when the old row is resolved');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('dead letter backlog alert is skipped below the limits', async () => {
  const key = 'refund:REF-ALERT-NONE-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
     VALUES ($1, 'WH-ALERT-NONE-1', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
    [key]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '5', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '24' },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.alert.attempted, false);
  assert.equal(report.alert.reason, 'NOT_NEEDED');
  assert.equal(calls.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('a pending-count threshold of 0 turns the count alert off', async () => {
  const key = 'refund:REF-ALERT-COUNT-OFF-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
     VALUES ($1, 'WH-ALERT-COUNT-OFF-1', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
    [key]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '24' },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.alert.attempted, false);
  assert.equal(report.alert.reason, 'NOT_NEEDED');
  assert.equal(calls.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('an age threshold of 0 turns the age alert off', async () => {
  const key = 'refund:REF-ALERT-AGE-OFF-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, created_at)
     VALUES ($1, 'WH-ALERT-AGE-OFF-1', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING', now() - interval '2 days')`,
    [key]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '100', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.alert.attempted, false);
  assert.equal(report.alert.reason, 'NOT_NEEDED');
  assert.equal(report.stuck_alert.attempted, true);
  assert.equal(calls.length, 1);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('a lasting backlog alert is throttled by the cooldown and sends again after it', async () => {
  const keys = [
    'refund:REF-ALERT-COOL-1',
    'refund:REF-ALERT-COOL-2',
    'refund:REF-ALERT-COOL-3',
    'refund:REF-ALERT-COOL-4',
    'refund:REF-ALERT-COOL-5'
  ];
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
  for (const key of keys) {
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
       VALUES ($1, $2, 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
      [key, key.replace('refund:', 'WH-')]
    );
  }
  const cooldownEnv = {
    ...env,
    PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '10',
    PAYPAL_WEBHOOK_DEAD_LETTER_MAX_AGE_HOURS: '240',
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '2',
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0',
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_COOLDOWN_MS: String(60 * 60 * 1000)
  };
  const first = capturingFetch(200);
  const firstReport = await retryPaypalWebhookDeadLetters({
    env: cooldownEnv,
    client: db,
    fetchImpl: first.fetchImpl,
    limit: 1,
    now: new Date('2026-12-27T10:00:00.000Z')
  });
  assert.equal(firstReport.alert.attempted, true);
  assert.equal(firstReport.alert.ok, true);
  assert.equal(first.calls.length, 1);
  const saved = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_backlog_alert'"
  )).rows[0];
  assert.equal(saved.value.last_alert_at, '2026-12-27T10:00:00.000Z');

  const second = capturingFetch(200);
  const secondReport = await retryPaypalWebhookDeadLetters({
    env: cooldownEnv,
    client: db,
    fetchImpl: second.fetchImpl,
    limit: 1,
    now: new Date('2026-12-27T10:05:00.000Z')
  });
  assert.equal(secondReport.alert.attempted, false, 'the lasting backlog does not email inside the cooldown');
  assert.equal(secondReport.alert.reason, 'THROTTLED');
  assert.ok(secondReport.alert.conditions.includes('pending_count'));
  assert.equal(second.calls.length, 0);

  const third = capturingFetch(200);
  const thirdReport = await retryPaypalWebhookDeadLetters({
    env: cooldownEnv,
    client: db,
    fetchImpl: third.fetchImpl,
    limit: 1,
    now: new Date('2026-12-27T11:01:00.000Z')
  });
  assert.equal(thirdReport.alert.attempted, true, 'the alert sends again after the cooldown');
  assert.equal(thirdReport.alert.ok, true);
  assert.equal(third.calls.length, 1);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
});

test('a failed backlog alert is retried while the condition still holds', async () => {
  await db.query("DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-1'");
  const keys = [
    'refund:REF-RETRY-ALERT-1',
    'refund:REF-RETRY-ALERT-2',
    'refund:REF-RETRY-ALERT-3',
    'refund:REF-RETRY-ALERT-4',
    'refund:REF-RETRY-ALERT-5'
  ];
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
  for (const key of keys) {
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
       VALUES ($1, $2, 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
      [key, key.replace('refund:', 'WH-')]
    );
  }
  const first = capturingFetch(500);
  const firstReport = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '2', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' },
    client: db,
    fetchImpl: first.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:00:00.000Z')
  });
  assert.equal(firstReport.alert.attempted, true);
  assert.equal(firstReport.alert.ok, false);
  assert.ok(firstReport.alert.conditions.includes('pending_count'));

  // The condition still holds, so the next run retries and succeeds.
  const second = capturingFetch(200);
  const secondReport = await retryPaypalWebhookDeadLetters({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '2', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' },
    client: db,
    fetchImpl: second.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:05:00.000Z')
  });
  assert.equal(secondReport.alert.attempted, true, 'the backlog alert is retried while the condition holds');
  assert.equal(secondReport.alert.ok, true);
  assert.ok(secondReport.alert.conditions.includes('pending_count'));
  const backlogEmails = second.calls.filter((call) => /dead letters need attention/i.test(call.body?.subject ?? ''));
  assert.equal(backlogEmails.length, 1, 'the backlog alert email is sent once');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
});

test('a failed stuck alert send is saved and retried while stuck rows remain', async () => {
  const key = 'refund:REF-RETRY-STUCK-1';
  const secondKey = 'refund:REF-RETRY-STUCK-2';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [[key, secondKey]]);
  await db.query("DELETE FROM paypal_webhook_dead_letters WHERE status = 'STUCK'");
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'");
  const insertStuckCandidate = async (deadLetterKey, eventId) => {
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
       VALUES ($1, $2, 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 10, 'PENDING')`,
      [deadLetterKey, eventId]
    );
  };
  const alertOffEnv = {
    ...env,
    PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '10',
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0',
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0'
  };

  await insertStuckCandidate(key, 'WH-RETRY-STUCK-1');
  const first = capturingFetch(500);
  const firstReport = await retryPaypalWebhookDeadLetters({
    env: alertOffEnv,
    client: db,
    fetchImpl: first.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:00:00.000Z')
  });
  assert.equal(firstReport.stuck_alert.attempted, true);
  assert.equal(firstReport.stuck_alert.ok, false);
  assert.ok(firstReport.stuck_alert.conditions.includes('stuck'));
  const saved = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'"
  )).rows[0];
  assert.ok(saved, 'the failed stuck alert is saved');
  assert.equal(saved.value.ok, false);
  assert.ok(saved.value.idempotencyKey, 'the idempotency key is saved');

  // The row is already STUCK, so only the saved failure triggers the retry.
  const second = capturingFetch(200);
  const secondReport = await retryPaypalWebhookDeadLetters({
    env: alertOffEnv,
    client: db,
    fetchImpl: second.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:05:00.000Z')
  });
  assert.equal(secondReport.stuck_alert.attempted, true, 'the stuck alert is retried while stuck rows remain');
  assert.equal(secondReport.stuck_alert.ok, true);
  assert.ok(secondReport.stuck_alert.keys.includes(key));
  const stuckEmails = second.calls.filter((call) => /dead letters are stuck/i.test(call.body?.subject ?? ''));
  assert.equal(stuckEmails.length, 1, 'the stuck alert email is sent once');
  const cleared = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'"
  )).rows[0];
  assert.equal(cleared, undefined, 'the saved failure is cleared after success');

  // With no saved failure and no new stuck row, the alert stays quiet.
  const third = capturingFetch(200);
  const thirdReport = await retryPaypalWebhookDeadLetters({
    env: alertOffEnv,
    client: db,
    fetchImpl: third.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:10:00.000Z')
  });
  assert.equal(thirdReport.stuck_alert.attempted, false);
  assert.equal(third.calls.length, 0);

  // A saved failure is cleared when no stuck rows remain.
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await insertStuckCandidate(secondKey, 'WH-RETRY-STUCK-2');
  const fourth = capturingFetch(500);
  await retryPaypalWebhookDeadLetters({
    env: alertOffEnv,
    client: db,
    fetchImpl: fourth.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:15:00.000Z')
  });
  const savedAgain = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'"
  )).rows[0];
  assert.ok(savedAgain, 'the second failed stuck alert is saved');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [secondKey]);
  const fifth = capturingFetch(200);
  const fifthReport = await retryPaypalWebhookDeadLetters({
    env: alertOffEnv,
    client: db,
    fetchImpl: fifth.fetchImpl,
    limit: 50,
    now: new Date('2026-12-27T10:20:00.000Z')
  });
  assert.equal(fifthReport.stuck_alert.attempted, false, 'no stuck rows means no stuck alert');
  assert.equal(fifth.calls.length, 0);
  const clearedWithRows = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'"
  )).rows[0];
  assert.equal(clearedWithRows, undefined, 'the saved failure is cleared when stuck rows are gone');
});

test('a manual resolve records the replay so the watchdog reports no audit gap', async () => {
  const key = 'refund:REF-MANUAL-AUDIT-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at)
     VALUES ($1, 'WH-MANUAL-AUDIT-1', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 10, 'STUCK', 'MAX_ATTEMPTS', now())`,
    [key]
  );
  if (useRealPostgres) {
    const run = runRetryCli(['--resolve', key, '--outcome', 'REVOKED', '--owner', 'alice', '--reason', 'checked the queue']);
    assert.equal(run.status, 0, run.stderr);
  } else {
    // PGlite is in-process, so the CLI cannot reach it. Make the same store call.
    const resolved = await postgresWebhookDeadLetterStore(db).resolve(key, 'REVOKED', {
      owner: 'alice',
      reason: 'checked the queue'
    });
    assert.equal(resolved, true);
    await recordDeadLetterReplay(db, key, { by: 'alice', at: new Date(), result: 'REVOKED', log: false });
  }
  const report = await checkDeadLetterRetryWatchdog({ env, client: db, now: new Date(), fetchImpl: emailFetch(200) });
  assert.ok(!report.audit_gaps.includes(key), 'a manual resolve is not reported as an audit gap');
});

test('the stuck alert uses the real stuck count and the oldest rows beyond the list cap', async () => {
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_alert'");
  for (let i = 1; i <= 55; i += 1) {
    await db.query(
      `INSERT INTO paypal_webhook_dead_letters
         (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
       VALUES ($1, $2, 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 10, 'STUCK', 'MAX_ATTEMPTS', now() - interval '2 hours', now() - interval '2 hours')`,
      [`refund:STUCK-CAP-${String(i).padStart(2, '0')}`, `WH-STUCK-CAP-${i}`]
    );
  }
  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at)
     VALUES ('paypal_webhook_dead_letter_stuck_alert', '{"ok":false}'::jsonb, now())`
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: {
      ...env,
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '10',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0'
    },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.stuck_alert.attempted, true);
  assert.equal(report.stuck_alert.ok, true);
  assert.equal(report.stuck_alert.count, 55, 'the real stuck count is not capped at 50');
  assert.equal(report.stuck_alert.omitted_count, 50);
  assert.deepEqual(report.stuck_alert.keys, [
    'refund:STUCK-CAP-01',
    'refund:STUCK-CAP-02',
    'refund:STUCK-CAP-03',
    'refund:STUCK-CAP-04',
    'refund:STUCK-CAP-05'
  ], 'the oldest stuck rows come first');
  const stuckEmails = calls.filter((call) => /dead letters are stuck/i.test(call.body?.subject ?? ''));
  assert.equal(stuckEmails.length, 1, 'the stuck alert email is sent once');
  assert.match(stuckEmails[0].body.text, /Stuck rows: 55 \(refund:STUCK-CAP-01 \(MAX_ATTEMPTS\), .*\+50 more\)/);
});

test('a requeued row that failed again raises its own alert', async () => {
  const key = 'refund:REF-REQUEUED-FAIL-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_requeued_failed_alert'");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status,
        requeue_count, requeued_at, requeued_by, requeue_reason, created_at)
     VALUES ($1, 'WH-REQUEUED-FAIL-1', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING',
             1, now(), 'alice', 'fixed the queue', now())`,
    [key]
  );
  const { fetchImpl, calls } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: {
      ...env,
      PAYPAL_WEBHOOK_DEAD_LETTER_MAX_ATTEMPTS: '1',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0',
      PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS: '0'
    },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(report.requeued_failed_alert.attempted, true);
  assert.equal(report.requeued_failed_alert.ok, true);
  assert.equal(report.requeued_failed_alert.count, 1);
  assert.deepEqual(report.requeued_failed_alert.keys, [key]);
  const emails = calls.filter((call) => /requeued.*failed again/i.test(call.body?.subject ?? ''));
  assert.equal(emails.length, 1, 'the requeued-failure alert email is sent once');
});

test('the retry run records its duration in the retry report and watchdog report', async () => {
  const { fetchImpl } = capturingFetch(200);
  const report = await retryPaypalWebhookDeadLetters({
    env: {
      ...env,
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0',
      PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0',
      PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS: '0'
    },
    client: db,
    fetchImpl,
    limit: 50,
    now: new Date()
  });
  assert.equal(typeof report.duration_ms, 'number');
  assert.ok(report.duration_ms >= 0);
  const watchdog = await checkDeadLetterRetryWatchdog({ env, client: db, now: new Date(), fetchImpl: emailFetch(200) });
  assert.equal(watchdog.last_retry_duration_ms, report.duration_ms);
});

test('the advisory lock key is derived from the fixed app and database name', () => {
  const a = advisoryLockKeyForDatabase('webhook_test');
  const b = advisoryLockKeyForDatabase('other_db');
  const c = advisoryLockKeyForDatabase('webhook_test');
  assert.notEqual(a, b, 'different databases use different keys');
  assert.equal(a, c, 'the same database yields the same key');
  assert.match(a, /^-?\d+$/, 'the key is a signed integer');
});

const advisoryLockSkip = useRealPostgres ? false : 'the advisory lock test needs a real Postgres server';
test('different URL formats for the same database yield the same advisory lock key', { skip: advisoryLockSkip }, async () => {
  const { default: pg } = await import('pg');
  const firstUrl = new URL(process.env.DATABASE_URL);
  const secondUrl = new URL(process.env.DATABASE_URL);
  secondUrl.protocol = firstUrl.protocol === 'postgresql:' ? 'postgres:' : 'postgresql:';
  secondUrl.searchParams.set('application_name', 'dead-letter-url-format-test');
  assert.notEqual(secondUrl.toString(), firstUrl.toString(), 'the test uses different URL text');
  const first = new pg.Client({ connectionString: firstUrl.toString() });
  const second = new pg.Client({ connectionString: secondUrl.toString() });
  await Promise.all([first.connect(), second.connect()]);
  try {
    const [firstKey, secondKey] = await Promise.all([advisoryLockKey(first), advisoryLockKey(second)]);
    assert.equal(firstKey, secondKey, 'the database name, not the URL text, chooses the lock');
  } finally {
    await Promise.all([first.end().catch(() => {}), second.end().catch(() => {})]);
  }
});

test('a second retry run is blocked while the advisory lock is held, then runs after release', { skip: advisoryLockSkip }, async () => {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const key = await advisoryLockKey(client);
  try {
    const held = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
    assert.equal(held.rows[0].locked, true, 'the test holds the advisory lock');
    const blocked = await retryPaypalWebhookDeadLetters({
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      limit: 10,
      now: new Date('2026-12-27T12:00:00.000Z')
    });
    assert.equal(blocked.locked, true, 'a second run is blocked while the lock is held');
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
    const after = await retryPaypalWebhookDeadLetters({
      env,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      limit: 10,
      now: new Date('2026-12-27T12:05:00.000Z')
    });
    assert.notEqual(after.locked, true, 'the run proceeds once the lock is released');
  } finally {
    await client.end().catch(() => {});
  }
});

const watchdogCliSkip = useRealPostgres ? false : 'the watchdog CLI test needs a real Postgres server';
test('the watchdog CLI returns 0, 2 and 1 and prints the alert failure finding', { skip: watchdogCliSkip }, async (t) => {
  const watchdogCli = fileURLToPath(new URL('../scripts/check-paypal-webhook-dead-letter-retry.mjs', import.meta.url));
  const key = 'refund:REF-WATCHDOG-CLI';
  const requests = [];
  let alertStatus = 200;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.url.endsWith('/emails')) requests.push(JSON.parse(raw || '{}'));
      res.writeHead(req.url.endsWith('/emails') ? alertStatus : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(alertStatus === 200 ? { id: `email-${requests.length}` } : { message: 'alert down' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const cliEnv = {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL,
    RESEND_API_BASE_URL: `http://127.0.0.1:${server.address().port}/resend`,
    RESEND_API_KEY: 're_test_watchdog',
    FULFILLMENT_FROM_EMAIL: 'billing@realworldcerts.com',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const runCli = (args = []) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [watchdogCli, ...args], { cwd: repoRoot, env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  const clearState = () => db.query(
    `DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1`,
    [key]
  ).then(() => db.query(
    `DELETE FROM silent_failure_baseline
      WHERE name IN ('paypal_webhook_dead_letter_retry', 'paypal_webhook_dead_letter_retry_watchdog')`
  ));
  await clearState();
  t.after(clearState);

  const clean = await runCli();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No pending or stuck PayPal webhook dead letters/);
  assert.equal(requests.length, 0, 'no email is sent when there are no rows');

  const cleanJson = await runCli(['--json']);
  assert.equal(cleanJson.status, 0, cleanJson.stderr);
  const cleanReport = JSON.parse(cleanJson.stdout);
  assert.equal(cleanReport.stale, false);
  assert.equal(cleanReport.pending, 0);
  assert.equal(cleanReport.alert, null);
  assert.equal(requests.length, 0, 'JSON output sends no email when there are no rows');

  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
     VALUES ($1, 'WH-WATCHDOG-CLI', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
    [key]
  );
  const stale = await runCli();
  assert.equal(stale.status, 2, stale.stderr);
  assert.match(stale.stdout, /Support alert: sent/);
  assert.equal(requests.length, 1, 'the stale check emails support');
  assert.match(requests[0].subject, /dead letter retry job is not running/i);
  const saved = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry_watchdog'"
  )).rows[0];
  assert.ok(saved?.value?.last_alert_at, 'the alert time is saved for the cooldown');

  const throttled = await runCli(['--json']);
  assert.equal(throttled.status, 2, throttled.stderr);
  const throttledReport = JSON.parse(throttled.stdout);
  assert.equal(throttledReport.stale, true);
  assert.equal(throttledReport.alert.reason, 'THROTTLED');
  assert.equal(requests.length, 1, 'the cooldown stops a second email');

  await db.query(
    "DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry', 'paypal_webhook_dead_letter_retry_watchdog')"
  );
  alertStatus = 500;
  const failed = await runCli();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(
    failed.stderr,
    /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_ALERT_NOT_SENT \[critical\] Support was not emailed that the dead letter retry job is not running \(EMAIL_HTTP_500\)\./
  );
  assert.equal(requests.length, 2, 'the failed alert was attempted');
  const notSaved = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry_watchdog'"
  )).rows[0];
  assert.equal(notSaved, undefined, 'a failed alert does not start the cooldown');
});

test('the watchdog CLI exits 1 when cleanup fails', { skip: useRealPostgres ? false : 'the watchdog CLI test needs a real Postgres server' }, async () => {
  const pg = (await import('pg')).default;
  const baseUrl = new URL(process.env.DATABASE_URL);
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  const name = `cli_cleanup_fail_${process.pid}`;
  const targetUrl = new URL(baseUrl);
  targetUrl.pathname = `/${name}`;

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  const target = new pg.Client({ connectionString: targetUrl.toString() });
  try {
    await target.connect();
    for (const migration of migrations) {
      await target.query(fs.readFileSync(new URL(migration, MIGRATIONS_DIR), 'utf8'));
    }
    await target.query('ALTER TABLE paypal_webhook_dead_letters DROP COLUMN payload');
  } finally {
    await target.end().catch(() => {});
  }

  try {
    const result = spawnSync(process.execPath, [watchdogCli, '--json'], {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: targetUrl.toString() },
      encoding: 'utf8'
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_FAILED \[critical\]/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.cleanup_failed, true);
    assert.ok(report.cleanup?.error, 'cleanup.error is set');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  }
});

const cliDbSkip = useRealPostgres ? false : 'the retry command runs in its own process and needs a real Postgres server';
test('the retry command owner actions fail clearly when migration 015 is missing', { skip: cliDbSkip }, async () => {
  const pg = (await import('pg')).default;
  const baseUrl = new URL(process.env.DATABASE_URL);
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  const name = `cli_missing_015_${process.pid}`;
  const targetUrl = new URL(baseUrl);
  targetUrl.pathname = `/${name}`;

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin.query(`CREATE DATABASE "${name}"`);
  const target = new pg.Client({ connectionString: targetUrl.toString() });
  try {
    await target.connect();
    await target.query(
      fs.readFileSync(new URL('012_paypal_webhook_dead_letters.up.sql', MIGRATIONS_DIR), 'utf8')
    );
  } finally {
    await target.end().catch(() => {});
  }

  const expectedError =
    'retry-paypal-webhook-dead-letters: Dead letter retry needs migration ' +
    '015_paypal_webhook_dead_letters_stuck: paypal_webhook_dead_letters is missing ' +
    'stuck_reason, stuck_at. Run npm run db:migrate first.';
  try {
    const auditArgs = ['--owner', 'alice', '--reason', 'checked the queue'];
    for (const args of [['--requeue', 'refund:REF-015', ...auditArgs], ['--resolve', 'refund:REF-015', ...auditArgs]]) {
      const result = spawnSync(process.execPath, [retryCli, ...args], {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: targetUrl.toString() },
        encoding: 'utf8'
      });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr.trim(), expectedError);
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  }
});

test('the retry job fails clearly when the dead-letter migrations are missing', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const cases = [
    {
      migrations: [],
      expected: /migrations 012_paypal_webhook_dead_letters and 015_paypal_webhook_dead_letters_stuck: table paypal_webhook_dead_letters is missing/
    },
    {
      migrations: ['012_paypal_webhook_dead_letters.up.sql'],
      expected: /migration 015_paypal_webhook_dead_letters_stuck: paypal_webhook_dead_letters is missing stuck_reason, stuck_at/
    },
    {
      migrations: [
        '012_paypal_webhook_dead_letters.up.sql',
        '015_paypal_webhook_dead_letters_stuck.up.sql'
      ],
      expected: /migration 016_paypal_webhook_dead_letters_requeue_limit: paypal_webhook_dead_letters is missing requeue_count, requeued_at/
    },
    {
      migrations: [
        '012_paypal_webhook_dead_letters.up.sql',
        '015_paypal_webhook_dead_letters_stuck.up.sql',
        '016_paypal_webhook_dead_letters_requeue_limit.up.sql'
      ],
      expected: /migration 018_paypal_webhook_dead_letters_audit: paypal_webhook_dead_letters is missing requeued_by, requeue_reason, resolved_by, resolved_reason/
    }
  ];
  for (const { migrations, expected } of cases) {
    const db = new PGlite();
    for (const name of migrations) {
      await db.exec(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
    }
    try {
      const client = { query: (text, params = []) => db.query(text, params) };
      await assert.rejects(
        () => retryPaypalWebhookDeadLetters({ env, client, limit: 10 }),
        (error) => {
          assert.match(error.message, expected);
          assert.match(error.message, /Run npm run db:migrate first\./);
          return true;
        }
      );
    } finally {
      await db.close();
    }
  }
});

test('redactWebhookPayload strips buyer details, secrets and other personal data', () => {
  const payload = {
    id: 'WH-SECRET-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-27T10:00:00.000Z',
    payer: {
      email_address: 'buyer@example.com',
      name: { given_name: 'Buyer', surname: 'Person' },
      payer_id: 'PAYER-123'
    },
    buyer: { email: 'buyer@example.com', phone: '+1-555-0100' },
    resource: {
      id: 'REF-SECRET-1',
      dispute_id: 'DISPUTE-1',
      seller_transaction_id: 'SELLER-TXN-1',
      amount: { value: '19.00', currency_code: 'USD' },
      description: 'private description with buyer notes',
      custom_id: 'secret-custom-id',
      invoice_id: 'secret-invoice-id',
      note_to_payer: 'secret note',
      supplementary_data: {
        related_ids: { order_id: 'ORDER-1' },
        extra: 'secret-extra'
      },
      links: [
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-1' },
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-SECRET-1' }
      ],
      payer: { email_address: 'buyer@example.com' }
    },
    api_secret: 'sk_live_secret',
    access_token: 'secret-token',
    password: 'secret-password'
  };

  const redacted = redactWebhookPayload(payload);

  const forbiddenKeys = [
    'payer', 'buyer', 'email', 'email_address', 'phone', 'name', 'given_name',
    'surname', 'payer_id', 'description', 'custom_id', 'invoice_id',
    'note_to_payer', 'extra', 'api_secret', 'access_token', 'password'
  ];
  const serialized = JSON.stringify(redacted).toLowerCase();
  for (const key of forbiddenKeys) {
    assert.equal(serialized.includes(key.toLowerCase()), false, `redacted payload must not contain ${key}`);
  }

  const forbiddenValues = [
    'buyer@example.com', 'Buyer', 'Person', 'PAYER-123', '+1-555-0100',
    'private description with buyer notes', 'secret-custom-id', 'secret-invoice-id',
    'secret note', 'secret-extra', 'sk_live_secret', 'secret-token', 'secret-password'
  ];
  for (const value of forbiddenValues) {
    assert.equal(serialized.includes(value.toLowerCase()), false, `redacted payload must not contain ${value}`);
  }

  // Kept fields are still present.
  assert.equal(redacted.id, 'WH-SECRET-1');
  assert.equal(redacted.event_type, 'PAYMENT.CAPTURE.REFUNDED');
  assert.equal(redacted.resource.id, 'REF-SECRET-1');
  assert.equal(redacted.resource.supplementary_data.related_ids.order_id, 'ORDER-1');
  assert.equal(redacted.resource.supplementary_data.extra, undefined);
});

test('watchdog alerts support when a resolved dead letter has no replay audit', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_audit_gap_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, resolved_outcome, resolved_at)
     VALUES ('refund:AUDIT-GAP-1', 'WH-GAP', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now())`
  );
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'gap-email-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const report = await checkDeadLetterRetryWatchdog({
    env,
    client: db,
    now,
    fetchImpl
  });
  assert.deepEqual(report.audit_gaps, ['refund:AUDIT-GAP-1']);
  assert.equal(report.audit_gap_alert?.attempted, true);
  assert.equal(report.audit_gap_alert?.ok, true);
  assert.equal(requests.length, 1);
  const second = await checkDeadLetterRetryWatchdog({
    env,
    client: db,
    now: new Date(now.getTime() + 5 * 60000),
    fetchImpl
  });
  assert.equal(second.audit_gap_alert?.reason, 'THROTTLED', 'a sent audit gap alert waits for the cooldown');
  assert.equal(requests.length, 1, 'no second audit gap email during the cooldown');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:AUDIT-GAP-1']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_audit_gap_alert')");
});

test('a failed audit gap alert send is saved and retried on the next run', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_audit_gap_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, resolved_outcome, resolved_at)
     VALUES ('refund:AUDIT-GAP-FAIL-1', 'WH-GAP-FAIL', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now())`
  );
  const first = capturingFetch(500);
  const firstReport = await checkDeadLetterRetryWatchdog({ env, client: db, now, fetchImpl: first.fetchImpl });
  assert.equal(firstReport.audit_gap_alert?.attempted, true);
  assert.equal(firstReport.audit_gap_alert?.ok, false);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_audit_gap_alert'"
  );
  const savedValue = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.equal(savedValue?.ok, false, 'a failed audit gap alert send is saved');
  const second = capturingFetch(200);
  const secondReport = await checkDeadLetterRetryWatchdog({
    env,
    client: db,
    now: new Date(now.getTime() + 5 * 60000),
    fetchImpl: second.fetchImpl
  });
  assert.equal(secondReport.audit_gap_alert?.attempted, true, 'the saved failure is retried on the next run');
  assert.equal(secondReport.audit_gap_alert?.ok, true);
  assert.equal(secondReport.audit_gap_alert?.retrying, true);
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_audit_gap_alert')");
});

test('watchdog reports no audit gaps when every resolved row has a replay', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, resolved_outcome, resolved_at, replayed_by, replayed_at, replay_result)
     VALUES ('refund:AUDIT-OK-1', 'WH-OK', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'REVOKED', 1, 'RESOLVED', 'REVOKED', now(), 'tester', now(), 'REVOKED')`
  );
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'gap-email-2' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const report = await checkDeadLetterRetryWatchdog({
    env,
    client: db,
    now,
    fetchImpl
  });
  assert.deepEqual(report.audit_gaps, []);
  assert.equal(report.audit_gap_alert?.attempted, false);
  assert.equal(requests.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:AUDIT-OK-1']);
});

test('watchdog escalates a stuck row that is older than the SLA', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-OLD', 'WH-ESC', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const fetchImpl = emailFetch(200);
  const report = await checkDeadLetterRetryWatchdog({ env, client: db, now, fetchImpl });
  assert.equal(report.escalation_alert?.attempted, true);
  assert.equal(report.escalation_alert?.ok, true);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-OLD']);
});

test('watchdog does not escalate a recently stuck row', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-NEW', 'WH-ESC2', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now(), now())`
  );
  await recordDeadLetterRetryRun(db, now);
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const report = await checkDeadLetterRetryWatchdog({ env, client: db, now, fetchImpl });
  assert.equal(report.escalation_alert?.attempted, false);
  assert.equal(requests.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-NEW']);
});

test('watchdog throttles escalation within the cooldown', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-THROTTLE', 'WH-ESC3', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at) VALUES ('paypal_webhook_dead_letter_stuck_escalation_alert', $1::jsonb, now())`,
    [JSON.stringify({ last_alert_at: now.toISOString() })]
  );
  await recordDeadLetterRetryRun(db, now);
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const report = await checkDeadLetterRetryWatchdog({ env, client: db, now, fetchImpl });
  assert.equal(report.escalation_alert?.reason, 'THROTTLED');
  assert.equal(requests.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-THROTTLE']);
});

test('watchdog escalation uses a webhook when configured', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-WH', 'WH-ESCWH', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push(JSON.parse(raw || '{}')); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` },
    client: db,
    now,
    fetchImpl
  });
  server.close();
  assert.equal(report.escalation_alert?.attempted, true);
  assert.equal(report.escalation_alert?.ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].escalated[0].dead_letter_key, 'refund:ESC-WH');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-WH']);
});

test('the retry report shows pending rows waiting on backoff and the nearest next retry time', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, next_retry_at)
     VALUES ('refund:WAIT-1', 'WH-WAIT-1', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING', now() + interval '45 minutes')`
  );
  const report = await retryPaypalWebhookDeadLetters({
    env,
    client: db,
    limit: 50,
    now,
    fetchImpl: emailFetch(200)
  });
  assert.equal(report.remaining_pending, 1);
  assert.equal(report.waiting_on_backoff, 1);
  const nextMs = Date.parse(report.next_retry_at ?? '');
  assert.ok(Number.isFinite(nextMs), 'the nearest next retry time is reported');
  const expectedMs = now.getTime() + 45 * 60000;
  assert.ok(Math.abs(nextMs - expectedMs) < 60000, 'the next retry time is about 45 minutes from now');
  assert.equal(report.resolved.length, 0, 'a row waiting on backoff is not retried early');
  const row = (await db.query(
    "SELECT status, attempts FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:WAIT-1'"
  )).rows[0];
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 1);
});

test('watchdog reports a failed escalation webhook and does not persist a successful alert', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-WH-FAIL', 'WH-ESCWHFAIL', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(500); res.end('on-call down'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const webhookUrl = `http://127.0.0.1:${server.address().port}/hook`;
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...rest) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  let report;
  try {
    const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
    report = await checkDeadLetterRetryWatchdog({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: webhookUrl },
      client: db,
      now,
      fetchImpl
    });
  } finally {
    process.stderr.write = originalWrite;
    server.close();
  }
  assert.equal(report.escalation_alert?.attempted, true);
  assert.equal(report.escalation_alert?.ok, false);
  assert.equal(report.escalation_alert?.reason, 'HTTP_500');
  assert.equal(report.escalation_alert?.to, webhookUrl);
  assert.match(stderr, /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT/);
  assert.match(stderr, /On-call was not alerted about stuck dead letters beyond the SLA/);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_alert'"
  );
  assert.equal(saved.rows.length, 1, 'a failed send is saved so the next run retries it');
  const state = typeof saved.rows[0].value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0].value;
  assert.equal(state.ok, false);
  assert.equal(state.last_alert_at, undefined, 'a failed webhook POST must not be saved as a successful alert');
  if (useRealPostgres) {
    const status = await pendingPaypalWebhookDeadLetterCount(env);
    assert.deepEqual(status.escalation_alert_failed_states, ['paypal_webhook_dead_letter_stuck_escalation_alert']);
  }
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-WH-FAIL']);
});

test('watchdog retries a failed escalation send on the next run and clears the failure', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-RETRY', 'WH-ESCRETRY', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  let fail = true;
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (fail) { res.writeHead(500); res.end('down'); return; }
      received.push(JSON.parse(raw || '{}'));
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const testEnv = { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` };
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  let first;
  let second;
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    first = await checkDeadLetterRetryWatchdog({ env: testEnv, client: db, now, fetchImpl });
    fail = false;
    const later = new Date(now.getTime() + 15 * 60000);
    await recordDeadLetterRetryRun(db, later);
    second = await checkDeadLetterRetryWatchdog({ env: testEnv, client: db, now: later, fetchImpl });
  } finally {
    process.stderr.write = originalWrite;
    server.close();
  }
  assert.equal(first.escalation_alert?.ok, false);
  assert.equal(first.escalation_alert?.retrying, false);
  assert.equal(second.escalation_alert?.attempted, true);
  assert.equal(second.escalation_alert?.ok, true);
  assert.equal(second.escalation_alert?.retrying, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].escalated_count, 1);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_alert'"
  );
  const state = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.ok(state?.last_alert_at, 'the successful retry is saved as the alert time');
  assert.notEqual(state.ok, false);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-RETRY']);
});

test('watchdog warns when a stuck row is near the SLA before it is overdue', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-NEAR', 'WH-ESCNEAR', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '19 hours', now() - interval '19 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push(JSON.parse(raw || '{}')); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` },
    client: db,
    now,
    fetchImpl
  });
  server.close();
  assert.equal(report.escalation_warning?.attempted, true);
  assert.equal(report.escalation_warning?.ok, true);
  assert.equal(report.escalation_alert?.attempted, false, 'a near-SLA row is not escalated yet');
  assert.equal(received.length, 1);
  assert.equal(received[0].kind, 'warning');
  assert.equal(received[0].sla_hours, 24);
  assert.equal(received[0].threshold_hours, 18);
  assert.equal(received[0].near_sla_count, 1);
  assert.equal(received[0].near_sla[0].dead_letter_key, 'refund:ESC-NEAR');
  assert.equal(received[0].list_command, 'npm run webhooks:retry-dead-letters -- --json');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-NEAR']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_warning')");
});

test('watchdog sends no near-SLA warning when rows are far from the limit', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-FAR', 'WH-ESCFAR', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '10 hours', now() - interval '10 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const report = await checkDeadLetterRetryWatchdog({ env, client: db, now, fetchImpl });
  assert.equal(report.escalation_warning?.attempted, false);
  assert.equal(report.escalation_alert?.attempted, false);
  assert.equal(requests.length, 0);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-FAR']);
});

test('watchdog reports a failed near-SLA warning send and does not persist a successful alert', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-NEAR-FAIL', 'WH-ESCNEARFAIL', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '19 hours', now() - interval '19 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(500); res.end('on-call down'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const webhookUrl = `http://127.0.0.1:${server.address().port}/hook`;
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...rest) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  let report;
  try {
    const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
    report = await checkDeadLetterRetryWatchdog({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: webhookUrl },
      client: db,
      now,
      fetchImpl
    });
  } finally {
    process.stderr.write = originalWrite;
    server.close();
  }
  assert.equal(report.escalation_warning?.attempted, true);
  assert.equal(report.escalation_warning?.ok, false);
  assert.equal(report.escalation_warning?.reason, 'HTTP_500');
  assert.equal(report.escalation_alert?.attempted, false, 'a failed warning does not escalate early');
  assert.match(stderr, /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_NEAR_SLA_NOT_SENT/);
  assert.match(stderr, /On-call was not warned about stuck dead letters near the SLA/);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_warning'"
  );
  assert.equal(saved.rows.length, 1, 'a failed warning is saved so the next run retries it');
  const state = typeof saved.rows[0].value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0].value;
  assert.equal(state.ok, false);
  assert.equal(state.last_alert_at, undefined, 'a failed warning must not be saved as a successful alert');
  if (useRealPostgres) {
    const status = await pendingPaypalWebhookDeadLetterCount(env);
    assert.deepEqual(status.escalation_alert_failed_states, ['paypal_webhook_dead_letter_stuck_escalation_warning']);
  }
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-NEAR-FAIL']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_warning')");
});

test('watchdog sends the first escalation again after the cooldown ends', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-COOLDOWN', 'WH-ESCCOOLDOWN', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  const lastAlertAt = new Date(now.getTime() - 25 * 3600000).toISOString();
  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at) VALUES ('paypal_webhook_dead_letter_stuck_escalation_alert', $1::jsonb, now())`,
    [JSON.stringify({ last_alert_at: lastAlertAt })]
  );
  await recordDeadLetterRetryRun(db, now);
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push(JSON.parse(raw || '{}')); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` },
    client: db,
    now,
    fetchImpl
  });
  server.close();
  assert.equal(report.escalation_alert?.attempted, true, 'the alert is not throttled after the cooldown');
  assert.equal(report.escalation_alert?.ok, true);
  assert.equal(report.escalation_alert?.retrying, false);
  assert.equal(received.length, 1);
  assert.equal(received[0].escalated_count, 1);
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_alert'"
  );
  const state = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.ok(Date.parse(state?.last_alert_at) > Date.parse(lastAlertAt), 'the successful send refreshes the cooldown time');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-COOLDOWN']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_alert')");
});

test('watchdog retries a failed near-SLA warning send on the next run and clears the failure', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:WARN-RETRY', 'WH-WARNRETRY', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '19 hours', now() - interval '19 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  let fail = true;
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (fail) { res.writeHead(500); res.end('down'); return; }
      received.push(JSON.parse(raw || '{}'));
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const testEnv = { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` };
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  let first;
  let second;
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    first = await checkDeadLetterRetryWatchdog({ env: testEnv, client: db, now, fetchImpl });
    fail = false;
    const later = new Date(now.getTime() + 15 * 60000);
    await recordDeadLetterRetryRun(db, later);
    second = await checkDeadLetterRetryWatchdog({ env: testEnv, client: db, now: later, fetchImpl });
  } finally {
    process.stderr.write = originalWrite;
    server.close();
  }
  assert.equal(first.escalation_warning?.ok, false);
  assert.equal(first.escalation_warning?.retrying, false);
  assert.equal(second.escalation_warning?.attempted, true);
  assert.equal(second.escalation_warning?.ok, true);
  assert.equal(second.escalation_warning?.retrying, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].kind, 'warning');
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_warning'"
  );
  const state = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.ok(state?.last_alert_at, 'the successful retry is saved as the alert time');
  assert.notEqual(state.ok, false);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:WARN-RETRY']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_warning')");
});

test('watchdog sends the first near-SLA warning again after the cooldown ends', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:WARN-COOLDOWN', 'WH-WARNCOOLDOWN', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '19 hours', now() - interval '19 hours')`
  );
  const lastAlertAt = new Date(now.getTime() - 25 * 3600000).toISOString();
  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at) VALUES ('paypal_webhook_dead_letter_stuck_escalation_warning', $1::jsonb, now())`,
    [JSON.stringify({ last_alert_at: lastAlertAt })]
  );
  await recordDeadLetterRetryRun(db, now);
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push(JSON.parse(raw || '{}')); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` },
    client: db,
    now,
    fetchImpl
  });
  server.close();
  assert.equal(report.escalation_warning?.attempted, true, 'the warning is not throttled after the cooldown');
  assert.equal(report.escalation_warning?.ok, true);
  assert.equal(report.escalation_warning?.retrying, false);
  assert.equal(received.length, 1);
  assert.equal(received[0].kind, 'warning');
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_warning'"
  );
  const state = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.ok(Date.parse(state?.last_alert_at) > Date.parse(lastAlertAt), 'the successful send refreshes the cooldown time');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:WARN-COOLDOWN']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_warning')");
});

test('watchdog escalation and warning use the real stuck count and oldest rows beyond the list cap', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  const insert = (key, eventId, hours) => db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ($1, $2, 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - ($3::double precision * interval '1 hour'), now() - ($3::double precision * interval '1 hour'))`,
    [key, eventId, hours]
  );
  for (let i = 1; i <= 55; i += 1) {
    await insert(`refund:CAP-OLD-${String(i).padStart(2, '0')}`, `WH-CAP-OLD-${i}`, 30);
  }
  for (let i = 1; i <= 2; i += 1) {
    await insert(`refund:CAP-NEAR-${i}`, `WH-CAP-NEAR-${i}`, 19);
  }
  for (let i = 1; i <= 3; i += 1) {
    await insert(`refund:CAP-FAR-${i}`, `WH-CAP-FAR-${i}`, 10);
  }
  await recordDeadLetterRetryRun(db, now);
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push(JSON.parse(raw || '{}')); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fetchImpl = async (url, init = {}) => globalThis.fetch(url, init);
  const report = await checkDeadLetterRetryWatchdog({
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/hook` },
    client: db,
    now,
    fetchImpl
  });
  server.close();
  assert.equal(report.escalation_warning?.ok, true);
  assert.equal(report.escalation_alert?.ok, true);
  assert.equal(received.length, 2);
  const warning = received.find((body) => body.kind === 'warning');
  const escalation = received.find((body) => body.kind === 'escalation');
  assert.equal(escalation.escalated_count, 55, 'the real escalation count is not capped at 50');
  assert.equal(escalation.escalated.length, 5);
  assert.equal(escalation.omitted_count, 50);
  assert.equal(escalation.total_stuck, 60);
  assert.equal(escalation.escalated[0].dead_letter_key, 'refund:CAP-OLD-01', 'the oldest stuck rows come first');
  const saved = await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_stuck_escalation_alert'"
  );
  const persisted = typeof saved.rows[0]?.value === 'string' ? JSON.parse(saved.rows[0].value) : saved.rows[0]?.value;
  assert.ok(!JSON.stringify(persisted).includes('CAP-OLD-55'), 'the saved alert state must not carry the full key list');
  assert.equal(warning.near_sla_count, 2, 'near-SLA rows are counted even behind a large past-SLA backlog');
  assert.equal(warning.near_sla.length, 2);
  assert.equal(warning.total_stuck, 60);
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
});

test('watchdog reports a bad escalation webhook URL and falls back to email', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-BAD-URL', 'WH-ESCBADURL', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '25 hours', now() - interval '25 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...rest) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  let report;
  try {
    report = await checkDeadLetterRetryWatchdog({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL: 'not-a-url' },
      client: db,
      now,
      fetchImpl: emailFetch(200)
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.ok(report.escalation_config_issues.some((issue) => issue.key === 'webhook_url'));
  assert.equal(report.escalation_alert?.attempted, true);
  assert.equal(report.escalation_alert?.ok, true, 'email is used when the webhook URL is invalid');
  assert.equal(report.escalation_alert?.to, 'support@realworldcerts.com');
  assert.match(stderr, /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID/);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-BAD-URL']);
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_stuck_escalation_alert')");
});

test('the dead-letter health check reports failed cleanup and audit-gap alert states', { skip: useRealPostgres ? false : 'health check test needs a real Postgres server' }, async () => {
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_cleanup_alert','paypal_webhook_dead_letter_audit_gap_alert','paypal_webhook_dead_letter_stuck_alert','paypal_webhook_dead_letter_backlog_alert','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO silent_failure_baseline (name, value, updated_at) VALUES
       ('paypal_webhook_dead_letter_cleanup_alert', $1::jsonb, now()),
       ('paypal_webhook_dead_letter_audit_gap_alert', $1::jsonb, now()),
       ('paypal_webhook_dead_letter_stuck_alert', $1::jsonb, now()),
       ('paypal_webhook_dead_letter_backlog_alert', $1::jsonb, now()),
       ('paypal_webhook_dead_letter_stuck_escalation_alert', $2::jsonb, now())`,
    [
      JSON.stringify({ ok: false, at: new Date().toISOString() }),
      JSON.stringify({ last_alert_at: new Date().toISOString() })
    ]
  );
  try {
    const status = await pendingPaypalWebhookDeadLetterCount(env);
    assert.deepEqual(status.cleanup_alert_failed_states, ['paypal_webhook_dead_letter_cleanup_alert']);
    assert.deepEqual(status.audit_gap_alert_failed_states, ['paypal_webhook_dead_letter_audit_gap_alert']);
    assert.deepEqual(status.stuck_alert_failed_states, ['paypal_webhook_dead_letter_stuck_alert']);
    assert.deepEqual(status.backlog_alert_failed_states, ['paypal_webhook_dead_letter_backlog_alert']);
    assert.deepEqual(status.escalation_alert_failed_states, [], 'a sent escalation is not reported as failed');
  } finally {
    await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_cleanup_alert','paypal_webhook_dead_letter_audit_gap_alert','paypal_webhook_dead_letter_stuck_alert','paypal_webhook_dead_letter_backlog_alert','paypal_webhook_dead_letter_stuck_escalation_alert')");
  }
});

test('watchdog reports warning hours at or above the SLA', async () => {
  const now = new Date();
  await db.query('DELETE FROM paypal_webhook_dead_letters');
  await db.query("DELETE FROM silent_failure_baseline WHERE name IN ('paypal_webhook_dead_letter_retry','paypal_webhook_dead_letter_stuck_escalation_alert','paypal_webhook_dead_letter_stuck_escalation_warning')");
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status, stuck_reason, stuck_at, created_at)
     VALUES ('refund:ESC-BAD-WARN', 'WH-ESCBADWARN', 'PAYMENT.CAPTURE.REFUNDED', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 2, 'STUCK', 'MAX_ATTEMPTS', now() - interval '19 hours', now() - interval '19 hours')`
  );
  await recordDeadLetterRetryRun(db, now);
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...rest) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...rest);
  };
  let report;
  try {
    report = await checkDeadLetterRetryWatchdog({
      env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS: '24' },
      client: db,
      now,
      fetchImpl: emailFetch(200)
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.ok(report.escalation_config_issues.some((issue) => issue.key === 'warning_hours'));
  assert.equal(report.escalation_warning?.attempted, false);
  assert.equal(report.escalation_alert?.attempted, false);
  assert.match(stderr, /FINDING PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID/);
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', ['refund:ESC-BAD-WARN']);
});

