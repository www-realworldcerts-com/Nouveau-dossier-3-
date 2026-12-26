import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

import { alertRevocationFailure, createPayPalRevocationEventProcessor, isOrderRevoked, processPayPalRevocationEvent, revokeAccessForPayPalEvent } from '../src/financial/access-revocation.mjs';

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

function claimPathFor(eventId) {
  const hash = crypto.createHash('sha256').update(eventId).digest('hex');
  return path.join(`${queueFile}.webhook-events.claims`, `${hash}.claim`);
}

function writeStaleClaim(eventId, owner = 'stopped-process') {
  const claimFile = claimPathFor(eventId);
  fs.mkdirSync(path.dirname(claimFile), { recursive: true });
  fs.writeFileSync(claimFile, JSON.stringify({
    event_id: eventId,
    owner,
    claimed_at: new Date(Date.now() - 60 * 60 * 1000).toISOString()
  }));
  return claimFile;
}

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

test('concurrent refund and dispute webhooks claim the event once and only one acts', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-RACE-1',
    capture_id: 'CAP-WH-RACE-1',
    status: 'DELIVERED'
  }) + '\n');
  const sentEmails = [];
  let emailRequests = 0;
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    sentEmails.push(JSON.parse(init.body));
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ id: `email-${sentEmails.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const refundEvent = {
    id: 'WH-EVENT-RACE-REFUND-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-RACE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-RACE-1' }]
    }
  };

  let releaseRefundClaim;
  const refundClaimGate = new Promise((resolve) => { releaseRefundClaim = resolve; });
  let markFirstRefundClaimStarted;
  const firstRefundClaimStarted = new Promise((resolve) => { markFirstRefundClaimStarted = resolve; });
  const beforeRefundClaim = async () => {
    markFirstRefundClaimStarted();
    await refundClaimGate;
  };
  const processFirstRefund = createPayPalRevocationEventProcessor({ beforeClaim: beforeRefundClaim });
  const firstRefund = processFirstRefund(refundEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T11:00:00.000Z')
  });
  await firstRefundClaimStarted;
  const processSecondRefund = createPayPalRevocationEventProcessor({ afterClaim: () => releaseRefundClaim() });
  const secondRefundPromise = processSecondRefund(refundEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T11:00:00.001Z')
  });
  const firstRefundResult = await firstRefund;
  const secondRefundResult = await secondRefundPromise;
  const refundResults = [firstRefundResult, secondRefundResult];
  assert.equal(refundResults.filter((result) => result.reason === 'REVOKED').length, 1);
  assert.equal(refundResults.filter((result) => result.deduped === true).length, 1);
  const refundRows = fs.readFileSync(queueFile, 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.order_id === 'ORDER-WH-RACE-1' && row.status === 'REFUNDED');
  assert.equal(refundRows.length, 1, 'only one concurrent webhook revokes the order');
  assert.equal(emailRequests, 0);

  const disputeEvent = {
    id: 'WH-EVENT-RACE-DISPUTE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-RACE-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-RACE-UNKNOWN' }]
    }
  };
  let releaseDisputeClaim;
  const disputeClaimGate = new Promise((resolve) => { releaseDisputeClaim = resolve; });
  let markFirstDisputeClaimStarted;
  const firstDisputeClaimStarted = new Promise((resolve) => { markFirstDisputeClaimStarted = resolve; });
  const beforeDisputeClaim = async () => {
    markFirstDisputeClaimStarted();
    await disputeClaimGate;
  };
  const processFirstDispute = createPayPalRevocationEventProcessor({ beforeClaim: beforeDisputeClaim });
  const firstDispute = processFirstDispute(disputeEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T11:05:00.000Z')
  });
  await firstDisputeClaimStarted;
  const processSecondDispute = createPayPalRevocationEventProcessor({ afterClaim: () => releaseDisputeClaim() });
  const secondDisputePromise = processSecondDispute(disputeEvent, {
    env,
    queueFile,
    fetchImpl,
    now: new Date('2026-12-22T11:05:00.001Z')
  });
  const firstDisputeResult = await firstDispute;
  const secondDisputeResult = await secondDisputePromise;
  const disputeResults = [firstDisputeResult, secondDisputeResult];
  assert.equal(disputeResults.filter((result) => result.alert?.ok === true).length, 1);
  const skipped = disputeResults.find((result) => result.deduped === true);
  assert.equal(skipped?.reason, 'ALREADY_PROCESSED');
  assert.equal(skipped?.saved_outcome, 'PROCESSING');
  assert.equal(sentEmails.length, 1, 'only one concurrent webhook sends the alert email');
  assert.equal(emailRequests, 1);
});

test('a failed alert releases the event claim so a retry can send it', async () => {
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  let emailRequests = 0;
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    if (emailRequests === 1) {
      return new Response(JSON.stringify({ message: 'temporary failure' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: 'email-retry-ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const event = {
    id: 'WH-EVENT-RETRY-ALERT-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-RETRY-ALERT-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-RETRY-ALERT-UNKNOWN' }]
    }
  };

  const first = await processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  assert.equal(first.alert.ok, false);
  const retry = await processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  assert.equal(retry.reason, 'ORDER_NOT_FOUND');
  assert.equal(retry.alert.ok, true);
  const repeat = await processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  assert.equal(repeat.deduped, true);
  assert.equal(repeat.saved_outcome, 'ORDER_NOT_FOUND');
  assert.equal(emailRequests, 2, 'the failed alert is retried once and the saved event is then skipped');
});

test('an expired PROCESSING claim left by a stopped process is recovered so the retry can revoke', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-EXPIRE-1',
    capture_id: 'CAP-WH-EXPIRE-1',
    status: 'DELIVERED'
  }) + '\n');
  const event = {
    id: 'WH-EVENT-EXPIRE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-EXPIRE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-EXPIRE-1' }]
    }
  };
  const claimFile = writeStaleClaim('refund:REFUND-EXPIRE-1');
  const env = {
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '1000',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };

  const result = await processPayPalRevocationEvent(event, {
    env,
    queueFile,
    fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
  });

  assert.equal(result.reason, 'REVOKED');
  assert.equal(result.deduped, undefined);
  assert.equal(await isOrderRevoked('ORDER-WH-EXPIRE-1', { env: {}, queueFile }), true);
  assert.equal(fs.existsSync(claimFile), false, 'the recovered claim is removed after completion');
  const saved = JSON.parse(fs.readFileSync(`${queueFile}.webhook-events.json`, 'utf8'));
  assert.equal(saved[event.id].outcome, 'REVOKED');
});

test('concurrent webhooks racing to recover an expired claim let only one act', async () => {
  const event = {
    id: 'WH-EVENT-EXPIRE-RACE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-EXPIRE-RACE-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-EXPIRE-RACE-UNKNOWN' }]
    }
  };
  const claimFile = writeStaleClaim('dispute:PP-D-EXPIRE-RACE-1');
  const sentEmails = [];
  const env = {
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '1000',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    sentEmails.push(JSON.parse(init.body));
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response(JSON.stringify({ id: `email-${sentEmails.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const results = await Promise.all([
    processPayPalRevocationEvent(event, { env, queueFile, fetchImpl }),
    processPayPalRevocationEvent(event, { env, queueFile, fetchImpl })
  ]);

  assert.equal(results.filter((result) => result.alert?.ok === true).length, 1);
  const skipped = results.find((result) => result.deduped === true);
  assert.equal(skipped?.reason, 'ALREADY_PROCESSED');
  assert.equal(skipped?.saved_outcome, 'PROCESSING');
  assert.equal(sentEmails.length, 1, 'only one webhook recovering the expired claim sends the alert');
  assert.equal(fs.existsSync(claimFile), false);
});

test('an old request cannot complete a newer claim after recovery', async () => {
  const event = {
    id: 'WH-EVENT-OWNER-COMPLETE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-OWNER-COMPLETE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-OWNER-COMPLETE-1' }]
    }
  };
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  let emailRequests = 0;
  let markFirstAlertStarted;
  const firstAlertStarted = new Promise((resolve) => { markFirstAlertStarted = resolve; });
  let releaseFirstAlert;
  const firstAlertGate = new Promise((resolve) => { releaseFirstAlert = resolve; });
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    if (emailRequests === 1) {
      markFirstAlertStarted();
      await firstAlertGate;
    }
    return new Response(JSON.stringify({ id: `email-${emailRequests}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const first = processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  await firstAlertStarted;
  const claimFile = claimPathFor('refund:REFUND-OWNER-COMPLETE-1');
  const oldClaim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
  fs.writeFileSync(claimFile, JSON.stringify({
    ...oldClaim,
    claimed_at: new Date(0).toISOString()
  }));
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-OWNER-COMPLETE-1',
    capture_id: 'CAP-WH-OWNER-COMPLETE-1',
    status: 'DELIVERED'
  }) + '\n');

  const second = await processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  assert.equal(second.reason, 'REVOKED');
  releaseFirstAlert();
  const firstResult = await first;
  assert.equal(firstResult.reason, 'ORDER_NOT_FOUND');
  assert.equal(firstResult.alert.ok, true);

  const saved = JSON.parse(fs.readFileSync(`${queueFile}.webhook-events.json`, 'utf8'));
  assert.equal(saved[event.id].outcome, 'REVOKED', 'the old request does not overwrite the newer outcome');
  assert.equal(fs.existsSync(claimFile), false);
});

test('an old request cannot release a newer claim after recovery', async () => {
  const event = {
    id: 'WH-EVENT-OWNER-RELEASE-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-OWNER-RELEASE-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-OWNER-RELEASE-UNKNOWN' }]
    }
  };
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  let emailRequests = 0;
  let markFirstAlertStarted;
  const firstAlertStarted = new Promise((resolve) => { markFirstAlertStarted = resolve; });
  let releaseFirstAlert;
  const firstAlertGate = new Promise((resolve) => { releaseFirstAlert = resolve; });
  let markSecondAlertStarted;
  const secondAlertStarted = new Promise((resolve) => { markSecondAlertStarted = resolve; });
  let releaseSecondAlert;
  const secondAlertGate = new Promise((resolve) => { releaseSecondAlert = resolve; });
  const fetchImpl = async (url) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    emailRequests += 1;
    if (emailRequests === 1) {
      markFirstAlertStarted();
      await firstAlertGate;
      return new Response(JSON.stringify({ message: 'temporary failure' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    markSecondAlertStarted();
    await secondAlertGate;
    return new Response(JSON.stringify({ id: 'email-second-ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const first = processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  await firstAlertStarted;
  const claimFile = claimPathFor('dispute:PP-D-OWNER-RELEASE-1');
  const oldClaim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
  fs.writeFileSync(claimFile, JSON.stringify({ ...oldClaim, claimed_at: new Date(0).toISOString() }));

  const second = processPayPalRevocationEvent(event, { env, queueFile, fetchImpl });
  await secondAlertStarted;
  const newClaim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
  assert.notEqual(newClaim.owner, oldClaim.owner, 'the recovered claim has a new owner');

  releaseFirstAlert();
  const firstResult = await first;
  assert.equal(firstResult.alert.ok, false);
  assert.equal(fs.existsSync(claimFile), true, 'the old request does not release the newer claim');
  assert.equal(JSON.parse(fs.readFileSync(claimFile, 'utf8')).owner, newClaim.owner);
  const savedWhileSecondRuns = fs.existsSync(`${queueFile}.webhook-events.json`)
    ? JSON.parse(fs.readFileSync(`${queueFile}.webhook-events.json`, 'utf8'))
    : {};
  assert.equal(savedWhileSecondRuns[event.id], undefined, 'the old failed alert does not save an outcome');

  releaseSecondAlert();
  const secondResult = await second;
  assert.equal(secondResult.alert.ok, true);
  assert.equal(fs.existsSync(claimFile), false);
  const saved = JSON.parse(fs.readFileSync(`${queueFile}.webhook-events.json`, 'utf8'));
  assert.equal(saved[event.id].outcome, 'ORDER_NOT_FOUND');
});

test('a late file claim does not act after another process saves the event outcome', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-LATE-CLAIM-1',
    capture_id: 'CAP-WH-LATE-CLAIM-1',
    status: 'DELIVERED'
  }) + '\n');
  const event = {
    id: 'WH-EVENT-LATE-CLAIM-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-LATE-CLAIM-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-LATE-CLAIM-1' }]
    }
  };
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const eventsFile = `${queueFile}.webhook-events.json`;
  const originalWriteFileSync = fs.writeFileSync;
  let injectedSavedOutcome = false;
  fs.writeFileSync = function patchedWriteFileSync(target, data, options) {
    if (!injectedSavedOutcome && typeof target === 'string' && target.endsWith('.claim')) {
      injectedSavedOutcome = true;
      const saved = fs.existsSync(eventsFile)
        ? JSON.parse(fs.readFileSync(eventsFile, 'utf8'))
        : {};
      saved['refund:REFUND-LATE-CLAIM-1'] = { outcome: 'REVOKED', recorded_at: new Date().toISOString() };
      originalWriteFileSync.call(fs, eventsFile, `${JSON.stringify(saved, null, 2)}\n`);
    }
    return originalWriteFileSync.call(fs, target, data, options);
  };

  try {
    const result = await processPayPalRevocationEvent(event, {
      env,
      queueFile,
      fetchImpl: async () => { throw new Error('a saved event sends no email'); }
    });

    assert.equal(injectedSavedOutcome, true, 'the saved outcome is written after the initial read and before the claim write');
    assert.equal(result.applied, false);
    assert.equal(result.deduped, true);
    assert.equal(result.reason, 'ALREADY_PROCESSED');
    assert.equal(result.saved_outcome, 'REVOKED');
    assert.equal(fs.existsSync(claimPathFor('refund:REFUND-LATE-CLAIM-1')), false, 'the late claim file is removed');
    const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(
      rows.filter((row) => row.order_id === 'ORDER-WH-LATE-CLAIM-1' && row.status === 'REFUNDED').length,
      0,
      'the late claim does not revoke the order'
    );
  } finally {
    fs.writeFileSync = originalWriteFileSync;
  }
});

test('different refund events for the same refund ID revoke only once', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-REFUND-ID-1',
    capture_id: 'CAP-WH-REFUND-ID-1',
    status: 'DELIVERED'
  }) + '\n');
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const event = (id) => ({
    id,
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-SAME-ID-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-REFUND-ID-1' }]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-REFUND-ID-A'), {
    env,
    queueFile,
    fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
  });
  const second = await processPayPalRevocationEvent(event('WH-REFUND-ID-B'), {
    env,
    queueFile,
    fetchImpl: async () => { throw new Error('a deduped event sends no email'); }
  });

  assert.equal(first.reason, 'REVOKED');
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.saved_outcome, 'REVOKED');
  const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(
    rows.filter((row) => row.order_id === 'ORDER-WH-REFUND-ID-1' && row.status === 'REFUNDED').length,
    1,
    'different events for the same refund ID revoke the order once'
  );
});

test('different dispute events for the same dispute ID alert only once', async () => {
  const sentEmails = [];
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('api.resend.com')) throw new Error(`unexpected fetch: ${url}`);
    sentEmails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sentEmails.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const event = (id) => ({
    id,
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-SAME-ID-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WH-DISPUTE-ID-UNKNOWN' }]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-DISPUTE-ID-A'), { env, queueFile, fetchImpl });
  const second = await processPayPalRevocationEvent(event('WH-DISPUTE-ID-B'), { env, queueFile, fetchImpl });

  assert.equal(first.reason, 'ORDER_NOT_FOUND');
  assert.equal(first.alert.ok, true);
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  assert.equal(second.alert, undefined, 'a deduped dispute event does not alert again');
  assert.equal(sentEmails.length, 1, 'different events for the same dispute ID send one alert');
});

test('different refund events without a refund ID dedupe by order', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-ORDER-KEY-1',
    capture_id: 'CAP-WH-ORDER-KEY-1',
    status: 'DELIVERED'
  }) + '\n');
  const env = {
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const event = (id) => ({
    id,
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-ORDER-KEY-1' }]
    }
  });

  const first = await processPayPalRevocationEvent(event('WH-ORDER-KEY-A'), {
    env,
    queueFile,
    fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
  });
  const second = await processPayPalRevocationEvent(event('WH-ORDER-KEY-B'), {
    env,
    queueFile,
    fetchImpl: async () => { throw new Error('a deduped event sends no email'); }
  });

  assert.equal(first.reason, 'REVOKED');
  assert.equal(second.deduped, true);
  assert.equal(second.reason, 'ALREADY_PROCESSED');
  const rows = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(
    rows.filter((row) => row.order_id === 'ORDER-WH-ORDER-KEY-1' && row.status === 'REFUNDED').length,
    1,
    'events without a refund ID dedupe by order'
  );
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

test('a killed worker leaves a claim that another worker recovers after the time limit', async (t) => {
  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-worker-'));
  const workerQueue = path.join(workerDir, 'fulfillment_queue.log');
  fs.writeFileSync(workerQueue, '');
  const workerEnv = {
    ...process.env,
    FULFILLMENT_QUEUE_FILE: workerQueue,
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '1',
    RESEND_API_KEY: 're_test_worker',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const event = {
    id: 'WH-WORKER-RECOVER-1',
    event_type: 'CUSTOMER.DISPUTE.CREATED',
    resource: {
      dispute_id: 'PP-D-WORKER-RECOVER-1',
      disputed_transactions: [{ seller_transaction_id: 'CAP-WORKER-UNKNOWN' }]
    }
  };
  const moduleUrl = new URL('../src/financial/access-revocation.mjs', import.meta.url).href;
  const workerScript = `
    import { processPayPalRevocationEvent } from ${JSON.stringify(moduleUrl)};
    const event = JSON.parse(process.env.EVENT_JSON);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fetchImpl = async () => {
      process.stdout.write('ALERT_STARTED\\n');
      await gate;
      return new Response(JSON.stringify({ id: 'email-worker' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    processPayPalRevocationEvent(event, {
      env: process.env,
      queueFile: process.env.FULFILLMENT_QUEUE_FILE,
      fetchImpl
    }).then((result) => {
      process.stdout.write('WORKER_RESULT ' + JSON.stringify(result) + '\\n');
    }).catch((error) => {
      process.stderr.write('WORKER_ERROR ' + String(error?.stack ?? error) + '\\n');
      process.exitCode = 1;
    });
  `;

  const worker = spawn(process.execPath, ['--input-type=module', '--eval', workerScript], {
    env: { ...workerEnv, EVENT_JSON: JSON.stringify(event) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('worker did not reach its alert')), 5000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('ALERT_STARTED')) {
        clearTimeout(timer);
        worker.stdout.off('data', onData);
        resolve();
      }
    };
    worker.stdout.on('data', onData);
    worker.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited early with code ${code}`));
    });
  });

  worker.kill('SIGKILL');
  await new Promise((resolve) => worker.on('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const secondScript = `
    import { processPayPalRevocationEvent } from ${JSON.stringify(moduleUrl)};
    const event = JSON.parse(process.env.EVENT_JSON);
    const fetchImpl = async () =>
      new Response(JSON.stringify({ id: 'email-recovery' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const result = await processPayPalRevocationEvent(event, {
      env: process.env,
      queueFile: process.env.FULFILLMENT_QUEUE_FILE,
      fetchImpl
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const second = spawnSync(process.execPath, ['--input-type=module', '--eval', secondScript], {
    env: { ...workerEnv, EVENT_JSON: JSON.stringify(event) },
    encoding: 'utf8'
  });

  assert.equal(second.status, 0, second.stderr);
  const result = JSON.parse(second.stdout);
  assert.equal(result.reason, 'ORDER_NOT_FOUND');
  const warnings = second.stderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 1, 'the recovery warning is logged once');

  const eventsFile = `${workerQueue}.webhook-events.json`;
  const saved = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
  assert.equal(saved['dispute:PP-D-WORKER-RECOVER-1'].outcome, 'ORDER_NOT_FOUND');

  t.after(() => fs.rmSync(workerDir, { recursive: true, force: true }));
});

test('expired claim recovery logs the recovery warning once', async () => {
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORDER-WH-WARN-EXPIRE-1',
    capture_id: 'CAP-WH-WARN-EXPIRE-1',
    status: 'DELIVERED'
  }) + '\n');
  const event = {
    id: 'WH-EVENT-WARN-EXPIRE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-WARN-EXPIRE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-WARN-EXPIRE-1' }]
    }
  };
  writeStaleClaim('refund:REFUND-WARN-EXPIRE-1');
  const env = {
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '1',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...args) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...args);
  };
  try {
    const result = await processPayPalRevocationEvent(event, {
      env,
      queueFile,
      fetchImpl: async () => { throw new Error('a successful revocation sends no email'); }
    });
    assert.equal(result.reason, 'REVOKED');
  } finally {
    process.stderr.write = originalWrite;
  }
  const warnings = stderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 1, 'recovery logs one warning');
});

test('a live claim is skipped without logging a recovery warning', async () => {
  const event = {
    id: 'WH-EVENT-WARN-LIVE-1',
    event_type: 'PAYMENT.CAPTURE.REFUNDED',
    resource: {
      id: 'REFUND-WARN-LIVE-1',
      links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-WH-WARN-LIVE-1' }]
    }
  };
  const claimFile = claimPathFor('refund:REFUND-WARN-LIVE-1');
  fs.mkdirSync(path.dirname(claimFile), { recursive: true });
  fs.writeFileSync(claimFile, JSON.stringify({
    event_id: 'refund:REFUND-WARN-LIVE-1',
    owner: 'live-worker',
    claimed_at: new Date().toISOString()
  }));
  const env = {
    PAYPAL_WEBHOOK_EVENT_CLAIM_TTL_MS: '60000',
    RESEND_API_KEY: 're_test_webhook',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com'
  };
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk, ...args) => {
    stderr += String(chunk);
    return originalWrite.call(process.stderr, chunk, ...args);
  };
  try {
    const result = await processPayPalRevocationEvent(event, { env, queueFile });
    assert.equal(result.deduped, true);
    assert.equal(result.saved_outcome, 'PROCESSING');
  } finally {
    process.stderr.write = originalWrite;
    try { fs.unlinkSync(claimFile); } catch {}
  }
  const warnings = stderr.match(/FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_RECOVERED \[warning\]/g) || [];
  assert.equal(warnings.length, 0, 'a live claim does not log recovery');
});
