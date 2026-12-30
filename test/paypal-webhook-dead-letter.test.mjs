import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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
const { postgresWebhookDeadLetterStore } = await import('../src/financial/paypal-webhook-dead-letter.mjs');
const { retryPaypalWebhookDeadLetters, deadLetterAlertPolicy, advisoryLockKey } = await import('../src/financial/paypal-webhook-retry.mjs');

const env = { ...process.env };
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const retryCli = fileURLToPath(new URL('../scripts/retry-paypal-webhook-dead-letters.mjs', import.meta.url));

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
    assert.equal(report.cleanup.retention_days, 90, 'the retry run also cleans the table');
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
      "SELECT status, attempts, stuck_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-4'"
    )).rows[0];
    assert.equal(row.status, 'STUCK');
    assert.equal(row.attempts, 2);
    assert.equal(row.stuck_reason, 'MAX_ATTEMPTS');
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
      "SELECT status, resolved_outcome, resolved_by, resolved_reason FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-2'"
    )).rows[0];
    assert.equal(resolvedRow.status, 'RESOLVED');
    assert.equal(resolvedRow.resolved_by, 'alice');
    assert.equal(resolvedRow.resolved_reason, 'checked the queue');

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
}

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
    env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '100', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '1' },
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

test('a failed backlog alert send is recorded and retried while the condition still holds', async () => {
  await db.query("DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-1'");
  const keys = [
    'refund:REF-RETRY-ALERT-1',
    'refund:REF-RETRY-ALERT-2',
    'refund:REF-RETRY-ALERT-3',
    'refund:REF-RETRY-ALERT-4',
    'refund:REF-RETRY-ALERT-5'
  ];
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
  await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_backlog_alert'");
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
  const saved = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_backlog_alert'"
  )).rows[0];
  assert.ok(saved, 'the failed alert is saved');
  assert.equal(saved.value.ok, false);
  assert.equal(saved.value.pending, 5);
  assert.ok(Array.isArray(saved.value.conditions) && saved.value.conditions.includes('pending_count'));
  assert.ok(saved.value.idempotencyKey, 'the idempotency key is saved');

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
  const cleared = (await db.query(
    "SELECT value FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_backlog_alert'"
  )).rows[0];
  assert.equal(cleared, undefined, 'the saved failure is cleared after success');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = ANY($1::text[])', [keys]);
});

const leaseSkip = useRealPostgres ? false : 'row lease needs a real Postgres server';
test('a dead-letter row lease is held by one worker and released for the next', { skip: leaseSkip }, async () => {
  const key = 'refund:REF-LEASE-1';
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
     VALUES ($1, 'WH-LEASE', 'UNKNOWN', '{}'::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
    [key]
  );
  const store = postgresWebhookDeadLetterStore(db);
  assert.equal(await store.claim(key, 'worker-a', 60000), true, 'first worker claims the lease');
  assert.equal(await store.claim(key, 'worker-b', 60000), false, 'second worker cannot claim a held lease');
  const pending = await store.listPending({ limit: 10 });
  assert.ok(!pending.some((row) => row.dead_letter_key === key), 'leased row is not listed as pending');
  await store.releaseLease(key, 'worker-a');
  assert.equal(await store.claim(key, 'worker-b', 60000), true, 'lease releases for the next worker');
  // Expired leases can be reclaimed.
  await db.query(
    `UPDATE paypal_webhook_dead_letters SET lease_expires_at = now() - interval '1 minute' WHERE dead_letter_key = $1`,
    [key]
  );
  assert.equal(await store.claim(key, 'worker-c', 60000), true, 'an expired lease is reclaimed');
  await store.releaseLease(key, 'worker-c');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

const leaseConcurrencySkip = useRealPostgres ? false : 'row lease concurrency needs a real Postgres server';
test('two concurrent retry runs do not both process the same dead-letter row', { skip: leaseConcurrencySkip }, async () => {
  const key = 'refund:REF-LEASE-RACE';
  await insertQueueRow('ORDER-LEASE-RACE', 'CAP-LEASE-RACE');
  const event = refundEvent({ eventId: 'WH-LEASE-RACE', refundId: 'REF-LEASE-RACE', captureId: 'CAP-LEASE-RACE' });
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
  await db.query(
    `INSERT INTO paypal_webhook_dead_letters
       (dead_letter_key, event_id, event_type, payload, failure_reason, attempts, status)
     VALUES ($1, 'WH-LEASE-RACE', 'PAYMENT.CAPTURE.REFUNDED', $2::jsonb, 'QUEUE_WRITE_FAILED', 1, 'PENDING')`,
    [key, JSON.stringify(event)]
  );
  const capturing = (status) => {
    const calls = [];
    const fetchImpl = async () => ({ ok: status === 200, status, json: async () => ({ id: 'msg' }) });
    return { fetchImpl, calls };
  };
  const a = capturing(200);
  const b = capturing(200);
  const [ra, rb] = await Promise.all([
    retryPaypalWebhookDeadLetters({ env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' }, client: db, fetchImpl: a.fetchImpl, limit: 50, now: new Date('2026-12-27T11:00:00.000Z') }),
    retryPaypalWebhookDeadLetters({ env: { ...env, PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_PENDING_LIMIT: '0', PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_AGE_HOURS: '0' }, client: db, fetchImpl: b.fetchImpl, limit: 50, now: new Date('2026-12-27T11:00:00.000Z') })
  ]);
  const resolvedCount = ra.resolved.length + rb.resolved.length;
  assert.equal(resolvedCount, 1, 'only one worker resolves the row');
  const row = (await db.query("SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1", [key])).rows[0];
  assert.equal(row.status, 'RESOLVED');
  await db.query('DELETE FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1', [key]);
});

test('the advisory lock key is derived from the app and database URL', () => {
  const a = advisoryLockKey({ DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/webhook_test' });
  const b = advisoryLockKey({ DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/other_db' });
  const c = advisoryLockKey({ DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/webhook_test' });
  assert.notEqual(a, b, 'different databases use different keys');
  assert.equal(a, c, 'the same database yields the same key');
  assert.match(a, /^-?\d+$/, 'the key is a signed integer');
});

const advisoryLockSkip = useRealPostgres ? false : 'the advisory lock test needs a real Postgres server';
test('a second retry run is blocked while the advisory lock is held, then runs after release', { skip: advisoryLockSkip }, async () => {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const key = advisoryLockKey({ DATABASE_URL: process.env.DATABASE_URL });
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
