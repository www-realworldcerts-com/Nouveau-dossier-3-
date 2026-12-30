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
const { retryPaypalWebhookDeadLetters } = await import('../src/financial/paypal-webhook-retry.mjs');

const env = { ...process.env };
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const retryCli = fileURLToPath(new URL('../scripts/retry-paypal-webhook-dead-letters.mjs', import.meta.url));

function runRetryCli(args) {
  return spawnSync(process.execPath, [retryCli, ...args], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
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
    const resolved = (await db.query(
      "SELECT status, resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-1'"
    )).rows[0];
    assert.equal(resolved.status, 'RESOLVED');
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

    assert.equal(await store.requeue('refund:REF-DLQ-6'), true);
    const requeued = (await db.query(
      "SELECT status, attempts, stuck_reason, stuck_at FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-6'"
    )).rows[0];
    assert.equal(requeued.status, 'PENDING');
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.stuck_reason, null);
    assert.equal(requeued.stuck_at, null);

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
    assert.equal(await store.requeue('refund:REF-DLQ-6'), false, 'only a STUCK row can be requeued');

    assert.equal(await store.resolve('refund:REF-DLQ-7', 'MANUAL_REPAIR'), true);
    const resolved7 = (await db.query(
      "SELECT status, resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-DLQ-7'"
    )).rows[0];
    assert.equal(resolved7.status, 'RESOLVED');
    assert.equal(resolved7.resolved_outcome, 'MANUAL_REPAIR');
    assert.equal(await store.resolve('refund:REF-DLQ-7', 'MANUAL_REPAIR'), false, 'a resolved row cannot be resolved twice');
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

    const requeueText = runRetryCli(['--requeue', 'refund:REF-CLI-1']);
    assert.equal(requeueText.status, 0, requeueText.stderr);
    assert.equal(requeueText.stderr, '');
    assert.equal(
      requeueText.stdout.trim(),
      'REQUEUED refund:REF-CLI-1 (status PENDING; the next retry run will try it).'
    );
    const requeued = (await db.query(
      "SELECT status, attempts, stuck_reason, stuck_at FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-1'"
    )).rows[0];
    assert.equal(requeued.status, 'PENDING');
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.stuck_reason, null);
    assert.equal(requeued.stuck_at, null);

    const resolveText = runRetryCli(['--resolve', 'refund:REF-CLI-2']);
    assert.equal(resolveText.status, 0, resolveText.stderr);
    assert.equal(resolveText.stderr, '');
    assert.equal(resolveText.stdout.trim(), 'RESOLVED refund:REF-CLI-2 (outcome MANUAL_REPAIR).');
    assert.equal((await db.query(
      "SELECT status, resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-2'"
    )).rows[0].status, 'RESOLVED');

    const requeueJson = runRetryCli(['--requeue', 'refund:REF-CLI-3', '--json']);
    assert.equal(requeueJson.status, 0, requeueJson.stderr);
    assert.equal(requeueJson.stderr, '');
    assert.deepEqual(JSON.parse(requeueJson.stdout), {
      action: 'REQUEUED',
      dead_letter_key: 'refund:REF-CLI-3',
      status: 'PENDING'
    });

    const resolveJson = runRetryCli(['--resolve', 'refund:REF-CLI-4', '--outcome', 'REVOKED', '--json']);
    assert.equal(resolveJson.status, 0, resolveJson.stderr);
    assert.equal(resolveJson.stderr, '');
    assert.deepEqual(JSON.parse(resolveJson.stdout), {
      action: 'RESOLVED',
      dead_letter_key: 'refund:REF-CLI-4',
      status: 'RESOLVED',
      outcome: 'REVOKED'
    });
    assert.equal((await db.query(
      "SELECT resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:REF-CLI-4'"
    )).rows[0].resolved_outcome, 'REVOKED');

    const notStuck = runRetryCli(['--requeue', 'refund:REF-CLI-1']);
    assert.equal(notStuck.status, 1);
    assert.equal(notStuck.stdout, '');
    assert.equal(
      notStuck.stderr.trim(),
      'retry-paypal-webhook-dead-letters: No STUCK dead letter found for refund:REF-CLI-1.'
    );

    const alreadyResolved = runRetryCli(['--resolve', 'refund:REF-CLI-2']);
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
  });
}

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
    for (const args of [['--requeue', 'refund:REF-015'], ['--resolve', 'refund:REF-015']]) {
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
