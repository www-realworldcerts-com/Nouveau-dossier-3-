import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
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

test('late dispute creation after a seller-won resolution does not revoke access', async t => {
    await insertQueueRow('ORDER-REPLAY-EARLY-1', 'CAP-REPLAY-EARLY-1');
    const restoreFetch = installFetch({});
    t.after(restoreFetch);

    const resolved = await postWebhook({
        id: 'WH-REPLAY-EARLY-RESOLVE-1',
        event_type: 'CUSTOMER.DISPUTE.RESOLVED',
        resource: {
            dispute_id: 'PP-D-REPLAY-EARLY-1',
            status: 'RESOLVED',
            dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
            disputed_transactions: [{ seller_transaction_id: 'CAP-REPLAY-EARLY-1' }]
        }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(JSON.parse(resolved.body).accessRevocation.reason, 'NOT_REVOKED');

    const created = await postWebhook({
        id: 'WH-REPLAY-EARLY-CREATE-1',
        event_type: 'CUSTOMER.DISPUTE.CREATED',
        resource: {
            dispute_id: 'PP-D-REPLAY-EARLY-1',
            disputed_transactions: [{ seller_transaction_id: 'CAP-REPLAY-EARLY-1' }]
        }
    });
    assert.equal(created.statusCode, 200, created.body);
    const createdBody = JSON.parse(created.body);
    assert.equal(createdBody.accessRevocation.applied, false);
    assert.equal(createdBody.accessRevocation.reason, 'DISPUTE_ALREADY_RESOLVED');
    assert.equal(await isOrderRevoked('ORDER-REPLAY-EARLY-1'), false);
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
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(firstBody.accessRevocation.alert.ok, false);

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

    // Third request is deduped by claim store (same refund ID).
    const thirdEvent = { ...firstEvent, id: 'WH-REPLAY-ALERT-C' };
    const third = await postWebhook(thirdEvent);
    const thirdBody = JSON.parse(third.body);
    assert.equal(thirdBody.accessRevocation.deduped, true);
    assert.equal(thirdBody.accessRevocation.reason, 'ALREADY_PROCESSED');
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
        open_dispute_ids: [disputeId],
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
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.accessRevocation.reason, 'QUEUE_WRITE_FAILED');
    assert.equal(firstBody.accessRevocation.alert.ok, false);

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
});