import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { detectSilentFailures } from '../src/resilience/silent-failure.mjs';
import {
    openSettlementBlocks,
    readSettlementBlocks,
    recordSettlementBlock,
    recordSettlementCycleOk,
    recordSettlementDaemonError,
    recordSettlementEvidenceAmountMismatch,
    recordSettlementEvidenceUnbound,
    recordSettlementSettled,
    settlementBlockLogPath
} from '../src/resilience/settlement-blocks.mjs';

const NOW = new Date('2026-11-22T10:00:00Z');
const DAY = 86400000;

function tempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'settlement-block-'));
}

function cleanOptions(root, overrides = {}) {
    return {
        root,
        env: {},
        now: NOW,
        heartbeat: { status: 'ok', at: new Date(NOW.getTime() - 60000).toISOString(), ok: true },
        revenue: { last_activity_at: new Date(NOW.getTime() - DAY).toISOString(), sources: [] },
        procurement: [],
        fulfillment: [],
        silentCatches: { count: 0, samples: [] },
        auditLatest: new Date(NOW.getTime() - DAY).toISOString(),
        tickMonotony: { samples: 0, duplicate_rate: 0 },
        checkoutGate: null,
        ...overrides
    };
}

test('a refused settlement is written and read back as open', () => {
    const root = tempRoot();
    const at = new Date(NOW.getTime() - DAY).toISOString();

    const written = recordSettlementBlock(root, {
        revenue_event_id: 'rev-1',
        psp_transaction_id: 'PAYOUT-1',
        reason: 'gate_refused',
        error: 'psp_confirmation_missing',
        at
    }, {});

    assert.equal(written.recorded, true);
    assert.equal(settlementBlockLogPath(root, {}), written.path);

    const log = readSettlementBlocks(root, { env: {} });
    assert.equal(log.records.length, 1);
    assert.equal(log.records[0].outcome, 'blocked');
    const open = openSettlementBlocks(log.records);
    assert.equal(open.length, 1);
    assert.equal(open[0].revenue_event_id, 'rev-1');
});

test('a later settlement of the same revenue row closes the block', () => {
    const root = tempRoot();
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});
    recordSettlementSettled(root, { revenue_event_id: 'rev-1' }, {});

    const log = readSettlementBlocks(root, { env: {} });
    assert.equal(log.records.length, 2, 'both lines are kept as history');
    assert.deepEqual(openSettlementBlocks(log.records), []);
});

test('a settlement of a different revenue row does not close the block', () => {
    const root = tempRoot();
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});
    recordSettlementSettled(root, { revenue_event_id: 'rev-2' }, {});

    const open = openSettlementBlocks(readSettlementBlocks(root, { env: {} }).records);
    assert.equal(open.length, 1);
    assert.equal(open[0].revenue_event_id, 'rev-1');
});

test('a replayed block of the same row is one open block, not two', () => {
    const root = tempRoot();
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});

    assert.equal(openSettlementBlocks(readSettlementBlocks(root, { env: {} }).records).length, 1);
});

test('a blocked settlement with no revenue row id is refused, never written anonymously', () => {
    const result = recordSettlementBlock(tempRoot(), { reason: 'gate_refused' }, {});

    assert.equal(result.recorded, false);
    assert.equal(result.reason, 'no_key');
});

test('an unwritable log is reported, not thrown into the webhook', () => {
    const root = tempRoot();
    const blocker = path.join(root, 'not-a-directory');
    fs.writeFileSync(blocker, 'x');

    const result = recordSettlementBlock(root, { revenue_event_id: 'rev-1' }, {
        SETTLEMENT_BLOCK_LOG: path.join(blocker, 'settlement-blocks.ndjson')
    });

    assert.equal(result.recorded, false, 'the refusal is reported, not thrown');
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
});

test('a settlement with no log writes nothing and creates no file', () => {
    const root = tempRoot();

    const result = recordSettlementSettled(root, { revenue_event_id: 'rev-1' }, {});

    assert.equal(result.recorded, false);
    assert.equal(result.reason, 'no_log');
    assert.equal(fs.existsSync(path.join(root, 'data', 'resilience', 'settlement-blocks.ndjson')), false);
});

test('a torn line in the log is skipped instead of failing the audit', () => {
    const root = tempRoot();
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});
    fs.appendFileSync(settlementBlockLogPath(root, {}), '{"revenue_event_id":"rev-2"');

    const log = readSettlementBlocks(root, { env: {} });
    assert.equal(log.records.length, 1);
    assert.equal(openSettlementBlocks(log.records).length, 1);
});

test('an unresolved block is a critical finding with the row and the reason', () => {
    const root = tempRoot();
    const at = new Date(NOW.getTime() - 6 * 3600000).toISOString();
    recordSettlementBlock(root, {
        revenue_event_id: 'rev-1',
        psp_transaction_id: 'PAYOUT-1',
        reason: 'self_issued_proof',
        error: null,
        webhook_event_id: 'WH-1',
        at
    }, {});

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED');
    assert.ok(finding, 'a blocked settlement must be a finding');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /rev-1/);
    const [block] = finding.evidence.blocks;
    assert.equal(block.revenue_event_id, 'rev-1');
    assert.equal(block.psp_transaction_id, 'PAYOUT-1');
    assert.equal(block.reason, 'self_issued_proof');
    assert.equal(block.age_hours, 6);
    assert.equal(evidence.settlement_blocks.open, 1);
});

test('a capture with no bound evidence is its own incident, not a payout block', () => {
    const root = tempRoot();
    const at = new Date(NOW.getTime() - 2 * 3600000).toISOString();

    recordSettlementEvidenceUnbound(root, {
        revenue_event_id: 'rev-unbound',
        psp_transaction_id: '5O190127TN364715T',
        reason: 'evidence_chain_write_failed',
        error: 'chain volume is read-only',
        source: 'capture_ingest',
        at
    }, {});

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'SETTLEMENT_EVIDENCE_UNBOUND');
    assert.ok(finding, 'an unsettleable capture must be an incident');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /rev-unbound/);
    const [row] = finding.evidence.rows;
    assert.equal(row.revenue_event_id, 'rev-unbound');
    assert.equal(row.psp_transaction_id, '5O190127TN364715T');
    assert.equal(row.reason, 'evidence_chain_write_failed');
    assert.equal(row.source, 'capture_ingest');
    assert.equal(row.age_hours, 2);
    assert.equal(evidence.settlement_blocks.open, 1);

    // No payout went out, so the payout-block finding must not claim one did.
    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
});

test('a row whose amount the provider contradicts is its own incident', () => {
    const root = tempRoot();
    const at = new Date(NOW.getTime() - 3 * 3600000).toISOString();

    recordSettlementEvidenceAmountMismatch(root, {
        revenue_event_id: 'rev-mismatch',
        psp_transaction_id: '5O190127TN364715T',
        reason: 'provider_amount_mismatch',
        error: 'the verified webhook recorded 25 USD, the row records 19 USD',
        source: 'revenue_ingest',
        at
    }, {});

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH');
    assert.ok(finding, 'a row the bind refused must be an incident');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /rev-mismatch/);
    const [row] = finding.evidence.rows;
    assert.equal(row.revenue_event_id, 'rev-mismatch');
    assert.equal(row.psp_transaction_id, '5O190127TN364715T');
    assert.equal(row.reason, 'provider_amount_mismatch');
    assert.match(row.error, /recorded 25 USD, the row records 19 USD/);
    assert.equal(row.source, 'revenue_ingest');
    assert.equal(row.age_hours, 3);
    assert.equal(evidence.settlement_blocks.amount_mismatch, 1);

    // No payout went out and the evidence is not merely missing: neither other
    // settlement incident may claim this row.
    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
    assert.equal(findings.some(item => item.code === 'SETTLEMENT_EVIDENCE_UNBOUND'), false);

    recordSettlementSettled(root, { revenue_event_id: 'rev-mismatch' }, {});
    const closed = detectSilentFailures(cleanOptions(root));
    assert.equal(
        closed.findings.some(item => item.code === 'SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH'),
        false,
        'settling the reconciled row closes its incident'
    );
});

test('a row that settles later closes its evidence incident', () => {
    const root = tempRoot();
    recordSettlementEvidenceUnbound(root, {
        revenue_event_id: 'rev-unbound',
        reason: 'evidence_chain_write_failed'
    }, {});
    recordSettlementSettled(root, { revenue_event_id: 'rev-unbound' }, {});

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(findings.some(item => item.code === 'SETTLEMENT_EVIDENCE_UNBOUND'), false);
    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
    assert.equal(evidence.settlement_blocks.open, 0);
});

test('a block closed by a later settlement is not a finding', () => {
    const root = tempRoot();
    recordSettlementBlock(root, { revenue_event_id: 'rev-1', reason: 'gate_refused' }, {});
    recordSettlementSettled(root, { revenue_event_id: 'rev-1' }, {});

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
    assert.equal(evidence.settlement_blocks.open, 0);
});

test('an absent log raises nothing', () => {
    const { findings } = detectSilentFailures(cleanOptions(tempRoot()));

    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
});

test('a daemon cycle failure is a finding until a clean cycle closes it', () => {
    const root = tempRoot();
    const at = new Date(NOW.getTime() - 3600000).toISOString();

    const written = recordSettlementDaemonError(root, {
        phase: 'cycle',
        error: 'REVENUE_EVENTS_UNREADABLE: Base44 503',
        at
    }, {});
    assert.equal(written.recorded, true);

    let { findings } = detectSilentFailures(cleanOptions(root));
    const finding = findings.find(item => item.code === 'SETTLEMENT_DAEMON_ERROR');
    assert.ok(finding, 'the daemon failure reaches the audit');
    assert.equal(finding.severity, 'high');
    assert.match(finding.detail, /cycle/);
    assert.match(finding.detail, /Base44 503/);
    assert.equal(finding.evidence.rows[0].phase, 'cycle');
    assert.equal(finding.evidence.rows[0].age_hours, 1);
    assert.equal(
        findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'),
        false,
        'a daemon failure is not a payout that succeeded while its row stayed unpaid'
    );

    assert.equal(recordSettlementCycleOk(root, {}, {}).recorded, true);
    ({ findings } = detectSilentFailures(cleanOptions(root)));
    assert.equal(findings.some(item => item.code === 'SETTLEMENT_DAEMON_ERROR'), false, 'a clean cycle clears it');
});

test('repeated daemon failures are one open line, and a healthy host keeps no log', () => {
    const root = tempRoot();
    recordSettlementDaemonError(root, { phase: 'cycle', error: 'first' }, {});
    recordSettlementDaemonError(root, { phase: 'batch', rail: 'PAYONEER', error: 'second' }, {});

    const open = openSettlementBlocks(readSettlementBlocks(root, { env: {} }).records);
    assert.equal(open.length, 1, 'the latest line per daemon wins');
    assert.equal(open[0].phase, 'batch');
    assert.equal(open[0].rail, 'PAYONEER');
    assert.equal(open[0].key, 'daemon:cycle');

    const empty = tempRoot();
    assert.equal(recordSettlementCycleOk(empty, {}, {}).reason, 'no_open_error');
    assert.equal(fs.existsSync(settlementBlockLogPath(empty, {})), false, 'a healthy host keeps no log');
});
