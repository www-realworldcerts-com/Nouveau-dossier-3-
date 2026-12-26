import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { setPostgresPoolFactory, resetPostgresRuntimeForTests } from '../src/data/postgres-store.mjs';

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