import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { alertRevocationFailure, isOrderRevoked, processPayPalRevocationEvent, revokeAccessForPayPalEvent } from '../src/financial/access-revocation.mjs';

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

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => body
  };
}

function fakePayPal({ sentEmails = [] } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/v1/oauth2/token')) {
      return jsonResponse({ access_token: 'token', expires_in: 3600 });
    }
    if (String(url).includes('/verify-webhook-signature')) {
      return jsonResponse({ verification_status: 'SUCCESS' });
    }
    if (String(url).includes('api.resend.com')) {
      sentEmails.push(JSON.parse(init.body));
      return jsonResponse({ id: `email-${sentEmails.length}` });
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
  const res = mockResponse();
  await handler(req, res);
  return res;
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
  const res = mockResponse();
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
  }
});

test('a verified PayPal refund webhook that cannot find the order emails support with manual revocation steps', async () => {
  const sentEmails = [];
  const originalKey = process.env.RESEND_API_KEY;
  const originalSupport = process.env.FULFILLMENT_SUPPORT_EMAIL;
  process.env.RESEND_API_KEY = 're_test_webhook';
  process.env.FULFILLMENT_SUPPORT_EMAIL = 'support@realworldcerts.com';
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const res = await postWebhook({
      id: 'WH-REFUND-UNKNOWN-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T12:00:00.000Z',
      resource: {
        id: 'REFUND-UNKNOWN-1',
        status: 'COMPLETED',
        amount: { value: '19.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-UNKNOWN-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-UNKNOWN-1' }
        ]
      }
    });

    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'ORDER_NOT_FOUND');
    assert.equal(payload.accessRevocation.alert.ok, true);
    assert.equal(payload.accessRevocation.alert.to, 'support@realworldcerts.com');

    assert.equal(sentEmails.length, 1);
    assert.deepEqual(sentEmails[0].to, ['support@realworldcerts.com']);
    assert.match(sentEmails[0].subject, /ACTION REQUIRED/);
    assert.match(sentEmails[0].text, /PAYMENT\.CAPTURE\.REFUNDED/);
    assert.match(sentEmails[0].text, /WH-REFUND-UNKNOWN-1/);
    assert.match(sentEmails[0].text, /CAP-UNKNOWN-1/);
    assert.match(sentEmails[0].text, /revoke it by hand/);
    assert.match(sentEmails[0].text, /status REFUNDED/);
    assert.match(sentEmails[0].text, /access_revoked true/);
    assert.match(sentEmails[0].text, /then confirm \/access returns 410/);
    assert.match(sentEmails[0].text, /ORDER_NOT_FOUND/);
  } finally {
    restoreFetch();
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
    if (originalSupport === undefined) delete process.env.FULFILLMENT_SUPPORT_EMAIL;
    else process.env.FULFILLMENT_SUPPORT_EMAIL = originalSupport;
  }
});

test('a revocation record write failure alerts support with the order id and event details', async () => {
  const sentEmails = [];
  const client = {
    async query(text) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT order_id FROM fulfillment_queue WHERE capture_id')) {
        return { rows: [{ order_id: 'ORDER-WH-WRITEFAIL-1' }] };
      }
      if (sql.startsWith('SELECT * FROM fulfillment_queue WHERE order_id')) {
        return { rows: [{ order_id: 'ORDER-WH-WRITEFAIL-1', capture_id: 'CAP-WH-WRITEFAIL-1', status: 'DELIVERED', payload: {} }] };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue')) {
        throw new Error('connection lost');
      }
      return { rows: [] };
    }
  };
  const env = {
    VERCEL: '1',
    DATABASE_URL: 'postgres://vercel/test',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_FROM_EMAIL: 'billing@realworldcerts.com',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const evt = {
    id: 'WH-REFUND-WRITEFAIL-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-WRITEFAIL-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-WRITEFAIL-1' }]
    }
  };

  const revocation = await revokeAccessForPayPalEvent(evt, { env, client });
  assert.equal(revocation.applied, false);
  assert.equal(revocation.reason, 'QUEUE_WRITE_FAILED');
  assert.deepEqual(revocation.unrevoked_order_ids, ['ORDER-WH-WRITEFAIL-1']);

  const alert = await alertRevocationFailure(evt, revocation, {
    env,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.resend.com/emails');
      sentEmails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-writefail-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(alert.ok, true);
  assert.equal(alert.id, 'email-writefail-1');
  assert.equal(alert.to, 'support@realworldcerts.com');
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0].to, ['support@realworldcerts.com']);
  assert.equal(sentEmails[0].from, 'billing@realworldcerts.com');
  assert.match(sentEmails[0].subject, /ACTION REQUIRED/);
  assert.match(sentEmails[0].subject, /ORDER-WH-WRITEFAIL-1/);
  assert.match(sentEmails[0].text, /Revoke order ORDER-WH-WRITEFAIL-1 by hand/);
  assert.match(sentEmails[0].text, /status REFUNDED/);
  assert.match(sentEmails[0].text, /access_revoked true/);
  assert.match(sentEmails[0].text, /then confirm \/access returns 410/);
  assert.match(sentEmails[0].text, /CAP-WH-WRITEFAIL-1/);
  assert.match(sentEmails[0].text, /PAYMENT\.CAPTURE\.REFUNDED/);
  assert.match(sentEmails[0].text, /WH-REFUND-WRITEFAIL-1/);
  assert.match(sentEmails[0].text, /QUEUE_WRITE_FAILED/);
});

test('a repeated refund or dispute webhook reuses the saved event ID and does not revoke, email or alert twice', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-EVENT-REFUND-1',
    capture_id: 'CAP-WH-EVENT-REFUND-1',
    status: 'DELIVERED'
  }) + '\n');
  const sentEmails = [];
  let emailRequests = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('api.resend.com')) {
      emailRequests += 1;
      sentEmails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sentEmails.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const refundEvent = {
    id: 'WH-EVENT-REFUND-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-22T10:00:00.000Z',
    resource: {
      id: 'REFUND-EVENT-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-EVENT-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-EVENT-REFUND-1' }
      ]
    }
  };

  const firstRefund = await processPayPalRevocationEvent(refundEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T10:00:00.000Z')
  });
  const secondRefund = await processPayPalRevocationEvent(refundEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T10:05:00.000Z')
  });
  assert.equal(firstRefund.applied, true);
  assert.equal(firstRefund.reason, 'REVOKED');
  assert.equal(secondRefund.applied, false);
  assert.equal(secondRefund.deduped, true);
  assert.equal(secondRefund.reason, 'ALREADY_PROCESSED');
  assert.equal(secondRefund.saved_outcome, 'REVOKED');
  const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(
    rows.filter((row) => row.order_id === 'ORDER-WH-EVENT-REFUND-1' && row.status === 'REFUNDED').length,
    1,
    'a repeated refund webhook does not revoke the order twice'
  );
  assert.equal(emailRequests, 0, 'a successful refund sends no email and its repeat sends none');

  const disputeEvent = {
    id: 'WH-EVENT-DISPUTE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    create_time: '2026-12-22T10:10:00.000Z',
    resource: {
      dispute_id: 'PP-D-EVENT-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-EVENT-DISPUTE-UNKNOWN' }]
    }
  };
  const firstDispute = await processPayPalRevocationEvent(disputeEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T10:10:00.000Z')
  });
  const secondDispute = await processPayPalRevocationEvent(disputeEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T10:15:00.000Z')
  });
  assert.equal(firstDispute.reason, 'ORDER_NOT_FOUND');
  assert.equal(firstDispute.alert.ok, true);
  assert.equal(secondDispute.deduped, true);
  assert.equal(secondDispute.reason, 'ALREADY_PROCESSED');
  assert.equal(secondDispute.alert, undefined, 'a repeated dispute webhook does not alert support again');
  assert.equal(sentEmails.length, 1, 'a repeated dispute webhook does not send a second email');
  assert.equal(emailRequests, 1, 'a repeated dispute webhook makes one email request in total');

  const saved = JSON.parse(fs.readFileSync(`${queueFile}.webhook-events.json`, 'utf8'));
  assert.equal(saved['WH-EVENT-REFUND-1'].outcome, 'REVOKED');
  assert.equal(saved['WH-EVENT-DISPUTE-1'].outcome, 'ORDER_NOT_FOUND');
});

test('a webhook revocation alert retry reuses its idempotency key while a new event gets a new key', async () => {
  const headers = [];
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_FROM_EMAIL: 'billing@realworldcerts.com',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const revocation = {
    reason: 'QUEUE_WRITE_FAILED',
    unrevoked_order_ids: ['ORDER-WH-RETRY-1'],
    capture_ids: ['CAP-WH-RETRY-1']
  };
  const evt = {
    id: 'WH-REFUND-RETRY-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED'
  };
  const fetchImpl = async (url, init) => {
    headers.push(init.headers);
    return new Response(JSON.stringify({ id: 'email-wh-retry' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const first = await alertRevocationFailure(evt, revocation, { env, fetchImpl });
  const retry = await alertRevocationFailure(evt, revocation, { env, fetchImpl });
  const other = await alertRevocationFailure({ ...evt, id: 'WH-REFUND-RETRY-2' }, revocation, { env, fetchImpl });

  assert.equal(first.ok, true);
  assert.equal(retry.ok, true);
  assert.equal(other.ok, true);
  assert.equal(headers.length, 3);
  assert.equal(headers[0]['Idempotency-Key'].length, 64);
  assert.equal(headers[1]['Idempotency-Key'], headers[0]['Idempotency-Key'], 'a webhook retry reuses the alert key');
  assert.notEqual(headers[2]['Idempotency-Key'], headers[0]['Idempotency-Key'], 'a different event gets a new key');
});
