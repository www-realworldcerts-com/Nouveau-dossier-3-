import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
process.env.SETTLEMENT_BLOCK_LOG = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-sync-')),
    'settlement-blocks.ndjson'
);

import { syncPayPalBatchToLedger } from '../src/providers/paypal/ledger-sync.mjs';
import { EvidenceIntegrityChain } from '../src/real/evidence-integrity.mjs';
import { MoneyMovedGate } from '../src/real/money-moved-gate.mjs';

const OWNER_EMAIL = 'younestsouli2019@gmail.com';

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body),
        json: async () => body
    };
}

function fakeBase44() {
    const revenueUpdates = [];
    const batch = {
        id: 'pb-1',
        batch_id: 'BATCH-1',
        paypal_payout_batch_id: 'PAYPAL-BATCH-1',
        status: 'processing'
    };
    const item = {
        id: 'pi-1',
        item_id: 'ITEM-1',
        batch_id: 'BATCH-1',
        status: 'processing',
        amount: 30,
        currency: 'USD',
        revenue_event_id: 'rev-1',
        // No transaction id: the proof-of-funds lookup is tested where it
        // lives, so this test exercises the settlement write itself.
        transaction_id: null
    };
    const revenue = {
        id: 'rev-1',
        status: 'VERIFIED',
        amount: 30,
        currency: 'USD',
        metadata: {},
        created_date: '2026-11-20T10:00:00.000Z'
    };
    return {
        revenueUpdates,
        base44: {
            asServiceRole: {
                entities: {
                    PayoutBatch: {
                        filter: async () => [batch],
                        update: async (id, patch) => ({ ...batch, id, ...patch })
                    },
                    PayoutItem: {
                        filter: async () => [item],
                        update: async (id, patch) => ({ ...item, id, ...patch })
                    },
                    RevenueEvent: {
                        filter: async () => [revenue],
                        update: async (id, patch) => {
                            revenueUpdates.push({ id, patch });
                            return { ...revenue, id, ...patch };
                        }
                    }
                }
            }
        }
    };
}

test('the batch sync stamps settled_at and the batch id on a paid revenue row', async t => {
    const { base44, revenueUpdates } = fakeBase44();
    const originalFetch = globalThis.fetch;
    const savedChain = EvidenceIntegrityChain.addBlock;
    const savedGate = MoneyMovedGate.assertMoneyMoved;

    globalThis.fetch = async url => {
        const href = String(url);
        if (href.includes('/v1/oauth2/token')) {
            return jsonResponse({ access_token: 'token', expires_in: 3600 });
        }
        if (href.includes('/v1/payments/payouts/PAYPAL-BATCH-1')) {
            return jsonResponse({
                batch_header: { batch_status: 'SUCCESS' },
                items: [{
                    transaction_status: 'SUCCESS',
                    time_processed: '2026-11-22T10:00:00.000Z',
                    payout_item: {
                        sender_item_id: 'ITEM-1',
                        receiver: OWNER_EMAIL,
                        amount: { value: '30.00', currency: 'USD' }
                    }
                }]
            });
        }
        throw new Error(`unexpected fetch: ${href}`);
    };
    EvidenceIntegrityChain.addBlock = async (eventId, proof) => ({ eventId, proof });
    MoneyMovedGate.assertMoneyMoved = async () => true;
    t.after(() => {
        globalThis.fetch = originalFetch;
        EvidenceIntegrityChain.addBlock = savedChain;
        MoneyMovedGate.assertMoneyMoved = savedGate;
    });

    const result = await syncPayPalBatchToLedger(base44, { batchId: 'BATCH-1' });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mappedStatus, 'completed');
    assert.equal(revenueUpdates.length, 1, 'the paid row is updated once');

    const patch = revenueUpdates[0].patch;
    assert.equal(patch.status, 'paid_out');
    assert.equal(typeof patch.settled_at, 'string', 'the row records when the payout was stamped');
    assert.ok(Number.isFinite(Date.parse(patch.settled_at)), 'settled_at is a real timestamp');
    assert.equal(patch.payout_batch_id, 'BATCH-1', 'the row names the batch that paid it');

    const reported = result.updates.revenues[0];
    assert.equal(reported.settled_at, patch.settled_at);
    assert.equal(reported.payout_batch_id, 'BATCH-1');
});
