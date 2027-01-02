import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildPo, transitionPo } from '../src/procurement/po.mjs';
import { probePaymentWebhook } from '../src/resilience/webhook-probe.mjs';
import { probeCheckoutGate } from '../src/resilience/checkout-gate-probe.mjs';
import { pendingPaypalWebhookDeadLetterCount } from '../src/financial/paypal-webhook-dead-letter.mjs';
import { setPostgresPoolFactory, resetPostgresRuntimeForTests, createPostgresPool } from '../src/data/postgres-store.mjs';
import {
    FINDING_CATALOG,
    buildRedressPlan,
    detectSilentFailures,
    listMitigations,
    readRevenueEvidence,
    readRevenueReversals,
    runSilentFailureAudit,
    scanSilentCatchBlocks
} from '../src/resilience/silent-failure.mjs';

const NOW = new Date('2026-11-11T10:00:00Z');
const DAY = 86400000;

function tempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'silent-'));
}

// Keep the audit off the host's data folder, which other tests may write to.
const SILENT_TEST_ROOT = tempRoot();
process.env.UNMATCHED_REVERSAL_LOG = path.join(SILENT_TEST_ROOT, 'unmatched-reversals.ndjson');
process.env.SETTLEMENT_BLOCK_LOG = path.join(SILENT_TEST_ROOT, 'settlement-blocks.ndjson');

function request(overrides = {}) {
    return {
        supplier: 'TEMU',
        recipient: { name: 'Test Recipient', city: 'Rabat' },
        origin: 'owner_initiated',
        prepaid_by: 'swarm',
        items: [{ sku: 'SKU-1', title: 'Item', qty: 1, unit_price_mad: 100, expected_min_weight_kg: 0.5 }],
        ...overrides
    };
}

function cleanOptions(overrides = {}) {
    return {
        heartbeat: { status: 'ok', at: new Date(NOW.getTime() - 60000).toISOString(), ok: true },
        revenue: { last_activity_at: new Date(NOW.getTime() - DAY).toISOString(), sources: ['data/finance/events/x.json'] },
        procurement: [],
        fulfillment: [],
        silentCatches: { count: 0, samples: [] },
        auditLatest: new Date(NOW.getTime() - DAY).toISOString(),
        tickMonotony: { samples: 0, duplicate_rate: 0 },
        ...overrides
    };
}

test('an evidence read that skips files raises AUDIT_BLINDSPOT naming the cap and the file', () => {
    const root = tempRoot();
    const dir = path.join(root, 'data', 'sales');
    fs.mkdirSync(dir, { recursive: true });
    for (let index = 0; index < 301; index += 1) {
        fs.writeFileSync(
            path.join(dir, `sale-${String(index).padStart(3, '0')}.json`),
            JSON.stringify({ amount: 10, created_at: new Date(NOW.getTime() - DAY).toISOString() })
        );
    }

    const capped = readRevenueEvidence(root, { maxFiles: 300 });
    assert.equal(capped.scanned_files, 300);
    assert.equal(capped.capped, true, 'a file left past the budget is reported, not dropped');
    assert.equal(readRevenueEvidence(root, { maxFiles: 400 }).capped, false);

    const { findings } = detectSilentFailures({
        now: NOW,
        root,
        ...cleanOptions({ revenue: undefined, reversals: reversalLedger([]) })
    });
    const blind = findings.find(finding => finding.code === 'AUDIT_BLINDSPOT');
    assert.ok(blind, 'a partly-read ledger must not look clean');
    assert.match(blind.detail, /300-file budget/);
    assert.equal(blind.evidence.capped, true);
    assert.equal(blind.evidence.scanned_files, 300);

    const corrupt = tempRoot();
    const corruptDir = path.join(corrupt, 'data', 'sales');
    fs.mkdirSync(corruptDir, { recursive: true });
    const brokenFile = path.join(corruptDir, 'sale-broken.json');
    fs.writeFileSync(path.join(corruptDir, 'sale-ok.json'), JSON.stringify({
        amount: 10,
        created_at: new Date(NOW.getTime() - 2 * DAY).toISOString()
    }));
    fs.writeFileSync(brokenFile, '{"amount": 10,');

    const read = readRevenueEvidence(corrupt);
    assert.equal(read.capped, false);
    assert.equal(read.unreadable_count, 1);
    assert.equal(read.unreadable[0].file, brokenFile);

    const unreadAudit = detectSilentFailures({
        now: NOW,
        root: corrupt,
        ...cleanOptions({ revenue: undefined, reversals: reversalLedger([]) })
    });
    const unread = unreadAudit.findings.find(finding => finding.code === 'AUDIT_BLINDSPOT');
    assert.ok(unread, 'an unparsable evidence file is raised, not ignored');
    assert.deepEqual(unread.evidence.unreadable, [brokenFile]);
    assert.equal(unread.evidence.unreadable_count, 1);
});

function codes(findings) {
    return findings.map(finding => finding.code);
}

const CAPTURE = '5O190127TN364715T';

/** A queue line for an order the drain actually delivered. */
function deliveredLine(overrides = {}) {
    return {
        timestamp: new Date(NOW.getTime() - 2 * DAY).toISOString(),
        order_id: 'ORD-DELIVERED',
        product: 'CBE practice tests',
        customer_email: 'buyer@example.com',
        status: 'DELIVERED',
        capture_id: CAPTURE,
        ...overrides
    };
}

/** A negative row as `reversals.mjs` writes it. */
function reversalRow(overrides = {}) {
    return {
        event_id: `refund_${CAPTURE}`,
        amount: -19,
        currency: 'USD',
        occurred_at: new Date(NOW.getTime() - DAY).toISOString(),
        status: 'refunded',
        reversal_of: CAPTURE,
        ...overrides
    };
}

function reversalLedger(rows) {
    return { directory: '/tmp/ledger', records: rows.map(record => ({ file: 'reversal_x.json', record })) };
}

test('a reversal on a delivered order is a high-severity finding', () => {
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ fulfillment: [deliveredLine()], reversals: reversalLedger([reversalRow()]) })
    });

    const finding = findings.find(item => item.code === 'REVENUE_REVERSED_AFTER_FULFILLMENT');
    assert.ok(finding, 'a refund on a delivered order must raise a finding');
    assert.equal(finding.severity, 'high');
    assert.match(finding.detail, /ORD-DELIVERED/);
    const [order] = finding.evidence.orders;
    assert.equal(order.order_id, 'ORD-DELIVERED');
    assert.equal(order.capture_id, CAPTURE);
    assert.equal(order.reversal_type, 'refunded');
    assert.equal(order.amount, 19, 'the amount is reported positive, as exposure');
    assert.equal(order.currency, 'USD');
    assert.equal(evidence.fulfillment.reversed_after_fulfillment, 1);

    const plan = buildRedressPlan(findings, { now: NOW, evidence });
    assert.equal(plan.redress.exposure.reversed_after_fulfillment, 1);
});

test('a reversal on an order that was never delivered is not raised', () => {
    const pending = deliveredLine({ status: 'PENDING_EMAIL', capture_id: CAPTURE });
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ fulfillment: [pending], reversals: reversalLedger([reversalRow()]) })
    });

    assert.ok(!codes(findings).includes('REVENUE_REVERSED_AFTER_FULFILLMENT'));
});

test('a reversal whose capture does not match any queue line is not raised', () => {
    const other = deliveredLine({ capture_id: '5O190127TN364715X' });
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ fulfillment: [other], reversals: reversalLedger([reversalRow()]) })
    });

    assert.ok(!codes(findings).includes('REVENUE_REVERSED_AFTER_FULFILLMENT'));
});

test('a reversal older than the window is left to the ledger, not re-raised', () => {
    const old = reversalRow({ occurred_at: new Date(NOW.getTime() - 45 * DAY).toISOString() });
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ fulfillment: [deliveredLine()], reversals: reversalLedger([old]) })
    });

    assert.ok(!codes(findings).includes('REVENUE_REVERSED_AFTER_FULFILLMENT'));
    assert.equal(evidence.fulfillment.reversed_after_fulfillment, 0);
});

test('an undateable reversal is counted instead of guessed or dropped', () => {
    const undated = reversalRow({ occurred_at: 'not-a-date', created_at: null });
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ fulfillment: [deliveredLine()], reversals: reversalLedger([undated]) })
    });

    assert.ok(!codes(findings).includes('REVENUE_REVERSED_AFTER_FULFILLMENT'));
    assert.equal(evidence.fulfillment.undated_reversals, 1);
});

test('the reversal reader reads reversal rows only, not the whole ledger', () => {
    const root = tempRoot();
    const dir = path.join(root, 'ledger');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'reversal_refund_1.json'), JSON.stringify(reversalRow()));
    fs.writeFileSync(path.join(dir, 'batch_BATCH_1.json'), JSON.stringify({ total_amount: 850, currency: 'USD' }));

    const { directory, records } = readRevenueReversals(root, { ledgerDir: dir });

    assert.equal(directory, dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].record.reversal_of, CAPTURE);
});

test('a healthy state produces no findings', () => {
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions() });
    assert.deepEqual(findings, []);
});

test('a missing heartbeat is critical', () => {
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ heartbeat: null }) });
    assert.deepEqual(codes(findings), ['LOOP_HEARTBEAT_MISSING']);
    assert.equal(findings[0].severity, 'critical');
});

test('a stale heartbeat is critical and reports its age', () => {
    const heartbeat = { status: 'ok', at: new Date(NOW.getTime() - 2 * 3600000).toISOString() };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ heartbeat }), maxSilenceMin: 90 });
    assert.deepEqual(codes(findings), ['LOOP_HEARTBEAT_STALE']);
    assert.match(findings[0].detail, /120 minutes/);
});

test('a fresh but blocked tick is a high-severity silent failure', () => {
    const heartbeat = {
        status: 'blocked',
        at: NOW.toISOString(),
        ok: false,
        blocked_reason: 'missing_env:SWARM_LIVE,PAYPAL_CLIENT_ID',
        missing_env: ['SWARM_LIVE', 'PAYPAL_CLIENT_ID']
    };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ heartbeat }) });
    assert.deepEqual(codes(findings), ['LOOP_BLOCKED']);
    assert.equal(findings[0].severity, 'high');
});

test('revenue stall is detected from the latest financial record', () => {
    const revenue = { last_activity_at: '2026-01-01T00:00:00.000Z', sources: ['data/sales/x.json'] };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ revenue }) });
    const stall = findings.find(finding => finding.code === 'REVENUE_STALL');
    assert.ok(stall);
    assert.match(stall.detail, /days/);
    assert.ok(stall.evidence.stalled_days > 300);
});

test('absent revenue evidence is not treated as a stall', () => {
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ revenue: { last_activity_at: null, sources: [] } }) });
    assert.ok(!codes(findings).includes('REVENUE_STALL'));
    assert.equal(evidence.revenue.last_activity_at, null);
});

test('stalled placed purchase orders aggregate into one finding', () => {
    const old = new Date(NOW.getTime() - 10 * DAY);
    const po = transitionPo(buildPo(request(), { now: old, seq: 1 }), 'placed', { at: old });
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ procurement: [po] }) });
    const stall = findings.find(finding => finding.code === 'PROCUREMENT_DELIVERY_STALL');
    assert.ok(stall);
    assert.deepEqual(stall.evidence.po_refs, [po.po_ref]);
    assert.equal(stall.evidence.value_mad, 100);
});

test('late POs raise a contentieux finding with case IDs, amounts and aging', () => {
    const old = new Date(NOW.getTime() - 15 * DAY);
    const po = transitionPo(buildPo(request(), { now: old, seq: 1 }), 'placed', { at: old });
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ procurement: [po] }) });
    const finding = findings.find(item => item.code === 'PROCUREMENT_CONTENTIEUX');
    assert.ok(finding);
    assert.equal(finding.severity, 'medium');
    assert.deepEqual(finding.evidence.case_ids, [`CTX-${po.po_ref}`]);
    assert.equal(finding.evidence.amount_at_stake_mad, 100);
    assert.equal(finding.evidence.cases[0].waiting_days, 15);
    assert.match(finding.detail, /contentieux case/);
    assert.equal(evidence.procurement.contentieux.cases, 1);
    assert.equal(evidence.procurement.contentieux.amount_at_stake_mad, 100);
    assert.equal(evidence.procurement.contentieux_cases.length, 1);
});

test('held POs are contentieux cases even before the stall window', () => {
    const old = new Date(NOW.getTime() - DAY);
    let po = transitionPo(buildPo(request(), { now: old, seq: 1 }), 'placed', { at: old });
    po = { ...po, status: 'on_hold', holds: [{ code: 'HOLD_CITY_MISMATCH', detail: 'wrong city' }] };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ procurement: [po] }) });
    const finding = findings.find(item => item.code === 'PROCUREMENT_CONTENTIEUX');
    assert.ok(finding);
    assert.equal(finding.severity, 'high');
    assert.deepEqual(finding.evidence.cases[0].holds, ['HOLD_CITY_MISMATCH']);
});

test('the audit persists the contentieux report for JARVIS', async () => {
    const root = tempRoot();
    const old = new Date(NOW.getTime() - 12 * DAY);
    const po = transitionPo(buildPo(request(), { now: old, seq: 1 }), 'placed', { at: old });
    fs.mkdirSync(path.join(root, 'data', 'procurement'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'procurement', 'pos.ndjson'), `${JSON.stringify(po)}\n`);

    await runSilentFailureAudit({ root, now: NOW, write: true });
    const report = JSON.parse(fs.readFileSync(path.join(root, 'data', 'resilience', 'contentieux.json'), 'utf8'));
    assert.equal(report.totals.cases, 1);
    assert.equal(report.totals.amount_at_stake_mad, 100);
    assert.equal(report.cases[0].case_id, `CTX-${po.po_ref}`);
});

test('recorded but unverified deliveries are flagged', () => {
    const old = new Date(NOW.getTime() - 5 * DAY);
    let po = transitionPo(buildPo(request(), { now: old, seq: 1 }), 'placed', { at: old });
    po = transitionPo(po, 'shipped', { at: old });
    po = transitionPo(po, 'delivered', { at: old });
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ procurement: [po] }) });
    assert.ok(codes(findings).includes('DELIVERY_UNVERIFIED'));
});

test('aged pending customer fulfillments are a backlog finding, not a stall', () => {
    const queue = [{ timestamp: new Date(NOW.getTime() - 9 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'o1' }];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });
    const backlog = findings.find(finding => finding.code === 'FULFILLMENT_BACKLOG');
    assert.ok(backlog);
    assert.equal(backlog.evidence.pending_count, 1);
    assert.ok(!codes(findings).includes('FULFILLMENT_QUEUE_STALLED'), 'the same aged order must not raise both findings');
});

test('backlog counts only orders whose latest line is still pending', () => {
    const queue = [
        // Old pending line, later resolved in different ways.
        { timestamp: new Date(NOW.getTime() - 20 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'delivered-later' },
        { timestamp: NOW.toISOString(), status: 'DELIVERED', order_id: 'delivered-later' },
        { timestamp: new Date(NOW.getTime() - 20 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'exhausted-later' },
        { timestamp: NOW.toISOString(), status: 'DELIVERY_EXHAUSTED', order_id: 'exhausted-later' },
        // Still pending: this one must count.
        { timestamp: new Date(NOW.getTime() - 9 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'still-waiting' }
    ];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });

    const backlog = findings.find(finding => finding.code === 'FULFILLMENT_BACKLOG');
    assert.ok(backlog, 'the genuinely pending order is still reported');
    assert.equal(backlog.evidence.pending_count, 1);
    assert.doesNotMatch(backlog.detail, /delivered-later|exhausted-later/);

    const exhausted = findings.find(finding => finding.code === 'FULFILLMENT_DELIVERY_EXHAUSTED');
    assert.deepEqual(exhausted.evidence.orders.map(order => order.order_id), ['exhausted-later']);
});

test('a queue that stops advancing is a stalled-drain finding', () => {
    const queue = [
        { timestamp: new Date(NOW.getTime() - 30 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'stuck' },
        // The last line the drain wrote: an attempt failed and nothing followed.
        { timestamp: new Date(NOW.getTime() - 9 * DAY).toISOString(), status: 'PENDING_EMAIL', order_id: 'stuck' },
        { timestamp: new Date(NOW.getTime() - 30 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'moving' },
        { timestamp: new Date(NOW.getTime() - 3600000).toISOString(), status: 'PENDING_EMAIL', order_id: 'moving' }
    ];
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });

    const stalled = findings.find(finding => finding.code === 'FULFILLMENT_QUEUE_STALLED');
    assert.ok(stalled, 'an abandoned drain-tracked order is reported even when backlog does not cover it');
    assert.equal(stalled.severity, 'high');
    assert.equal(stalled.evidence.stalled_count, 1);
    assert.equal(stalled.evidence.orders[0].order_id, 'stuck');
    assert.equal(stalled.evidence.orders[0].status, 'PENDING_EMAIL');
    assert.equal(stalled.evidence.orders[0].stalled_days, 9);
    assert.match(stalled.detail, /stuck/);
    assert.equal(evidence.fulfillment.queue_stalled, 1);
    // 'moving' still has a fresh line, so its 30-day-old PENDING_DELIVERY line
    // is neither a backlog nor a stall.
    assert.ok(!codes(findings).includes('FULFILLMENT_BACKLOG'));
});

test('a skip heartbeat tells a running drain from a drain that never ran', () => {
    const line = {
        timestamp: new Date(NOW.getTime() - 9 * DAY).toISOString(),
        status: 'PENDING_DELIVERY',
        order_id: 'unpaid'
    };

    // No skip record: the queue cannot say whether the drain ran at all.
    const dead = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: [line] }) });
    assert.equal(dead.evidence.fulfillment.not_paid_skips, 0);
    assert.equal(dead.evidence.fulfillment.last_skip_at, null);
    assert.equal(dead.evidence.fulfillment.skip_age_hours, null);

    // The drain looked at it and found it unpaid two hours ago.
    const skippedAt = new Date(NOW.getTime() - 2 * 3600000).toISOString();
    const running = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            fulfillment: [line, { ...line, drain: { last_skip_at: skippedAt, last_skip_reason: 'not_paid: CREATED' } }]
        })
    });
    assert.equal(running.evidence.fulfillment.not_paid_skips, 1);
    assert.equal(running.evidence.fulfillment.last_skip_at, skippedAt);
    assert.equal(running.evidence.fulfillment.skip_age_hours, 2);

    // A skip is not a delivery state change: the order still ages into backlog
    // and a human still has to resolve it.
    const backlog = running.findings.find(finding => finding.code === 'FULFILLMENT_BACKLOG');
    assert.ok(backlog);
    assert.equal(backlog.evidence.oldest_days, 9);
    assert.ok(!codes(running.findings).includes('FULFILLMENT_QUEUE_STALLED'));
});

test('a retry inside the stall window means the queue is still advancing', () => {
    const queue = [
        { timestamp: new Date(NOW.getTime() - 20 * DAY).toISOString(), status: 'PENDING_DELIVERY', order_id: 'ORDER-11' },
        {
            timestamp: new Date(NOW.getTime() - 2 * 3600000).toISOString(),
            status: 'PENDING_EMAIL',
            order_id: 'ORDER-11',
            drain: { attempts: 2, last_reason: 'resend_timeout', next_attempt_at: new Date(NOW.getTime() + 13 * 60000).toISOString() }
        }
    ];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });
    assert.ok(!codes(findings).includes('FULFILLMENT_QUEUE_STALLED'));
});

test('a queue line without a timestamp cannot be called stalled', () => {
    // Every writer stamps an ISO timestamp, so an undated line is a corrupt
    // append: it cannot be aged, and must not report a stall forever.
    const queue = [{ status: 'PENDING_EMAIL', order_id: 'undated' }];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });
    assert.ok(!codes(findings).includes('FULFILLMENT_QUEUE_STALLED'));
});

test('delivered and exhausted orders are not a stalled queue', () => {
    const queue = [
        { timestamp: new Date(NOW.getTime() - 20 * DAY).toISOString(), status: 'DELIVERED', order_id: 'done' },
        { timestamp: new Date(NOW.getTime() - 20 * DAY).toISOString(), status: 'DELIVERY_EXHAUSTED', order_id: 'dead' }
    ];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });
    assert.ok(!codes(findings).includes('FULFILLMENT_QUEUE_STALLED'));
    assert.ok(codes(findings).includes('FULFILLMENT_DELIVERY_EXHAUSTED'));
});

test('an order the drain exhausted becomes a recorded silent-failure finding', async () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'fulfillment_queue.log'), [
        JSON.stringify({ timestamp: '2026-11-10T09:00:00.000Z', status: 'PENDING_EMAIL', order_id: 'ORDER-9' }),
        JSON.stringify({
            timestamp: '2026-11-11T09:00:00.000Z',
            status: 'DELIVERY_EXHAUSTED',
            order_id: 'ORDER-9',
            action_required: 'Delivery failed 5 time(s): missing payer email',
            drain: { attempts: 5, last_reason: 'missing payer email', next_attempt_at: null }
        })
    ].join('\n') + '\n');

    // env: {} so a developer's FULFILLMENT_QUEUE_FILE cannot redirect this read.
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        root,
        env: {},
        ...cleanOptions({ fulfillment: undefined })
    });

    const finding = findings.find(item => item.code === 'FULFILLMENT_DELIVERY_EXHAUSTED');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /ORDER-9/);
    assert.equal(finding.evidence.orders[0].attempts, 5);
    assert.equal(finding.evidence.orders[0].last_reason, 'missing payer email');
    assert.equal(evidence.fulfillment.delivery_exhausted, 1);

    // The same finding is written to the incident ledger, not just detected.
    const result = await runSilentFailureAudit({
        root,
        now: NOW,
        env: {},
        write: true,
        engine: { evaluate: () => ({ triggered: [] }) }
    });
    assert.ok(result.written.incident);
    const incident = JSON.parse(fs.readFileSync(result.written.incident, 'utf8'));
    const recorded = incident.plan.findings.find(item => item.code === 'FULFILLMENT_DELIVERY_EXHAUSTED');
    assert.ok(recorded);
    assert.equal(recorded.severity, 'critical');
    assert.equal(recorded.evidence.orders[0].order_id, 'ORDER-9');
    fs.rmSync(root, { recursive: true, force: true });
});

test('a paid order later delivered clears its exhausted finding', () => {
    const queue = [
        { timestamp: '2026-11-10T09:00:00.000Z', status: 'DELIVERY_EXHAUSTED', order_id: 'ORDER-10' },
        { timestamp: '2026-11-11T09:00:00.000Z', status: 'DELIVERED', order_id: 'ORDER-10' }
    ];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ fulfillment: queue }) });
    assert.ok(!codes(findings).includes('FULFILLMENT_DELIVERY_EXHAUSTED'));
});

test('empty catch blocks are found and logged catch blocks are ignored', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'silent.mjs'), 'try { go(); } catch {}\n');
    fs.writeFileSync(path.join(root, 'src', 'logged.mjs'), 'try { go(); } catch (error) { console.error(error); }\n');
    fs.writeFileSync(path.join(root, 'src', 'commented.mjs'), 'try { go(); } catch (error) {\n  // ignored on purpose\n}\n');

    const scan = scanSilentCatchBlocks(root);
    assert.equal(scan.count, 2);
    assert.equal(scan.samples.length, 2);

    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ silentCatches: scan }) });
    assert.ok(codes(findings).includes('SILENT_EXCEPTION_SWALLOW'));
});

test('an audit blindspot is reported when the loop ticks but nothing is audited', () => {
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ auditLatest: new Date(NOW.getTime() - 10 * DAY).toISOString() }) });
    assert.ok(codes(findings).includes('AUDIT_BLINDSPOT'));
});

test('silence budget escalates an unresolved finding to critical', async () => {
    const root = tempRoot();
    const first = await runSilentFailureAudit({ root, now: NOW, heartbeat: null, write: true });
    assert.equal(first.findings[0].severity, 'critical');

    const later = new Date(NOW.getTime() + 30 * 3600000);
    const second = await runSilentFailureAudit({ root, now: later, heartbeat: null, write: true });
    assert.equal(second.findings[0].severity, 'critical');
    assert.equal(second.findings[0].escalated, true);
    assert.equal(second.findings[0].occurrences, 2);
    assert.match(second.findings[0].detail, /silence budget/);
});

test('a catalog entry that opts out of escalation stays advisory after the silence budget', async () => {
    const root = tempRoot();
    const earlier = new Date(NOW.getTime() - 48 * 3600000).toISOString();
    fs.mkdirSync(path.join(root, 'data', 'resilience'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'resilience', 'silent-state.json'), JSON.stringify({
        findings: { PAYOUT_CLAIM_STORE_UNCLASSIFIABLE: { first_seen: earlier, last_seen: earlier, occurrences: 3 } },
        drifts: {},
        resolved_drifts: []
    }));

    const result = await runSilentFailureAudit({
        root,
        now: NOW,
        ...cleanOptions({ deadLetters: 0 }),
        payoutClaimStorage: {
            path: path.join(root, 'data', 'financial', 'payout-claims.json'),
            storage: 'unknown',
            filesystem: '9p',
            runtime: null,
            production: true,
            blocked: false,
            reason: null
        }
    });

    const advisory = result.findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_UNCLASSIFIABLE');
    assert.ok(advisory, 'the tolerated condition is still reported');
    assert.equal(advisory.severity, 'low');
    assert.equal(advisory.escalated, undefined, 'nothing marks an opted-out finding as escalated');
    assert.doesNotMatch(advisory.detail, /silence budget/, 'the budget must not rewrite an advisory');

    const planned = result.plan.findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_UNCLASSIFIABLE');
    assert.equal(planned.escalates, false);
    assert.equal(planned.escalated, false);
    assert.equal(result.plan.severity, 'low', 'a condition no action can clear must not force the host red');
});

test('an opted-out finding does not escalate its drifts past the silence budget', async () => {
    const root = tempRoot();
    await auditAt(root, NOW, driftReport(['course-one']));

    // The drift machinery is shared, so exercise the opt-out through a real
    // finding with real drifts rather than a synthetic one.
    const original = FINDING_CATALOG.SHOPIFY_PRICE_DRIFT.escalates;
    FINDING_CATALOG.SHOPIFY_PRICE_DRIFT.escalates = false;
    try {
        const later = new Date(NOW.getTime() + 30 * 3600000);
        const second = await auditAt(root, later, driftReport(['course-one']));
        const finding = second.findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
        assert.ok(!finding.escalated, 'the finding opted out of the budget');
        assert.equal(finding.severity, 'high');
        assert.equal(finding.drifts[0].escalated, false);
        assert.equal(finding.drifts[0].severity, 'high');
        assert.deepEqual(finding.newly_escalated_drifts, []);

        const planned = second.plan.findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
        assert.equal(planned.escalates, false);
        assert.equal(planned.escalated, false);
    } finally {
        if (original === undefined) delete FINDING_CATALOG.SHOPIFY_PRICE_DRIFT.escalates;
        else FINDING_CATALOG.SHOPIFY_PRICE_DRIFT.escalates = original;
    }
});

test('the redress plan carries obligations, deadlines, exposure and mitigations', () => {
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ heartbeat: null }) });
    const plan = buildRedressPlan(findings, { now: NOW, evidence });
    assert.equal(plan.protocol, 'faillite-silencieuse/remediation-v1');
    assert.match(plan.incident_id, /^SF-\d{8}-[a-f0-9]{8}$/);
    assert.equal(plan.findings.length, 1);
    assert.ok(plan.findings[0].sla_deadline);
    assert.equal(plan.redress.obligations.length, 1);
    assert.match(plan.redress.money_movement, /never moves money/);
    assert.ok(plan.mitigations.length >= 10);
    assert.equal(plan.severity, 'critical');
});

test('writing an audit persists the incident, the audit trail and finding state', async () => {
    const root = tempRoot();
    const result = await runSilentFailureAudit({ root, now: NOW, heartbeat: null, write: true });
    assert.ok(result.written.incident);
    assert.ok(fs.existsSync(result.written.incident));
    assert.ok(fs.existsSync(result.written.state));

    const auditDir = path.join(root, 'audits', 'autonomous');
    assert.ok(fs.existsSync(auditDir));
    assert.ok(fs.readdirSync(auditDir).length > 0);

    const state = JSON.parse(fs.readFileSync(result.written.state, 'utf8'));
    assert.equal(state.findings.LOOP_HEARTBEAT_MISSING.occurrences, 1);
});

test('a clean write records state but no incident', async () => {
    const root = tempRoot();
    const result = await runSilentFailureAudit({ root, now: NOW, ...cleanOptions({ deadLetters: 0 }), write: true });
    assert.equal(result.findings.length, 0);
    assert.equal(result.written.incident, null);
});

test('webhook probe classifies reachable, undeployed, protected and unconfigured hosts', async () => {
    const fake = status => async () => ({ status });
    assert.equal((await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: fake(400) })).verdict, 'reachable');
    assert.equal((await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: fake(404) })).verdict, 'route_not_deployed');
    assert.equal((await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: fake(401) })).verdict, 'protection_blocking');
    assert.equal((await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: fake(503) })).verdict, 'webhook_not_configured');
    assert.equal((await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: fake(500) })).verdict, 'server_error');

    const refused = async () => { throw new Error('ECONNREFUSED'); };
    const unreachable = await probePaymentWebhook('https://host/api/webhooks/paypal', { fetchImpl: refused });
    assert.equal(unreachable.verdict, 'unreachable');
    assert.equal(unreachable.ok, false);
});

test('an invalid webhook URL is rejected instead of probed', async () => {
    await assert.rejects(
        () => probePaymentWebhook('true', { fetchImpl: async () => ({ status: 400 }) }),
        /invalid webhook URL/
    );
    await assert.rejects(
        () => probePaymentWebhook('ftp://host/webhook', { fetchImpl: async () => ({ status: 400 }) }),
        /protocol/
    );
});

test('a bare --webhook-url flag fails validation with a clear message', () => {
    const cli = path.join(process.cwd(), 'scripts', 'silent-failure.mjs');
    const run = spawnSync(process.execPath, [cli, 'audit', '--webhook-url'], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--webhook-url requires a value/);
    assert.doesNotMatch(run.stdout, /true/);
});

test('a dead payment webhook is a critical silent-failure finding', () => {
    const probes = [
        { url: 'https://www.realworldcerts.com/api/webhooks/paypal', status: 404, verdict: 'route_not_deployed', ok: false },
        { url: 'https://supply-chain-swarm.vercel.app/api/webhooks/paypal', status: 401, verdict: 'protection_blocking', ok: false }
    ];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ webhookProbes: probes }) });
    const webhook = findings.find(finding => finding.code === 'PAYMENT_WEBHOOK_UNREACHABLE');
    assert.ok(webhook);
    assert.equal(webhook.severity, 'critical');
    assert.match(webhook.detail, /404/);
    assert.match(webhook.detail, /401/);
});

test('paid orders missing from the fulfilment queue are a critical finding', () => {
    const paypalReconciliation = {
        report: {
            missing_count: 2,
            missing: [
                { order_id: 'ORD-1', revenue: 49, currency: 'USD' },
                { order_id: 'ORD-2', revenue: 10, currency: 'USD' }
            ]
        }
    };
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    const finding = findings.find(item => item.code === 'PAYPAL_UNFULFILLED_ORDERS');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.deepEqual(finding.evidence.order_ids, ['ORD-1', 'ORD-2']);
    assert.equal(evidence.paypal_reconciliation.report.missing_count, 2);
});

test('a captured order priced below the catalog is a high finding', () => {
    const paypalReconciliation = {
        report: {
            missing_count: 0,
            price_mismatch_count: 1,
            price_mismatches: [{
                order_id: 'ORD-PRICE',
                product_id: 'course-one',
                currency: 'USD',
                expected: 19,
                actual: 18,
                delta: -1
            }],
            price_unchecked: []
        }
    };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    const finding = findings.find(item => item.code === 'PAYPAL_ORDER_PRICE_DRIFT');
    assert.ok(finding);
    assert.equal(finding.severity, 'high');
    assert.deepEqual(finding.evidence.order_ids, ['ORD-PRICE']);
    assert.equal(finding.evidence.mismatches[0].actual, 18);
});

test('captured orders with quote metadata gaps are a high finding', () => {
    const paypalReconciliation = {
        report: {
            missing_count: 0,
            quote_metadata_finding_count: 2,
            quote_metadata_findings: [
                { order_id: 'ORD-MISSING', quote_metadata_status: 'missing', quote_metadata_reason: 'missing_quote_metadata' },
                { order_id: 'ORD-STALE', quote_metadata_status: 'stale', quote_metadata_reason: 'catalog_digest_mismatch' }
            ],
            quote_metadata_legacy: []
        }
    };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    const finding = findings.find(item => item.code === 'PAYPAL_QUOTE_METADATA_DRIFT');
    assert.ok(finding);
    assert.equal(finding.severity, 'high');
    assert.deepEqual(finding.evidence.order_ids, ['ORD-MISSING', 'ORD-STALE']);
    assert.equal(finding.evidence.findings[1].quote_metadata_status, 'stale');
});

test('a clean reconciliation adds no finding', () => {
    const paypalReconciliation = { report: { missing_count: 0, missing: [] } };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    assert.deepEqual(findings, []);
});

test('price drift between catalog, checkout and Shopify is a high finding', () => {
    const shopifyPriceDrift = {
        status: 'drift',
        checked_at: NOW.toISOString(),
        checked: { catalog_courses: 2, checkout_prices: 2, shopify_products: 2, shopify_variants: 2 },
        affected_courses: 1,
        drift: [{ course_id: 'course-one', sources: ['checkout'], reasons: ['checkout:price_mismatch'], observations: [] }],
        unavailable: []
    };
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ shopifyPriceDrift }) });
    const finding = findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
    assert.ok(finding);
    assert.equal(finding.severity, 'high');
    assert.equal(finding.evidence.affected_courses, 1);
    assert.equal(evidence.shopify_price_drift.status, 'drift');
});

test('an unavailable price audit is reported instead of a clean result', () => {
    const shopifyPriceDrift = {
        status: 'unavailable',
        checked_at: NOW.toISOString(),
        drift: [],
        unchecked: [{ source: 'shopify', course_id: 'course-one', reason: 'price_unavailable' }],
        unavailable: ['missing_shopify_admin_credentials']
    };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ shopifyPriceDrift }) });
    const finding = findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT_UNCHECKED');
    assert.ok(finding);
    assert.equal(finding.severity, 'medium');
    assert.match(finding.detail, /missing_shopify_admin_credentials/);
    assert.match(finding.detail, /price_unavailable/);
});

test('a failed reconciliation is a medium finding, never a silent zero', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ paypalReconciliation: { error: 'reporting API unavailable' } })
    });
    const finding = findings.find(item => item.code === 'PAYPAL_RECONCILIATION_UNAVAILABLE');
    assert.ok(finding);
    assert.equal(finding.severity, 'medium');
    assert.match(finding.detail, /reporting API unavailable/);
});

function driftReport(courseIds, overrides = {}) {
    return {
        status: 'drift',
        checked_at: NOW.toISOString(),
        checked: { catalog_courses: 2, checkout_prices: 2, shopify_products: 2, shopify_variants: 2 },
        affected_courses: courseIds.length,
        drift: courseIds.map(courseId => ({
            course_id: courseId,
            sources: ['checkout'],
            reasons: ['checkout:price_mismatch'],
            observations: []
        })),
        unchecked: [],
        unavailable: [],
        ...overrides
    };
}

function auditAt(root, now, shopifyPriceDrift) {
    return runSilentFailureAudit({
        root,
        now,
        heartbeat: { status: 'ok', at: new Date(now.getTime() - 60000).toISOString(), ok: true },
        deadLetters: 0,
        shopifyPriceDrift,
        write: true
    });
}

test('drift fingerprints are stable when the report order changes', () => {
    const first = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ shopifyPriceDrift: driftReport(['course-one', 'course-two']) })
    });
    const second = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ shopifyPriceDrift: driftReport(['course-two', 'course-one']) })
    });
    const firstFinding = first.findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
    const secondFinding = second.findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
    assert.equal(firstFinding.drift_fingerprints.length, 2);
    assert.deepEqual(
        [...firstFinding.drift_fingerprints].sort(),
        [...secondFinding.drift_fingerprints].sort()
    );
});

test('captured order price drifts get a stable per-order fingerprint', () => {
    const paypalReconciliation = {
        report: {
            missing_count: 0,
            missing: [],
            price_mismatch_count: 1,
            price_mismatches: [{
                order_id: 'ORDER-1',
                product_id: 'course-one',
                expected: 19,
                actual: 18,
                currency: 'USD'
            }],
            price_unchecked: [],
            price_catalog_error: null,
            window: { from: '2026-11-01T00:00:00Z', to: '2026-11-11T00:00:00Z' }
        }
    };
    const first = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    const second = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    const firstFinding = first.findings.find(item => item.code === 'PAYPAL_ORDER_PRICE_DRIFT');
    const secondFinding = second.findings.find(item => item.code === 'PAYPAL_ORDER_PRICE_DRIFT');
    assert.equal(firstFinding.drift_fingerprints.length, 1);
    assert.equal(firstFinding.drifts[0].subject, 'ORDER-1');
    assert.equal(firstFinding.drift_fingerprints[0], secondFinding.drift_fingerprints[0]);
});

test('a new drift does not inherit an already-escalated drift state', async () => {
    const root = tempRoot();
    const first = await auditAt(root, NOW, driftReport(['course-one']));
    assert.equal(first.findings[0].drifts.length, 1);
    assert.equal(first.findings[0].new_drifts.length, 1);

    const later = new Date(NOW.getTime() + 30 * 3600000);
    const second = await auditAt(root, later, driftReport(['course-one', 'course-two']));
    const finding = second.findings.find(item => item.code === 'SHOPIFY_PRICE_DRIFT');
    assert.equal(finding.escalated, true);
    assert.equal(finding.new_drifts.length, 1);

    const oldDrift = finding.drifts.find(drift => drift.subject === 'course-one');
    const newDrift = finding.drifts.find(drift => drift.subject === 'course-two');
    assert.equal(oldDrift.escalated, true);
    assert.equal(newDrift.escalated, false);
    assert.equal(newDrift.severity, 'high');
    assert.equal(finding.new_drifts[0], newDrift.fingerprint);
    assert.deepEqual(finding.newly_escalated_drifts, [oldDrift.fingerprint]);
    assert.ok(!finding.newly_escalated_drifts.includes(newDrift.fingerprint));

    const state = JSON.parse(fs.readFileSync(second.written.state, 'utf8'));
    assert.equal(Object.keys(state.drifts).length, 2);
    assert.equal(state.drifts[oldDrift.fingerprint].escalated, true);
    assert.equal(state.drifts[newDrift.fingerprint].escalated, false);
    assert.equal(state.findings.SHOPIFY_PRICE_DRIFT.new_drift_fingerprints.length, 1);
});

test('a resolved drift is moved from open state into resolution history', async () => {
    const root = tempRoot();
    const first = await auditAt(root, NOW, driftReport(['course-one', 'course-two']));
    const open = first.findings[0].drifts.map(drift => drift.fingerprint);

    const later = new Date(NOW.getTime() + 2 * 3600000);
    const clean = { ...driftReport([]), status: 'ok' };
    const second = await auditAt(root, later, clean);
    assert.equal(second.findings.length, 0);
    assert.equal(second.resolved_drifts.length, 2);
    assert.equal(second.state.drifts && Object.keys(second.state.drifts).length, 0);
    assert.equal(second.state.resolved_drifts.length, 2);
    assert.deepEqual(second.resolved_drifts.map(drift => drift.fingerprint).sort(), [...open].sort());
    assert.equal(second.resolved_drifts.every(drift => drift.status === 'resolved' && drift.resolved_at), true);
    assert.equal(second.plan.resolved_drifts.length, 2);
});

test('an unavailable price audit keeps prior drifts open instead of resolving them', async () => {
    const root = tempRoot();
    const first = await auditAt(root, NOW, driftReport(['course-one']));
    const fingerprint = first.findings[0].drifts[0].fingerprint;

    const later = new Date(NOW.getTime() + 2 * 3600000);
    const unavailable = {
        status: 'unavailable',
        checked_at: later.toISOString(),
        drift: [],
        unchecked: [],
        unavailable: ['checkout_origin_unavailable: CHECKOUT_PRICE_ORIGIN_URL is not configured']
    };
    const second = await auditAt(root, later, unavailable);
    assert.equal(second.resolved_drifts.length, 0);
    assert.equal(second.state.drifts[fingerprint].status, 'open');
    assert.ok(second.state.drifts[fingerprint].unchecked_at);
    assert.equal(second.state.resolved_drifts.length, 0);
    assert.ok(second.findings.some(finding => finding.code === 'SHOPIFY_PRICE_DRIFT_UNCHECKED'));
});

test('a skipped reconciliation without credentials adds no finding', () => {
    const paypalReconciliation = { skipped: 'missing_paypal_credentials', missing: ['PAYPAL_CLIENT_ID'] };
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ paypalReconciliation }) });
    assert.deepEqual(findings, []);
    assert.equal(evidence.paypal_reconciliation.skipped, 'missing_paypal_credentials');
});

test('the audit skips reconciliation cleanly when PayPal credentials are absent', () => {
    const cli = path.join(process.cwd(), 'scripts', 'silent-failure.mjs');
    const env = { ...process.env };
    delete env.PAYPAL_CLIENT_ID;
    delete env.PAYPAL_CLIENT_SECRET;
    const run = spawnSync(process.execPath, [cli, 'audit', '--reconcile-paypal', '--fail-on', 'none', '--json'], {
        encoding: 'utf8',
        env
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /paypal reconciliation skipped: missing PAYPAL_CLIENT_ID/);
    const payload = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
    assert.ok(!payload.plan.findings.some(finding => finding.code === 'PAYPAL_UNFULFILLED_ORDERS'));
    assert.equal(payload.evidence.paypal_reconciliation.skipped, 'missing_paypal_credentials');
});

test('a blocked deployed checkout gate is a critical finding in the incident plan', () => {
    const checkoutGate = {
        url: 'https://checkout.example/health',
        status: 200,
        reported: true,
        blocks: true,
        block_reason: 'CHECKOUT_ATTEMPT_STORE_NOT_DURABLE',
        replay_protection: 'store',
        error: null
    };
    const { findings, evidence } = detectSilentFailures({ now: NOW, ...cleanOptions({ checkoutGate }) });

    const finding = findings.find(item => item.code === 'CHECKOUT_GATE_BLOCKED');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /CHECKOUT_ATTEMPT_STORE_NOT_DURABLE/);
    assert.equal(evidence.checkout_gate.block_reason, 'CHECKOUT_ATTEMPT_STORE_NOT_DURABLE');
});

test('an open or unreported checkout gate adds no finding', () => {
    const open = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate: { url: 'https://checkout.example/health', reported: true, blocks: false } })
    });
    assert.deepEqual(open.findings, []);

    const unreported = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate: { url: 'https://checkout.example/health', reported: false, blocks: false, status: 404 } })
    });
    assert.deepEqual(unreported.findings, []);

    const unconfigured = detectSilentFailures({ now: NOW, ...cleanOptions() });
    assert.equal(unconfigured.evidence.checkout_gate, null);
});

test('a deployment that reports it cannot take a paid order is a critical finding', () => {
    const checkoutGate = {
        url: 'https://checkout.example/health',
        status: 200,
        reported: true,
        blocks: false,
        block_reason: null,
        replay_protection: 'store',
        money: { reported: true, can_take_paid_order: false, missing: ['PRICE_QUOTE_SECRET', 'RESEND_API_KEY'] },
        error: null
    };
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ checkoutGate }) });

    const finding = findings.find(item => item.code === 'MONEY_READINESS_UNCONFIGURED');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /can_take_paid_order=false/);
    assert.match(finding.detail, /PRICE_QUOTE_SECRET, RESEND_API_KEY/);
});

test('a ready deployment, or one that does not report readiness, adds no finding', () => {
    const ready = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            checkoutGate: {
                url: 'https://checkout.example/health',
                status: 200,
                reported: true,
                blocks: false,
                money: { reported: true, can_take_paid_order: true, missing: [] }
            }
        })
    });
    assert.equal(ready.findings.some(item => item.code === 'MONEY_READINESS_UNCONFIGURED'), false);

    const unreported = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            checkoutGate: {
                url: 'https://checkout.example/health',
                status: 200,
                reported: true,
                blocks: false,
                money: { reported: false, can_take_paid_order: false, missing: [] }
            }
        })
    });
    assert.equal(
        unreported.findings.some(item => item.code === 'MONEY_READINESS_UNCONFIGURED'),
        false,
        'a deployment that never reported readiness is not accused of being unready'
    );
});

function metricsGate({ revoke_failed = {}, alert_failed = 0 } = {}) {
    return {
        url: 'https://checkout.example/health',
        status: 200,
        reported: true,
        blocks: false,
        money: { reported: true, can_take_paid_order: true, missing: [] },
        webhookMetrics: { reported: true, revoke_failed, alert_failed }
    };
}

test('a rise in failed webhook revocations or alerts is a finding', () => {
    const checkoutGate = metricsGate({ revoke_failed: { QUEUE_WRITE_FAILED: 2 }, alert_failed: 3 });
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate, webhookMetricsBaseline: { revoke_failed: 1, alert_failed: 3 } })
    });
    const revoke = findings.find(item => item.code === 'PAYPAL_WEBHOOK_REVOCATION_FAILED');
    assert.ok(revoke);
    assert.equal(revoke.severity, 'critical');
    assert.match(revoke.detail, /QUEUE_WRITE_FAILED=2/);
    assert.equal(revoke.evidence.rise, 1);
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_ALERT_FAILED'), false, 'an unchanged alert count is not a new failure');
});

test('a rise in failed webhook alerts is a high finding', () => {
    const checkoutGate = metricsGate({ revoke_failed: { QUEUE_WRITE_FAILED: 1 }, alert_failed: 2 });
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate, webhookMetricsBaseline: { revoke_failed: 1, alert_failed: 1 } })
    });
    const alert = findings.find(item => item.code === 'PAYPAL_WEBHOOK_ALERT_FAILED');
    assert.ok(alert);
    assert.equal(alert.severity, 'high');
    assert.equal(alert.evidence.rise, 1);
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_REVOCATION_FAILED'), false);
});

test('no pending PayPal webhook dead letters adds no finding', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters: 0 })
    });
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING'), false);
});

test('a positive PayPal webhook dead letter count is a critical finding', () => {
    const last_retry_at = new Date(NOW.getTime() - 60000).toISOString();
    const deadLetters = { available: true, pending: 3, stuck: 0, last_retry_at, oldest_age_hours: null, error: null };
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters })
    });
    const finding = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING');
    assert.ok(finding);
    assert.equal(finding.severity, 'critical');
    assert.deepEqual(finding.evidence, deadLetters);
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK'), false);
    assert.deepEqual(evidence.webhook_dead_letters, deadLetters);
});

test('stuck PayPal webhook dead letters raise their own critical finding', () => {
    const last_retry_at = new Date(NOW.getTime() - 60000).toISOString();
    const deadLetters = { available: true, pending: 1, stuck: 2, last_retry_at, oldest_age_hours: null, error: null };
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters })
    });
    const stuck = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK');
    const pending = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING');
    assert.ok(stuck, 'stuck rows get their own finding');
    assert.ok(pending, 'pending rows still get the pending finding');
    assert.equal(stuck.severity, 'critical');
    assert.equal(stuck.evidence.stuck, 2);
    assert.equal(pending.evidence.pending, 1);
    assert.deepEqual(evidence.webhook_dead_letters, deadLetters);
});

test('a failed escalation or near-SLA send raises its own finding', () => {
    const last_retry_at = new Date(NOW.getTime() - 60000).toISOString();
    const deadLetters = {
        available: true,
        pending: 1,
        stuck: 1,
        last_retry_at,
        oldest_age_hours: null,
        error: null,
        escalation_alert_failed_states: [
            'paypal_webhook_dead_letter_stuck_escalation_alert',
            'paypal_webhook_dead_letter_stuck_escalation_warning'
        ]
    };
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters })
    });
    const failed = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT');
    assert.ok(failed, 'a failed escalation send gets its own finding');
    assert.equal(failed.severity, 'critical');
    assert.deepEqual(failed.evidence.failed_states, deadLetters.escalation_alert_failed_states);
    assert.ok(findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK'), 'the stuck rows are still reported');
    const saved = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters: { ...deadLetters, escalation_alert_failed_states: [] } })
    });
    assert.equal(saved.findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT'), false, 'no saved failure means no finding');
});

test('failed cleanup and audit-gap alert sends raise their own findings', () => {
    const deadLetters = {
        available: true,
        pending: 0,
        stuck: 0,
        last_retry_at: new Date(NOW.getTime() - 60000).toISOString(),
        oldest_age_hours: null,
        error: null,
        stuck_alert_failed_states: ['paypal_webhook_dead_letter_stuck_alert'],
        backlog_alert_failed_states: ['paypal_webhook_dead_letter_backlog_alert'],
        cleanup_alert_failed_states: ['paypal_webhook_dead_letter_cleanup_alert'],
        audit_gap_alert_failed_states: ['paypal_webhook_dead_letter_audit_gap_alert']
    };
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters })
    });
    const alertNotSent = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT');
    assert.ok(alertNotSent, 'failed stuck or backlog alert sends get their own finding');
    assert.equal(alertNotSent.severity, 'critical');
    assert.deepEqual(alertNotSent.evidence.failed_states, [
        'paypal_webhook_dead_letter_stuck_alert',
        'paypal_webhook_dead_letter_backlog_alert'
    ]);
    assert.deepEqual(alertNotSent.evidence.stuck_alert_failed_states, deadLetters.stuck_alert_failed_states);
    assert.deepEqual(alertNotSent.evidence.backlog_alert_failed_states, deadLetters.backlog_alert_failed_states);
    const cleanup = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT');
    const auditGap = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT');
    assert.ok(cleanup, 'a failed cleanup alert send gets its own finding');
    assert.equal(cleanup.severity, 'critical');
    assert.deepEqual(cleanup.evidence.failed_states, deadLetters.cleanup_alert_failed_states);
    assert.ok(auditGap, 'a failed audit-gap alert send gets its own finding');
    assert.equal(auditGap.severity, 'critical');
    assert.deepEqual(auditGap.evidence.failed_states, deadLetters.audit_gap_alert_failed_states);
    const saved = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            deadLetters: {
                ...deadLetters,
                stuck_alert_failed_states: [],
                backlog_alert_failed_states: [],
                cleanup_alert_failed_states: [],
                audit_gap_alert_failed_states: []
            }
        })
    });
    assert.equal(saved.findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT'), false);
    assert.equal(saved.findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT'), false);
    assert.equal(saved.findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT'), false);
});

test('invalid escalation settings raise their own finding', () => {
    const deadLetters = {
        available: true,
        pending: 0,
        stuck: 0,
        last_retry_at: new Date(NOW.getTime() - 60000).toISOString(),
        oldest_age_hours: null,
        error: null,
        escalation_config_issues: [
            { key: 'warning_hours', message: 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS (24) must be below PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS (24).' }
        ]
    };
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters })
    });
    const invalid = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID');
    assert.ok(invalid, 'bad escalation settings get their own finding');
    assert.equal(invalid.severity, 'critical');
    assert.deepEqual(invalid.evidence.issues, deadLetters.escalation_config_issues);
});

test('pending dead letters with an old or missing retry run raise a stale-retry finding', () => {
    const stale = (deadLetters, env = {}) => detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters }),
        env
    }).findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE');

    const missing = stale({ available: true, pending: 2, stuck: 0, last_retry_at: null, oldest_age_hours: null, error: null });
    assert.ok(missing, 'a pending row with no recorded retry run is stale');
    assert.equal(missing.severity, 'high');
    assert.equal(missing.evidence.age_minutes, null);
    assert.equal(missing.evidence.stale_after_minutes, 30);

    const oldAt = new Date(NOW.getTime() - 31 * 60000).toISOString();
    const old = stale({ available: true, pending: 0, stuck: 1, last_retry_at: oldAt, oldest_age_hours: null, error: null });
    assert.ok(old, 'a stuck row with an old retry run is stale');
    assert.equal(old.evidence.age_minutes, 31);

    const freshAt = new Date(NOW.getTime() - 5 * 60000).toISOString();
    const fresh = { available: true, pending: 2, stuck: 1, last_retry_at: freshAt, oldest_age_hours: null, error: null };
    assert.equal(stale(fresh), undefined, 'a recent retry run is not stale');
    assert.ok(stale(fresh, { PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES: '2' }), 'the limit can be configured');
    assert.equal(
        stale({ available: true, pending: 0, stuck: 0, last_retry_at: oldAt, oldest_age_hours: null, error: null }),
        undefined,
        'no rows means no stale-retry finding'
    );
});

test('only the canonical available, pending, stuck, last retry and error shape is read', () => {
    const legacy = [
        { count: 4 },
        { pending: 2 },
        { still_pending: [{ dead_letter_key: 'a' }] },
        { rows: [{ dead_letter_key: 'b' }, { dead_letter_key: 'c' }] },
        [{ dead_letter_key: 'd' }],
        '4'
    ];
    for (const input of legacy) {
        const { findings } = detectSilentFailures({
            now: NOW,
            ...cleanOptions({ deadLetters: input })
        });
        assert.equal(
            findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING' || item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK' || item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE' || item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_UNAVAILABLE'),
            false,
            JSON.stringify(input)
        );
    }
});

test('an unavailable PayPal webhook dead letter count is a finding, not a clean zero', () => {
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ deadLetters: { available: false, error: 'no dead letter table' } })
    });
    const unavailable = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_UNAVAILABLE');
    assert.ok(unavailable, 'an unreadable dead-letter count must raise a finding');
    assert.equal(unavailable.severity, 'high');
    assert.equal(unavailable.evidence.available, false);
    assert.match(unavailable.evidence.error, /no dead letter table/);
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING'), false);
    assert.equal(findings.some(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_STUCK'), false);
    assert.equal(evidence.webhook_dead_letters.available, false);
    assert.equal(evidence.webhook_dead_letters.pending, null);
    assert.equal(evidence.webhook_dead_letters.stuck, null);
    assert.equal(evidence.webhook_dead_letters.last_retry_at, null);
    assert.equal(evidence.webhook_dead_letters.oldest_age_hours, null);
});

test('a pending dead-letter count reported by the checkout gate is a finding', () => {
    const checkoutGate = {
        url: 'https://checkout.example/health',
        status: 200,
        reported: true,
        blocks: false,
        money: { reported: true, can_take_paid_order: true, missing: [] },
        webhookMetrics: { reported: false, revoke_failed: {}, alert_failed: 0 },
        deadLetters: 2
    };
    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate })
    });
    const finding = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING');
    assert.ok(finding);
    assert.equal(finding.evidence.pending, 2);
    assert.equal(evidence.webhook_dead_letters.pending, 2);
});

test('probe reads a pending dead-letter count from /health and the audit raises PAYPAL_WEBHOOK_DEAD_LETTER_PENDING from it', async (t) => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            config: { checkout_attempts: { blocks_checkout: false } },
            paypal_webhook_dead_letters: 3
        }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/health`;

    const gate = await probeCheckoutGate(url);
    assert.deepEqual(gate.deadLetters, { available: true, pending: 3, stuck: 0, last_retry_at: null, oldest_age_hours: null, error: null });

    const { findings, evidence } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate: gate })
    });
    const finding = findings.find(item => item.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING');
    assert.ok(finding, 'the audit raises the dead-letter finding from the probed count');
    assert.equal(finding.evidence.pending, 3);
    assert.equal(evidence.webhook_dead_letters.pending, 3);
});

test('pendingPaypalWebhookDeadLetterCount reports a failed query as unavailable', async () => {
    resetPostgresRuntimeForTests();
    setPostgresPoolFactory(() => ({
        query: async () => { throw new Error('boom dead letter'); },
        connect: async () => ({ query: async () => { throw new Error('boom dead letter'); }, release() {} })
    }));
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://example.invalid/db';
    try {
        const result = await pendingPaypalWebhookDeadLetterCount();
        assert.equal(result.available, false);
        assert.match(result.error, /boom dead letter/);
    } finally {
        if (previousDatabaseUrl) process.env.DATABASE_URL = previousDatabaseUrl; else delete process.env.DATABASE_URL;
        setPostgresPoolFactory(createPostgresPool);
        resetPostgresRuntimeForTests();
    }
});

test('runSilentFailureAudit reports a failed dead-letter query as unavailable', async () => {
    resetPostgresRuntimeForTests();
    setPostgresPoolFactory(() => ({
        query: async () => { throw new Error('audit boom'); },
        connect: async () => ({ query: async () => { throw new Error('audit boom'); }, release() {} })
    }));
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://example.invalid/db';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-letter-fail-'));
    try {
        const result = await runSilentFailureAudit({ root, now: NOW, write: false, env: process.env });
        assert.ok(result.evidence.webhook_dead_letters);
        assert.equal(result.evidence.webhook_dead_letters.available, false);
        assert.match(result.evidence.webhook_dead_letters.error, /audit boom/);
        assert.equal(result.findings.some(f => f.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_PENDING'), false);
        const unavailable = result.findings.find(f => f.code === 'PAYPAL_WEBHOOK_DEAD_LETTER_UNAVAILABLE');
        assert.ok(unavailable, 'a failed dead-letter query must raise a finding');
        assert.equal(unavailable.evidence.available, false);
        assert.match(unavailable.evidence.error, /audit boom/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        if (previousDatabaseUrl) process.env.DATABASE_URL = previousDatabaseUrl; else delete process.env.DATABASE_URL;
        setPostgresPoolFactory(createPostgresPool);
        resetPostgresRuntimeForTests();
    }
});

test('unchanged webhook counters or no baseline add no finding', () => {
    const checkoutGate = metricsGate({ revoke_failed: { ORDER_NOT_FOUND: 1 }, alert_failed: 1 });
    const unchanged = detectSilentFailures({
        now: NOW,
        ...cleanOptions({ checkoutGate, webhookMetricsBaseline: { revoke_failed: 1, alert_failed: 1 } })
    });
    assert.equal(unchanged.findings.length, 0);
    assert.equal(unchanged.evidence.webhook_metrics.revoke_failed, 1);

    const first = detectSilentFailures({ now: NOW, ...cleanOptions({ checkoutGate }) });
    assert.equal(first.findings.length, 0, 'the first reading is a baseline, not a rise');
    assert.equal(first.evidence.webhook_metrics.baseline, null);
});

test('the audit records the webhook metric baseline and flags only the next rise', async () => {
    const root = tempRoot();
    const first = await runSilentFailureAudit({
        root,
        now: NOW,
        ...cleanOptions({ deadLetters: 0, checkoutGate: metricsGate({ revoke_failed: { QUEUE_WRITE_FAILED: 1 }, alert_failed: 0 }) }),
        write: true
    });
    assert.equal(first.findings.some(item => item.code.startsWith('PAYPAL_WEBHOOK_')), false);
    const state = JSON.parse(fs.readFileSync(path.join(root, 'data', 'resilience', 'silent-state.json'), 'utf8'));
    assert.deepEqual(state.webhook_metrics, { revoke_failed: 1, alert_failed: 0 });

    const alertRise = await runSilentFailureAudit({
        root,
        now: new Date(NOW.getTime() + 15 * 60000),
        ...cleanOptions({ deadLetters: 0, checkoutGate: metricsGate({ revoke_failed: { QUEUE_WRITE_FAILED: 1 }, alert_failed: 1 }) }),
        write: true
    });
    const alertFinding = alertRise.findings.find(item => item.code === 'PAYPAL_WEBHOOK_ALERT_FAILED');
    assert.ok(alertFinding);
    assert.equal(alertRise.findings.some(item => item.code === 'PAYPAL_WEBHOOK_REVOCATION_FAILED'), false);
});

test('the CLI records a blocked checkout gate from CHECKOUT_HEALTH_URL', async (t) => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            config: {
                checkout_attempts: {
                    blocks_checkout: true,
                    block_reason: 'CHECKOUT_ATTEMPT_STORE_INSTANCE_LOCAL',
                    replay_protection: 'store'
                }
            }
        }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());

    const run = await new Promise(resolve => {
        const child = spawn(process.execPath, [
            path.join(process.cwd(), 'scripts', 'silent-failure.mjs'),
            'audit', '--fail-on', 'none', '--json'
        ], {
            env: { ...process.env, CHECKOUT_HEALTH_URL: `http://127.0.0.1:${server.address().port}/health` }
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('close', status => resolve({ status, stdout, stderr }));
    });
    assert.equal(run.status, 0, run.stderr);

    const payload = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
    const finding = payload.plan.findings.find(item => item.code === 'CHECKOUT_GATE_BLOCKED');
    assert.ok(finding, run.stdout);
    assert.match(finding.detail, /CHECKOUT_ATTEMPT_STORE_INSTANCE_LOCAL/);
});

test('held revenue is its own finding, not a blocked payout', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            payoutClaims: { path: 'claims', claims: [], error: null },
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: 'rev-held-1',
                    outcome: 'held',
                    reason: 'NO_PAYABLE_OWNER_ACCOUNT',
                    revenue_event_id: 'rev-held-1',
                    amount: 19,
                    currency: 'EUR',
                    detail: 'no owner account can pay EUR',
                    at: new Date(NOW.getTime() - 2 * 3600000).toISOString()
                }]
            }
        })
    });

    const codes = findings.map(finding => finding.code);
    assert.ok(codes.includes('REVENUE_SETTLEMENT_HELD'), codes.join(', '));
    assert.ok(!codes.includes('REVENUE_SETTLEMENT_BLOCKED'), 'no payout failed for a held row');

    const finding = findings.find(item => item.code === 'REVENUE_SETTLEMENT_HELD');
    assert.match(finding.detail, /rev-held-1/);
    assert.match(finding.detail, /NO_PAYABLE_OWNER_ACCOUNT/);
    assert.equal(finding.evidence.holds[0].currency, 'EUR');
    assert.equal(finding.evidence.holds[0].detail, 'no owner account can pay EUR');
});

test('a row held for a missing currency is explained by its catalog entry', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: 'revenue:evt-no-currency',
                    outcome: 'held',
                    reason: 'CURRENCY_MISSING',
                    revenue_event_id: 'evt-no-currency',
                    amount: 19,
                    currency: null,
                    detail: 'the row has no usable currency code',
                    at: new Date(NOW.getTime() - 2 * 3600000).toISOString()
                }]
            }
        })
    });

    const finding = findings.find(item => item.code === 'REVENUE_SETTLEMENT_HELD');
    assert.ok(finding, findings.map(item => item.code).join(', '));
    assert.match(finding.detail, /evt-no-currency/);
    assert.match(finding.detail, /CURRENCY_MISSING/);
    assert.equal(finding.evidence.holds[0].reason, 'CURRENCY_MISSING');
    assert.equal(finding.evidence.holds[0].currency, null, 'a row with no currency is listed without one');
    assert.ok(FINDING_CATALOG.REVENUE_SETTLEMENT_HELD.remedy.includes('CURRENCY_MISSING'),
        'the remedy tells the operator what to do with the row');
});

test('a batch held by an aggregate payout cap is explained by its catalog entry', () => {
    const batchId = 'BATCH_PAYONEER_0123456789abcdef01234567';
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: `batch:${batchId}`,
                    outcome: 'held',
                    reason: 'CYCLE_PAYOUT_CAP_REACHED',
                    batch_id: batchId,
                    rail: 'PAYONEER',
                    amount: 2500,
                    currency: 'USD',
                    cap: 2500,
                    approved_so_far: 19,
                    detail: "this batch (2500 USD) would take this cycle's auto-approved total to 2519 USD, above the 2500 USD per-cycle cap",
                    at: new Date(NOW.getTime() - 3600000).toISOString()
                }]
            }
        })
    });

    const finding = findings.find(item => item.code === 'REVENUE_SETTLEMENT_HELD');
    assert.ok(finding, findings.map(item => item.code).join(', '));
    assert.match(finding.detail, /CYCLE_PAYOUT_CAP_REACHED/);
    assert.equal(finding.evidence.holds[0].batch_id, batchId);
    assert.equal(finding.evidence.holds[0].cap, 2500, 'the operator sees the cap it hit');
    assert.equal(finding.evidence.holds[0].approved_so_far, 19, 'and how much of the budget is spent');

    const remedy = FINDING_CATALOG.REVENUE_SETTLEMENT_HELD.remedy;
    assert.ok(remedy.includes('CYCLE_PAYOUT_CAP_REACHED'), 'the remedy names the cycle hold');
    assert.ok(remedy.includes('DAILY_PAYOUT_CAP_REACHED'), 'the remedy names the day hold');
});

test('a stale or exhausted daemon budget is a finding, read from the published file', () => {
    const root = tempRoot();
    const store = path.join(root, 'data', 'financial', 'payout-claims.json');
    const health = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(store, JSON.stringify({ version: 1, claims: [] }));

    const publish = snapshot => fs.writeFileSync(health, JSON.stringify(snapshot, null, 2));
    const audit = () => detectSilentFailures({ root, env: {}, now: NOW, ...cleanOptions() });
    const usd = day => ({
        currency: 'USD',
        cycle: { approved: 0, cap: 100, remaining: 100 },
        day
    });

    // A fresh snapshot with room left is the clean case: the file exists and
    // says the budget is current, so nothing is reported.
    publish({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [usd({ approved: 19, cap: 100, remaining: 81 })]
    });
    let codes = audit().findings.map(finding => finding.code);
    assert.ok(!codes.includes('SETTLEMENT_DAEMON_STALE'), codes.join(', '));
    assert.ok(!codes.includes('SETTLEMENT_AUTO_APPROVAL_EXHAUSTED'), codes.join(', '));

    // Older than the daemon said it would refresh: the figures are not today's.
    publish({
        at: new Date(NOW.getTime() - 3 * 3600000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [usd({ approved: 19, cap: 100, remaining: 81 })]
    });
    let findings = audit().findings;
    const stale = findings.find(finding => finding.code === 'SETTLEMENT_DAEMON_STALE');
    assert.ok(stale, findings.map(finding => finding.code).join(', '));
    assert.equal(stale.evidence.path, health, 'the finding names the file it read');
    assert.match(stale.detail, /3h old/);
    assert.match(stale.detail, /refresh within 60 minutes/);
    assert.ok(
        !findings.some(finding => finding.code === 'SETTLEMENT_AUTO_APPROVAL_EXHAUSTED'),
        'a stale budget is not also reported as a current one'
    );

    // Fresh, but the day's ceiling is spent.
    publish({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [usd({ approved: 100, cap: 100, remaining: 0 })]
    });
    findings = audit().findings;
    const exhausted = findings.find(finding => finding.code === 'SETTLEMENT_AUTO_APPROVAL_EXHAUSTED');
    assert.ok(exhausted, findings.map(finding => finding.code).join(', '));
    assert.equal(exhausted.severity, 'medium', 'held revenue, not a failed payout');
    assert.equal(exhausted.evidence.currencies[0].currency, 'USD');
    assert.deepEqual(
        { approved: exhausted.evidence.currencies[0].approved, cap: exhausted.evidence.currencies[0].cap },
        { approved: 100, cap: 100 }
    );
    assert.match(exhausted.detail, /USD \(100 of 100 approved today\)/);

    // A currency with no ceiling approves nothing by itself; cap 0 is not
    // exhaustion.
    publish({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [{
            currency: 'EUR',
            cycle: { approved: 0, cap: 0, remaining: 0 },
            day: { approved: 0, cap: 0, remaining: 0 }
        }]
    });
    codes = audit().findings.map(finding => finding.code);
    assert.ok(!codes.includes('SETTLEMENT_AUTO_APPROVAL_EXHAUSTED'), codes.join(', '));

    // No snapshot at all is the same silence: the budget is unobservable.
    fs.rmSync(health);
    findings = audit().findings;
    const missing = findings.find(finding => finding.code === 'SETTLEMENT_DAEMON_STALE');
    assert.ok(missing, findings.map(finding => finding.code).join(', '));
    assert.match(missing.detail, /no snapshot has been written/);

    // Without the claim store this is not a settlement host, so a snapshot left
    // lying beside where the store would be is not a daemon anyone watches.
    publish({
        at: new Date(NOW.getTime() - 3 * 3600000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [usd({ approved: 100, cap: 100, remaining: 0 })]
    });
    fs.rmSync(store);
    const unchecked = audit();
    codes = unchecked.findings.map(finding => finding.code);
    assert.ok(!codes.includes('SETTLEMENT_DAEMON_STALE'), codes.join(', '));
    assert.ok(!codes.includes('SETTLEMENT_AUTO_APPROVAL_EXHAUSTED'), codes.join(', '));
    assert.equal(unchecked.evidence.settlement_health, null, 'the audit says it did not look');
});

test('an unusable aggregate cap published by the daemon is a finding of its own', () => {
    const root = tempRoot();
    const store = path.join(root, 'data', 'financial', 'payout-claims.json');
    const health = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(store, JSON.stringify({ version: 1, claims: [] }));
    fs.writeFileSync(health, JSON.stringify({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [],
        aggregate_approval_cap_issues: [
            { name: 'AUTO_APPROVE_CYCLE_CAP', kind: 'cycle', currency: 'USD', value: '2,500', issue: 'invalid' },
            { name: 'AUTO_APPROVE_DAY_CAP', kind: 'day', currency: 'USD', value: '0', issue: 'disabled' }
        ]
    }));

    const { findings } = detectSilentFailures({ root, env: {}, now: NOW, ...cleanOptions() });
    const codes = findings.map(finding => finding.code);

    const invalid = findings.find(finding => finding.code === 'SETTLEMENT_APPROVAL_CAP_INVALID');
    assert.ok(invalid, codes.join(', '));
    assert.equal(invalid.severity, 'high');
    assert.match(invalid.detail, /AUTO_APPROVE_CYCLE_CAP="2,500"/);
    assert.match(invalid.detail, /falling back to the derived cap/);
    assert.equal(invalid.evidence.cap_config.currency, 'USD');

    const disabled = findings.find(finding => finding.code === 'SETTLEMENT_AUTO_APPROVAL_DISABLED');
    assert.ok(disabled, 'a zero cap is surfaced too, not only parsed values');
    assert.equal(disabled.severity, 'medium');
    assert.match(disabled.detail, /AUTO_APPROVE_DAY_CAP=0 turns auto-approval off for USD/);

    assert.ok(!codes.includes('SETTLEMENT_DAEMON_STALE'), 'the snapshot is fresh');

    // The same snapshot with the caps left alone raises neither.
    fs.writeFileSync(health, JSON.stringify({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [],
        aggregate_approval_cap_issues: []
    }));
    const clean = detectSilentFailures({ root, env: {}, now: NOW, ...cleanOptions() });
    assert.ok(!clean.findings.some(finding => finding.code === 'SETTLEMENT_APPROVAL_CAP_INVALID'));
    assert.ok(!clean.findings.some(finding => finding.code === 'SETTLEMENT_AUTO_APPROVAL_DISABLED'));
});

test('a published budget that disagrees with the claim store is a finding', () => {
    const root = tempRoot();
    const store = path.join(root, 'data', 'financial', 'payout-claims.json');
    const health = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    const claim = (amount, claimedAt, cycleId = 'CYCLE_TEST_1') => ({
        batch_id: `BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaa${amount === 37 ? '01' : '02'}`,
        rail: 'PAYONEER',
        revenue_event_ids: [`evt-budget-${amount}`],
        amount,
        currency: 'USD',
        status: 'closed',
        approval: 'auto',
        cycle_id: cycleId,
        claimed_at: claimedAt
    });
    fs.writeFileSync(store, JSON.stringify({
        version: 1,
        claims: [
            // 37 was approved before the snapshot; the 19 in the same cycle
            // was claimed after it and must not be counted against it.
            claim(37, new Date(NOW.getTime() - 120000).toISOString()),
            claim(19, new Date(NOW.getTime() + 5000).toISOString())
        ]
    }));

    const publish = (approved, cycleId = 'CYCLE_TEST_1', day = null) => fs.writeFileSync(health, JSON.stringify({
        at: new Date(NOW.getTime() - 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        cycle_id: cycleId,
        ...(day ? { day } : {}),
        auto_approval_budget: [{
            currency: 'USD',
            cycle: { approved, cap: 100, remaining: 100 - approved },
            day: { approved, cap: 500, remaining: 500 - approved }
        }]
    }));
    const audit = () => detectSilentFailures({ root, env: {}, now: NOW, ...cleanOptions() });

    // The bug this guards against: the daemon counted the gross it scanned, so
    // the published total is above what the claims say was approved.
    publish(44);
    let findings = audit().findings;
    const mismatch = findings.find(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH');
    assert.ok(mismatch, findings.map(finding => finding.code).join(', '));
    assert.equal(mismatch.severity, 'high');
    assert.match(mismatch.detail, /USD cycle: published 44, claim store 37/);
    assert.equal(mismatch.evidence.mismatches.length, 2, 'the cycle and the day figures are both checked');
    assert.deepEqual(
        mismatch.evidence.mismatches.map(row => [row.window, row.published, row.claim_store, row.difference]),
        [['cycle', 44, 37, 7], ['day', 44, 37, 7]]
    );
    assert.equal(mismatch.evidence.cycle_id, 'CYCLE_TEST_1');

    // The figures the claims support, as of the snapshot, are clean: the claim
    // written after the snapshot is not counted against it.
    publish(37);
    findings = audit().findings;
    assert.ok(!findings.some(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH'),
        findings.map(finding => finding.code).join(', '));

    // A snapshot whose cycle id does not match the claims has no cycle figure
    // they can support.
    publish(37, 'CYCLE_TEST_OTHER');
    findings = audit().findings;
    const cycleOnly = findings.find(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH');
    assert.ok(cycleOnly, 'a cycle total no claim belongs to is reported');
    assert.deepEqual(
        cycleOnly.evidence.mismatches.map(row => row.window),
        ['cycle'],
        'the day figure still agrees, so only the cycle is reported'
    );

    // The day is the one the snapshot names, not the date in its timestamp: a
    // figure counted for the previous UTC day is compared with that day's
    // claims, which is what the daemon counted.
    publish(37, 'CYCLE_TEST_1', '2026-11-10');
    findings = audit().findings;
    const dayOnly = findings.find(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH');
    assert.ok(dayOnly, 'a day figure keyed on another date is reported');
    assert.deepEqual(
        dayOnly.evidence.mismatches.map(row => [row.window, row.published, row.claim_store]),
        [['day', 37, 0]],
        'the cycle figure still agrees, so only the day is reported'
    );
});

test('a cycle record rebuilt from the claims is reported, and its window is what counts', () => {
    const root = tempRoot();
    const store = path.join(root, 'data', 'financial', 'payout-claims.json');
    const health = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    const at = new Date(NOW.getTime() - 60000).toISOString();
    // The claim predates the rebuilt cycle's id, so only the window the daemon
    // published can attribute it to the cycle.
    fs.writeFileSync(store, JSON.stringify({
        version: 1,
        claims: [{
            batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaa09',
            rail: 'PAYONEER',
            revenue_event_ids: ['evt-rebuilt-window'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: new Date(NOW.getTime() - 90000).toISOString()
        }]
    }));
    fs.writeFileSync(health, JSON.stringify({
        at,
        pid: 42,
        stale_after_ms: 3600000,
        cycle_id: 'CYCLE_REBUILT_1',
        cycle_started_at: new Date(NOW.getTime() - 120000).toISOString(),
        cycle_rebuilt_at: at,
        cycle_rebuilt_because: 'no cycle record existed while the last interval had auto-approved claims',
        day: at.slice(0, 10),
        auto_approval_budget: [{
            currency: 'USD',
            cycle: { approved: 40, cap: 100, remaining: 60 },
            day: { approved: 40, cap: 500, remaining: 460 }
        }]
    }));

    const { findings } = detectSilentFailures({ root, env: {}, now: NOW, ...cleanOptions() });
    const rebuilt = findings.find(finding => finding.code === 'SETTLEMENT_CYCLE_REBUILT');
    assert.ok(rebuilt, findings.map(finding => finding.code).join(', '));
    assert.equal(rebuilt.severity, 'medium');
    assert.match(rebuilt.detail, /rebuilt from the payout claims/);
    assert.match(rebuilt.detail, /no cycle record existed/);
    assert.equal(rebuilt.evidence.cycle_started_at, new Date(NOW.getTime() - 120000).toISOString());

    // The window counted the unstamped claim, so the published figure is the
    // store's: a rebuild must not read as a budget mismatch.
    assert.ok(!findings.some(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH'),
        findings.map(finding => finding.code).join(', '));
});

test('a hold left by the late-refund re-check is explained by its catalog entry', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: 'revenue:evt-reheld-1',
                    outcome: 'held',
                    reason: 'REVERSALS_CHANGED',
                    revenue_event_id: 'evt-reheld-1',
                    capture_id: '5O190127TN364715R',
                    amount: 19,
                    currency: 'USD',
                    detail: 'its reversals now cover the capture (0)',
                    at: new Date(NOW.getTime() - 2 * 3600000).toISOString()
                }]
            }
        })
    });

    const finding = findings.find(item => item.code === 'REVENUE_SETTLEMENT_HELD');
    assert.ok(finding, findings.map(item => item.code).join(', '));
    assert.match(finding.detail, /REVERSALS_CHANGED/);
    assert.equal(finding.evidence.holds[0].reason, 'REVERSALS_CHANGED');

    // Every reason the daemon can write into a hold needs an instruction in
    // the entry's remedy; the prose around it stays free to change. The scan
    // is what makes a reason added to the daemon fail here until the entry
    // explains it, instead of pinning any sentence.
    const entry = FINDING_CATALOG.REVENUE_SETTLEMENT_HELD;
    const daemonSource = fs.readFileSync(new URL('../auto_settlement_daemon.js', import.meta.url), 'utf8');
    // Every reason literal the daemon writes, whether it is a hold record or a
    // reason returned from a helper and carried into one (the aggregate caps),
    // including a defaulted reason (`reason: extra.reason ?? '…'`).
    const written = [...new Set([...daemonSource.matchAll(
        /reason:\s*[^,\n]*?'([A-Z_]+)'/g
    )].map(match => match[1]))].sort();
    assert.deepEqual(written, [
        'CURRENCY_MISMATCH',
        'CURRENCY_MISSING',
        'CYCLE_PAYOUT_CAP_REACHED',
        'DAILY_PAYOUT_CAP_REACHED',
        'MANUAL_APPROVAL_REQUIRED',
        'NO_PAYABLE_OWNER_ACCOUNT',
        'REVERSALS_CHANGED'
    ], 'the scan must find every hold reason the daemon writes');
    for (const reason of written) {
        assert.ok(entry.remedy.includes(reason), `the remedy has no instruction for a ${reason} hold`);
    }
    assert.match(entry.remedy, /REVERSALS_UNREADABLE/, 'the unreadable half is named');
    assert.match(entry.remedy, /REVERSALS_COVER_CAPTURE/, 'the covered half is named');
    assert.match(entry.remedy, /authorized_net/);
    assert.match(entry.remedy, /fresh_total/);
});

test('a healthy webhook probe adds no finding', () => {
    const probes = [{ url: 'https://host/api/webhooks/paypal', status: 400, verdict: 'reachable', ok: true }];
    const { findings } = detectSilentFailures({ now: NOW, ...cleanOptions({ webhookProbes: probes }) });
    assert.deepEqual(findings, []);
});


test('a capture whose refunds exceed it is reported with its exposure', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: 'rev-exceed-1',
                    outcome: 'blocked',
                    reason: 'reversals_exceed_capture',
                    revenue_event_id: 'rev-exceed-1',
                    capture_id: 'cap-exceed-1',
                    gross_amount: 19,
                    reversed_amount: 25,
                    currency: 'USD',
                    at: new Date(NOW.getTime() - 2 * 3600000).toISOString()
                }]
            }
        })
    });

    const finding = findings.find(item => item.code === 'REVENUE_REVERSALS_EXCEED_CAPTURE');
    assert.ok(finding, findings.map(item => item.code).join(', '));
    assert.match(finding.detail, /cap-exceed-1/);
    assert.equal(finding.evidence.captures[0].capture_id, 'cap-exceed-1');
    assert.equal(finding.evidence.captures[0].gross_amount, 19);
    assert.equal(finding.evidence.captures[0].reversed_amount, 25);
    assert.equal(finding.evidence.captures[0].exposure, 6);
    assert.ok(!findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'),
        'an exceeded capture is its own finding, not a generic blocked payout');
});

test('a capture paid without asking the provider is its own finding', () => {
    const { findings } = detectSilentFailures({
        now: NOW,
        ...cleanOptions({
            settlementBlocks: {
                path: 'settlement-blocks.ndjson',
                records: [{
                    key: 'revenue:evt-psp-skip',
                    outcome: 'psp_unverified',
                    reason: 'psp_not_configured',
                    revenue_event_id: 'evt-psp-skip',
                    psp_transaction_id: '5O190127TN364715T',
                    amount: 19,
                    currency: 'USD',
                    detail: 'capture 5O190127TN364715T was not verified against PayPal: psp_not_configured; MONEY_GATE_ALLOW_UNVERIFIED_PSP allows the skip',
                    source: 'money-moved-gate',
                    at: new Date(NOW.getTime() - 3600000).toISOString()
                }]
            }
        })
    });

    const finding = findings.find(item => item.code === 'REVENUE_PSP_VERIFICATION_SKIPPED');
    assert.ok(finding, findings.map(item => item.code).join(', '));
    assert.match(finding.detail, /evt-psp-skip|5O190127TN364715T/);
    assert.equal(finding.evidence.rows[0].reason, 'psp_not_configured');
    assert.equal(finding.evidence.rows[0].psp_transaction_id, '5O190127TN364715T');
    assert.ok(!findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'),
        'a skipped provider check is its own finding, not a generic blocked payout');
});

test('every catalog finding has a full remediation contract', () => {
    for (const [code, meta] of Object.entries(FINDING_CATALOG)) {
        for (const field of ['title', 'impact', 'containment', 'obligation', 'remedy', 'mitigation', 'verification', 'owner_action', 'sla_hours']) {
            assert.ok(meta[field], `${code} is missing ${field}`);
        }
        assert.ok(['low', 'warning', 'medium', 'high', 'critical'].includes(meta.severity), `${code} has an invalid severity`);
    }
    assert.ok(listMitigations().every(item => item.status === 'implemented'));
});
