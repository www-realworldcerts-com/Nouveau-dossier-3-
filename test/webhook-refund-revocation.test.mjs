import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { isOrderRevoked } from '../src/financial/access-revocation.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-revoke-'));
const queueFile = path.join(dir, 'fulfillment_queue.log');
const ledgerDir = path.join(dir, 'ledger');
fs.mkdirSync(ledgerDir, { recursive: true });

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.FULFILLMENT_QUEUE_FILE = queueFile;
process.env.FULFILLMENT_ACCESS_SECRET = 'webhook-revoke-secret';
process.env.REVENUE_LEDGER_DIR = ledgerDir;
process.env.PSP_WEBHOOK_REGISTRY_FILE = path.join(dir, 'verified-webhooks.ndjson');
process.env.UNMATCHED_REVERSAL_LOG = path.join(dir, 'unmatched-reversals.ndjson');
delete process.env.DATABASE_URL;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => body
  };
}

function fakePayPal() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/oauth2/token')) {
      return jsonResponse({ access_token: 'token', expires_in: 3600 });
    }
    if (String(url).includes('/verify-webhook-signature')) {
      return jsonResponse({ verification_status: 'SUCCESS' });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return () => { globalThis.fetch = originalFetch; };
}

async function postWebhook(event) {
  const { default: handler } = await import('../api/index.mjs');
  const raw = JSON.stringify(event);
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  Object.assign(req, {
    method: 'POST',
    url: '/api/webhooks/paypal',
    headers: {
      host: 'localhost',
      'user-agent': 'test',
      accept: '*/*',
      'content-type': 'application/json'
    },
    socket: { remoteAddress: '127.0.0.1' }
  });
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(key, value) { this.headers[key] = value; },
    getHeader(key) { return this.headers[key]; },
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
    end(body) { this.body = String(body ?? ''); }
  };
  await handler(req, res);
  return res;
}

async function getAccess(orderId) {
  const { createAccessToken } = await import('../src/financial/fulfillment-service.mjs');
  const { default: handler } = await import('../api/index.mjs');
  const token = createAccessToken(
    { orderId, productId: 'solidworks-certification-preptest' },
    process.env.FULFILLMENT_ACCESS_SECRET
  );
  const req = {
    method: 'GET',
    url: '/access/' + encodeURIComponent(token),
    headers: { host: 'localhost', 'user-agent': 'test', accept: '*/*' },
    socket: { remoteAddress: '127.0.0.1' },
    readableEnded: true,
    rawBody: ''
  };
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(key, value) { this.headers[key] = value; },
    getHeader(key) { return this.headers[key]; },
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
    end(body) { this.body = String(body ?? ''); }
  };
  await handler(req, res);
  return res;
}

test('a verified PayPal refund webhook revokes the buyer access link', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-REFUND-1',
    capture_id: 'CAP-WH-REFUND-1',
    status: 'DELIVERED'
  }) + '\n');
  assert.equal(await isOrderRevoked('ORDER-WH-REFUND-1', { env: {}, queueFile }), false);

  const restoreFetch = fakePayPal();
  try {
    const res = await postWebhook({
      id: 'WH-REFUND-REVOKE-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T10:00:00.000Z',
      resource: {
        id: 'REFUND-WH-1',
        status: 'COMPLETED',
        amount: { value: '19.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-WH-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-REFUND-1' }
        ]
      }
    });

    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.accessRevocation.applied, true);
    assert.equal(payload.accessRevocation.reason, 'REVOKED');
    assert.deepEqual(payload.accessRevocation.orderIds, ['ORDER-WH-REFUND-1']);
    assert.equal(await isOrderRevoked('ORDER-WH-REFUND-1', { env: {}, queueFile }), true);

    const access = await getAccess('ORDER-WH-REFUND-1');
    assert.equal(access.statusCode, 410);
    assert.match(access.body, /refunded/i);
  } finally {
    restoreFetch();
  }
});

test('a verified PayPal dispute webhook revokes the disputed order access link', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-1',
    capture_id: 'CAP-WH-DISPUTE-1',
    status: 'DELIVERED'
  }) + '\n');

  const restoreFetch = fakePayPal();
  try {
    const res = await postWebhook({
      id: 'WH-DISPUTE-REVOKE-1',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-21T11:00:00.000Z',
      resource: {
        dispute_id: 'PP-D-1',
        seller_transaction_id: 'CAP-WH-DISPUTE-1',
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-1' }]
      }
    });

    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.accessRevocation.applied, true);
    assert.deepEqual(payload.accessRevocation.orderIds, ['ORDER-WH-DISPUTE-1']);
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-1', { env: {}, queueFile }), true);

    const access = await getAccess('ORDER-WH-DISPUTE-1');
    assert.equal(access.statusCode, 410);
  } finally {
    restoreFetch();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
