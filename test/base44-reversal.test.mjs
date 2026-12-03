import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A reversal row is provider-backed, so recording one binds its settlement
// evidence. Keep that chain file out of the repository.
process.env.EVIDENCE_CHAIN_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-chain-')),
  'evidence-chain.json'
);

import { createBase44RevenueReversal, getRevenueConfigFromEnv } from '../src/base44-revenue.mjs';
import { mapPayPalWebhookToRevenueReversals } from '../src/paypal-event-mapper.mjs';
import {
    REVENUE_REVERSAL_AMOUNT_INVALID,
    REVENUE_REVERSAL_WITHOUT_CAPTURE
} from '../src/real/ledger/reversals.mjs';

const CAPTURE_ID = '3C679366HH908993F';
const MISSING_CAPTURE_ID = '2GG279541U471931P';
const REFUND_ID = '8AB12345CD678901E';

const cfg = getRevenueConfigFromEnv();

function captureRow(overrides = {}) {
    return {
        id: 'row_capture_1',
        event_id: 'WH-CAPTURE-1',
        amount: 30,
        currency: 'USD',
        occurred_at: '2026-02-01T10:00:00.000Z',
        metadata: { kind: 'client_to_owner', paypal_capture_id: CAPTURE_ID },
        ...overrides
    };
}

function reversal({ captureId = CAPTURE_ID, amount = 30, type = 'refunded' } = {}) {
    return {
        type,
        amount,
        currency: 'USD',
        occurredAt: '2026-02-10T09:00:00.000Z',
        source: 'paypal',
        externalId: `REFUND_${REFUND_ID}`,
        original_capture_id: captureId,
        metadata: { paypal_refund_id: REFUND_ID, paypal_event_type: 'PAYMENT.CAPTURE.REFUNDED' }
    };
}

function stubBase44({ rows = [captureRow()], existing = [] } = {}) {
    const created = [];
    const base44 = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    list: async (_sort, limit = 250, offset = 0) => rows.slice(offset, offset + limit),
                    filter: async () => existing,
                    create: async (data) => {
                        created.push(data);
                        return { id: `row_reversal_${created.length}`, ...data };
                    }
                }
            }
        }
    };
    return { base44, created };
}

test('a refund writes a negative VERIFIED row keyed to the original capture', async () => {
    const { base44, created } = stubBase44();

    const report = await createBase44RevenueReversal(base44, cfg, reversal());

    assert.equal(report.applied, true);
    assert.equal(report.reason, 'reversed');
    assert.equal(report.capture_event_id, 'WH-CAPTURE-1');
    assert.equal(report.reversal_event_id, `REFUND_${REFUND_ID}`);

    assert.equal(created.length, 1);
    const row = created[0];
    assert.equal(row.amount, -30);
    assert.equal(row.currency, 'USD');
    assert.equal(row.event_id, `REFUND_${REFUND_ID}`);
    assert.equal(row.status, 'VERIFIED');
    assert.equal(row.metadata.reversal_of, CAPTURE_ID);
    assert.equal(row.metadata.reversal_type, 'refunded');
    assert.equal(row.metadata.psp_transaction_id, CAPTURE_ID);
    assert.equal(row.metadata.paypal_refund_id, REFUND_ID);
    assert.equal(row.metadata.verification.verified, true);
});

test('a partial refund reverses only the refunded amount and a dispute reverses the capture', async () => {
    const partial = stubBase44();
    await createBase44RevenueReversal(partial.base44, cfg, reversal({ amount: 12 }));
    assert.equal(partial.created[0].amount, -12);

    const dispute = stubBase44();
    await createBase44RevenueReversal(dispute.base44, cfg, reversal({ amount: null, type: 'disputed' }));
    assert.equal(dispute.created[0].amount, -30, 'no stated amount reverses the captured amount');
    assert.equal(dispute.created[0].metadata.reversal_type, 'disputed');
});

test('a capture row in Base44 is found by its capture id, not only by event id', async () => {
    const { base44, created } = stubBase44({
        rows: [captureRow({ id: 'row_other', event_id: 'WH-OTHER' })]
    });

    const report = await createBase44RevenueReversal(base44, cfg, reversal());
    assert.equal(report.applied, true);
    assert.equal(created.length, 1);
});

test('a zero or negative declared amount is refused instead of reversing the capture', async () => {
    const { base44, created } = stubBase44();

    const report = await createBase44RevenueReversal(base44, cfg, reversal({ amount: 0 }));

    assert.equal(report.applied, false);
    assert.equal(report.reason, 'invalid_amount');
    assert.equal(report.finding.code, REVENUE_REVERSAL_AMOUNT_INVALID);
    assert.equal(report.finding.severity, 'critical');
    assert.equal(report.finding.evidence.declared_amount, 0);
    assert.equal(created.length, 0, 'no negative row is written for a broken amount');
});

test('a won dispute writes a positive production row that restores the return', async () => {
    const disputeRow = {
        id: 'row_dispute',
        event_id: 'DISPUTE_PP-D-1',
        amount: -30,
        currency: 'USD',
        status: 'VERIFIED',
        metadata: {
            reversal_of: CAPTURE_ID,
            reversal_type: 'disputed',
            paypal_dispute_id: 'PP-D-1'
        }
    };
    const won = {
        type: 'dispute_won',
        amount: 30,
        currency: 'USD',
        occurredAt: '2026-02-11T09:00:00.000Z',
        externalId: 'DISPUTE_WON_PP-D-1',
        original_capture_id: CAPTURE_ID,
        metadata: {
            paypal_dispute_id: 'PP-D-1',
            paypal_event_type: 'CUSTOMER.DISPUTE.RESOLVED'
        }
    };

    const outcome = stubBase44({ rows: [captureRow(), disputeRow] });
    const report = await createBase44RevenueReversal(outcome.base44, cfg, won);

    assert.equal(report.applied, true);
    assert.equal(report.reason, 'compensated');
    assert.equal(outcome.created.length, 1);
    assert.equal(outcome.created[0].amount, 30, 'the return is restored, never more');
    assert.equal(outcome.created[0].metadata.reversal_of, CAPTURE_ID);
    assert.equal(outcome.created[0].metadata.reversal_type, 'dispute_won');
    assert.equal(outcome.created[0].metadata.paypal_dispute_id, 'PP-D-1');

    // A replay of the resolution finds the correction already written.
    const repeated = stubBase44({
        rows: [
            captureRow(),
            disputeRow,
            { ...disputeRow, id: 'row_comp', event_id: 'DISPUTE_WON_PP-D-1', amount: 30, metadata: { ...disputeRow.metadata, reversal_type: 'dispute_won' } }
        ]
    });
    const replay = await createBase44RevenueReversal(repeated.base44, cfg, won);

    assert.equal(replay.applied, false);
    assert.equal(replay.reason, 'already_compensated');
    assert.equal(repeated.created.length, 0, 'a replay does not credit twice');
});

test('a replay does not write the reversal twice', async () => {
    const { base44, created } = stubBase44({ existing: [{ id: 'row_existing' }] });

    const report = await createBase44RevenueReversal(base44, cfg, reversal());

    assert.equal(report.applied, false);
    assert.equal(report.reason, 'already_reversed');
    assert.equal(created.length, 0);
});

/**
 * A Base44 stub whose ledger keeps what it wrote, so a replay reads the rows
 * the first pass created exactly as production would.
 */
function liveLedgerBase44(rows) {
    const created = [];
    const base44 = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    list: async (_sort, limit = 250, offset = 0) => rows.slice(offset, offset + limit),
                    filter: async (predicate = {}) => rows.filter(row =>
                        Object.entries(predicate).every(([key, value]) => row[key] === value)),
                    create: async (data) => {
                        const row = { id: `row_reversal_${created.length + 1}`, ...data };
                        created.push(row);
                        rows.unshift(row);
                        return row;
                    }
                }
            }
        }
    };
    return { base44, created };
}

test('a dispute covering two transactions reverses each capture once, and a replay is refused as already reversed', async () => {
    const captureIds = ['3C679366HH908993F', '4D780477II019004G'];
    const amounts = [75, 50];
    const rows = captureIds.map((captureId, index) => captureRow({
        id: `row_capture_${index + 1}`,
        event_id: `WH-CAPTURE-${index + 1}`,
        amount: amounts[index],
        metadata: { kind: 'client_to_owner', paypal_capture_id: captureId }
    }));
    const { base44, created } = liveLedgerBase44(rows);

    // The dispute total is not either transaction's amount, so each reversal
    // has to carry its own capture's.
    const opened = {
        id: 'WH-DISPUTE-2TX-1',
        event_type: 'CUSTOMER.DISPUTE.CREATED',
        create_time: '2026-02-04T10:00:00Z',
        resource: {
            dispute_id: 'PP-D-445566',
            status: 'OPEN',
            dispute_amount: { value: '125.00', currency_code: 'USD' },
            disputed_transactions: captureIds.map((captureId, index) => ({
                seller_transaction_id: captureId,
                seller_amount: { value: amounts[index].toFixed(2), currency_code: 'USD' }
            }))
        }
    };

    const reversals = mapPayPalWebhookToRevenueReversals(opened);
    assert.equal(reversals.length, 2, 'each disputed transaction is its own reversal');

    const reports = [];
    for (const reversal of reversals) {
        reports.push(await createBase44RevenueReversal(base44, cfg, reversal));
    }

    assert.equal(created.length, 2, 'one production row per disputed capture');
    assert.equal(reports.filter((report) => report.applied).length, 2);
    for (const [index, captureId] of captureIds.entries()) {
        const row = created[index];
        assert.equal(row.amount, -amounts[index],
            "the transaction's own amount is reversed, not the dispute total");
        assert.equal(row.currency, 'USD');
        assert.equal(row.status, 'VERIFIED');
        assert.equal(row.event_id, `DISPUTE_PP-D-445566_${captureId}`);
        assert.equal(row.metadata.reversal_of, captureId);
        assert.equal(row.metadata.reversal_type, 'disputed');
        assert.equal(row.metadata.paypal_dispute_id, 'PP-D-445566');
        assert.equal(row.metadata.psp_transaction_id, captureId,
            'each row names the capture it takes the money back from');
    }
    assert.deepEqual(created.map((row) => row.metadata.reversal_of), captureIds);
    assert.equal(created.reduce((sum, row) => sum + row.amount, 0), -125);

    // A replay of the same dispute finds the rows the first pass wrote and
    // writes none: netting them again would subtract the same money twice.
    const replayed = [];
    for (const reversal of reversals) {
        replayed.push(await createBase44RevenueReversal(base44, cfg, reversal));
    }

    assert.equal(created.length, 2, 'a replay never writes a second negative row');
    for (const [index, report] of replayed.entries()) {
        assert.equal(report.applied, false);
        assert.equal(report.reason, 'already_reversed');
        assert.equal(report.reversal_event_id, `DISPUTE_PP-D-445566_${captureIds[index]}`,
            'the row that was kept is named');
    }
    assert.equal(created.reduce((sum, row) => sum + row.amount, 0), -125,
        'the replay does not net the same money twice');
});

test('one refund written under two event ids is written once by its refund id', async () => {
    const { base44, created } = stubBase44({
        rows: [
            captureRow(),
            {
                id: 'row_import_reversal',
                event_id: 'IMPORT_REFUND-1',
                amount: -30,
                currency: 'USD',
                status: 'VERIFIED',
                metadata: {
                    reversal_of: CAPTURE_ID,
                    reversal_type: 'refunded',
                    paypal_refund_id: REFUND_ID
                }
            }
        ]
    });

    const report = await createBase44RevenueReversal(base44, cfg, reversal());

    assert.equal(report.applied, false);
    assert.equal(report.reason, 'already_reversed');
    assert.equal(report.reversal_event_id, 'IMPORT_REFUND-1', 'the row that was kept is named');
    assert.equal(report.capture_event_id, 'WH-CAPTURE-1');
    assert.equal(created.length, 0, 'a second negative row is never written');
});

test('a reversal whose capture row is missing from Base44 is a critical finding, not a write', async () => {
    const { base44, created } = stubBase44();

    const report = await createBase44RevenueReversal(base44, cfg, reversal({ captureId: MISSING_CAPTURE_ID }));

    assert.equal(report.applied, false);
    assert.equal(report.reason, 'capture_not_found');
    assert.equal(report.finding.code, REVENUE_REVERSAL_WITHOUT_CAPTURE);
    assert.equal(report.finding.severity, 'critical');
    assert.equal(report.finding.evidence.capture_id, MISSING_CAPTURE_ID);
    assert.equal(report.finding.evidence.amount, 30);
    assert.match(report.finding.detail, /Base44 RevenueEvent ledger/);
    assert.equal(created.length, 0);
});

function fillerRows(count) {
    return Array.from({ length: count }, (_, i) => ({
        id: `row_filler_${i}`,
        event_id: `WH-FILLER-${i}`,
        amount: 5,
        currency: 'USD',
        metadata: { kind: 'client_to_owner', paypal_capture_id: `FILLER${i}` }
    }));
}

test('a capture past the old 5,000-row cap is found and its reversal written', async () => {
    const { base44, created } = stubBase44({
        rows: [...fillerRows(5200), captureRow({ id: 'row_beyond_cap' })]
    });

    const report = await createBase44RevenueReversal(base44, cfg, reversal());

    assert.equal(report.applied, true);
    assert.equal(report.reason, 'reversed');
    assert.equal(report.capture_event_id, 'WH-CAPTURE-1');
    assert.equal(created.length, 1);
    assert.equal(created[0].amount, -30);
    assert.equal(created[0].metadata.reversal_of, CAPTURE_ID);
});

test('a capture absent from a ledger past 5,000 rows is not found, never reported truncated', async () => {
    const { base44, created } = stubBase44({
        rows: [...fillerRows(5200), captureRow({ id: 'row_beyond_cap' })]
    });

    const report = await createBase44RevenueReversal(base44, cfg, reversal({ captureId: MISSING_CAPTURE_ID }));

    assert.equal(report.applied, false);
    assert.equal(report.reason, 'capture_not_found');
    assert.equal(report.finding.code, REVENUE_REVERSAL_WITHOUT_CAPTURE);
    assert.equal(report.finding.evidence.capture_id, MISSING_CAPTURE_ID);
    assert.equal(created.length, 0);
});

test('an already-written reversal row is never mistaken for the capture it reverses', async () => {
    const { base44, created } = stubBase44({
        rows: [
            captureRow({
                id: 'row_prior_reversal',
                event_id: `REFUND_${REFUND_ID}`,
                amount: -30,
                metadata: { reversal_of: CAPTURE_ID, psp_transaction_id: CAPTURE_ID }
            })
        ]
    });

    const report = await createBase44RevenueReversal(base44, cfg, reversal());

    assert.equal(report.applied, false);
    assert.equal(report.finding.code, REVENUE_REVERSAL_WITHOUT_CAPTURE);
    assert.equal(created.length, 0);
});
