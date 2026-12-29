import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_ENABLED = 'true';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paypal-webhook-e2e-'));
const queueFile = path.join(tempDir, 'fulfillment_queue.log');
fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-E2E-1',
    capture_id: 'CAP-E2E-1',
    status: 'DELIVERED'
}) + '\n');
process.env.FULFILLMENT_QUEUE_FILE = queueFile;
process.env.REVENUE_LEDGER_DIR = path.join(tempDir, 'ledger');
process.env.UNMATCHED_REVERSAL_LOG = path.join(tempDir, 'unmatched-reversals.ndjson');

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

test('a verified PayPal webhook through the HTTP route revokes access', async t => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        if (String(url).includes('/v1/oauth2/token')) {
            return jsonResponse({ access_token: 'token-1', expires_in: 3600 });
        }
        if (String(url).includes('/v1/notifications/verify-webhook-signature')) {
            return jsonResponse({ verification_status: 'SUCCESS' });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    t.after(() => {
        globalThis.fetch = originalFetch;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const event = {
        id: 'WH-E2E-REVOCATION-1',
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
            id: 'REFUND-E2E-1',
            links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-E2E-1' }]
        }
    };
    const raw = JSON.stringify(event);
    const req = Readable.from([Buffer.from(raw, 'utf8')]);
    req.method = 'POST';
    req.url = '/paypal/webhook';
    req.headers = {
        'content-type': 'application/json',
        'paypal-transmission-id': 'txn-e2e-1',
        'paypal-transmission-time': '2026-12-26T00:00:00Z',
        'paypal-transmission-sig': 'sig',
        'paypal-cert-url': 'https://api.paypal.com/cert',
        'paypal-auth-algo': 'SHA256withRSA'
    };

    const res = mockResponse();
    await getRequestHandler()(req, res);

    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.verified, true);
    assert.equal(body.accessRevocation.reason, 'REVOKED');
    assert.deepEqual(body.accessRevocation.orderIds, ['ORDER-E2E-1']);

    const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.at(-1).order_id, 'ORDER-E2E-1');
    assert.equal(rows.at(-1).status, 'REFUNDED');
});