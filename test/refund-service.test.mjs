import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { refundAdminOrder, refundPaidOrder, isWithinRefundWindow } from '../src/financial/refund-service.mjs';
import { isOrderRevoked, revokeAccessForPayPalEvent } from '../src/financial/access-revocation.mjs';

function paidOrder(overrides = {}) {
  return {
    id: 'ORDER-1',
    status: 'COMPLETED',
    create_time: new Date().toISOString(),
    payer: { email_address: 'buyer@example.com' },
    purchase_units: [{
      custom_id: 'course-1',
      description: 'Risk Management',
      amount: { value: '19.00', currency_code: 'USD' },
      payments: {
        captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { value: '19.00', currency_code: 'USD' } }]
      }
    }],
    ...overrides
  };
}

test('a successful refund within 7 days calls PayPal and records REFUNDED', async () => {
  const queued = [];
  const ledgerCalls = [];
  const refundCalls = [];
  const result = await refundPaidOrder({
    order: paidOrder(),
    product: { id: 'course-1', name: 'Risk Management' },
    ledger: { async refund(input) { ledgerCalls.push(input); } },
    queue: async (entry) => { queued.push(entry); return entry; },
    refundImpl: async (captureId, amount, currency) => {
      refundCalls.push({ captureId, amount, currency });
      return { ok: true, id: 'REF-1', status: 'COMPLETED' };
    },
    now: new Date()
  });

  assert.equal(result.ok, true);
  assert.equal(result.refunded, true);
  assert.equal(result.refundId, 'REF-1');
  assert.deepEqual(refundCalls[0], { captureId: 'CAP-1', amount: 19, currency: 'USD' });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].status, 'REFUNDED');
  assert.equal(queued[0].refund_id, 'REF-1');
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].refundId, 'REF-1');
});

test('a successful refund emails the buyer that the refund is processing', async () => {
  const requests = [];
  const queued = [];
  const result = await refundPaidOrder({
    order: paidOrder(),
    product: { id: 'course-1', name: 'Risk Management' },
    queue: async (entry) => { queued.push(entry); return entry; },
    refundImpl: async () => ({ ok: true, id: 'REF-1', status: 'COMPLETED' }),
    emailApiKey: 're_test',
    emailFrom: 'billing@realworldcerts.com',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.email.ok, true);
  assert.equal(result.email.id, 'email-1');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  assert.equal(requests[0].init.headers.authorization, 'Bearer re_test');
  const emailBody = JSON.parse(requests[0].init.body);
  assert.equal(emailBody.from, 'billing@realworldcerts.com');
  assert.deepEqual(emailBody.to, ['buyer@example.com']);
  assert.match(emailBody.subject, /refund is processing/i);
  assert.match(emailBody.text, /ORDER-1/);
  assert.match(emailBody.text, /Risk Management/);
  assert.match(emailBody.text, /USD 19\.00/);
  assert.match(emailBody.text, /billing@realworldcerts\.com/);
  assert.match(emailBody.html, /ORDER-1/);
  assert.equal(queued[0].email.id, 'email-1');
});

test('a refunded order is revoked so its access link stops working', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-revoke-'));
  const queueFile = path.join(dir, 'fulfillment_queue.log');
  try {
    fs.writeFileSync(queueFile, JSON.stringify({ order_id: 'ORDER-1', status: 'DELIVERED' }) + '\n');
    const options = { env: {}, queueFile };
    assert.equal(await isOrderRevoked('ORDER-1', options), false);

    const result = await refundPaidOrder({
      order: paidOrder(),
      product: { id: 'course-1', name: 'Risk Management' },
      queue: async (entry) => {
        fs.appendFileSync(queueFile, JSON.stringify({ order_id: entry.id, ...entry }) + '\n');
        return entry;
      },
      refundImpl: async () => ({ ok: true, id: 'REF-1', status: 'COMPLETED' })
    });

    assert.equal(result.ok, true);
    assert.equal(result.access_revoked, true);
    assert.equal(typeof result.access_revoked_at, 'string');
    assert.equal(await isOrderRevoked('ORDER-1', options), true);
    assert.equal(await isOrderRevoked('ORDER-2', options), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a queue failure retries revocation and reports when it could not be recorded', async () => {
  let attempts = 0;
  const result = await refundPaidOrder({
    order: paidOrder(),
    queue: async () => {
      attempts += 1;
      throw new Error('database unavailable');
    },
    refundImpl: async () => ({ ok: true, id: 'REF-1', status: 'COMPLETED' }),
    emailApiKey: ''
  });

  assert.equal(result.ok, true);
  assert.equal(result.refunded, true);
  assert.equal(result.access_revoked, false);
  assert.equal(result.access_revoked_at, null);
  assert.equal(attempts, 2);
  assert.match(result.action_required, /ORDER-1/);
  assert.match(result.action_required, /REFUNDED/);
  assert.equal(result.revocation_alert.ok, false);
  assert.equal(result.revocation_alert.reason, 'MISSING_RESEND_API_KEY');
});

test('a failed revocation queue write alerts support with manual revocation instructions', async () => {
  const requests = [];
  let attempts = 0;
  const result = await refundPaidOrder({
    order: paidOrder(),
    product: { id: 'course-1', name: 'Risk Management' },
    queue: async () => {
      attempts += 1;
      throw new Error('database unavailable');
    },
    refundImpl: async () => ({ ok: true, id: 'REF-ALERT-1', status: 'COMPLETED' }),
    emailApiKey: 're_test',
    emailFrom: 'billing@realworldcerts.com',
    supportEmail: 'support@realworldcerts.com',
    fetchImpl: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.refunded, true);
  assert.equal(result.access_revoked, false);
  assert.equal(attempts, 2);
  assert.match(result.action_required, /ORDER-1/);
  assert.equal(result.revocation_alert.ok, true);

  const alert = requests.find((request) => request.body.to.includes('support@realworldcerts.com'));
  assert.ok(alert, 'support must receive a revocation alert');
  assert.match(alert.body.subject, /ACTION REQUIRED/);
  assert.match(alert.body.subject, /ORDER-1/);
  assert.match(alert.body.text, /Revoke order ORDER-1 by hand/);
  assert.match(alert.body.text, /status REFUNDED/);
  assert.match(alert.body.text, /CAP-1/);
  assert.match(alert.body.text, /REF-ALERT-1/);
  assert.match(alert.body.text, /database unavailable/);
});

test('a failed refund reports failure and does not queue a REFUNDED entry', async () => {
  const queued = [];
  const result = await refundPaidOrder({
    order: paidOrder(),
    queue: async (entry) => { queued.push(entry); return entry; },
    refundImpl: async () => ({ ok: false, reason: 'INSTRUMENT_DECLINED', error: 'declined' })
  });

  assert.equal(result.ok, false);
  assert.equal(result.refunded, false);
  assert.equal(result.reason, 'INSTRUMENT_DECLINED');
  assert.equal(queued.length, 0);
});

test('a purchase older than 7 days is refused without calling PayPal', async () => {
  let called = false;
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const result = await refundPaidOrder({
    order: paidOrder({ create_time: old.toISOString() }),
    refundImpl: async () => { called = true; return { ok: true }; }
  });

  assert.equal(result.ok, false);
  assert.equal(result.refunded, false);
  assert.equal(result.reason, 'OUTSIDE_REFUND_WINDOW');
  assert.equal(called, false);
});

test('isOrderRevoked reads the REFUNDED row from Postgres by order id', async () => {
  const queries = [];
  const client = {
    async query(text, params) {
      queries.push({ text, params });
      return { rows: [{ status: 'REFUNDED', payload: { access_revoked: true } }] };
    }
  };
  const options = { env: { DATABASE_URL: 'postgres://test/test' }, client };
  assert.equal(await isOrderRevoked('ORDER-1', options), true);
  assert.deepEqual(queries[0].params, ['ORDER-1']);
  assert.match(queries[0].text, /fulfillment_queue/);
});

test('access revocation uses Postgres on Vercel even when a queue file is set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revoke-vercel-'));
  const queueFile = path.join(dir, 'fulfillment_queue.log');
  try {
    fs.writeFileSync(queueFile, JSON.stringify({ order_id: 'ORDER-VERCEL-1', status: 'DELIVERED' }) + '\n');
    const queries = [];
    const client = {
      async query(text, params) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        queries.push({ sql, params });
        if (sql.startsWith('SELECT order_id FROM fulfillment_queue WHERE capture_id')) {
          return { rows: [{ order_id: 'ORDER-VERCEL-1' }] };
        }
        return { rows: [] };
      }
    };
    const env = { VERCEL: '1', DATABASE_URL: 'postgres://vercel/test', FULFILLMENT_QUEUE_FILE: queueFile };

    const result = await revokeAccessForPayPalEvent({
      id: 'EVT-VERCEL-1',
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      resource: {
        id: 'REF-VERCEL-1',
        links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-VERCEL-1' }]
      }
    }, { env, client });

    assert.equal(result.applied, true);
    assert.equal(queries.some((query) => query.sql.startsWith('INSERT INTO fulfillment_queue')), true);
    assert.doesNotMatch(fs.readFileSync(queueFile, 'utf8'), /REFUNDED/, 'Vercel must not append to the local queue file');

    fs.appendFileSync(queueFile, JSON.stringify({ order_id: 'ORDER-VERCEL-1', status: 'REFUNDED' }) + '\n');
    const revoked = await isOrderRevoked('ORDER-VERCEL-1', { env, client });
    assert.equal(revoked, false, 'the Postgres row is the source of truth on Vercel, not the local file');
    assert.equal(queries.at(-1).sql, 'SELECT * FROM fulfillment_queue WHERE order_id = $1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function memoryQueue(initial = null) {
  let row = initial;
  return {
    async latest() { return row; },
    async append(entry) {
      row = { order_id: entry.order_id ?? entry.id, ...entry };
      return { status: row.status, timestamp: row.timestamp };
    },
    peek() { return row; }
  };
}

test('running the admin refund twice refunds once and keeps the first audit record', async () => {
  const queue = memoryQueue();
  let refundCalls = 0;
  let orderReads = 0;
  const run = () => refundAdminOrder({
    orderId: 'ORDER-1',
    queue,
    getOrder: async () => { orderReads += 1; return paidOrder({ create_time: '2026-12-20T12:00:00.000Z' }); },
    refundImpl: async () => {
      refundCalls += 1;
      return { ok: true, id: 'REF-ADMIN-1', status: 'COMPLETED' };
    },
    actor: 'alice',
    reason: 'duplicate charge',
    now: new Date('2026-12-21T12:00:00.000Z'),
    emailApiKey: ''
  });

  const first = await run();
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.access_revoked, true);
  assert.equal(refundCalls, 1);
  assert.equal(orderReads, 1);
  assert.equal(queue.peek().status, 'REFUNDED');
  assert.equal(queue.peek().refunded_by, 'alice');
  assert.equal(queue.peek().refunded_at, '2026-12-21T12:00:00.000Z');
  assert.equal(queue.peek().reason, 'duplicate charge');

  const second = await run();
  assert.equal(second.ok, true);
  assert.equal(second.refunded, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.reason, 'ALREADY_REFUNDED');
  assert.equal(second.refundId, 'REF-ADMIN-1');
  assert.equal(second.refunded_by, 'alice');
  assert.equal(second.refunded_at, '2026-12-21T12:00:00.000Z');
  assert.equal(second.access_revoked, true);
  assert.equal(refundCalls, 1, 'the second run must not call PayPal refund again');
  assert.equal(orderReads, 1, 'the second run stops at the REFUNDED queue row');
});

test('an admin refund stops when PayPal already shows the refund and still revokes access', async () => {
  const queue = memoryQueue({ order_id: 'ORDER-1', status: 'DELIVERED' });
  let refundCalls = 0;
  const refundedOrder = paidOrder({ create_time: '2026-12-20T12:00:00.000Z' });
  refundedOrder.purchase_units[0].payments.refunds = [{ id: 'REF-PAYPAL-1', status: 'COMPLETED' }];

  const result = await refundAdminOrder({
    orderId: 'ORDER-1',
    queue,
    getOrder: async () => refundedOrder,
    refundImpl: async () => { refundCalls += 1; return { ok: true, id: 'SHOULD-NOT-RUN' }; },
    actor: 'bob',
    reason: 'customer_request',
    now: new Date('2026-12-21T12:30:00.000Z'),
    emailApiKey: ''
  });

  assert.equal(result.ok, true);
  assert.equal(result.duplicate, true);
  assert.equal(result.reason, 'ALREADY_REFUNDED');
  assert.equal(result.refundId, 'REF-PAYPAL-1');
  assert.equal(result.access_revoked, true);
  assert.equal(result.email, null, 'the buyer is not emailed a second time');
  assert.equal(refundCalls, 0, 'PayPal refund must not be called when the order already shows a refund');
  assert.equal(queue.peek().status, 'REFUNDED');
  assert.equal(queue.peek().refunded_by, 'bob');
  assert.equal(queue.peek().reason, 'customer_request');
});

test('manual refund revocation alerts reuse one idempotency key on retry', async () => {
  const requests = [];
  let attempts = 0;
  const options = {
    order: paidOrder(),
    product: { id: 'course-1', name: 'Risk Management' },
    queue: async () => {
      attempts += 1;
      throw new Error('database unavailable');
    },
    refundImpl: async () => ({ ok: true, id: 'REF-RETRY-KEY', status: 'COMPLETED' }),
    emailApiKey: 're_test',
    emailFrom: 'billing@realworldcerts.com',
    supportEmail: 'support@realworldcerts.com',
    fetchImpl: async (url, init) => {
      requests.push({ headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };

  const first = await refundPaidOrder(options);
  assert.equal(first.revocation_alert.ok, true);
  const second = await refundPaidOrder(options);
  assert.equal(second.revocation_alert.ok, true);
  assert.equal(attempts, 4);

  const alerts = requests.filter((request) => request.body.to.includes('support@realworldcerts.com'));
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].body.subject, alerts[1].body.subject);
  assert.equal(alerts[0].body.text, alerts[1].body.text);
  assert.equal(alerts[0].headers['Idempotency-Key'].length, 64);
  assert.equal(alerts[0].headers['Idempotency-Key'], alerts[1].headers['Idempotency-Key'], 'an operator retry reuses the alert key');
});

test('isWithinRefundWindow reflects the 7-day boundary', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const recent = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const expired = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
  assert.equal(isWithinRefundWindow(recent, now), true);
  assert.equal(isWithinRefundWindow(expired, now), false);
});