import assert from 'node:assert/strict';
import test from 'node:test';

import { refundPaidOrder, isWithinRefundWindow } from '../src/financial/refund-service.mjs';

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

test('isWithinRefundWindow reflects the 7-day boundary', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const recent = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const expired = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
  assert.equal(isWithinRefundWindow(recent, now), true);
  assert.equal(isWithinRefundWindow(expired, now), false);
});