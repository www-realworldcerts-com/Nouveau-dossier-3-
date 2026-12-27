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
      'content-type': 'application/json',
      'paypal-transmission-id': 'txn-' + event.id,
      'paypal-transmission-time': '2026-12-21T10:00:00Z',
      'paypal-transmission-sig': 'sig',
      'paypal-cert-url': 'https://api.paypal.com/cert',
      'paypal-auth-algo': 'SHA256withRSA'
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
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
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

test('a partial PayPal refund does not revoke the buyer access link', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-PARTIAL-1',
    capture_id: 'CAP-WH-PARTIAL-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const sentEmails = [];
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const res = await postWebhook({
      id: 'WH-REFUND-PARTIAL-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T10:30:00.000Z',
      resource: {
        id: 'REFUND-WH-PARTIAL-1',
        status: 'COMPLETED',
        amount: { value: '5.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-WH-PARTIAL-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-PARTIAL-1' }
        ]
      }
    });

    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'PARTIAL_REFUND');
    assert.deepEqual(payload.accessRevocation.partial_order_ids, ['ORDER-WH-PARTIAL-1']);
    assert.equal(await isOrderRevoked('ORDER-WH-PARTIAL-1', { env: {}, queueFile }), false);
    assert.equal(sentEmails.length, 0);
  } finally {
    restoreFetch();
  }
});

test('split partial refunds that add up to the full amount revoke the buyer access link', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-SPLIT-1',
    capture_id: 'CAP-WH-SPLIT-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const sentEmails = [];
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const refundEvent = (eventId, refundId, amount) => ({
      id: eventId,
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T10:45:00.000Z',
      resource: {
        id: refundId,
        status: 'COMPLETED',
        amount: { value: amount, currency_code: 'USD' },
        links: [
          { rel: 'self', href: `https://api.paypal.com/v2/payments/refunds/${refundId}` },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-SPLIT-1' }
        ]
      }
    });

    const first = await postWebhook(refundEvent('WH-REFUND-SPLIT-1', 'REFUND-WH-SPLIT-1', '5.00'));
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = JSON.parse(first.body);
    assert.equal(firstBody.accessRevocation.applied, false);
    assert.equal(firstBody.accessRevocation.reason, 'PARTIAL_REFUND');
    assert.equal(await isOrderRevoked('ORDER-WH-SPLIT-1', { env: {}, queueFile }), false);

    const second = await postWebhook(refundEvent('WH-REFUND-SPLIT-2', 'REFUND-WH-SPLIT-2', '14.00'));
    assert.equal(second.statusCode, 200, second.body);
    const secondBody = JSON.parse(second.body);
    assert.equal(secondBody.accessRevocation.applied, true);
    assert.equal(secondBody.accessRevocation.reason, 'REVOKED');
    assert.equal(await isOrderRevoked('ORDER-WH-SPLIT-1', { env: {}, queueFile }), true);
    assert.equal(sentEmails.length, 0);
  } finally {
    restoreFetch();
  }
});

test('the full-refund guard uses PayPal total_refunded_amount when the refund amount alone is partial', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-TOTAL-1',
    capture_id: 'CAP-WH-TOTAL-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const sentEmails = [];
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const res = await postWebhook({
      id: 'WH-REFUND-TOTAL-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T10:50:00.000Z',
      resource: {
        id: 'REFUND-WH-TOTAL-1',
        status: 'COMPLETED',
        amount: { value: '5.00', currency_code: 'USD' },
        seller_payable_breakdown: {
          total_refunded_amount: { value: '19.00', currency_code: 'USD' }
        },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-WH-TOTAL-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-TOTAL-1' }
        ]
      }
    });

    assert.equal(res.statusCode, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.accessRevocation.applied, true);
    assert.equal(payload.accessRevocation.reason, 'REVOKED');
    assert.deepEqual(payload.accessRevocation.orderIds, ['ORDER-WH-TOTAL-1']);
    assert.equal(await isOrderRevoked('ORDER-WH-TOTAL-1', { env: {}, queueFile }), true);
    assert.equal(sentEmails.length, 0);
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

test('a PayPal dispute closed in the seller favor restores the buyer access link', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-WON-1',
    capture_id: 'CAP-WH-DISPUTE-WON-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const sentEmails = [];
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const created = await postWebhook({
      id: 'WH-DISPUTE-WON-CREATE-1',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-21T11:10:00.000Z',
      resource: {
        dispute_id: 'PP-D-WON-1',
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-WON-1' }]
      }
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(JSON.parse(created.body).accessRevocation.reason, 'REVOKED');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-WON-1', { env: {}, queueFile }), true);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-WON-1')).statusCode, 410);

    const resolved = await postWebhook({
      id: 'WH-DISPUTE-WON-RESOLVE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T11:20:00.000Z',
      resource: {
        dispute_id: 'PP-D-WON-1',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-WON-1' }]
      }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const payload = JSON.parse(resolved.body);
    assert.equal(payload.accessRevocation.applied, true);
    assert.equal(payload.accessRevocation.reason, 'RESTORED');
    assert.deepEqual(payload.accessRevocation.orderIds, ['ORDER-WH-DISPUTE-WON-1']);
    assert.equal(payload.accessRevocation.dispute_outcome, 'RESOLVED_SELLER_FAVOUR');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-WON-1', { env: {}, queueFile }), false);

    const access = await getAccess('ORDER-WH-DISPUTE-WON-1');
    assert.equal(access.statusCode, 200);
    const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const latest = rows.filter((row) => row.order_id === 'ORDER-WH-DISPUTE-WON-1').at(-1);
    assert.equal(latest.status, 'DELIVERED');
    assert.equal(latest.access_revoked, false);
    assert.equal(latest.access_restored, true);
    assert.equal(latest.restored_by, 'paypal_webhook');
    assert.equal(latest.dispute_id, 'PP-D-WON-1');
    assert.equal(sentEmails.length, 0);
  } finally {
    restoreFetch();
  }
});

test('a late PayPal dispute creation does not revoke access after a seller-favour resolution', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-EARLY-1',
    capture_id: 'CAP-WH-DISPUTE-EARLY-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const restoreFetch = fakePayPal();
  try {
    const resolved = await postWebhook({
      id: 'WH-DISPUTE-EARLY-RESOLVE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T12:10:00.000Z',
      resource: {
        dispute_id: 'PP-D-EARLY-1',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-EARLY-1' }]
      }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    assert.equal(JSON.parse(resolved.body).accessRevocation.reason, 'NOT_REVOKED');
    assert.equal((await getAccess('ORDER-WH-DISPUTE-EARLY-1')).statusCode, 200);

    const created = await postWebhook({
      id: 'WH-DISPUTE-EARLY-CREATE-1',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-21T10:00:00.000Z',
      resource: {
        dispute_id: 'PP-D-EARLY-1',
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-EARLY-1' }]
      }
    });
    assert.equal(created.statusCode, 200, created.body);
    const payload = JSON.parse(created.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'DISPUTE_ALREADY_RESOLVED');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-EARLY-1', { env: {}, queueFile }), false);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-EARLY-1')).statusCode, 200);
  } finally {
    restoreFetch();
  }
});

test('a PayPal dispute closed in the buyer favor keeps the buyer access link revoked', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-LOST-1',
    capture_id: 'CAP-WH-DISPUTE-LOST-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const sentEmails = [];
  const restoreFetch = fakePayPal({ sentEmails });
  try {
    const created = await postWebhook({
      id: 'WH-DISPUTE-LOST-CREATE-1',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-21T11:22:00.000Z',
      resource: {
        dispute_id: 'PP-D-LOST-1',
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-LOST-1' }]
      }
    });
    assert.equal(JSON.parse(created.body).accessRevocation.reason, 'REVOKED');

    const resolved = await postWebhook({
      id: 'WH-DISPUTE-LOST-RESOLVE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T11:25:00.000Z',
      resource: {
        dispute_id: 'PP-D-LOST-1',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOURS' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-LOST-1' }]
      }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const payload = JSON.parse(resolved.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'DISPUTE_NOT_SELLER_FAVOUR');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-LOST-1', { env: {}, queueFile }), true);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-LOST-1')).statusCode, 410);
    assert.equal(sentEmails.length, 0);
  } finally {
    restoreFetch();
  }
});

test('a seller-won dispute does not restore an order revoked by a refund', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-KEEP-1',
    capture_id: 'CAP-WH-DISPUTE-KEEP-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const restoreFetch = fakePayPal();
  try {
    const refunded = await postWebhook({
      id: 'WH-REFUND-KEEP-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T11:30:00.000Z',
      resource: {
        id: 'REFUND-KEEP-1',
        status: 'COMPLETED',
        amount: { value: '19.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-KEEP-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-DISPUTE-KEEP-1' }
        ]
      }
    });
    assert.equal(JSON.parse(refunded.body).accessRevocation.reason, 'REVOKED');

    const resolved = await postWebhook({
      id: 'WH-DISPUTE-KEEP-RESOLVE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T11:40:00.000Z',
      resource: {
        dispute_id: 'PP-D-KEEP-1',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOURS' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-KEEP-1' }]
      }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const payload = JSON.parse(resolved.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'REFUND_REVOCATION_KEPT');
    assert.deepEqual(payload.accessRevocation.skipped_order_ids, ['ORDER-WH-DISPUTE-KEEP-1']);
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-KEEP-1', { env: {}, queueFile }), true);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-KEEP-1')).statusCode, 410);
  } finally {
    restoreFetch();
  }
});

test('a later dispute creation does not let a seller-won resolution restore a refunded order', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-REFUND-DISPUTE-1',
    capture_id: 'CAP-WH-REFUND-DISPUTE-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const restoreFetch = fakePayPal();
  try {
    const refunded = await postWebhook({
      id: 'WH-REFUND-DISPUTE-REFUND-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T12:20:00.000Z',
      resource: {
        id: 'REFUND-AFTER-DISPUTE-1',
        status: 'COMPLETED',
        amount: { value: '19.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-AFTER-DISPUTE-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-REFUND-DISPUTE-1' }
        ]
      }
    });
    assert.equal(JSON.parse(refunded.body).accessRevocation.reason, 'REVOKED');

    const created = await postWebhook({
      id: 'WH-REFUND-DISPUTE-CREATE-1',
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-21T12:30:00.000Z',
      resource: {
        dispute_id: 'PP-D-AFTER-REFUND-1',
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-REFUND-DISPUTE-1' }]
      }
    });
    assert.equal(created.statusCode, 200, created.body);
    const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const revokedRow = rows.filter((row) => row.order_id === 'ORDER-WH-REFUND-DISPUTE-1').at(-1);
    assert.equal(revokedRow.reason, 'PAYMENT.CAPTURE.REFUNDED');
    assert.equal(revokedRow.refund_id, 'REFUND-AFTER-DISPUTE-1');

    const resolved = await postWebhook({
      id: 'WH-REFUND-DISPUTE-RESOLVE-1',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T12:40:00.000Z',
      resource: {
        dispute_id: 'PP-D-AFTER-REFUND-1',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-REFUND-DISPUTE-1' }]
      }
    });
    assert.equal(resolved.statusCode, 200, resolved.body);
    const payload = JSON.parse(resolved.body);
    assert.equal(payload.accessRevocation.applied, false);
    assert.equal(payload.accessRevocation.reason, 'REFUND_REVOCATION_KEPT');
    assert.equal(await isOrderRevoked('ORDER-WH-REFUND-DISPUTE-1', { env: {}, queueFile }), true);
    assert.equal((await getAccess('ORDER-WH-REFUND-DISPUTE-1')).statusCode, 410);
  } finally {
    restoreFetch();
  }
});

test('a seller-won dispute restores access only after all disputes on the order are closed', async () => {
  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-DISPUTE-PAIR-1',
    capture_id: 'CAP-WH-DISPUTE-PAIR-1',
    status: 'DELIVERED',
    amount: 19.00,
    currency: 'USD'
  }) + '\n');

  const restoreFetch = fakePayPal();
  try {
    for (const disputeId of ['PP-D-PAIR-A', 'PP-D-PAIR-B']) {
      const created = await postWebhook({
        id: `WH-DISPUTE-PAIR-CREATE-${disputeId}`,
        event_type: 'CUSTOMER.DISPUTE.CREATED',
        create_time: '2026-12-21T13:00:00.000Z',
        resource: {
          dispute_id: disputeId,
          disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-PAIR-1' }]
        }
      });
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(JSON.parse(created.body).accessRevocation.reason, 'REVOKED');
    }

    const firstResolved = await postWebhook({
      id: 'WH-DISPUTE-PAIR-RESOLVE-B',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T13:10:00.000Z',
      resource: {
        dispute_id: 'PP-D-PAIR-B',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-PAIR-1' }]
      }
    });
    assert.equal(firstResolved.statusCode, 200, firstResolved.body);
    const firstPayload = JSON.parse(firstResolved.body);
    assert.equal(firstPayload.accessRevocation.applied, false);
    assert.equal(firstPayload.accessRevocation.reason, 'OTHER_DISPUTE_OPEN');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-PAIR-1', { env: {}, queueFile }), true);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-PAIR-1')).statusCode, 410);

    const secondResolved = await postWebhook({
      id: 'WH-DISPUTE-PAIR-RESOLVE-A',
      event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      create_time: '2026-12-21T13:20:00.000Z',
      resource: {
        dispute_id: 'PP-D-PAIR-A',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-PAIR-1' }]
      }
    });
    assert.equal(secondResolved.statusCode, 200, secondResolved.body);
    const secondPayload = JSON.parse(secondResolved.body);
    assert.equal(secondPayload.accessRevocation.applied, true);
    assert.equal(secondPayload.accessRevocation.reason, 'RESTORED');
    assert.equal(await isOrderRevoked('ORDER-WH-DISPUTE-PAIR-1', { env: {}, queueFile }), false);
    assert.equal((await getAccess('ORDER-WH-DISPUTE-PAIR-1')).statusCode, 200);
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
test('concurrent refund and dispute events serialize queue writes for one order', async () => {
  const queueFile = path.join(dir, 'concurrent-fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-CONCURRENT-1',
    capture_id: 'CAP-WH-CONCURRENT-1',
    status: 'DELIVERED',
    access_revoked: false
  }) + '\n');

  const env = { FULFILLMENT_QUEUE_FILE: queueFile };
  const refundEvent = {
    id: 'WH-CONCURRENT-REFUND-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-21T10:00:00.000Z',
    resource: {
      id: 'REFUND-WH-CONCURRENT-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND-WH-CONCURRENT-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-CONCURRENT-1' }
      ]
    }
  };
  const disputeEvent = {
    id: 'WH-CONCURRENT-DISPUTE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    create_time: '2026-12-21T10:00:00.000Z',
    resource: {
      dispute_id: 'PP-D-CONCURRENT-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-CONCURRENT-1' }]
    }
  };

  await Promise.all([
    processPayPalRevocationEvent(refundEvent, { env, queueFile, now: new Date('2026-12-21T10:00:00.000Z') }),
    processPayPalRevocationEvent(disputeEvent, { env, queueFile, now: new Date('2026-12-21T10:00:00.000Z') })
  ]);

  const rows = fs.readFileSync(queueFile, 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
  const latest = rows.filter((row) => row.order_id === 'ORDER-WH-CONCURRENT-1').at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.reason, 'PAYMENT.CAPTURE.REFUNDED');
});

test('a seller-won dispute that cannot restore access emails support', async () => {
  const sent = [];
  const restoreFetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const row = {
    order_id: 'ORDER-WH-RESTORE-FAIL-1',
    capture_id: 'CAP-WH-RESTORE-FAIL-1',
    status: 'REFUNDED',
    payload: {
      order_id: 'ORDER-WH-RESTORE-FAIL-1',
      capture_id: 'CAP-WH-RESTORE-FAIL-1',
      status: 'REFUNDED',
      reason: 'CUSTOMER.DISPUTE.CREATED',
      previous_status: 'DELIVERED',
      dispute_id: 'PP-D-RESTORE-FAIL-1',
      open_dispute_ids: [],
      access_revoked: true,
      timestamp: '2026-12-21T10:00:00.000Z'
    }
  };

  const client = {
    async query(text) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT pg_try_advisory_lock') || sql.startsWith('SELECT pg_advisory_lock')) {
        return { rows: [{ locked: true, pg_advisory_lock: true }] };
      }
      if (sql.startsWith('SELECT pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (sql.startsWith('SELECT order_id FROM fulfillment_queue WHERE capture_id')) {
        return { rows: [{ order_id: row.order_id }] };
      }
      if (sql.startsWith('SELECT * FROM fulfillment_queue WHERE order_id')) {
        return { rows: [row] };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue') || sql.startsWith('UPDATE fulfillment_queue')) {
        throw new Error('queue write failed');
      }
      if (sql.startsWith('INSERT INTO paypal_webhook_events') || sql.startsWith('SELECT event_id, outcome, recorded_at FROM paypal_webhook_events')) {
        throw new Error('event store unavailable');
      }
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SELECT')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  const result = await processPayPalRevocationEvent({
    id: 'WH-RESTORE-FAIL-1',
    event_type: 'CUSTOMER.DISPUTE.RESOLVED',
    create_time: '2026-12-21T11:00:00.000Z',
    resource: {
      dispute_id: 'PP-D-RESTORE-FAIL-1',
      dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-RESTORE-FAIL-1' }]
    }
  }, {
    env: { DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test' },
    client,
    fetchImpl: restoreFetch,
    now: new Date('2026-12-21T11:00:00.000Z')
  });

  assert.equal(result.reason, 'QUEUE_WRITE_FAILED');
  assert.equal(result.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /was not restored/);
  assert.match(sent[0].text, /ORDER-WH-RESTORE-FAIL-1/);
});

test('an expired file webhook claim is reclaimed and the event is processed', async () => {
  const queueFile = path.join(dir, 'reclaim-file-fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-RECLAIM-FILE-1',
    capture_id: 'CAP-WH-RECLAIM-FILE-1',
    status: 'DELIVERED',
    access_revoked: false
  }) + '\n');

  const claimsDir = `${queueFile}.webhook-events.claims`;
  fs.mkdirSync(claimsDir, { recursive: true });
  const expiredClaim = path.join(claimsDir, 'expired.claim');
  fs.writeFileSync(expiredClaim, JSON.stringify({
    event_id: 'refund:REF-WH-RECLAIM-FILE-1',
    owner: 'old-owner',
    claimed_at: '2026-12-20T08:00:00.000Z',
    expires_at: '2026-12-20T08:00:00.000Z'
  }));

  const previousQueueFile = process.env.FULFILLMENT_QUEUE_FILE;
  process.env.FULFILLMENT_QUEUE_FILE = queueFile;
  try {
    const result = await processPayPalRevocationEvent({
      id: 'WH-RECLAIM-FILE-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      create_time: '2026-12-21T10:00:00.000Z',
      resource: {
        id: 'REF-WH-RECLAIM-FILE-1',
        status: 'COMPLETED',
        amount: { value: '19.00', currency_code: 'USD' },
        links: [
          { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-WH-RECLAIM-FILE-1' },
          { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-RECLAIM-FILE-1' }
        ]
      }
    }, {
      env: { FULFILLMENT_QUEUE_FILE: queueFile, PAYPAL_WEBHOOK_STUCK_PROCESSING_MS: '1' },
      queueFile,
      now: new Date('2026-12-21T10:00:00.000Z')
    });

    assert.equal(result.applied, true);
    assert.equal(result.reason, 'REVOKED');

    const rows = fs.readFileSync(queueFile, 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
    const latest = rows.filter((row) => row.order_id === 'ORDER-WH-RECLAIM-FILE-1').at(-1);
    assert.equal(latest.status, 'REFUNDED');
    assert.equal(latest.access_revoked, true);
  } finally {
    process.env.FULFILLMENT_QUEUE_FILE = previousQueueFile;
  }
});

test('an expired Postgres webhook claim is reclaimed and the event is processed', async () => {
  const row = {
    order_id: 'ORDER-WH-RECLAIM-PG-1',
    capture_id: 'CAP-WH-RECLAIM-PG-1',
    status: 'DELIVERED',
    payload: { order_id: 'ORDER-WH-RECLAIM-PG-1', status: 'DELIVERED', timestamp: '2026-12-21T09:00:00.000Z' }
  };

  const client = {
    async query(text) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT pg_try_advisory_lock') || sql.startsWith('SELECT pg_advisory_lock')) {
        return { rows: [{ locked: true, pg_advisory_lock: true }] };
      }
      if (sql.startsWith('SELECT pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (sql.startsWith('SELECT order_id FROM fulfillment_queue WHERE capture_id')) {
        return { rows: [{ order_id: row.order_id }] };
      }
      if (sql.startsWith('SELECT * FROM fulfillment_queue WHERE order_id')) {
        return { rows: [row] };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue') || sql.startsWith('UPDATE fulfillment_queue')) {
        row.status = 'REFUNDED';
        row.payload = { ...row.payload, status: 'REFUNDED', access_revoked: true };
        return { rows: [], rowCount: 1 };
      }
      if (sql.toLowerCase().includes('paypal_webhook_events')) {
        if (sql.toLowerCase().startsWith('select outcome')) return { rows: [] };
        return { rows: [{ event_id: 'refund:REF-WH-RECLAIM-PG-1' }], rowCount: 1 };
      }
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SELECT')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  const result = await processPayPalRevocationEvent({
    id: 'WH-RECLAIM-PG-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    create_time: '2026-12-21T10:00:00.000Z',
    resource: {
      id: 'REF-WH-RECLAIM-PG-1',
      status: 'COMPLETED',
      amount: { value: '19.00', currency_code: 'USD' },
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REF-WH-RECLAIM-PG-1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-RECLAIM-PG-1' }
      ]
    }
  }, {
    env: { DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test', PAYPAL_WEBHOOK_STUCK_PROCESSING_MS: '1' },
    client,
    now: new Date('2026-12-21T10:00:00.000Z')
  });

  assert.equal(result.applied, true);
  assert.equal(result.reason, 'REVOKED');
  assert.equal(result.deduped, undefined);
});
