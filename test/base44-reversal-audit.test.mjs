import assert from 'node:assert/strict';
import test from 'node:test';

import { readBase44RevenueReversals } from '../src/base44-revenue.mjs';
import { detectSilentFailures, mergeRevenueReversals } from '../src/resilience/silent-failure.mjs';

const NOW = new Date('2026-11-22T10:00:00Z');
const DAY = 86400000;
const CAPTURE = '5O190127TN364715T';

const CFG = {
    entityName: 'RevenueEvent',
    defaultCurrency: 'USD',
    allowNonPositiveAmounts: false,
    fieldMap: {
        amount: 'amount',
        currency: 'currency',
        occurredAt: 'occurred_at',
        externalId: 'event_id',
        status: 'status',
        payoutBatchId: 'payout_batch_id',
        metadata: 'metadata'
    }
};

/** A Base44 client whose RevenueEvent.list serves these rows, newest first. */
function fakeBase44(rows) {
    const calls = [];
    return {
        calls,
        base44: {
            asServiceRole: {
                entities: {
                    RevenueEvent: {
                        list: async (order, limit, offset) => {
                            calls.push({ order, limit, offset });
                            return rows.slice(offset, offset + limit);
                        }
                    }
                }
            }
        }
    };
}

/** A negative Base44 row as `createBase44RevenueReversal` writes it. */
function base44Reversal(overrides = {}) {
    const capture = overrides.capture ?? CAPTURE;
    const type = overrides.type ?? 'refunded';
    return {
        id: overrides.id ?? 'rev-row-1',
        amount: overrides.amount ?? -19,
        currency: 'USD',
        occurred_at: overrides.occurred_at ?? new Date(NOW.getTime() - DAY).toISOString(),
        event_id: overrides.event_id ?? `${type}_${capture}`,
        // A reversal row is VERIFIED because its capture id is provider evidence.
        status: 'VERIFIED',
        metadata: {
            psp_transaction_id: capture,
            reversal_of: capture,
            reversal_type: type,
            paypal_refund_id: 'REF-1'
        }
    };
}

/** A capture row the settlement daemon marked paid, with the batch that paid it. */
function settledCapture(overrides = {}) {
    return {
        ...base44Capture(),
        id: 'rev-row-settled',
        status: 'paid_out',
        payout_batch_id: 'BATCH-77',
        settled_at: new Date(NOW.getTime() - 2 * DAY).toISOString(),
        ...overrides
    };
}

/** A capture row: revenue, but not a reversal. */
function base44Capture() {
    return {
        id: 'rev-row-capture',
        amount: 19,
        currency: 'USD',
        occurred_at: new Date(NOW.getTime() - 2 * DAY).toISOString(),
        event_id: 'CAPTURE-EVENT-1',
        status: 'VERIFIED',
        metadata: { paypal_capture_id: CAPTURE }
    };
}

function deliveredLine() {
    return {
        timestamp: new Date(NOW.getTime() - 2 * DAY).toISOString(),
        order_id: 'ORD-DELIVERED',
        product: 'CBE practice tests',
        status: 'DELIVERED',
        capture_id: CAPTURE
    };
}

function cleanOptions(overrides = {}) {
    return {
        now: NOW,
        heartbeat: { status: 'ok', at: new Date(NOW.getTime() - 60000).toISOString(), ok: true },
        revenue: { last_activity_at: new Date(NOW.getTime() - DAY).toISOString(), sources: [] },
        procurement: [],
        fulfillment: [],
        silentCatches: { count: 0, samples: [] },
        auditLatest: new Date(NOW.getTime() - DAY).toISOString(),
        tickMonotony: { samples: 0, duplicate_rate: 0 },
        ...overrides
    };
}

test('a Base44 reversal row is read in the shape the audit joins on', async () => {
    const { base44 } = fakeBase44([base44Reversal(), base44Capture()]);

    const read = await readBase44RevenueReversals(base44, CFG, { since: new Date(NOW.getTime() - 30 * DAY).toISOString() });

    assert.equal(read.records.length, 1, 'the capture row is not a reversal');
    assert.deepEqual(read.settled_captures, [], 'an unsettled capture is not reported as paid');
    const [entry] = read.records;
    assert.equal(entry.file, 'base44:rev-row-1');
    assert.equal(entry.source, 'base44');
    assert.equal(entry.record.reversal_of, CAPTURE);
    assert.equal(entry.record.status, 'refunded', 'status carries the reversal kind, not the ledger column');
    assert.equal(entry.record.ledger_status, 'VERIFIED');
    assert.equal(entry.record.amount, -19);
    assert.equal(entry.record.event_id, `refunded_${CAPTURE}`);
    assert.equal(entry.record.paypal_refund_id, 'REF-1');
});

test('a reversal older than the audit window is not returned', async () => {
    const old = base44Reversal({ occurred_at: new Date(NOW.getTime() - 60 * DAY).toISOString() });
    const { base44 } = fakeBase44([old]);

    const read = await readBase44RevenueReversals(base44, CFG, { since: new Date(NOW.getTime() - 30 * DAY).toISOString() });

    assert.equal(read.records.length, 0);
});

test('a reversal past the old 5,000-row cap is read, not hidden by the cap', async () => {
    const fillers = Array.from({ length: 5200 }, (_, i) => ({
        ...base44Capture(),
        id: `rev-row-filler-${i}`,
        event_id: `CAPTURE-FILLER-${i}`
    }));
    const { base44, calls } = fakeBase44([...fillers, base44Reversal({ id: 'rev-row-old' })]);

    const read = await readBase44RevenueReversals(base44, CFG);

    assert.equal(read.scanned, 5201);
    assert.ok(calls.length > 1, 'the reader paged the ledger instead of reading one capped page');
    assert.equal(read.records.length, 1);
    assert.equal(read.records[0].file, 'base44:rev-row-old');
    assert.equal(read.records[0].record.reversal_of, CAPTURE);
});

test('the audit stops paging before rows older than its window', async () => {
    const { base44, calls } = fakeBase44([
        base44Reversal({ id: 'rev-row-in-window' }),
        // Rows older than the window cannot hold a reversal inside it, so the
        // hourly audit must not read this tail.
        ...Array.from({ length: 1200 }, (_, i) => ({
            ...base44Capture(),
            id: `rev-row-old-${i}`,
            created_date: new Date(NOW.getTime() - 90 * DAY - i).toISOString(),
            occurred_at: new Date(NOW.getTime() - 90 * DAY).toISOString()
        }))
    ]);

    const read = await readBase44RevenueReversals(base44, CFG, {
        since: new Date(NOW.getTime() - 30 * DAY).toISOString()
    });

    assert.equal(read.records.length, 1);
    assert.equal(read.records[0].file, 'base44:rev-row-in-window');
    assert.ok(calls.length <= 2, `the bounded audit read ${calls.length} pages instead of the whole ledger`);
});

test('a reversal on a paid-out capture is a finding naming its batch and amount', async () => {
    const { base44 } = fakeBase44([
        base44Reversal({ id: 'rev-row-late', amount: 7 }),
        settledCapture()
    ]);

    const read = await readBase44RevenueReversals(base44, CFG);
    assert.equal(read.settled_captures.length, 1);
    assert.equal(read.settled_captures[0].payout_batch_id, 'BATCH-77');

    const reversals = mergeRevenueReversals([read], { base44: { status: 'ok' } });
    const { findings, evidence } = detectSilentFailures(cleanOptions({ reversals }));

    const finding = findings.find(item => item.code === 'REVENUE_REVERSED_AFTER_SETTLEMENT');
    assert.ok(finding, 'a refund after the payout must be a finding, not only a smaller total');
    assert.equal(finding.evidence.count, 1);
    const [entry] = finding.evidence.reversals;
    assert.equal(entry.capture_id, CAPTURE);
    assert.equal(entry.payout_batch_id, 'BATCH-77');
    assert.equal(entry.amount, 7);
    assert.equal(entry.currency, 'USD');
    assert.match(finding.detail, /BATCH-77, 7 USD/);
    assert.equal(evidence.reversals.reversed_after_settlement, 1);
});

test('a reversal the payout already netted is not reported as returned after it', async () => {
    const { base44 } = fakeBase44([
        base44Reversal({
            id: 'rev-row-early',
            amount: 7,
            occurred_at: new Date(NOW.getTime() - 3 * DAY).toISOString()
        }),
        settledCapture({ settled_at: new Date(NOW.getTime() - DAY).toISOString() })
    ]);

    const read = await readBase44RevenueReversals(base44, CFG);
    const reversals = mergeRevenueReversals([read], { base44: { status: 'ok' } });
    const { findings } = detectSilentFailures(cleanOptions({ reversals }));

    assert.equal(
        findings.some(item => item.code === 'REVENUE_REVERSED_AFTER_SETTLEMENT'),
        false,
        'money already subtracted at settlement did not come back after it'
    );
});

test('a refund after a CSV export counts as returned after settlement', async () => {
    const { base44 } = fakeBase44([
        base44Reversal({ id: 'rev-row-late', amount: 7 }),
        // A manual rail records the export, not settled_at; the batch was
        // committed before the file existed, so the export is a lower bound.
        settledCapture({
            settled_at: null,
            exported_at: new Date(NOW.getTime() - 2 * DAY).toISOString()
        })
    ]);

    const read = await readBase44RevenueReversals(base44, CFG);
    const reversals = mergeRevenueReversals([read], { base44: { status: 'ok' } });
    const { findings } = detectSilentFailures(cleanOptions({ reversals }));

    assert.ok(findings.some(item => item.code === 'REVENUE_REVERSED_AFTER_SETTLEMENT'));
});

test('the same reversal seen in both ledgers is counted once, production first', () => {
    const base44 = {
        directory: 'base44:RevenueEvent',
        records: [{ file: 'base44:rev-row-1', source: 'base44', record: { event_id: `refunded_${CAPTURE}`, reversal_of: CAPTURE, status: 'refunded', amount: -19 } }]
    };
    const local = {
        directory: '/tmp/ledger',
        records: [
            { file: 'reversal_refund_1.json', record: { event_id: `refunded_${CAPTURE}`, reversal_of: CAPTURE, status: 'refunded', amount: -19 } },
            { file: 'reversal_dispute_2.json', record: { event_id: `disputed_${CAPTURE}`, reversal_of: CAPTURE, status: 'disputed', amount: -19 } }
        ]
    };

    const merged = mergeRevenueReversals([base44, local], { base44: { status: 'ok' } });

    assert.equal(merged.records.length, 2, 'the duplicated refund is one row, the dispute is kept');
    assert.equal(merged.records[0].source, 'base44', 'the production row wins over the local copy');
    assert.equal(merged.directory, 'base44:RevenueEvent + /tmp/ledger');
    assert.equal(merged.base44.status, 'ok');
});

test('the same refund disagreeing across ledgers is a critical finding, not a silent first copy', () => {
    const production = {
        directory: 'base44:RevenueEvent',
        records: [{
            file: 'base44:rev-row-1',
            source: 'base44',
            record: {
                event_id: 'REFUND_A',
                reversal_of: CAPTURE,
                status: 'refunded',
                amount: -19,
                currency: 'USD',
                paypal_refund_id: 'REF-1'
            }
        }]
    };
    const local = {
        directory: '/tmp/ledger',
        records: [
            // One provider refund, a different amount from the production row.
            {
                file: 'reversal_refund_1.json',
                record: {
                    event_id: 'REFUND_B',
                    reversal_of: CAPTURE,
                    status: 'refunded',
                    amount: -7,
                    currency: 'USD',
                    metadata: { paypal_refund_id: 'REF-1' }
                }
            },
            // One provider dispute, a different currency.
            {
                file: 'reversal_dispute_1.json',
                record: {
                    event_id: 'DISPUTE_A',
                    reversal_of: CAPTURE,
                    status: 'disputed',
                    amount: -19,
                    currency: 'EUR',
                    metadata: { paypal_dispute_id: 'PP-D-1' }
                }
            },
            {
                file: 'reversal_dispute_2.json',
                record: {
                    event_id: 'DISPUTE_B',
                    reversal_of: CAPTURE,
                    status: 'disputed',
                    amount: -19,
                    currency: 'USD',
                    metadata: { paypal_dispute_id: 'PP-D-1' }
                }
            }
        ]
    };

    const merged = mergeRevenueReversals([production, local], { base44: { status: 'ok' } });

    assert.equal(merged.records.length, 2, 'one row per provider identity is still kept');
    assert.equal(merged.conflicts.length, 2, 'each disagreement is reported');
    const [refund, dispute] = merged.conflicts;
    assert.equal(refund.provider_type, 'refund');
    assert.equal(refund.provider_id, 'REF-1');
    assert.deepEqual(refund.disagreement, ['amount']);
    assert.equal(refund.kept.amount, 19, 'the production copy is the one kept');
    assert.equal(refund.ignored.amount, 7);
    assert.equal(dispute.provider_id, 'PP-D-1');
    assert.deepEqual(dispute.disagreement, ['currency']);
    assert.equal(dispute.kept.currency, 'EUR');
    assert.equal(dispute.ignored.currency, 'USD');

    const { findings } = detectSilentFailures(cleanOptions({ reversals: merged }));
    const finding = findings.find(item => item.code === 'REVENUE_REVERSAL_SOURCE_MISMATCH');

    assert.ok(finding, 'a disagreement between two ledger copies must be an incident');
    assert.equal(finding.severity, 'critical');
    assert.equal(finding.evidence.count, 2);
    assert.match(finding.detail, /refund REF-1 \(19 USD vs 7 USD\)/);
    assert.match(finding.detail, /dispute PP-D-1 \(19 EUR vs 19 USD\)/);
});

test('a Base44-only reversal on a delivered order is the finding', async () => {
    const { base44 } = fakeBase44([base44Reversal()]);
    const read = await readBase44RevenueReversals(base44, CFG);
    const reversals = mergeRevenueReversals([read], {
        base44: { status: 'ok', scanned: read.scanned, reversals: read.records.length }
    });

    const { findings, evidence } = detectSilentFailures(cleanOptions({
        fulfillment: [deliveredLine()],
        reversals
    }));

    const finding = findings.find(item => item.code === 'REVENUE_REVERSED_AFTER_FULFILLMENT');
    assert.ok(finding, 'a reversal the local ledger never saw must still raise the finding');
    const [order] = finding.evidence.orders;
    assert.equal(order.order_id, 'ORD-DELIVERED');
    assert.equal(order.capture_id, CAPTURE);
    assert.equal(order.reversal_type, 'refunded');
    assert.equal(finding.evidence.base44.status, 'ok');
    assert.equal(evidence.reversals.base44.status, 'ok');
    assert.equal(evidence.reversals.scanned, 1);
});

test('an unavailable Base44 read is visible in the evidence beside a local finding', () => {
    const local = {
        directory: '/tmp/ledger',
        records: [{ file: 'reversal_x.json', record: { event_id: `refunded_${CAPTURE}`, reversal_of: CAPTURE, status: 'refunded', amount: -19, occurred_at: new Date(NOW.getTime() - DAY).toISOString() } }]
    };
    const reversals = mergeRevenueReversals([local], {
        base44: { status: 'unavailable', reason: 'missing_base44_credentials', missing: ['BASE44_APP_ID'] }
    });

    const { findings, evidence } = detectSilentFailures(cleanOptions({
        fulfillment: [deliveredLine()],
        reversals
    }));

    assert.ok(findings.some(item => item.code === 'REVENUE_REVERSED_AFTER_FULFILLMENT'));
    assert.equal(evidence.reversals.base44.reason, 'missing_base44_credentials');
});
