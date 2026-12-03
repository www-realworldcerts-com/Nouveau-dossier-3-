import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Applying a reversal binds settlement evidence; keep that chain out of the repo.
process.env.EVIDENCE_CHAIN_PATH = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-chain-')),
    'evidence-chain.json'
);

import { detectSilentFailures } from '../src/resilience/silent-failure.mjs';
import {
    closeAppliedUnmatchedReversal,
    closeUnmatchedReversal,
    openUnmatchedReversals,
    readUnmatchedReversals,
    recordUnmatchedReversal,
    unmatchedReversalKey
} from '../src/resilience/unmatched-reversals.mjs';
import { retryOpenUnmatchedReversals } from '../src/real/ledger/retry-unmatched-reversals.mjs';
import { getRevenueConfigFromEnv } from '../src/base44-revenue.mjs';

const NOW = new Date('2026-11-22T10:00:00Z');
const DAY = 86400000;
const CAPTURE_ID = '3C679366HH908993F';
const REFUND_ID = '8AB12345CD678901E';

function tempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'unmatched-reversal-'));
}

function unmatched(overrides = {}) {
    return {
        capture_id: CAPTURE_ID,
        reversal_event_id: `REFUND_${REFUND_ID}`,
        reversal_type: 'refunded',
        amount: 7,
        currency: 'USD',
        occurred_at: '2026-11-21T09:00:00.000Z',
        metadata: { paypal_refund_id: REFUND_ID },
        ledger: 'local',
        reason: 'capture_not_found',
        ...overrides
    };
}

function cleanOptions(root, env) {
    return {
        root,
        env,
        now: NOW,
        heartbeat: { status: 'ok', at: new Date(NOW.getTime() - 60000).toISOString(), ok: true },
        revenue: {
            last_activity_at: new Date(NOW.getTime() - DAY).toISOString(),
            sources: ['data/finance/events/x.json']
        },
        procurement: [],
        fulfillment: [],
        silentCatches: { count: 0, samples: [] },
        auditLatest: new Date(NOW.getTime() - DAY).toISOString(),
        tickMonotony: { samples: 0, duplicate_rate: 0 }
    };
}

function captureRow(overrides = {}) {
    return {
        id: 'row_capture_1',
        event_id: 'WH-CAPTURE-1',
        amount: 30,
        currency: 'USD',
        occurred_at: '2026-02-01T10:00:00.000Z',
        metadata: { paypal_capture_id: CAPTURE_ID },
        ...overrides
    };
}

function stubBase44(rows) {
    const created = [];
    return {
        created,
        base44: {
            asServiceRole: {
                entities: {
                    RevenueEvent: {
                        list: async (_sort, limit = 250, offset = 0) => rows.slice(offset, offset + limit),
                        filter: async () => [],
                        create: async data => {
                            created.push(data);
                            return { id: `row_reversal_${created.length}`, ...data };
                        }
                    }
                }
            }
        }
    };
}

test('an unmatched reversal is persisted once and raised until it is closed', () => {
    const root = tempRoot();
    const env = {};

    assert.equal(recordUnmatchedReversal(root, unmatched(), env).recorded, true);
    const duplicate = recordUnmatchedReversal(root, unmatched({ ledger: 'base44' }), env);
    assert.equal(duplicate.recorded, false, 'the same reversal event is one open record');
    assert.equal(duplicate.reason, 'already_open');

    const read = readUnmatchedReversals(root, { env });
    assert.equal(read.records.length, 1);
    assert.equal(openUnmatchedReversals(read.records).length, 1);

    const before = detectSilentFailures(cleanOptions(root, env));
    const finding = before.findings.find(item => item.code === 'REVENUE_REVERSAL_WITHOUT_CAPTURE');
    assert.ok(finding, 'the catalog finding must be raised from the durable log');
    assert.equal(finding.evidence.count, 1);
    assert.equal(finding.evidence.reversals[0].capture_id, CAPTURE_ID);
    assert.equal(before.evidence.reversals.unmatched, 1);

    assert.equal(closeUnmatchedReversal(root, unmatched(), env).recorded, true);
    const after = detectSilentFailures(cleanOptions(root, env));
    assert.equal(
        after.findings.some(item => item.code === 'REVENUE_REVERSAL_WITHOUT_CAPTURE'),
        false,
        'an applied reversal is no longer an open finding'
    );
});

test('an unmatched reversal is applied when the capture appears, and only then closed', async () => {
    const root = tempRoot();
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unmatched-ledger-'));
    const env = {};
    const cfg = getRevenueConfigFromEnv();
    recordUnmatchedReversal(root, unmatched(), env);

    const missing = stubBase44([]);
    const first = await retryOpenUnmatchedReversals({
        root,
        env,
        base44: missing.base44,
        revenueCfg: cfg,
        ledgerDir
    });
    assert.equal(first.applied, 0);
    assert.equal(first.still_unmatched, 1);
    assert.equal(openUnmatchedReversals(readUnmatchedReversals(root, { env }).records).length, 1);
    assert.equal(missing.created.length, 0, 'nothing is written without the capture');

    const present = stubBase44([captureRow()]);
    const second = await retryOpenUnmatchedReversals({
        root,
        env,
        base44: present.base44,
        revenueCfg: cfg,
        ledgerDir
    });
    assert.equal(second.applied, 1);
    assert.equal(present.created.length, 1, 'the reversal is applied once the capture exists');
    assert.equal(present.created[0].amount, -7);
    assert.equal(present.created[0].metadata.reversal_of, CAPTURE_ID);
    assert.equal(openUnmatchedReversals(readUnmatchedReversals(root, { env }).records).length, 0);
});

test('a webhook-applied refund closes the line keyed by its provider refund id', () => {
    const root = tempRoot();
    const env = {};

    // The webhook found no capture and stored the line under its provider refund
    // id, not the event id.
    recordUnmatchedReversal(root, unmatched(), env);
    assert.equal(
        openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)[0].key,
        `refund:${REFUND_ID}`
    );

    // The close knows the reversal and the production result, not the open
    // line. The production row even carries its own event id for the same
    // refund, so only the provider id can find the line.
    const closed = closeAppliedUnmatchedReversal(root, {
        reversal: {
            type: 'refunded',
            original_capture_id: CAPTURE_ID,
            amount: 7,
            currency: 'USD',
            externalId: `REFUND_${REFUND_ID}`,
            metadata: { paypal_refund_id: REFUND_ID }
        },
        applied: { applied: true, reversal_event_id: 'REFUND-PRODUCTION-ROW-1' },
        env
    });

    assert.equal(closed.recorded, true);
    assert.equal(closed.key, `refund:${REFUND_ID}`, 'the closing line reuses the open line key');
    assert.equal(openUnmatchedReversals(readUnmatchedReversals(root, { env }).records).length, 0);
    assert.equal(
        detectSilentFailures(cleanOptions(root, env)).findings
            .some(item => item.code === 'REVENUE_REVERSAL_WITHOUT_CAPTURE'),
        false,
        'a refund the production ledger applied is no longer raised'
    );
});

test('a won dispute closes the line keyed by its provider dispute id', () => {
    const root = tempRoot();
    const env = {};

    recordUnmatchedReversal(root, unmatched({
        reversal_event_id: 'DISPUTE_WH-1',
        reversal_type: 'disputed',
        metadata: { paypal_dispute_id: 'PP-D-27803' }
    }), env);
    assert.equal(
        openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)[0].key,
        'dispute:PP-D-27803'
    );

    const closed = closeAppliedUnmatchedReversal(root, {
        reversal: {
            type: 'dispute_won',
            original_capture_id: CAPTURE_ID,
            amount: 7,
            currency: 'USD',
            externalId: 'DISPUTE_WON_PP-D-27803',
            metadata: { paypal_dispute_id: 'PP-D-27803' }
        },
        applied: { applied: true, reversal_event_id: 'DISPUTE_WON_PP-D-27803' },
        env
    });

    assert.equal(closed.recorded, true);
    assert.equal(closed.key, 'dispute:PP-D-27803');
    assert.equal(openUnmatchedReversals(readUnmatchedReversals(root, { env }).records).length, 0);
});

test('one refund under two event ids is one open line, keyed by its provider refund id', () => {
    const root = tempRoot();
    const env = {};

    assert.equal(recordUnmatchedReversal(root, unmatched(), env).recorded, true);

    // The same refund arrives from an import under its own event id.
    const second = recordUnmatchedReversal(
        root,
        unmatched({ reversal_event_id: 'IMPORT-REFUND-1', ledger: 'base44' }),
        env
    );
    assert.equal(second.recorded, false, 'the provider refund id keeps one open record');
    assert.equal(second.reason, 'already_open');
    assert.equal(second.key, `refund:${REFUND_ID}`);
    assert.equal(readUnmatchedReversals(root, { env }).records.length, 1);

    // The retry closes the line the webhook opened, even under another event id.
    assert.equal(
        closeUnmatchedReversal(root, unmatched({ reversal_event_id: 'IMPORT-REFUND-1' }), env).recorded,
        true
    );
    assert.equal(openUnmatchedReversals(readUnmatchedReversals(root, { env }).records).length, 0);

    // A dispute without a refund id is keyed by its dispute id instead.
    assert.equal(
        unmatchedReversalKey({
            capture_id: CAPTURE_ID,
            reversal_event_id: 'DISPUTE-WEBHOOK-1',
            metadata: { paypal_dispute_id: 'PP-D-27803' }
        }),
        'dispute:PP-D-27803'
    );
});
