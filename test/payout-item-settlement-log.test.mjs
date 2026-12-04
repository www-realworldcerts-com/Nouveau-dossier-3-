import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyPayoutItemUpdate } from '../src/paypal-webhook-server.mjs';
import { getRevenueConfigFromEnv, readBase44RevenueReversals } from '../src/base44-revenue.mjs';
import { EvidenceIntegrityChain } from '../src/real/evidence-integrity.mjs';
import { openSettlementBlocks, readSettlementBlocks } from '../src/resilience/settlement-blocks.mjs';
import { RedressEngine } from '../src/resilience/redress.mjs';
import { MoneyMovedGate } from '../src/real/money-moved-gate.mjs';

// These cases are about what the webhook records and what the settlement log
// holds, and PayPal is not configured in an offline suite, so the provider
// capture check is stubbed. The unconfigured refusal and the acknowledged,
// reported skip are covered in test/money-moved-gate.test.mjs.
MoneyMovedGate.verifyCapture = async () => ({ ok: true });

// Capture ids in the shape PayPal issues (17 uppercase alphanumerics).
const CAPTURE = '5O190127TN364715T';

/** A payout item the webhook is completing, with the row it is meant to settle. */
function payoutItem() {
  return {
    id: 'pi-1',
    item_id: 'ITEM-1',
    paypal_item_id: 'PAYOUT-ITEM-1',
    batch_id: null,
    recipient: '007810000448500030594182',
    amount: 19,
    currency: 'USD',
    revenue_event_id: 'rev-1',
    status: 'processing'
  };
}

function revenueRow(metadata, overrides = {}) {
  return {
    id: 'rev-1',
    created_date: '2026-11-20T10:00:00.000Z',
    amount: 19,
    currency: 'USD',
    occurred_at: '2026-11-20T09:59:00.000Z',
    event_id: 'CAPTURE-EVENT-1',
    status: 'VERIFIED',
    metadata,
    ...overrides
  };
}

function payoutUpdate() {
  return {
    paypalItemId: 'PAYOUT-ITEM-1',
    paypalTxnId: 'PAYOUT-TXN-1',
    status: 'success',
    processedAt: '2026-11-22T10:00:00.000Z',
    paypalStatus: 'SUCCESS',
    webhookEventId: 'WH-1',
    webhookEventType: 'PAYMENT.PAYOUTS-ITEM.SUCCEEDED'
  };
}

function fakeBase44(row, itemOverrides = {}) {
  const itemUpdates = [];
  const revenueUpdates = [];
  const item = { ...payoutItem(), ...itemOverrides };
  return {
    itemUpdates,
    revenueUpdates,
    base44: {
      asServiceRole: {
        entities: {
          PayoutItem: {
            filter: async () => [item],
            update: async (id, patch) => {
              itemUpdates.push({ id, patch });
              return { ...item, id, ...patch };
            }
          },
          PayoutBatch: { filter: async () => [] },
          TransactionLog: {
            filter: async () => [],
            create: async data => ({ id: 'tx-1', ...data })
          },
          RevenueEvent: {
            filter: async () => (row ? [row] : []),
            // The settlement gate also reads the ledger for held reversals.
            list: async () => (row ? [row] : []),
            update: async (id, patch) => {
              revenueUpdates.push({ id, patch });
              return { id, ...patch };
            }
          }
        }
      }
    }
  };
}

/** The chain and the velocity breaker are tested where they live. */
function stubGateDependencies(t) {
  const saved = {
    fetch: EvidenceIntegrityChain.fetchBlockForEvent,
    add: EvidenceIntegrityChain.addBlock,
    assert: EvidenceIntegrityChain.assertEventBound,
    allowed: RedressEngine.prototype.isSettlementAllowed
  };
  // Settlement reads the block a capture's ingest wrote. The chain itself is
  // tested where it lives; here the fixture stands for a bound capture.
  EvidenceIntegrityChain.fetchBlockForEvent = async eventId => ({
    eventId,
    proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'USD' }
  });
  EvidenceIntegrityChain.addBlock = async (eventId, proof) => ({ eventId, proof });
  EvidenceIntegrityChain.assertEventBound = async () => true;
  RedressEngine.prototype.isSettlementAllowed = () => true;
  t.after(() => {
    EvidenceIntegrityChain.fetchBlockForEvent = saved.fetch;
    EvidenceIntegrityChain.addBlock = saved.add;
    EvidenceIntegrityChain.assertEventBound = saved.assert;
    RedressEngine.prototype.isSettlementAllowed = saved.allowed;
  });
}

/** The block log lives on disk, so point it at this test's own file. */
function useBlockLog(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-settlement-'));
  const file = path.join(dir, 'settlement-blocks.ndjson');
  const previous = process.env.SETTLEMENT_BLOCK_LOG;
  process.env.SETTLEMENT_BLOCK_LOG = file;
  t.after(() => {
    if (previous === undefined) delete process.env.SETTLEMENT_BLOCK_LOG;
    else process.env.SETTLEMENT_BLOCK_LOG = previous;
  });
  return file;
}

/** A registry that has received a verified webhook for this capture. */
function useRegistry(t, ids) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-registry-'));
  const file = path.join(dir, 'verified-webhooks.ndjson');
  fs.writeFileSync(
    file,
    ids.map(id => JSON.stringify({ provider: 'paypal', psp_id: id })).join('\n') + '\n',
    'utf8'
  );
  const previous = process.env.PSP_WEBHOOK_REGISTRY_FILE;
  process.env.PSP_WEBHOOK_REGISTRY_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.PSP_WEBHOOK_REGISTRY_FILE;
    else process.env.PSP_WEBHOOK_REGISTRY_FILE = previous;
  });
}

test('a refused settlement writes a blocked line and does not mark revenue paid_out', async t => {
  stubGateDependencies(t);
  const logFile = useBlockLog(t);
  const { base44, itemUpdates, revenueUpdates } = fakeBase44(revenueRow({
    verification_proof: {
      type: 'autonomous_execution',
      psp_id: 'PROOF_1767462283250',
      amount: 19,
      currency: 'USD'
    }
  }));

  const result = await applyPayoutItemUpdate(base44, payoutUpdate());

  assert.equal(result.ok, true, 'the payout item itself is still recorded as PayPal reported it');
  assert.equal(result.revenueUpdated, false);
  assert.equal(result.revenueSettlement.reason, 'self_issued_proof');
  assert.equal(itemUpdates.length, 1, 'the payout item line is written');
  assert.equal(itemUpdates[0].patch.status, 'success');
  assert.deepEqual(revenueUpdates, [], 'nothing may be written to a refused revenue row');

  const log = readSettlementBlocks(process.cwd(), { env: process.env });
  assert.equal(log.path, logFile);
  assert.equal(log.records.length, 1, 'the refusal must reach the block log, not only stderr');
  assert.equal(log.records[0].outcome, 'blocked');
  assert.equal(log.records[0].revenue_event_id, 'rev-1');
  assert.equal(log.records[0].psp_transaction_id, 'PAYOUT-TXN-1');
  assert.equal(log.records[0].reason, 'self_issued_proof');
  assert.equal(log.records[0].webhook_event_id, 'WH-1');
});

test('an approved settlement marks revenue paid_out and invents no log when nothing is open', async t => {
  stubGateDependencies(t);
  const logFile = useBlockLog(t);
  useRegistry(t, [CAPTURE]);
  const { base44, revenueUpdates } = fakeBase44(revenueRow({ paypal_capture_id: CAPTURE }));

  const result = await applyPayoutItemUpdate(base44, payoutUpdate());

  assert.equal(result.ok, true);
  assert.equal(result.revenueUpdated, true);
  assert.equal(result.revenueSettlement.ok, true);
  assert.equal(revenueUpdates.length, 1);
  assert.equal(revenueUpdates[0].id, 'rev-1');
  assert.equal(revenueUpdates[0].patch.status, 'paid_out');
  const settledAt = revenueUpdates[0].patch.settled_at;
  assert.equal(typeof settledAt, 'string', 'the row records when the payout was stamped');
  assert.ok(Number.isFinite(Date.parse(settledAt)), 'settled_at is a real timestamp');
  assert.equal(fs.existsSync(logFile), false, 'no block has ever been written, so there is nothing to close');
});

test('a row settled by the webhook can order a refund that arrives later', async t => {
  stubGateDependencies(t);
  useBlockLog(t);
  useRegistry(t, [CAPTURE]);
  const { base44, revenueUpdates } = fakeBase44(revenueRow({ paypal_capture_id: CAPTURE }));

  const result = await applyPayoutItemUpdate(base44, payoutUpdate());
  assert.equal(result.revenueUpdated, true);
  const settledAt = revenueUpdates[0].patch.settled_at;

  // The row as the webhook left it, and a refund recorded after it.
  const paid = { ...revenueRow({ paypal_capture_id: CAPTURE }), status: 'paid_out', settled_at: settledAt };
  const refundedAt = new Date(Date.parse(settledAt) + 3600000).toISOString();
  const reversal = {
    id: 'rev-late-refund',
    created_date: refundedAt,
    amount: -7,
    currency: 'USD',
    occurred_at: refundedAt,
    event_id: 'REFUND-LATE-1',
    status: 'VERIFIED',
    metadata: { reversal_of: CAPTURE, reversal_type: 'refunded' }
  };
  const ledger = {
    asServiceRole: {
      entities: {
        RevenueEvent: {
          list: async (_sort, limit = 50, offset = 0) => [paid, reversal].slice(offset, offset + limit)
        }
      }
    }
  };

  const read = await readBase44RevenueReversals(ledger, getRevenueConfigFromEnv());

  assert.equal(read.settled_captures.length, 1);
  assert.equal(read.settled_captures[0].capture_id, CAPTURE);
  assert.equal(read.settled_captures[0].settled_at, settledAt, 'the audit can place the payout in time');
  assert.equal(read.records.length, 1, 'the later refund is read');
});

test('a block followed by a successful settlement is closed, not left open', async t => {
  stubGateDependencies(t);
  useBlockLog(t);

  const refused = fakeBase44(revenueRow({
    verification_proof: {
      type: 'autonomous_execution',
      psp_id: 'PROOF_1767462283250',
      amount: 19,
      currency: 'USD'
    }
  }));
  const first = await applyPayoutItemUpdate(refused.base44, payoutUpdate());
  assert.equal(first.revenueUpdated, false);

  useRegistry(t, [CAPTURE]);
  const settled = fakeBase44(revenueRow({ paypal_capture_id: CAPTURE }));
  const second = await applyPayoutItemUpdate(settled.base44, payoutUpdate());
  assert.equal(second.revenueUpdated, true);

  const log = readSettlementBlocks(process.cwd(), { env: process.env });
  assert.equal(log.records.length, 2, 'both lines are kept as history');
  assert.equal(log.records[1].outcome, 'settled');
  assert.equal(log.records[1].revenue_event_id, 'rev-1');
  assert.deepEqual(openSettlementBlocks(log.records), []);
});

test('a successful payout item must match the amount, currency and batch the gate authorised', async t => {
  stubGateDependencies(t);
  const logFile = useBlockLog(t);
  useRegistry(t, [CAPTURE]);

  const scenarios = [
    {
      name: 'a partial amount',
      item: { amount: 1 },
      row: {},
      reason: 'payout_amount_mismatch'
    },
    {
      name: 'another currency',
      item: { currency: 'EUR' },
      row: {},
      reason: 'payout_currency_mismatch'
    },
    {
      name: 'another batch',
      item: { batch_id: 'BATCH-2' },
      row: { payout_batch_id: 'BATCH-1' },
      reason: 'payout_batch_mismatch'
    },
    {
      name: 'the same transfer',
      item: { batch_id: 'BATCH-1' },
      row: { payout_batch_id: 'BATCH-1' },
      reason: null
    }
  ];

  for (const scenario of scenarios) {
    const { base44, revenueUpdates } = fakeBase44(
      revenueRow({ paypal_capture_id: CAPTURE }, scenario.row),
      scenario.item
    );

    const result = await applyPayoutItemUpdate(base44, payoutUpdate());

    if (scenario.reason) {
      assert.equal(result.revenueUpdated, false, `${scenario.name} must not settle the row`);
      assert.equal(result.revenueSettlement.reason, scenario.reason, scenario.name);
      assert.deepEqual(revenueUpdates, [], `${scenario.name} must write nothing to the revenue row`);
    } else {
      assert.equal(result.revenueUpdated, true, `${scenario.name} settles the row`);
      assert.equal(revenueUpdates.length, 1);
      assert.equal(revenueUpdates[0].patch.status, 'paid_out');
      assert.equal(revenueUpdates[0].patch.payout_batch_id, 'BATCH-1');
    }
  }

  const log = readSettlementBlocks(process.cwd(), { env: process.env });
  assert.equal(log.path, logFile);
  assert.deepEqual(
    log.records.filter(record => record.outcome === 'blocked').map(record => record.reason),
    ['payout_amount_mismatch', 'payout_currency_mismatch', 'payout_batch_mismatch'],
    'every mismatch is recorded where the audit reads it'
  );
  assert.equal(log.records.at(-1).outcome, 'settled', 'the matching item closes the last block');
});
