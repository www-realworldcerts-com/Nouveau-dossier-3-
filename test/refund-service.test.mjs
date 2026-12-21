import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { refundPaidOrder, isWithinRefundWindow } from '../src/financial/refund-service.mjs';
import { isOrderRevoked } from '../src/financial/access-revocation.mjs';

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
    refundImpl: async () => ({ ok: true, id: 'REF-1', status: 'COMPLETED' })
  });

  assert.equal(result.ok, true);
  assert.equal(result.refunded, true);
  assert.equal(result.access_revoked, false);
  assert.equal(result.access_revoked_at, null);
  assert.equal(attempts, 2);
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

test('isWithinRefundWindow reflects the 7-day boundary', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const recent = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const expired = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
  assert.equal(isWithinRefundWindow(recent, now), true);
  assert.equal(isWithinRefundWindow(expired, now), false);
});