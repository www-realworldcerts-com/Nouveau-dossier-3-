import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  completeSettlementCycle,
  openSettlementCycle
} from '../src/financial/payout-claims.mjs';
import * as daemon from '../auto_settlement_daemon.js';

function claim(overrides = {}) {
  return {
    batch_id: 'BATCH_PAYPAL_0123456789abcdef01234567',
    rail: 'PAYPAL',
    revenue_event_ids: ['evt-1', 'evt-2'],
    amount: 100,
    currency: 'USD',
    status: 'closed',
    execution: { provider_batch_id: 'PB-1' },
    ...overrides
  };
}

function details(items, status = 'SUCCESS') {
  return {
    batch_header: { batch_status: status },
    items: items.map(([id, amt]) => ({
      payout_item: { sender_item_id: id, amount: { value: String(amt) } }
    }))
  };
}

test('reconcileSettlementLedger reports amount drift', async () => {
  const fetchDetails = async () => details([['evt-1', 60], ['evt-2', 60]]);
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim({ amount: 100 })],
    fetchDetails
  });
  assert.equal(result.drifts.length, 1);
  assert.ok(result.drifts[0].drift.some(d => d.kind === 'amount'));
});

test('reconcileSettlementLedger reports id drift', async () => {
  const fetchDetails = async () => details([['evt-1', 50], ['evt-3', 50]]);
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim({ amount: 100, revenue_event_ids: ['evt-1', 'evt-2'] })],
    fetchDetails
  });
  assert.equal(result.drifts.length, 1);
  const d = result.drifts[0].drift.find(x => x.kind === 'id');
  assert.ok(d);
  assert.deepEqual(d.missing, ['evt-2']);
  assert.deepEqual(d.extra, ['evt-3']);
});

test('reconcileSettlementLedger reports count drift', async () => {
  const fetchDetails = async () => details([['evt-1', 100]]);
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim({ amount: 100, revenue_event_ids: ['evt-1', 'evt-2'] })],
    fetchDetails
  });
  assert.equal(result.drifts.length, 1);
  assert.ok(result.drifts[0].drift.some(d => d.kind === 'count'));
});

test('reconcileSettlementLedger reports status drift', async () => {
  const fetchDetails = async () => details([['evt-1', 50], ['evt-2', 50]], 'FAILED');
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim({ amount: 100 })],
    fetchDetails
  });
  assert.equal(result.drifts.length, 1);
  assert.ok(result.drifts[0].drift.some(d => d.kind === 'status'));
});

test('reconcileSettlementLedger reports no drift on match', async () => {
  const fetchDetails = async () => details([['evt-1', 50], ['evt-2', 50]], 'SUCCESS');
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim({ amount: 100 })],
    fetchDetails
  });
  assert.equal(result.drifts.length, 0);
  assert.equal(result.errors.length, 0);
});

test('reconcileSettlementLedger reports unverified when fetchDetails throws', async () => {
  const fetchDetails = async () => { throw new Error('boom'); };
  const result = await daemon.reconcileSettlementLedger({
    claims: [claim()],
    fetchDetails
  });
  assert.equal(result.drifts.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /SETTLEMENT_LEDGER_DRIFT_UNVERIFIED/);
});

test('completeSettlementCycle is exactly-once with idempotency key', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'idem-'));
  const env = { SETTLEMENT_CYCLE_FILE: path.join(tmp, 'cycle.json') };
  const opened = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:00:00.000Z') });

  const first = completeSettlementCycle(tmp, { env, cycleId: opened.cycle_id, idempotencyKey: 'key-A', now: new Date('2026-12-05T10:00:10.000Z') });
  assert.equal(first.completed, true);
  assert.equal(first.already_completed, false);
  assert.equal(first.idempotency_key, 'key-A');

  const retry = completeSettlementCycle(tmp, { env, cycleId: opened.cycle_id, idempotencyKey: 'key-A', now: new Date('2026-12-05T10:00:20.000Z') });
  assert.equal(retry.completed, true);
  assert.equal(retry.already_completed, true);
  assert.equal(retry.idempotent, true);

  const conflict = completeSettlementCycle(tmp, { env, cycleId: opened.cycle_id, idempotencyKey: 'key-B', now: new Date('2026-12-05T10:00:30.000Z') });
  assert.equal(conflict.completed, false);
  assert.equal(conflict.reason, 'idempotency_mismatch');
});

test('completeSettlementCycle refuses conflicting epoch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'epoch-'));
  const env = { SETTLEMENT_CYCLE_FILE: path.join(tmp, 'cycle.json') };
  const opened = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:00:00.000Z') });
  const res = completeSettlementCycle(tmp, { env, cycleId: opened.cycle_id, epoch: 999999, now: new Date('2026-12-05T10:00:10.000Z') });
  assert.equal(res.completed, false);
  assert.equal(res.reason, 'record_superseded');
});
