import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { setPostgresPoolFactory, resetPostgresRuntimeForTests } from '../src/data/postgres-store.mjs';
import { isOrderRevoked } from '../src/financial/access-revocation.mjs';

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_ENABLED = 'true';
process.env.FULFILLMENT_ACCESS_SECRET = 'replay-e2e-secret';
process.env.RESEND_API_KEY = 're_test_replay';
process.env.FULFILLMENT_SUPPORT_EMAIL = 'support@realworldcerts.com';
process.env.FULFILLMENT_FROM_EMAIL = 'billing@realworldcerts.com';
process.env.DATABASE_URL = 'postgres://replay-e2e/test';
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paypal-webhook-replay-e2e-'));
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

const { getRequestHandler, setBase44ServiceClientFactory } = await import('../src/paypal-webhook-server.mjs');

function writeLedgerCapture(captureId, amount = 19) {
    fs.mkdirSync(process.env.REVENUE_LEDGER_DIR, { recursive: true });
    fs.writeFileSync(
        path.join(process.env.REVENUE_LEDGER_DIR, `revenue_${captureId}.json`),
        JSON.stringify({
            event_id: `capture_${captureId}`,
            amount,
            currency: 'USD',
            occurred_at: '2026-12-26T00:00:00.000Z',
            source: 'paypal',
            status: 'VERIFIED',
            verification_proof: { type: 'psp_transaction_id', psp_id: captureId },
            metadata: { kind: 'client_to_owner', paypal_capture_id: captureId }
        })
    );
}

function jsonResponse(body) {
    return {
        ok: true,
        status: 200,
        headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
        text: async () => JSON.stringify(body),
        json: async () => body
    };
}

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

async function insertQueueRow(orderId, captureId) {
    const payload = { order_id: orderId, capture_id: captureId, status: 'DELIVERED', timestamp: '2026-12-26T00:00:00.000Z' };
    await db.query(
        `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (order_id) DO UPDATE SET capture_id = EXCLUDED.capture_id, status = EXCLUDED.status, payload = EXCLUDED.payload`,
        [orderId, captureId, 'DELIVERED', JSON.stringify(payload)]
    );
}

async function postWebhook(event) {
    const raw = JSON.stringify(event);
    const req = Readable.from([Buffer.from(raw, 'utf8')]);
    req.method = 'POST';
    req.url = '/paypal/webhook';
    req.headers = {
        'content-type': 'application/json',
        'paypal-transmission-id': `txn-${event.id}`,
        'paypal-transmission-time': '2026-12-26T00:00:00Z',
        'paypal-transmission-sig': 'sig',
        'paypal-cert-url': 'https://api.paypal.com/cert',
        'paypal-auth-algo': 'SHA256withRSA'
    };
    const res = mockResponse();
    await getRequestHandler()(req, res);
    return res;
}

function installFetch({ sentEmails = [], resendStatus = 200 } = {}) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) {
            return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        }
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) {
            return jsonResponse({ verification_status: 'SUCCESS' });
        }
        if (String(url).includes('api.resend.com')) {
            if (init?.body) sentEmails.push(JSON.parse(init.body));
            if (resendStatus >= 400) {
                return { ok: false, status: resendStatus, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ message: 'fail' }), json: async () => ({ message: 'fail' }) };
            }
            return jsonResponse({ id: `email-${sentEmails.length}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    return () => { globalThis.fetch = originalFetch; };
}

test.after(async () => {
    setPostgresPoolFactory();
    resetPostgresRuntimeForTests();
    await db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

test('duplicate refund webhook through the route is deduped', async t => {
    await insertQueueRow('ORDER-REPLAY-DUP-1', 'CAP-REPLAY-DUP-1');
    const restoreFetch = installFetch({});
    t.after(restoreFetch);

    const event = {
        id: 'WH-REPLAY-DUP-1',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
            id: 'REFUND-REPLAY-DUP-1',
            links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-REPLAY-DUP-1' }]
        }
    };

    const first = await postWebhook(event);
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.verified, true);
    assert.equal(firstBody.accessRevocation.reason, 'REVOKED');

    const second = await postWebhook(event);
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = JSON.parse(second.body);
    assert.equal(secondBody.deduped, true);
});

test('seller-won dispute through the route restores access and saves the outcome', async t => {
    await insertQueueRow('ORDER-REPLAY-DISPUTE-1', 'CAP-REPLAY-DISPUTE-1');
    const restoreFetch = installFetch({});
    t.after(restoreFetch);

    const created = await postWebhook({
        id: 'WH-REPLAY-DISPUTE-CREATE-1',
        event_type: 'CUSTOMER.DISPUTE.CREATED',
        resource: {
            dispute_id: 'PP-D-REPLAY-1',
            disputed_transactions: [{ seller_transaction_id: 'CAP-REPLAY-DISPUTE-1' }]
        }
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(JSON.parse(created.body).accessRevocation.reason, 'REVOKED');
    const revokedRow = (await db.query(
        `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-REPLAY-DISPUTE-1'`
    )).rows[0];
    assert.equal(revokedRow.status, 'REFUNDED');
    assert.equal(revokedRow.payload.access_revoked, true);
    assert.equal(await isOrderRevoked('ORDER-REPLAY-DISPUTE-1'), true);

    const resolved = await postWebhook({
        id: 'WH-REPLAY-DISPUTE-RESOLVE-1',
        event_type: 'CUSTOMER.DISPUTE.RESOLVED',
        resource: {
            dispute_id: 'PP-D-REPLAY-1',
            status: 'RESOLVED',
            dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOURS' },
            disputed_transactions: [{ seller_transaction_id: 'CAP-REPLAY-DISPUTE-1' }]
        }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const resolvedBody = JSON.parse(resolved.body);
    assert.equal(resolvedBody.accessRevocation.applied, true);
    assert.equal(resolvedBody.accessRevocation.reason, 'RESTORED');
    assert.deepEqual(resolvedBody.accessRevocation.orderIds, ['ORDER-REPLAY-DISPUTE-1']);

    const queueRow = (await db.query(
        `SELECT status, payload FROM fulfillment_queue WHERE order_id = 'ORDER-REPLAY-DISPUTE-1'`
    )).rows[0];
    assert.equal(queueRow.status, 'DELIVERED');
    assert.equal(queueRow.payload.access_restored, true);
    assert.equal(queueRow.payload.access_revoked, false);
    assert.equal(await isOrderRevoked('ORDER-REPLAY-DISPUTE-1'), false);
    const saved = (await db.query(
        `SELECT outcome FROM paypal_webhook_events WHERE event_id = 'dispute_resolved:PP-D-REPLAY-1'`
    )).rows[0];
    assert.equal(saved.outcome, 'RESTORED');

    const second = await postWebhook({
        id: 'WH-REPLAY-DISPUTE-RESOLVE-2',
        event_type: 'CUSTOMER.DISPUTE.RESOLVED',
        resource: {
            dispute_id: 'PP-D-REPLAY-1',
            status: 'RESOLVED',
            dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOURS' },
            disputed_transactions: [{ seller_transaction_id: 'CAP-REPLAY-DISPUTE-1' }]
        }
    });
    assert.equal(JSON.parse(second.body).accessRevocation.deduped, true);
});

test('failed support alert through the route is retried after release', async t => {
    const sentEmails = [];
    const restoreFetch = installFetch({ sentEmails, resendStatus: 500 });
    t.after(restoreFetch);

    const refundId = 'REFUND-REPLAY-ALERT-1';
    const firstEvent = {
        id: 'WH-REPLAY-ALERT-A',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
            id: refundId,
            links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-REPLAY-ALERT-UNKNOWN' }]
        }
    };

    const first = await postWebhook(firstEvent);
    assert.equal(first.statusCode, 503, first.body);
    assert.equal(first.headers['Retry-After'], '60');
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.ok, false);
    assert.equal(firstBody.retryable, true);
    assert.equal(firstBody.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(firstBody.accessRevocation.alert.ok, false);
    const pendingDeadLetter = (await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:' || $1",
      [refundId]
    )).rows[0];
    assert.equal(pendingDeadLetter.status, 'PENDING');

    // Retry with a working Resend, distinct event ID, same refund ID.
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) return jsonResponse({ verification_status: 'SUCCESS' });
        if (String(url).includes('api.resend.com')) {
            sentEmails.push(JSON.parse(init.body));
            return jsonResponse({ id: `email-${sentEmails.length}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };

    const secondEvent = { ...firstEvent, id: 'WH-REPLAY-ALERT-B' };
    const second = await postWebhook(secondEvent);
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = JSON.parse(second.body);
    assert.equal(secondBody.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(secondBody.accessRevocation.alert.ok, true);
    const resolvedDeadLetter = (await db.query(
      "SELECT status, resolved_outcome, resolved_by FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:' || $1",
      [refundId]
    )).rows[0];
    assert.equal(resolvedDeadLetter.status, 'RESOLVED');
    assert.equal(resolvedDeadLetter.resolved_by, 'paypal-webhook-replay');
    assert.equal(resolvedDeadLetter.resolved_outcome, 'ORDER_NOT_FOUND');

    // Third request is deduped by claim store (same refund ID).
    const thirdEvent = { ...firstEvent, id: 'WH-REPLAY-ALERT-C' };
    const third = await postWebhook(thirdEvent);
    const thirdBody = JSON.parse(third.body);
    assert.equal(thirdBody.accessRevocation.deduped, true);
    assert.equal(thirdBody.accessRevocation.reason, 'ALREADY_PROCESSED');
});

test('double failure returns 503 and a PayPal replay is safe across the whole route', async t => {
    const refundId = 'REFUND-REPLAY-RETRY-1';
    const captureId = 'CAP-REPLAY-RETRY-1';
    writeLedgerCapture(captureId);
    let resendCalls = 0;
    let resendUp = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) return jsonResponse({ verification_status: 'SUCCESS' });
        if (String(url).includes('api.resend.com')) {
            resendCalls += 1;
            if (!resendUp) {
                return { ok: false, status: 500, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ message: 'fail' }), json: async () => ({ message: 'fail' }) };
            }
            return jsonResponse({ id: `email-${resendCalls}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const event = {
        id: 'WH-REPLAY-RETRY-1',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
            id: refundId,
            amount: { value: '19.00', currency_code: 'USD' },
            links: [{ rel: 'up', href: `https://api.paypal.com/v2/payments/captures/${captureId}` }]
        }
    };

    const first = await postWebhook(event);
    assert.equal(first.statusCode, 503, first.body);
    assert.equal(first.headers['Retry-After'], '60');
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.retryable, true);
    assert.equal(firstBody.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(firstBody.accessRevocation.alert.ok, false);
    assert.equal(firstBody.reversal.applied, true);
    const reversalFiles = () => fs.readdirSync(process.env.REVENUE_LEDGER_DIR).filter((name) => name.startsWith('reversal_'));
    assert.equal(reversalFiles().length, 1);

    resendUp = true;
    const replay = await postWebhook(event);
    assert.equal(replay.statusCode, 200, replay.body);
    const replayBody = JSON.parse(replay.body);
    assert.equal(replayBody.retryable, undefined);
    assert.equal(replayBody.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(replayBody.accessRevocation.alert.ok, true);
    assert.equal(replayBody.reversal.reason, 'already_reversed');
    assert.equal(reversalFiles().length, 1, 'the replay writes no second reversal');
    assert.equal(resendCalls, 2, 'one failed alert attempt and one successful replay alert');

    const deadLetter = (await db.query(
      "SELECT status, resolved_by, resolved_outcome FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'refund:' || $1",
      [refundId]
    )).rows[0];
    assert.equal(deadLetter.status, 'RESOLVED');
    assert.equal(deadLetter.resolved_by, 'paypal-webhook-replay');
    assert.equal(deadLetter.resolved_outcome, 'ORDER_NOT_FOUND');
    const claim = (await db.query(
      "SELECT outcome FROM paypal_webhook_events WHERE event_id = 'refund:' || $1",
      [refundId]
    )).rows[0];
    assert.equal(claim.outcome, 'ORDER_NOT_FOUND');
});

test('a 503 replay with Base44 writes enabled keeps event, revenue and reversal rows single', async t => {
    const base44Env = {
        SWARM_LIVE: 'true',
        NO_PLATFORM_WALLET: 'true',
        BASE44_ENABLE_PAYPAL_WEBHOOK_WRITE: 'true',
        BASE44_ENABLE_REVENUE_FROM_PAYPAL: 'true',
        BASE44_ENABLE_PAYPAL_METRICS: 'false',
        BASE44_APP_ID: 'replay-test-app',
        BASE44_SERVICE_TOKEN: 'replay-test-token'
    };
    const previousEnv = Object.fromEntries(Object.keys(base44Env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, base44Env);
    t.after(() => {
        for (const [key, value] of Object.entries(previousEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    const refundId = 'REFUND-REPLAY-BASE44-1';
    const captureId = '3C679366HH908993F';
    writeLedgerCapture(captureId);
    let resendCalls = 0;
    let resendUp = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) return jsonResponse({ verification_status: 'SUCCESS' });
        if (String(url).includes('api.resend.com')) {
            resendCalls += 1;
            if (!resendUp) {
                return { ok: false, status: 500, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ message: 'fail' }), json: async () => ({ message: 'fail' }) };
            }
            return jsonResponse({ id: `email-${resendCalls}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const records = { PayPalWebhookEvent: [], RevenueEvent: [], PayPalMetric: [] };
    let nextId = 0;
    const entity = (name) => ({
        list: async (_sort, limit = 50, offset = 0) =>
            records[name].slice(offset, offset + limit).map((row) => ({ ...row })),
        filter: async (filter = {}) =>
            records[name]
                .filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value))
                .map((row) => ({ ...row })),
        create: async (data) => {
            const row = { id: `${name}_${++nextId}`, ...data };
            records[name].push(row);
            return { ...row };
        }
    });
    const fakeBase44 = {
        asServiceRole: {
            entities: new Proxy({}, { get: (_target, name) => entity(String(name)) })
        }
    };
    setBase44ServiceClientFactory(() => fakeBase44);
    t.after(() => setBase44ServiceClientFactory());
    const readBase44 = () => ({ events: records.PayPalWebhookEvent, revenue: records.RevenueEvent });
    const reversalFiles = () => fs.readdirSync(process.env.REVENUE_LEDGER_DIR).filter((name) => name.startsWith('reversal_'));

    const captureEvent = {
        id: 'WH-REPLAY-BASE44-CAPTURE-1',
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
            id: captureId,
            amount: { value: '19.00', currency_code: 'USD' },
            status: 'COMPLETED'
        }
    };
    const captured = await postWebhook(captureEvent);
    assert.equal(captured.statusCode, 200, captured.body);
    const capturedBody = JSON.parse(captured.body);
    assert.equal(capturedBody.revenueStored, true);
    const afterCapture = readBase44();
    assert.equal(afterCapture.events.length, 1, 'the capture event is written once');
    assert.equal(afterCapture.revenue.length, 1, 'the capture revenue row is written once');

    const reversalsBeforeRefund = reversalFiles().length;
    const refundEvent = {
        id: 'WH-REPLAY-BASE44-REFUND-1',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
            id: refundId,
            amount: { value: '19.00', currency_code: 'USD' },
            links: [{ rel: 'up', href: `https://api.paypal.com/v2/payments/captures/${captureId}` }]
        }
    };

    const first = await postWebhook(refundEvent);
    assert.equal(first.statusCode, 503, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.retryable, true);
    assert.equal(firstBody.reversal.base44.applied, true);
    assert.equal(firstBody.reversal.base44.reason, 'reversed');
    const afterFirst = readBase44();
    assert.equal(afterFirst.events.length, 2, 'the refund event is written once');
    assert.equal(afterFirst.revenue.length, 2, 'the capture row and one reversal row exist');
    assert.equal(afterFirst.revenue.filter((row) => Number(row.amount) < 0).length, 1);
    assert.equal(reversalFiles().length, reversalsBeforeRefund + 1);

    resendUp = true;
    const replay = await postWebhook(refundEvent);
    assert.equal(replay.statusCode, 200, replay.body);
    const replayBody = JSON.parse(replay.body);
    assert.equal(replayBody.eventDeduped, true);
    assert.equal(replayBody.reversal.base44.applied, false);
    assert.equal(replayBody.reversal.base44.reason, 'already_reversed');
    assert.equal(replayBody.reversal.reason, 'already_reversed');
    const afterReplay = readBase44();
    assert.equal(afterReplay.events.length, 2, 'the replay writes no second Base44 event');
    assert.equal(afterReplay.events.filter((row) => row.event_id === refundEvent.id).length, 1);
    assert.equal(afterReplay.revenue.length, 2, 'the replay writes no second Base44 revenue or reversal row');
    assert.equal(afterReplay.revenue.filter((row) => Number(row.amount) > 0).length, 1, 'the capture revenue row stays single');
    assert.equal(afterReplay.revenue.filter((row) => Number(row.amount) < 0).length, 1, 'the reversal row stays single');
    assert.equal(reversalFiles().length, reversalsBeforeRefund + 1, 'the replay writes no second local reversal');
    assert.equal(resendCalls, 2, 'one failed alert attempt and one successful replay alert');
});

test('failed restore support alert through the route is retried after release', async t => {
    const orderId = 'ORDER-REPLAY-RESTORE-ALERT-1';
    const captureId = 'CAP-REPLAY-RESTORE-ALERT-1';
    const disputeId = 'PP-D-REPLAY-RESTORE-ALERT-1';
    const payload = {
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
         VALUES ($1, $2, $3, $4::jsonb)`,
        [orderId, captureId, 'REFUNDED', JSON.stringify(payload)]
    );

    const sentEmails = [];
    const restoreFetch = installFetch({ sentEmails, resendStatus: 500 });
    t.after(restoreFetch);

    // Make fulfillment_queue writes fail while reads and claim writes succeed.
    const originalQuery = db.query.bind(db);
    const originalConnect = pool.connect.bind(pool);
    const failingQuery = async (text, params) => {
        const sql = String(text).replace(/\s+/g, ' ').trim().toUpperCase();
        if (sql.includes('FULFILLMENT_QUEUE') && (sql.startsWith('INSERT') || sql.startsWith('UPDATE'))) {
            throw new Error('queue write failed');
        }
        return originalQuery(text, params);
    };
    db.query = failingQuery;
    pool.query = failingQuery;
    pool.connect = async () => ({
        async query(text, params) { return failingQuery(text, params); },
        release() {}
    });
    t.after(() => {
        db.query = originalQuery;
        pool.query = originalQuery;
        pool.connect = originalConnect;
    });

    const event = {
        id: 'WH-REPLAY-RESTORE-ALERT-A',
        event_type: 'CUSTOMER.DISPUTE.RESOLVED',
        resource: {
            dispute_id: disputeId,
            status: 'RESOLVED',
            dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
            disputed_transactions: [{ seller_transaction_id: captureId }]
        }
    };

    const first = await postWebhook(event);
    assert.equal(first.statusCode, 503, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.retryable, true);
    assert.equal(firstBody.accessRevocation.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(firstBody.accessRevocation.alert.ok, false);
    const pendingDeadLetter = (await db.query(
      "SELECT status FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'dispute_resolved:' || $1",
      [disputeId]
    )).rows[0];
    assert.equal(pendingDeadLetter?.status, 'PENDING', 'a failed restoration with a failed alert is dead-lettered');

    // Retry with a working Resend, distinct event ID, same dispute ID.
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) return jsonResponse({ verification_status: 'SUCCESS' });
        if (String(url).includes('api.resend.com')) {
            sentEmails.push(JSON.parse(init.body));
            return jsonResponse({ id: `email-${sentEmails.length}` });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };

    const secondEvent = { ...event, id: 'WH-REPLAY-RESTORE-ALERT-B' };
    const second = await postWebhook(secondEvent);
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = JSON.parse(second.body);
    assert.equal(secondBody.accessRevocation.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(secondBody.accessRevocation.alert.ok, true);
    const resolvedDeadLetter = (await db.query(
      "SELECT status, resolved_outcome, resolved_by FROM paypal_webhook_dead_letters WHERE dead_letter_key = 'dispute_resolved:' || $1",
      [disputeId]
    )).rows[0];
    assert.equal(resolvedDeadLetter.status, 'RESOLVED');
    assert.equal(resolvedDeadLetter.resolved_outcome, 'QUEUE_WRITE_FAILED');
    assert.equal(resolvedDeadLetter.resolved_by, 'paypal-webhook-replay');
});