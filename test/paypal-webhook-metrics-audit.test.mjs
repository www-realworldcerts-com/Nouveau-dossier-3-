import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { setPostgresPoolFactory, resetPostgresRuntimeForTests } from '../src/data/postgres-store.mjs';

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_ENABLED = 'true';
process.env.FULFILLMENT_ACCESS_SECRET = 'metrics-audit-secret';
process.env.RESEND_API_KEY = 're_test_metrics';
process.env.FULFILLMENT_SUPPORT_EMAIL = 'support@realworldcerts.com';
process.env.FULFILLMENT_FROM_EMAIL = 'billing@realworldcerts.com';
process.env.DATABASE_URL = 'postgres://metrics-audit/test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paypal-metrics-audit-'));
process.env.REVENUE_LEDGER_DIR = path.join(tempDir, 'ledger');
process.env.UNMATCHED_REVERSAL_LOG = path.join(tempDir, 'unmatched-reversals.ndjson');

const db = new PGlite();
const MIGRATIONS_DIR = new URL('../db/migrations/', import.meta.url);
const migrations = fs.readdirSync(MIGRATIONS_DIR)
    .filter(name => /^\d+_.*\.up\.sql$/.test(name))
    .sort();
for (const name of migrations) {
    await db.exec(fs.readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'));
}

const pool = {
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

delete process.env.FULFILLMENT_QUEUE_FILE;

const { getRequestHandler } = await import('../src/paypal-webhook-server.mjs');
const { postgresWebhookDeadLetterStore, recordDeadLetterReplay, recordDeadLetterRetryRun } = await import('../src/financial/paypal-webhook-dead-letter.mjs');
const { pendingPaypalWebhookDeadLetterCount } = await import('../src/financial/paypal-webhook-dead-letter.mjs');

function mockResponse() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(key, value) { this.headers[key] = value; },
        getHeader(key) { return this.headers[key]; },
        writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
        end(body) { this.body = String(body ?? ''); }
    };
}

async function getMetrics() {
    const req = Readable.from([]);
    req.method = 'GET';
    req.url = '/metrics';
    req.headers = {};
    const res = mockResponse();
    await getRequestHandler()(req, res);
    return res;
}

test('GET /metrics returns Prometheus gauges with zero values when no dead letters exist', async () => {
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    await db.query('DELETE FROM paypal_webhook_dead_letters');
    const res = await getMetrics();
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['Content-Type'], /text\/plain/);
    assert.match(res.body, /paypal_webhook_dead_letters_pending 0/);
    assert.match(res.body, /paypal_webhook_dead_letters_stuck 0/);
    assert.match(res.body, /paypal_webhook_dead_letters_oldest_age_hours 0/);
    assert.match(res.body, /paypal_webhook_dead_letters_available 1/);
});

test('GET /metrics reflects pending count and oldest age after inserting a dead letter', async () => {
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    await db.query('DELETE FROM paypal_webhook_dead_letters');
    const store = postgresWebhookDeadLetterStore(pool);
    await store.record({
        deadLetterKey: 'refund:METRICS-1',
        eventId: 'EV-1',
        eventType: 'PAYMENT.CAPTURE.REFUNDED',
        payload: { id: 'WH-1', event_type: 'PAYMENT.CAPTURE.REFUNDED' },
        reason: 'ORDER_NOT_FOUND',
        error: new Error('boom'),
        alert: { reason: 'ALERT_FAILED', error: new Error('mail down') }
    });
    await db.query(
        `UPDATE paypal_webhook_dead_letters SET created_at = now() - interval '3 hours 30 minutes' WHERE dead_letter_key = 'refund:METRICS-1'`
    );
    const report = await pendingPaypalWebhookDeadLetterCount();
    assert.equal(report.pending, 1);
    assert.ok(Number.isFinite(report.oldest_age_hours));
    assert.ok(report.oldest_age_hours >= 3.4);

    const res = await getMetrics();
    assert.match(res.body, /paypal_webhook_dead_letters_pending 1/);
    assert.match(res.body, /paypal_webhook_dead_letters_available 1/);
});

test('recordDeadLetterReplay updates the dead letter replay columns', async () => {
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    await db.query('DELETE FROM paypal_webhook_dead_letters');
    const store = postgresWebhookDeadLetterStore(pool);
    await store.record({
        deadLetterKey: 'refund:AUDIT-1',
        eventId: 'EV-2',
        eventType: 'PAYMENT.CAPTURE.REFUNDED',
        payload: { id: 'WH-2', event_type: 'PAYMENT.CAPTURE.REFUNDED' },
        reason: 'ORDER_NOT_FOUND',
        error: null,
        alert: null
    });
    await recordDeadLetterReplay(pool, 'refund:AUDIT-1', {
        by: 'tester',
        at: new Date('2026-12-27T12:00:00.000Z'),
        result: 'REVOKED'
    });
    const row = (await db.query(
        'SELECT replayed_by, replayed_at, replay_result FROM paypal_webhook_dead_letters WHERE dead_letter_key = $1',
        ['refund:AUDIT-1']
    )).rows[0];
    assert.equal(row.replayed_by, 'tester');
    assert.equal(row.replay_result, 'REVOKED');
    assert.ok(row.replayed_at);
});

test('replaying a dead letter twice records two audit rows', async () => {
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    await db.query('DELETE FROM paypal_webhook_dead_letters');
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    const store = postgresWebhookDeadLetterStore(pool);
    await store.record({
        deadLetterKey: 'refund:AUDIT-2',
        eventId: 'EV-3',
        eventType: 'PAYMENT.CAPTURE.REFUNDED',
        payload: { id: 'WH-3', event_type: 'PAYMENT.CAPTURE.REFUNDED' },
        reason: 'ORDER_NOT_FOUND',
        error: null,
        alert: null
    });
    await recordDeadLetterReplay(pool, 'refund:AUDIT-2', { by: 'a', result: 'FIRST' });
    await recordDeadLetterReplay(pool, 'refund:AUDIT-2', { by: 'b', result: 'SECOND' });
    const audit = (await db.query(
        'SELECT replayed_by, result FROM paypal_webhook_dead_letter_replays WHERE dead_letter_key = $1 ORDER BY replayed_at',
        ['refund:AUDIT-2']
    )).rows;
    assert.equal(audit.length, 2);
    assert.equal(audit[0].replayed_by, 'a');
    assert.equal(audit[1].replayed_by, 'b');
});

test('GET /metrics exposes retry-run outcome gauges', async () => {
    await db.query('DELETE FROM paypal_webhook_dead_letter_replays');
    await db.query('DELETE FROM paypal_webhook_dead_letters');
    await db.query("DELETE FROM silent_failure_baseline WHERE name = 'paypal_webhook_dead_letter_retry'");
    await recordDeadLetterRetryRun(pool, { resolved: 3, stuck: 1, pending: 2 });
    const res = await getMetrics();
    assert.match(res.body, /paypal_webhook_dead_letters_last_run_resolved 3/);
    assert.match(res.body, /paypal_webhook_dead_letters_last_run_stuck 1/);
    assert.match(res.body, /paypal_webhook_dead_letters_last_run_pending 2/);
});
