import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    REVERSAL_SCAN_MARGIN_MS,
    authorizeRevenueSettlement,
    readReversalTotals,
    settlementEvidenceProof,
    verificationProofCurrency
} from '../src/base44-revenue.mjs';
import { revenueVerificationProof } from '../src/real/revenue-verification.mjs';
import { EvidenceIntegrityChain } from '../src/real/evidence-integrity.mjs';
import { MoneyMovedGate } from '../src/real/money-moved-gate.mjs';
import { RedressEngine } from '../src/resilience/redress.mjs';

// These cases are about the ledger and the gate's own authorisation decisions,
// and PayPal is not configured in an offline suite, so the provider capture
// check is stubbed. The unconfigured refusal and the acknowledged, reported
// skip are covered in test/money-moved-gate.test.mjs.
MoneyMovedGate.verifyCapture = async () => ({ ok: true });

// Capture ids in the shape PayPal issues (17 uppercase alphanumerics).
const CAPTURE = '5O190127TN364715T';
const OTHER_CAPTURE = '5O190127TN364715X';

const CFG = {
    entityName: 'RevenueEvent',
    defaultCurrency: 'USD',
    allowNonPositiveAmounts: false,
    fieldMap: {
        amount: 'amount',
        currency: 'currency',
        occurredAt: 'occurred_at',
        source: 'source',
        externalId: 'event_id',
        status: 'status',
        payoutBatchId: 'payout_batch_id',
        eventHash: 'event_hash',
        missionId: 'mission_id',
        missionTitle: 'mission_title',
        agentIds: 'agent_ids',
        metadata: 'metadata'
    }
};

function revenueRow({ metadata = {}, status = 'VERIFIED', amount = 19 } = {}) {
    return {
        id: 'rev-1',
        created_date: '2026-11-20T10:00:00.000Z',
        amount,
        currency: 'USD',
        occurred_at: '2026-11-20T09:59:00.000Z',
        event_id: 'WH-EVENT-0001',
        status,
        metadata
    };
}

function fakeBase44(row, { reversals = [] } = {}) {
    const updates = [];
    const rows = [row, ...reversals].filter(Boolean);
    return {
        updates,
        base44: {
            asServiceRole: {
                entities: {
                    RevenueEvent: {
                        filter: async () => (row ? [row] : []),
                        // The gate reads the held reversals from the same ledger.
                        list: async (_sort = '-created_date', limit = 50, offset = 0) =>
                            rows.slice(offset, offset + limit),
                        update: async (id, patch) => {
                            updates.push({ id, patch });
                            return { id, ...patch };
                        }
                    }
                }
            }
        }
    };
}

/** A refund/reversal row as the webhook writes it: negative, naming the capture. */
function reversalRow({
    amount = 19,
    capture = CAPTURE,
    type = 'refunded',
    currency = 'USD',
    eventId = `refund_${capture}`,
    refundId = null,
    disputeId = null
} = {}) {
    return {
        id: `rev-${type}-${amount}`,
        created_date: '2026-11-21T10:00:00.000Z',
        amount: -amount,
        currency,
        occurred_at: '2026-11-21T09:59:00.000Z',
        event_id: eventId,
        status: 'VERIFIED',
        metadata: {
            reversal_of: capture,
            reversal_type: type,
            ...(refundId ? { paypal_refund_id: refundId } : {}),
            ...(disputeId ? { paypal_dispute_id: disputeId } : {})
        }
    };
}

/** A correction row: the return it cancels was denied or the dispute won. */
function compensationRow({
    amount = 19,
    capture = CAPTURE,
    type = 'dispute_won',
    currency = 'USD',
    eventId = `dispute_won_${capture}`,
    disputeId = 'PP-D-1',
    refundId = null
} = {}) {
    return {
        id: `comp-${type}-${amount}`,
        created_date: '2026-11-22T10:00:00.000Z',
        amount,
        currency,
        occurred_at: '2026-11-22T09:59:00.000Z',
        event_id: eventId,
        status: 'VERIFIED',
        metadata: {
            reversal_of: capture,
            reversal_type: type,
            ...(refundId ? { paypal_refund_id: refundId } : {}),
            ...(disputeId ? { paypal_dispute_id: disputeId } : {})
        }
    };
}

/**
 * A local reversal ledger, as the webhook writes it before the production one.
 * `REVENUE_LEDGER_DIR` is the directory settlement reads, so the test points it
 * at its own files instead of the repository's ledger.
 */
function useLocalReversals(t, records) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revenue-ledger-'));
    for (const [index, record] of records.entries()) {
        fs.writeFileSync(path.join(dir, `reversal_${index}.json`), JSON.stringify(record), 'utf8');
    }
    const previous = process.env.REVENUE_LEDGER_DIR;
    process.env.REVENUE_LEDGER_DIR = dir;
    t.after(() => {
        if (previous === undefined) delete process.env.REVENUE_LEDGER_DIR;
        else process.env.REVENUE_LEDGER_DIR = previous;
    });
    return dir;
}

/** A reversal row as `applyRevenueReversal` writes it to the local ledger. */
function localReversal({
    amount = 7,
    capture = CAPTURE,
    type = 'refunded',
    eventId = `refund_${CAPTURE}`,
    refundId = null,
    disputeId = null
} = {}) {
    return {
        event_id: eventId,
        amount: -amount,
        currency: 'USD',
        occurred_at: '2026-11-21T09:59:00.000Z',
        source: 'paypal',
        status: type,
        reversal_of: capture,
        metadata: {
            reversal_of: capture,
            reversal_type: type,
            ...(refundId ? { paypal_refund_id: refundId } : {}),
            ...(disputeId ? { paypal_dispute_id: disputeId } : {})
        },
        created_at: '2026-11-21T10:00:00.000Z'
    };
}

/**
 * The chain is a filesystem concern, tested where it lives. `bound` is what a
 * capture's ingest wrote: settlement reads that block, it never writes one.
 */
function stubChain(t, bound = null) {
    const saved = {
        fetch: EvidenceIntegrityChain.fetchBlockForEvent,
        add: EvidenceIntegrityChain.addBlock,
        assert: EvidenceIntegrityChain.assertEventBound,
        allowed: RedressEngine.prototype.isSettlementAllowed
    };
    const blocks = bound ? [bound] : [];
    EvidenceIntegrityChain.fetchBlockForEvent = async eventId => blocks.find(block => block.eventId === eventId) ?? null;
    EvidenceIntegrityChain.addBlock = async (eventId, proof) => {
        blocks.push({ eventId, proof });
        return { eventId, proof };
    };
    EvidenceIntegrityChain.assertEventBound = async () => true;
    RedressEngine.prototype.isSettlementAllowed = () => true;
    t.after(() => {
        EvidenceIntegrityChain.fetchBlockForEvent = saved.fetch;
        EvidenceIntegrityChain.addBlock = saved.add;
        EvidenceIntegrityChain.assertEventBound = saved.assert;
        RedressEngine.prototype.isSettlementAllowed = saved.allowed;
    });
    return blocks;
}

/** A registry that has received verified webhooks for these ids. */
function useRegistry(t, ids, { amount = null, currency = 'USD' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revenue-settlement-'));
    const file = path.join(dir, 'verified-webhooks.ndjson');
    const entry = id => JSON.stringify({
        provider: 'paypal',
        psp_id: id,
        ...(Number.isFinite(amount) ? { amount, currency } : {})
    });
    fs.writeFileSync(file, ids.map(entry).join('\n') + '\n', 'utf8');
    const previous = process.env.PSP_WEBHOOK_REGISTRY_FILE;
    process.env.PSP_WEBHOOK_REGISTRY_FILE = file;
    t.after(() => {
        if (previous === undefined) delete process.env.PSP_WEBHOOK_REGISTRY_FILE;
        else process.env.PSP_WEBHOOK_REGISTRY_FILE = previous;
    });
}

test('a row whose only proof is self-issued is refused before the gate', async t => {
    const blocks = stubChain(t);
    const { base44, updates } = fakeBase44(revenueRow({
        metadata: {
            verification_proof: {
                type: 'autonomous_execution',
                psp_id: 'PROOF_1767462283250',
                amount: 19,
                currency: 'USD'
            }
        }
    }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'self_issued_proof');
    assert.equal(result.psp_id, 'PROOF_1767462283250');
    assert.deepEqual(updates, [], 'nothing may be written for an unproven row');
    assert.deepEqual(blocks, [], 'no evidence block is bound to an unproven row');
});

test('a row with no provider id at all is refused', async t => {
    stubChain(t);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: {} }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_provider_transaction_id');
    assert.deepEqual(updates, []);
});

/** The block a capture's ingest binds for this row. */
const BOUND_EVIDENCE = {
    eventId: 'rev-1',
    proof: {
        type: 'psp_transaction_id',
        psp_id: CAPTURE,
        amount: 19,
        currency: 'USD',
        timestamp: '2026-11-20T09:59:00.000Z'
    }
};

test('a provider-backed row whose evidence was bound at ingest is approved', async t => {
    const blocks = stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.provider, 'paypal');
    assert.equal(result.psp_id, CAPTURE);
    assert.equal(result.evidence, 'paypal_capture_id');
    assert.equal(result.amount, 19, 'an approval names the amount it verified');
    assert.equal(result.currency, 'USD', 'an approval names the currency it verified');
    assert.equal(blocks.length, 1, 'settlement reads the ingest block; it does not chain another');
    assert.equal(blocks[0], BOUND_EVIDENCE);
});

test('a capture refunded before settlement is refused instead of paid gross', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [reversalRow({ amount: 19 })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'refunded_before_settlement');
    assert.match(result.detail, /1 reversal row\(s\) already returned 19 USD of the 19 USD capture/);
    assert.deepEqual(updates, [], 'nothing is written for money the buyer already has back');
});

test('a supplied reversal map serves every row without reading the ledger', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));
    // A batch reads the ledger once. If the gate reads it again per row, this
    // fake fails the test instead of quietly scanning everything twice.
    base44.asServiceRole.entities.RevenueEvent.list = async () => {
        throw new Error('the ledger must not be re-read when totals are supplied');
    };
    const reversalTotals = new Map([[CAPTURE, { total: 7, count: 1, currencies: ['USD'] }]]);

    const result = await authorizeRevenueSettlement(base44, CFG, {
        revenueEventId: 'rev-1',
        reversalTotals
    });

    assert.equal(result.ok, true);
    assert.equal(result.amount, 12);
    assert.equal(result.reversed_amount, 7);
});

test('reversals that exceed the capture are refused and raised, never paid negative', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [reversalRow({ amount: 25 })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'reversals_exceed_capture');
    assert.match(result.detail, /returned 25 USD of the 19 USD capture/);
    assert.ok(result.finding, 'the broken reversal total is raised, not only refused');
    assert.equal(result.finding.code, 'REVENUE_REVERSALS_EXCEED_CAPTURE');
    assert.equal(result.finding.severity, 'critical');
    assert.equal(result.finding.evidence.capture_id, CAPTURE);
    assert.equal(result.finding.evidence.gross_amount, 19);
    assert.equal(result.finding.evidence.reversed_amount, 25);
    assert.deepEqual(updates, [], 'no negative payout is written');
});

test('a supplied reversal map still refuses a fully returned capture', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, {
        revenueEventId: 'rev-1',
        reversalTotals: new Map([[CAPTURE, { total: 19, count: 1 }]])
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'refunded_before_settlement');
    assert.deepEqual(updates, []);
});

test('a capture another row already settled is refused by the batch facts', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, {
        revenueEventId: 'rev-1',
        reversalTotals: new Map(),
        settledCaptures: new Set([CAPTURE])
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'capture_already_settled');
    assert.match(result.detail, /one provider capture pays once/);
    assert.deepEqual(updates, [], 'a capture that already paid is not paid again');
});

test('a row whose capture another ledger row already paid is refused', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    // The sibling was settled in an earlier cycle; this row still says VERIFIED.
    const sibling = {
        ...revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        id: 'rev-1-paid',
        status: 'paid_out'
    };
    const { base44, updates } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [sibling] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'capture_already_settled');
    assert.deepEqual(updates, []);
});

test('one ledger scan totals the reversals of every capture', async t => {
    const rows = [
        reversalRow({ amount: 7 }),
        reversalRow({ amount: 3, type: 'reversed' }),
        reversalRow({ amount: 5, capture: CAPTURE }),
        reversalRow({ amount: 9, capture: OTHER_CAPTURE }),
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } })
    ];
    let listCalls = 0;
    const base44 = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    list: async (_sort, limit, offset) => {
                        listCalls += 1;
                        return rows.slice(offset, offset + limit);
                    }
                }
            }
        }
    };

    const { totals, scanned } = await readReversalTotals(base44, CFG);

    assert.equal(listCalls, 1, 'the whole ledger is read in one pass');
    assert.equal(scanned, rows.length);
    assert.deepEqual(totals.get(CAPTURE), { total: 15, count: 3, currencies: ['USD'] });
    assert.deepEqual(totals.get(OTHER_CAPTURE), { total: 9, count: 1, currencies: ['USD'] });
});

test('a late-written reversal is still counted when the scan is bounded by the capture', async () => {
    const captureCreated = Date.now() - 40 * 86400000;
    const rows = [
        // Recorded a moment ago for a capture forty days old: a reversal row is
        // written after the capture, so a created_date bound still keeps it.
        { ...reversalRow({ amount: 7 }), created_date: new Date(Date.now() - 3600000).toISOString() },
        // The ledger's tail is far older than the bound; it cannot name this
        // capture and does not need reading.
        ...Array.from({ length: 1200 }, (_, i) => ({
            id: `old-row-${i}`,
            amount: 5,
            currency: 'USD',
            status: 'VERIFIED',
            created_date: new Date(captureCreated - 20 * 86400000 - i * 1000).toISOString(),
            metadata: {}
        }))
    ];
    let listCalls = 0;
    const base44 = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    list: async (_sort, limit = 50, offset = 0) => {
                        listCalls += 1;
                        return rows.slice(offset, offset + limit);
                    }
                }
            }
        }
    };

    const { totals } = await readReversalTotals(base44, CFG, {
        notBefore: new Date(captureCreated - REVERSAL_SCAN_MARGIN_MS).toISOString()
    });

    assert.equal(totals.get(CAPTURE).total, 7, 'the late row is still a reversal of this capture');
    assert.ok(listCalls <= 2, `the bounded scan read ${listCalls} pages instead of the whole ledger`);
});

test('a reversal past the old row cap is still found instead of freezing every payout', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const filler = Array.from({ length: 5200 }, (_, i) => ({
        id: `filled-${i}`,
        amount: 5,
        currency: 'USD',
        status: 'VERIFIED',
        metadata: {}
    }));
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [...filler, reversalRow({ amount: 7 })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, 'a long ledger is read to its end, not treated as unprovable');
    assert.equal(result.amount, 12);
    assert.equal(result.reversed_amount, 7);
});

test('a partly refunded capture is authorised only for the net remainder', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        {
            reversals: [
                reversalRow({ amount: 7 }),
                // Another capture's refund is not money that came back from this sale.
                reversalRow({ amount: 19, capture: OTHER_CAPTURE, type: 'reversed' })
            ]
        }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.amount, 12, 'the payout covers what is left after the refund');
    assert.equal(result.gross_amount, 19);
    assert.equal(result.reversed_amount, 7);
    assert.equal(result.currency, 'USD');
});

test('a reversal recorded in another currency is refused, not netted', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [reversalRow({ amount: 7, currency: 'EUR' })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'reversal_currency_mismatch');
    assert.match(result.detail, /recorded in EUR/);
    assert.match(result.detail, /the capture is USD/);
    assert.deepEqual(updates, [], 'nothing is written against an amount nobody can prove');
});

test('a batch totals map carries a foreign reversal currency to the gate', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));
    base44.asServiceRole.entities.RevenueEvent.list = async () => {
        throw new Error('the ledger must not be re-read when totals are supplied');
    };

    const result = await authorizeRevenueSettlement(base44, CFG, {
        revenueEventId: 'rev-1',
        reversalTotals: new Map([[CAPTURE, { total: 7, count: 1, currencies: ['EUR'] }]])
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'reversal_currency_mismatch');
});

test('a reversal in the capture currency is still netted', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [reversalRow({ amount: 7, type: 'disputed' })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.amount, 12);
    assert.equal(result.reversed_amount, 7);
});

test('a row with no bound evidence is refused instead of binding it at payout time', async t => {
    const blocks = stubChain(t);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'settlement_evidence_missing');
    assert.equal(result.psp_id, CAPTURE);
    assert.deepEqual(blocks, [], 'the proof is not reconstructed when the money is about to move');
    assert.deepEqual(updates, [], 'nothing may be written for an unbound row');
});

test('bound evidence that disagrees with the row is refused as a mismatch', async t => {
    stubChain(t, { ...BOUND_EVIDENCE, proof: { ...BOUND_EVIDENCE.proof, amount: 25 } });
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'settlement_evidence_mismatch');
    assert.match(result.detail, /bound evidence .* 25 USD does not match .* 19 USD/);
    assert.deepEqual(updates, []);
});

test('a row claiming more than the verified webhook recorded is refused', async t => {
    // The block and the row agree with each other at 19; the provider says 42
    // arrived at this capture id. Agreement with the block is not agreement with
    // the money, so the row is refused before its block is trusted.
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE], { amount: 42, currency: 'USD' });
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'provider_amount_mismatch');
    assert.match(result.detail, /recorded 42 USD, the row claims 19 USD/);
    assert.deepEqual(updates, []);
});

test('a row whose proof verified another currency is refused', async t => {
    // Every other gate agrees: the block was bound at ingest and the registry
    // knows the capture. The row still says USD while its proof verified EUR,
    // so writing paid_out would record euros as dollars.
    const blocks = stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({
        metadata: {
            paypal_capture_id: CAPTURE,
            verification_proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'EUR' }
        }
    }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'provider_currency_mismatch');
    assert.equal(result.psp_id, CAPTURE);
    assert.match(result.detail, /proof records EUR, the row records USD/);
    assert.deepEqual(updates, [], 'nothing may be written when the proof disagrees');
    assert.equal(blocks.length, 1, 'no settlement block is written by the gate');
});

test('a row whose proof verified the same currency is approved', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(revenueRow({
        metadata: {
            paypal_capture_id: CAPTURE,
            verification_proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'USD' }
        }
    }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.psp_id, CAPTURE);
});

test('a proof that names no currency does not block settlement', async t => {
    // Older captures were bound without a currency on the proof; that is a
    // missing field, not a disagreement with the row.
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const { base44 } = fakeBase44(revenueRow({
        metadata: {
            paypal_capture_id: CAPTURE,
            verification_proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19 }
        }
    }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.psp_id, CAPTURE);
});

test('a provider-backed row whose verified amount matches is approved', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE], { amount: 19, currency: 'USD' });
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true);
    assert.equal(result.psp_id, CAPTURE);
});

test('a provider-shaped id no verified webhook named is refused by the gate', async t => {
    // Bound at ingest, as any real capture is: the refusal under test is the
    // gate's registry check, not missing evidence.
    stubChain(t, { ...BOUND_EVIDENCE, proof: { ...BOUND_EVIDENCE.proof, psp_id: OTHER_CAPTURE } });
    useRegistry(t, [CAPTURE]);
    const { base44, updates } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: OTHER_CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'gate_refused');
    assert.match(result.error, /psp_confirmation_missing/);
    assert.deepEqual(updates, []);
});

test('a Base44 client that throws is reported as a refusal, not an exception', async t => {
    stubChain(t);
    const base44 = {
        get asServiceRole() {
            throw new Error('base44_unavailable');
        }
    };

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'gate_error');
    assert.match(result.error, /base44_unavailable/);
});

test('a missing revenue row is refused instead of authorised', async t => {
    stubChain(t);
    const { base44, updates } = fakeBase44(null);

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-missing' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'revenue_event_not_found');
    assert.deepEqual(updates, []);
});

// ============================================================================
// ONE PROOF PRECEDENCE
// ============================================================================

test('the two places a row can carry its proof resolve in one order', () => {
    // Ingest writes the proof into metadata; older rows carry it at the top
    // level. Metadata is what every path reads first.
    const metadataProof = { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'USD' };
    const topLevelProof = { type: 'psp_transaction_id', psp_id: OTHER_CAPTURE, amount: 25, currency: 'EUR' };
    const both = { metadata: { verification_proof: metadataProof }, verification_proof: topLevelProof };

    assert.deepEqual(revenueVerificationProof(both), metadataProof);
    assert.equal(verificationProofCurrency(both), 'USD', 'the daemon judges the same proof the gate does');
    assert.equal(settlementEvidenceProof({ amount: 19, currency: 'USD', ...both }).proof.psp_id, CAPTURE);

    const legacy = { verification_proof: topLevelProof };
    assert.deepEqual(revenueVerificationProof(legacy), topLevelProof, 'the top-level field is the fallback');
    assert.equal(verificationProofCurrency(legacy), 'EUR');

    assert.equal(revenueVerificationProof({}), null);
});

test('the gate approves on the metadata proof when a stale top-level proof disagrees', async t => {
    // The row currency is USD and the metadata proof (what ingest wrote) says
    // USD. The top-level proof is a stale EUR record that must not be read.
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const row = revenueRow({
        metadata: {
            paypal_capture_id: CAPTURE,
            verification_proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'USD' }
        }
    });
    row.verification_proof = { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'EUR' };
    const { base44 } = fakeBase44(row);

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.psp_id, CAPTURE);
});

test('the gate refuses on the metadata proof even when the top-level proof agrees', async t => {
    // The reverse pair: the node that used to win the file says USD. The proof
    // ingest wrote says EUR, so paying it as dollars would be wrong.
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    const row = revenueRow({
        metadata: {
            paypal_capture_id: CAPTURE,
            verification_proof: { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'EUR' }
        }
    });
    row.verification_proof = { type: 'psp_transaction_id', psp_id: CAPTURE, amount: 19, currency: 'USD' };
    const { base44, updates } = fakeBase44(row);

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'provider_currency_mismatch');
    assert.match(result.detail, /proof records EUR, the row records USD/);
    assert.deepEqual(updates, [], 'nothing may be written from the ignored proof');
});

test('a refund only the local ledger recorded still reduces what may be paid', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    // The webhook wrote the local reversal; its production write failed, so the
    // Base44 ledger has no reversal at all.
    useLocalReversals(t, [localReversal({ amount: 7 })]);
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.reversed_amount, 7, 'the local refund is money that already came back');
    assert.equal(result.amount, 12, 'only the unreturned remainder may be paid');
});

test('a dispute won restores the capture it had subtracted', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    // The dispute subtracted the capture when it was created; the resolution in
    // our favour is the positive row that cancels it, keyed to the same dispute.
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        {
            reversals: [
                reversalRow({
                    amount: 19,
                    type: 'disputed',
                    eventId: 'DISPUTE_CREATED',
                    disputeId: 'PP-D-1'
                }),
                compensationRow({ amount: 19, type: 'dispute_won', disputeId: 'PP-D-1' })
            ]
        }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.reversed_amount, 0, 'the won dispute cancels the return, not adds to it');
    assert.equal(result.amount, 19, 'the capture is paid whole again');
});

test('a refund recorded in both ledgers is netted once', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    // The normal path: the same reversal is in the local ledger and in Base44.
    useLocalReversals(t, [localReversal({ amount: 7 })]);
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [reversalRow({ amount: 7 })] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.reversed_amount, 7, 'the same refund is one return, not two');
    assert.equal(result.amount, 12);
});

test('the same refund under two event ids is netted once by its refund id', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    // The local copy and the production row name the same provider refund, but
    // each was written under its own event id.
    useLocalReversals(t, [
        localReversal({ amount: 7, eventId: 'REFUND-local-copy', refundId: 'REF-1' })
    ]);
    const production = reversalRow({
        amount: 7,
        eventId: 'WH-REFUND-copy',
        refundId: 'REF-1'
    });
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [production] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.reversed_amount, 7, 'one provider refund is one return, not two');
    assert.equal(result.amount, 12);
});

test('the same dispute under two event ids is netted once by its dispute id', async t => {
    stubChain(t, BOUND_EVIDENCE);
    useRegistry(t, [CAPTURE]);
    useLocalReversals(t, [
        localReversal({
            amount: 7,
            type: 'disputed',
            eventId: 'DISPUTE-local-copy',
            refundId: null,
            disputeId: 'PP-D-1'
        })
    ]);
    const production = reversalRow({
        amount: 7,
        type: 'disputed',
        eventId: 'WH-DISPUTE-copy',
        refundId: null,
        disputeId: 'PP-D-1'
    });
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        { reversals: [production] }
    );

    const result = await authorizeRevenueSettlement(base44, CFG, { revenueEventId: 'rev-1' });

    assert.equal(result.ok, true, result.detail);
    assert.equal(result.reversed_amount, 7, 'one provider dispute is one return, not two');
    assert.equal(result.amount, 12);
});

test('the batch totals include a refund only the local ledger recorded', async t => {
    useLocalReversals(t, [localReversal({ amount: 7 })]);
    const { base44 } = fakeBase44(revenueRow({ metadata: { paypal_capture_id: CAPTURE } }));

    const { totals } = await readReversalTotals(base44, CFG);

    assert.deepEqual(totals.get(CAPTURE), { total: 7, count: 1, currencies: ['USD'] });
});

test('the batch totals net one refund and one dispute written under two event ids', async t => {
    // The same refund and the same dispute each reached the production ledger
    // twice, under two event ids but one provider identity, so the batch a
    // hundred claims read must net them once just as the gate does for one.
    const { base44 } = fakeBase44(
        revenueRow({ metadata: { paypal_capture_id: CAPTURE } }),
        {
            reversals: [
                reversalRow({ amount: 7, refundId: 'REF-1', eventId: 'WH-REFUND-A' }),
                reversalRow({ amount: 7, refundId: 'REF-1', eventId: 'WH-REFUND-B' }),
                reversalRow({
                    amount: 7,
                    type: 'disputed',
                    refundId: null,
                    disputeId: 'PP-D-1',
                    eventId: 'WH-DISPUTE-A'
                }),
                reversalRow({
                    amount: 7,
                    type: 'disputed',
                    refundId: null,
                    disputeId: 'PP-D-1',
                    eventId: 'WH-DISPUTE-B'
                })
            ]
        }
    );

    const { totals } = await readReversalTotals(base44, CFG);

    assert.deepEqual(totals.get(CAPTURE), {
        total: 14,
        count: 2,
        currencies: ['USD']
    });
});
