import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { latchEmergencyStop } from '../src/financial/settlement-emergency-stop.mjs';

import { startStub } from '../scripts/lib/http-stub.mjs';
import {
    completeSettlementCycle,
    openSettlementCycle,
    payoutClaimStoreBackupPath,
    readSettlementCycle,
    releasedPayoutAttempts,
    resolvePayoutClaim,
    settlementCyclePath
} from '../src/financial/payout-claims.mjs';
import { openSettlementBlocks, readSettlementBlocks } from '../src/resilience/settlement-blocks.mjs';
import { FINDING_CATALOG, detectSilentFailures } from '../src/resilience/silent-failure.mjs';
import { OWNER_ACCOUNTS } from '../src/owner-directive.mjs';
import { EvidenceIntegrityChain } from '../src/real/evidence-integrity.mjs';
import { MoneyMovedGate } from '../src/real/money-moved-gate.mjs';

/**
 * The settlement daemon is exercised against an in-memory Base44 store and a
 * loopback HTTP stub; it never reaches PayPal, Base44 or any other network.
 * The money-moved gate's downstream checks (proof validator, evidence chain)
 * are stubbed because they are tested where they live, and the gate is called
 * with a positive amount here.
 *
 * Each rail in this repo's routing is a CSV rail for ordinary amounts, which
 * is exactly the path that used to be marked settled without paying.
 */
const stub = await startStub(() => ({ status: 200, body: { name: 'UNEXPECTED_PAYPAL_CALL' } }));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settlement-daemon-'));
const storePath = path.join(tmp, 'base44-store.json');
const exportsDir = path.join(tmp, 'exports');
fs.mkdirSync(exportsDir, { recursive: true });
const claimStore = path.join(tmp, 'data', 'financial', 'payout-claims.json');
const stopFile = path.join(tmp, 'data', 'financial', 'settlement-emergency-stop.json');
const daemonPath = fileURLToPath(new URL('../auto_settlement_daemon.js', import.meta.url));
process.chdir(tmp);

Object.assign(process.env, {
    BASE44_OFFLINE: 'true',
    BASE44_OFFLINE_STORE_PATH: storePath,
    PAYOUT_CLAIM_STORE: claimStore,
    SETTLEMENT_EMERGENCY_STOP_FILE: stopFile,
    PAYPAL_API_BASE_URL: stub.url,
    PAYPAL_CLIENT_ID: 'stub-client-id',
    PAYPAL_CLIENT_SECRET: 'stub-client-secret',
    SWARM_LIVE: 'false',
    NO_PLATFORM_WALLET: 'true',
    ENABLE_IMMEDIATE_SETTLEMENT: 'false',
    MAX_SETTLEMENT_DELAY_HOURS: '24',
    SETTLEMENT_CHECK_INTERVAL_MS: '60000',
    // High enough that the cases about other rules are not bounded by the
    // aggregate caps; the cap cases set their own figures for one test.
    AUTO_APPROVE_CYCLE_CAP: '1000000',
    AUTO_APPROVE_DAY_CAP: '1000000'
});

const daemon = await import('../auto_settlement_daemon.js');

// The money-moved gate's own checks are stubbed where they are tested; the
// evidence *agreement* check under test here lives in the revenue gate, which
// reads the block bound at ingest. Each store row gets a block that matches it,
// as ingest would have written, unless a test overrides one.
const savedGate = MoneyMovedGate.assertMoneyMoved;
const savedBlock = EvidenceIntegrityChain.fetchBlockForEvent;
MoneyMovedGate.assertMoneyMoved = async () => true;
const blockOverrides = new Map();
EvidenceIntegrityChain.fetchBlockForEvent = async eventId => {
    if (blockOverrides.has(eventId)) return blockOverrides.get(eventId);
    const record = readEvents().find(row => row.id === eventId);
    if (!record) return null;
    const proof = record.verification_proof;
    return {
        eventId,
        proof: {
            type: 'psp_transaction_id',
            psp_id: proof.psp_id,
            amount: Number(record.amount),
            currency: record.currency,
            timestamp: proof.timestamp
        }
    };
};

test.after(async () => {
    MoneyMovedGate.assertMoneyMoved = savedGate;
    EvidenceIntegrityChain.fetchBlockForEvent = savedBlock;
    await stub.close();
});

const BATCHING_WINDOW_HOURS = 24;

function hoursAgo(hours) {
    return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

// The daemon only settles revenue that has waited out the batching window, so
// the default fixture is already due: 48 h old, well past the 24 h window.
function revenueEvent(id, amount, overrides = {}) {
    const now = hoursAgo(48);
    return {
        id,
        amount,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        created_at: now,
        created_date: now,
        verification_proof: {
            type: 'paypal_capture',
            psp_id: '5O190127TN364715T',
            amount,
            currency: 'USD',
            timestamp: now
        },
        ...overrides
    };
}

function eurRevenueEvent(id, amount, overrides = {}) {
    return revenueEvent(id, amount, {
        currency: 'EUR',
        verification_proof: {
            type: 'paypal_capture',
            psp_id: '5O190127TN364715T',
            amount,
            currency: 'EUR',
            timestamp: hoursAgo(48)
        },
        ...overrides
    });
}

function writeEvents(events) {
    fs.writeFileSync(storePath, JSON.stringify({ entities: { RevenueEvent: { records: events } } }));
}

/** The stop latch outlives the process that wrote it, so tests clear it. */
function resetStop() {
    fs.rmSync(stopFile, { force: true });
}

/** Run the daemon CLI in a fresh process, as a restart would. */
function runDaemon(args) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [daemonPath, ...args], { cwd: tmp, env: { ...process.env } });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('close', status => resolve({ status, stdout, stderr }));
    });
}

function writeStore({ revenueEvents = [], payoutItems = [] }) {
    fs.writeFileSync(storePath, JSON.stringify({
        entities: {
            RevenueEvent: { records: revenueEvents },
            PayoutItem: { records: payoutItems }
        }
    }));
}

function readEvents(entityName = 'RevenueEvent') {
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return store.entities[entityName].records;
}

function exportFiles() {
    return fs.readdirSync(exportsDir).sort();
}

function csvText() {
    return exportFiles().map(name => fs.readFileSync(path.join(exportsDir, name), 'utf8')).join('\n');
}

/**
 * A clean host: no claims, and a finished cycle record. The record matters as
 * much as the empty store — without it a test that seeds a claim looks like a
 * host whose record was lost, and the daemon rebuilds a window around that
 * claim (which is what the rebuild tests explicitly ask for).
 */
function resetClaims() {
    fs.rmSync(claimStore, { force: true });
    fs.rmSync(payoutClaimStoreBackupPath(process.cwd()), { force: true });
    const cycleFile = settlementCyclePath(process.cwd());
    fs.mkdirSync(path.dirname(cycleFile), { recursive: true });
    fs.writeFileSync(cycleFile, JSON.stringify({
        version: 1,
        cycle_id: `CYCLE_TEST_${Date.now()}`,
        started_at: new Date(Date.now() - 120_000).toISOString(),
        ends_at: new Date(Date.now() - 60_000).toISOString(),
        completed_at: new Date(Date.now() - 60_000).toISOString()
    }));
}

function claims() {
    if (!fs.existsSync(claimStore)) return [];
    return JSON.parse(fs.readFileSync(claimStore, 'utf8')).claims;
}

function writeClaims(records) {
    fs.mkdirSync(path.dirname(claimStore), { recursive: true });
    fs.writeFileSync(claimStore, JSON.stringify({ version: 1, claims: records }, null, 2));
}

/** Set env vars for one test and restore them after, even when it throws. */
async function withEnvVars(values, fn) {
    const saved = new Map();
    for (const [key, value] of Object.entries(values)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

function claimRecord(overrides = {}) {
    return {
        batch_id: 'BATCH_PAYONEER_0123456789abcdef01234567',
        rail: 'PAYONEER',
        revenue_event_ids: ['evt-claimed-1'],
        amount: 19,
        currency: 'USD',
        status: 'in_flight',
        claimed_at: hoursAgo(1),
        closed_at: null,
        execution: null,
        error: null,
        ...overrides
    };
}

test('a CSV rail exports for payment without marking the revenue settled', async () => {
    writeEvents([revenueEvent('evt-csv-1', 19)]);

    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'export_ready', 'an exported row is not a payment');
    assert.equal(record.settled, false, 'a CSV that may never be uploaded must not claim settlement');
    assert.equal(record.paid_out, false);
    assert.equal(typeof record.exported_at, 'string');
    assert.equal(record.settled_at, undefined);
    assert.match(record.payout_batch_id, /^BATCH_PAYONEER_[0-9a-f]{24}$/);

    const files = exportFiles();
    assert.deepEqual(files, [`payoneer_${record.payout_batch_id}.csv`]);
    assert.match(csvText(), /evt-csv-1/);

    assert.equal(daemon.getDaemonHealth().totalSettled, 0, 'exported money is not settled money');
    assert.equal(stub.hits.length, 0, 'the CSV rails never call a provider');

    const [claim] = claims();
    assert.equal(claim.batch_id, record.payout_batch_id);
    assert.equal(claim.status, 'closed', 'a marked batch closes its claim');
    assert.deepEqual(daemon.getDaemonHealth().payout_claims.open, []);
});

test('the Payoneer rail creates the exports directory when it is missing', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    writeEvents([revenueEvent('evt-mkdir-1', 19)]);

    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'export_ready');
    assert.equal(fs.existsSync(exportsDir), true, 'a fresh checkout has no exports/');
    assert.deepEqual(exportFiles(), [`payoneer_${record.payout_batch_id}.csv`]);
    assert.match(csvText(), /evt-mkdir-1/);
});

test('a completed export leaves no temp file behind and is complete', async () => {
    process.chdir(tmp);
    resetClaims();
    resetStop();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    writeEvents([revenueEvent('evt-atomic-1', 19)]);
    await daemon.performSettlementCycle();

    const leftovers = fs.readdirSync(exportsDir).filter(n => n.includes('.tmp-'));
    assert.equal(leftovers.length, 0, 'no temp file is left behind after a completed export');
    assert.match(csvText(), /evt-atomic-1/, 'the exported file is complete');
});


test('a batch pays the destination the selection returned, not a registry constant', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    // Re-identify the primary Payoneer account (to the other allowlisted id).
    // The CSV must follow the account the selection chose, not a constant.
    const original = OWNER_ACCOUNTS.payoneer.accountId;
    OWNER_ACCOUNTS.payoneer.accountId = '101137054';
    try {
        writeEvents([revenueEvent('evt-payee-1', 19)]);
        await daemon.performSettlementCycle();
    } finally {
        OWNER_ACCOUNTS.payoneer.accountId = original;
    }

    assert.equal(readEvents()[0].status, 'export_ready');
    const text = csvText();
    assert.match(text, /101137054/);
    assert.doesNotMatch(text, new RegExp(original));
});

test('a negative reversal row is never settled or exported', async () => {
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([
        revenueEvent('evt-pos-1', 19),
        revenueEvent('evt-rev-1', -19)
    ]);

    await daemon.performSettlementCycle();

    const records = readEvents();
    const reversal = records.find(record => record.id === 'evt-rev-1');
    const positive = records.find(record => record.id === 'evt-pos-1');

    assert.equal(reversal.settled, false);
    assert.equal(reversal.status, 'VERIFIED');
    assert.equal(reversal.payout_batch_id, undefined, 'a reversal must not enter a payout batch');
    assert.doesNotMatch(csvText(), /evt-rev-1/);

    assert.equal(positive.status, 'export_ready');
    assert.match(csvText(), /evt-pos-1/);
});

test('the batch id is derived from the batch, so a retry reproduces it', async () => {
    const events = [{ id: 'a', amount: 19, currency: 'USD' }, { id: 'b', amount: 5, currency: 'USD' }];
    const first = daemon.computeBatchId('PAYPAL', events);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(daemon.computeBatchId('PAYPAL', [...events].reverse()), first, 'order must not matter');
    assert.equal(daemon.computeBatchId('PAYPAL', [{ id: 'a' }]), daemon.computeBatchId('PAYPAL', [{ id: 'a' }]));
    assert.notEqual(daemon.computeBatchId('PAYPAL', [{ id: 'a' }]), first);
    assert.notEqual(daemon.computeBatchId('BANK_WIRE', events), first, 'rails are distinct batches');
    assert.notEqual(
        daemon.computeBatchId('PAYPAL', [events[0], { ...events[1], amount: 6 }]),
        first,
        'a changed amount is a different transfer under the same rows'
    );
    assert.notEqual(
        daemon.computeBatchId('PAYPAL', [events[0], { ...events[1], currency: 'EUR' }]),
        first,
        'a changed currency is a different transfer under the same rows'
    );
    assert.notEqual(daemon.computeBatchId('PAYPAL', events, { attempt: 1 }), first, 'a released attempt gets a new id');
    assert.match(first, /^BATCH_PAYPAL_[0-9a-f]{24}$/);
});

test('a retried cycle cannot export again under a closed batch id', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-retry-1', 19)]);

    await daemon.performSettlementCycle();
    const firstId = readEvents()[0].payout_batch_id;
    const firstFiles = exportFiles();
    const [firstClaim] = claims();
    assert.equal(firstClaim.batch_id, firstId);
    assert.equal(firstClaim.status, 'closed', 'the CSV export closed the claim');

    // The mark is lost (crash between export and update) and the event is
    // picked up again. The batch id is reproduced — which is the guard: its
    // claim is closed, so the same transfer is not written a second time.
    writeEvents([revenueEvent('evt-retry-1', 19)]);
    await daemon.performSettlementCycle();

    assert.deepEqual(exportFiles(), firstFiles, 'no second export under the closed id');
    const records = claims();
    assert.equal(records.length, 1, 'the closed claim is not replaced');
    assert.equal(records[0].status, 'closed');
    assert.equal(records[0].execution.export_filename, firstClaim.execution.export_filename);
    assert.equal(readEvents()[0].status, 'VERIFIED', 'the row waits for the export confirmation');
});

test('the batching window settles aged revenue and leaves fresh events alone', async () => {
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const aged = hoursAgo(BATCHING_WINDOW_HOURS + 1);
    const fresh = new Date().toISOString();
    writeEvents([
        revenueEvent('evt-aged-1', 19, { created_at: aged, created_date: aged }),
        revenueEvent('evt-fresh-1', 19, { created_at: fresh, created_date: fresh })
    ]);

    await daemon.performSettlementCycle();

    const records = readEvents();
    const agedRecord = records.find(record => record.id === 'evt-aged-1');
    const freshRecord = records.find(record => record.id === 'evt-fresh-1');

    assert.equal(agedRecord.status, 'export_ready', 'revenue past the window must be picked up');
    assert.match(csvText(), /evt-aged-1/);

    assert.equal(freshRecord.status, 'VERIFIED', 'revenue inside the window waits for a later cycle');
    assert.equal(freshRecord.settled, false);
    assert.equal(freshRecord.payout_batch_id, undefined, 'a fresh event must not enter a batch');
    assert.doesNotMatch(csvText(), /evt-fresh-1/);
});

test('a row in a currency no owner account receives is left for a human', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-usd-mixed-1', 19), eurRevenueEvent('evt-eur-mixed-1', 19)]);

    await daemon.performSettlementCycle();

    const rows = readEvents();
    assert.equal(rows.find(row => row.id === 'evt-usd-mixed-1').status, 'export_ready');
    const eur = rows.find(row => row.id === 'evt-eur-mixed-1');
    assert.equal(eur.status, 'VERIFIED', 'a euro row is not paid as dollars');
    assert.equal(eur.payout_batch_id, undefined);
    assert.equal(exportFiles().length, 1, 'the euro row is not exported');
    assert.doesNotMatch(csvText(), /evt-eur-mixed-1/);
});



test('the aggregate caps hold a batch that is under its own per-batch ceiling', () => {
    const cycleCap = daemon.getAggregateApprovalCap('cycle', 'USD');
    const dayCap = daemon.getAggregateApprovalCap('day', 'USD');
    assert.equal(typeof cycleCap, 'number');
    assert.equal(typeof dayCap, 'number');

    const cycleHold = daemon.aggregateApprovalHold({
        currency: 'USD',
        amount: 19,
        cycleApproved: cycleCap - 10,
        dayApproved: 0
    });
    assert.equal(cycleHold.reason, 'CYCLE_PAYOUT_CAP_REACHED');
    assert.equal(cycleHold.cap, cycleCap);
    assert.equal(cycleHold.approved_so_far, cycleCap - 10);
    assert.equal(cycleHold.batch_amount, 19);
    assert.match(cycleHold.detail, /per-cycle cap/);

    const dayHold = daemon.aggregateApprovalHold({
        currency: 'USD',
        amount: 19,
        cycleApproved: 0,
        dayApproved: dayCap - 10
    });
    assert.equal(dayHold.reason, 'DAILY_PAYOUT_CAP_REACHED');
    assert.equal(dayHold.cap, dayCap);
    assert.match(dayHold.detail, /per-day cap/);

    assert.equal(daemon.aggregateApprovalHold({
        currency: 'USD',
        amount: 19,
        cycleApproved: cycleCap - 20,
        dayApproved: dayCap - 20
    }), null, 'a batch that fits both caps is approved');
});

test('a currency with no ceiling has no auto-approved budget', () => {
    // The daemon holds such a currency at the ceiling check before the cap is
    // read; the zero keeps that ordering from ever turning into an approval.
    assert.equal(daemon.getAggregateApprovalCap('cycle', 'EUR'), 0);
    assert.equal(daemon.getAggregateApprovalCap('day', 'EUR'), 0);
});

test('a zero aggregate cap disables auto-approval instead of becoming the default', async () => {
    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '0', AUTO_APPROVE_DAY_CAP: '0' }, async () => {
        assert.equal(daemon.getAggregateApprovalCap('cycle', 'USD'), 0);
        assert.equal(daemon.getAggregateApprovalCap('day', 'USD'), 0);

        assert.deepEqual(
            daemon.aggregateApprovalCapIssues(process.env).map(issue => [issue.name, issue.issue]),
            [
                ['AUTO_APPROVE_CYCLE_CAP', 'disabled'],
                ['AUTO_APPROVE_DAY_CAP', 'disabled']
            ],
            'the zero is surfaced, not treated as an absent variable'
        );

        const held = daemon.aggregateApprovalHold({ currency: 'USD', amount: 19 });
        assert.equal(held?.reason, 'CYCLE_PAYOUT_CAP_REACHED', 'nothing is approved by itself');
        assert.equal(held?.cap, 0);
    });
});

test('an unparseable aggregate cap is reported and approves nothing, never the default', async () => {
    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '2,500', AUTO_APPROVE_DAY_CAP: '-1' }, async () => {
        assert.equal(daemon.getAggregateApprovalCap('cycle', 'USD'), 0);
        assert.equal(daemon.getAggregateApprovalCap('day', 'USD'), 0);
        assert.equal(daemon.aggregateApprovalHold({ currency: 'USD', amount: 19 })?.cap, 0);

        const issues = daemon.aggregateApprovalCapIssues(process.env);
        assert.deepEqual(
            issues.map(issue => [issue.name, issue.value, issue.issue]),
            [
                ['AUTO_APPROVE_CYCLE_CAP', '2,500', 'invalid'],
                ['AUTO_APPROVE_DAY_CAP', '-1', 'invalid']
            ]
        );

        const lines = [];
        const reported = daemon.reportAggregateApprovalCapConfig({
            stderr: { write: chunk => lines.push(String(chunk)) }
        });
        assert.equal(reported.length, 2);
        assert.match(lines[0], /^FINDING SETTLEMENT_APPROVAL_CAP_INVALID \[high\] AUTO_APPROVE_CYCLE_CAP="2,500"/);
        assert.match(lines[0], /does not fall back to the derived cycle cap/);
        assert.match(lines.join(''), /AUTO_APPROVE_DAY_CAP="-1"/);
    });

    // A zero is its own finding: it is a decision, not a typo.
    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '0', AUTO_APPROVE_DAY_CAP: '100' }, async () => {
        const lines = [];
        daemon.reportAggregateApprovalCapConfig({ stderr: { write: chunk => lines.push(String(chunk)) } });
        assert.equal(lines.length, 1);
        assert.match(lines[0], /^FINDING SETTLEMENT_AUTO_APPROVAL_DISABLED \[medium\] AUTO_APPROVE_CYCLE_CAP=0/);
    });
});

test('an unset cap still derives from the currency ceiling', async () => {
    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: undefined, AUTO_APPROVE_DAY_CAP: undefined }, async () => {
        const cycleCap = daemon.getAggregateApprovalCap('cycle', 'USD');
        const dayCap = daemon.getAggregateApprovalCap('day', 'USD');
        assert.ok(cycleCap > 0, 'the derived cycle cap is the per-batch ceiling');
        assert.equal(dayCap, cycleCap * 5);
        assert.deepEqual(daemon.aggregateApprovalCapIssues(process.env), []);
    });
});

test('a cycle that would approve above its aggregate cap records the hold and pays nothing', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-cycle-cap', 19)]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '10' }, async () => {
        await daemon.performSettlementCycle();
    });

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'the held row is neither settled nor exported');
    assert.deepEqual(exportFiles(), [], 'a held batch writes no payout instruction');
    assert.deepEqual(claims(), [], 'a held batch claims nothing');

    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'CYCLE_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.outcome, 'held', 'the hold is recorded where the audit reads it');
    assert.match(line?.key ?? '', /^batch:/);
    assert.equal(line?.currency, 'USD');
    assert.equal(line?.amount, 19);
    assert.match(line?.detail ?? '', /per-cycle cap/);
});

test('a second batch in one cycle is held once the first spends the cycle budget', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // Two dollar batches in one cycle: 19 routes to Payoneer, 2500 to the bank,
    // so each is under its own per-batch ceiling and only the aggregate cycle
    // cap can hold one. The second capture id differs because one provider
    // capture pays once: the first batch settles its row before the second is
    // considered.
    //
    // The daemon reads the ledger newest first, so which batch spends the cap is
    // decided by these two rows' `created_date`. Leaving both at `hoursAgo(48)`
    // made that a coin toss: the fixtures are built a fraction of a millisecond
    // apart, and when the second crossed a millisecond boundary it sorted ahead
    // of the first and took the budget, failing the case in roughly one full run
    // in five. The ages are pinned apart so the order the assertions describe is
    // the order that runs.
    writeEvents([
        revenueEvent('evt-cycle-share-1', 19),
        revenueEvent('evt-cycle-share-2', 2500, {
            created_at: hoursAgo(49),
            created_date: hoursAgo(49),
            verification_proof: {
                type: 'paypal_capture',
                psp_id: '7AB12345CD678901E',
                amount: 2500,
                currency: 'USD',
                timestamp: hoursAgo(49)
            }
        })
    ]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '2500' }, async () => {
        await daemon.performSettlementCycle();
    });

    const rows = readEvents();
    const first = rows.find(row => row.id === 'evt-cycle-share-1');
    const second = rows.find(row => row.id === 'evt-cycle-share-2');
    assert.equal(first.status, 'export_ready', 'the first batch is approved and exported');
    assert.equal(second.status, 'VERIFIED', 'the second batch is held, not paid');
    assert.equal(exportFiles().length, 1, 'only the first batch has an instruction');

    const claimed = claims();
    assert.equal(claimed.length, 1, 'the held batch claims nothing');
    assert.equal(claimed[0].amount, 19);
    assert.deepEqual(claimed[0].revenue_event_ids, ['evt-cycle-share-1']);

    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'CYCLE_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.outcome, 'held');
    assert.match(line?.batch_id ?? '', /^BATCH_BANK_WIRE_[0-9a-f]{24}$/);
    assert.notEqual(line?.batch_id, first.payout_batch_id, 'the held batch is not the one that was paid');
    assert.equal(line?.amount, 2500);
    assert.equal(line?.approved_so_far, 19, 'the hold reports what the first batch already spent');
    assert.equal(line?.currency, 'USD');
    assert.match(line?.detail ?? '', /per-cycle cap/);
});

test('earlier auto-approved claims count against the day cap', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa',
            revenue_event_ids: ['evt-earlier'],
            amount: 95,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: new Date().toISOString()
        })
    ]);
    writeEvents([revenueEvent('evt-day-cap', 19)]);

    await withEnvVars({ AUTO_APPROVE_DAY_CAP: '100' }, async () => {
        await daemon.performSettlementCycle();
    });

    assert.deepEqual(
        claims().map(claim => claim.batch_id),
        ['BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa'],
        'no second batch is claimed'
    );
    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED');
    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'DAILY_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.outcome, 'held');
    assert.equal(line?.approved_so_far, 95, 'the hold reports the total already approved today');
    assert.match(line?.detail ?? '', /per-day cap/);
});

test('an earlier claim with no approval marker still counts against the day cap', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // No approval field: written before the daemon marked its claims. The
    // daemon is the only writer, so it was the daemon that approved this one.
    const legacy = claimRecord({
        batch_id: 'BATCH_PAYONEER_cccccccccccccccccccccccc',
        revenue_event_ids: ['evt-legacy'],
        amount: 95,
        currency: 'USD',
        status: 'closed',
        claimed_at: new Date().toISOString()
    });
    assert.equal(legacy.approval, undefined);
    writeClaims([legacy]);
    writeEvents([revenueEvent('evt-unmarked-day-cap', 19)]);

    await withEnvVars({ AUTO_APPROVE_DAY_CAP: '100' }, async () => {
        await daemon.performSettlementCycle();
    });

    assert.deepEqual(
        claims().map(claim => claim.batch_id),
        ['BATCH_PAYONEER_cccccccccccccccccccccccc'],
        'no second batch is claimed'
    );
    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'the unmarked claim spends the day budget');
    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'DAILY_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.outcome, 'held');
    assert.equal(line?.approved_so_far, 95, 'the unmarked claim counts toward the total');
});

test('a transfer a human approved does not spend the daemon\'s day budget', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb',
            revenue_event_ids: ['evt-manual'],
            amount: 95,
            currency: 'USD',
            status: 'closed',
            approval: 'manual',
            claimed_at: new Date().toISOString()
        })
    ]);
    writeEvents([revenueEvent('evt-auto-day', 19)]);

    await withEnvVars({ AUTO_APPROVE_DAY_CAP: '100' }, async () => {
        await daemon.performSettlementCycle();
    });

    const [record] = readEvents();
    assert.equal(record.status, 'export_ready', 'the manual transfer did not consume the auto budget');
    const auto = claims().find(claim => claim.approval === 'auto');
    assert.equal(auto?.amount, 19);
});

test('a run that joins an open cycle spends the budget its claims already carry', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    // A cycle a previous process opened and did not finish: its record is still
    // inside its window, and it already approved 40 USD that the restart must
    // count. Nothing of that process is in memory here.
    const cycleFile = settlementCyclePath(process.cwd());
    fs.mkdirSync(path.dirname(cycleFile), { recursive: true });
    const cycleId = 'CYCLE_RESTART_TEST_0001';
    fs.writeFileSync(cycleFile, JSON.stringify({
        version: 1,
        cycle_id: cycleId,
        started_at: hoursAgo(0.05),
        ends_at: new Date(Date.now() + 3_600_000).toISOString(),
        interval_ms: 60_000
    }));
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_ffffffffffffffffffffff01',
            revenue_event_ids: ['evt-restart-earlier'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            cycle_id: cycleId,
            claimed_at: hoursAgo(0.04)
        })
    ]);
    writeEvents([revenueEvent('evt-restart-1', 19)]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '50', AUTO_APPROVE_DAY_CAP: '100000' }, async () => {
        await daemon.performSettlementCycle();
    });

    assert.equal(readEvents()[0].status, 'VERIFIED', 'the restart does not get a fresh cycle budget');
    assert.deepEqual(claims().map(claim => claim.batch_id), ['BATCH_PAYONEER_ffffffffffffffffffffff01'],
        'the held batch claims nothing');
    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'CYCLE_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.outcome, 'held');
    assert.equal(line?.cap, 50);
    assert.equal(line?.approved_so_far, 40, 'the spent budget is read from the claim store, not from memory');
});

test('a missing cycle record is rebuilt from the claims instead of granting a fresh budget', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    // The cycle record is gone (a cleanup job, a replaced state directory) but
    // the daemon approved 40 a moment ago, inside the last interval. Nothing of
    // that is in memory here.
    const cycleFile = settlementCyclePath(process.cwd());
    fs.rmSync(cycleFile, { force: true });
    const claimTime = new Date(Date.now() - 20_000).toISOString();
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_ffffffffffffffffffffff02',
            revenue_event_ids: ['evt-rebuild-earlier'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: claimTime
        })
    ]);
    writeEvents([revenueEvent('evt-rebuild-1', 19)]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '50', AUTO_APPROVE_DAY_CAP: '100000' }, async () => {
        await daemon.performSettlementCycle();
    });

    assert.equal(readEvents()[0].status, 'VERIFIED', 'the rebuilt window already holds 40 of its 50');
    const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.reason === 'CYCLE_PAYOUT_CAP_REACHED')
        .at(-1);
    assert.equal(line?.approved_so_far, 40, 'the budget comes from the claim, not a fresh window');

    const record = readSettlementCycle(process.cwd());
    assert.equal(record.cycle.started_at, claimTime, 'the window starts at the earliest recent approval');
    assert.ok(record.cycle.rebuilt_at, 'the repair is recorded');
    assert.match(record.cycle.rebuilt_because, /no cycle record existed/);

    const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(claimStore), 'daemon-health.json'), 'utf8'));
    assert.equal(snapshot.cycle_started_at, claimTime, 'the snapshot lets the audit rebuild the same window');
    assert.equal(snapshot.cycle_rebuilt_at, record.cycle.rebuilt_at, 'and names the repair');
});

test('an approved batch is stamped with the cycle it was approved in', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-cycle-stamp-1', 19)]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '1000', AUTO_APPROVE_DAY_CAP: '1000' }, async () => {
        await daemon.performSettlementCycle();
    });

    const [claimed] = claims();
    const record = readSettlementCycle(process.cwd());
    assert.ok(record.cycle?.cycle_id, 'the cycle record is what a restart reads');
    assert.equal(claimed.cycle_id, record.cycle.cycle_id,
        'the claim names the cycle, so its budget can be rebuilt');
    assert.ok(record.cycle.completed_at, 'a finished cycle is marked, so the next run is not throttled');

    // The snapshot names the same keys the audit will rebuild the figures
    // from: the cycle, and the UTC day the day total counts.
    const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(claimStore), 'daemon-health.json'), 'utf8'));
    assert.equal(snapshot.cycle_id, record.cycle.cycle_id);
    assert.equal(snapshot.day, claimed.claimed_at.slice(0, 10));
});

test('a malformed store stops the cycle before a batch, an approval or an export', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // A store that parses but records the same batch id twice: the writers refuse
    // to rewrite it, so the store is asked before a batch is built rather than
    // after the batch is approved.
    const closed = claimRecord({
        status: 'closed',
        closed_at: hoursAgo(1),
        execution: { method: 'manual_csv', export_filename: 'payoneer_closed.csv' }
    });
    writeClaims([closed, closed]);
    const malformed = fs.readFileSync(claimStore, 'utf8');
    writeEvents([revenueEvent('evt-malformed-1', 19)]);

    await daemon.performSettlementCycle();

    assert.equal(fs.readFileSync(claimStore, 'utf8'), malformed, 'the malformed store was not overwritten');
    assert.equal(claims().length, 2, 'no claim was appended to it');
    assert.deepEqual(exportFiles(), [], 'no export file was written for a batch with no claim to record');
    assert.equal(readEvents()[0].status, 'VERIFIED', 'the row is still unpaid');

    // Reconciliation refused before any batch was built, so the failure names
    // the claims phase and no batch: nothing was approved to be recorded.
    const failure = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.outcome === 'daemon_error' && /PAYOUT_CLAIM_STORE_MALFORMED/.test(entry.error ?? ''))
        .at(-1);
    assert.match(failure?.error ?? '', /PAYOUT_CLAIM_STORE_MALFORMED/);
    assert.equal(failure?.phase, 'claims');

    const health = daemon.getDaemonHealth();
    assert.equal(health.payout_claims.writable, false);
    assert.ok(health.payout_claims.integrity.some(problem => problem.kind === 'duplicate_batch_id'));

    // A repaired store is writable again.
    writeClaims([closed]);
    const repaired = daemon.getDaemonHealth();
    assert.equal(repaired.payout_claims.writable, true);
});

test('a locked claim store stops the cycle before a batch is built or approved', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-locked-store-1', 19)]);

    // A writer is holding the store's lock. The preflight waits no longer than
    // the configured timeout, so a held lock is a refusal here too.
    const lockPath = `${claimStore}.lock`;
    fs.mkdirSync(path.dirname(claimStore), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));

    await withEnvVars({ PAYOUT_CLAIM_LOCK_TIMEOUT_MS: '0' }, async () => {
        await daemon.performSettlementCycle();
    });
    fs.rmSync(lockPath, { force: true });

    assert.deepEqual(claims(), [], 'no claim was written');
    assert.deepEqual(exportFiles(), [], 'no export file was written for a batch with no claim to record');
    assert.equal(readEvents()[0].status, 'VERIFIED', 'the row is still unpaid and unsettled');

    const failure = readSettlementBlocks(process.cwd(), { env: process.env }).records
        .filter(entry => entry.outcome === 'daemon_error')
        .at(-1);
    assert.match(failure?.error ?? '', /PAYOUT_CLAIM_STORE_UNWRITABLE/);
    assert.match(failure?.error ?? '', /holds its lock/);
    assert.equal(failure?.phase, 'batch');

    // The lock was never a reason to remember a refusal, so with it released a
    // fresh cycle pays normally: the rows were not held or claimed.
    await withEnvVars({ PAYOUT_CLAIM_LOCK_TIMEOUT_MS: '5000' }, async () => {
        await daemon.performSettlementCycle();
    });
    assert.equal(claims().length, 1, 'the released store takes the claim');
    assert.equal(exportFiles().length, 1, 'and the export file is written once, after the claim');
});

test('the cycle record is joined inside its window and rotated after it', () => {
    const env = { SETTLEMENT_CYCLE_FILE: path.join(tmp, 'cycle-window.json') };
    const first = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:00:00.000Z') });
    assert.match(first.cycle_id, /^CYCLE_/);

    // A restart seconds later belongs to the same cycle: same id, same budget.
    const joined = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:00:10.000Z') });
    assert.equal(joined.cycle_id, first.cycle_id);
    assert.equal(joined.started_at, first.started_at, 'the window start is the one the first run wrote');

    // After the window the next run is a new cycle with a fresh cap.
    const next = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:01:01.000Z') });
    assert.notEqual(next.cycle_id, first.cycle_id);

    // A cycle that finished is not joined, even inside its own window: the next
    // run gets its own budget, which is what separates a restart from the next
    // scheduled cycle.
    assert.equal(
        completeSettlementCycle(tmp, { env, cycleId: next.cycle_id, now: new Date('2026-12-05T10:01:10.000Z') }).completed,
        true
    );
    assert.ok(readSettlementCycle(tmp, { env }).cycle.completed_at);
    const afterFinish = openSettlementCycle(tmp, { env, intervalMs: 60_000, now: new Date('2026-12-05T10:01:20.000Z') });
    assert.notEqual(afterFinish.cycle_id, next.cycle_id, 'a completed cycle is not joined');

    // Completing a cycle the record no longer names is refused instead of
    // stamping the current one.
    const stale = completeSettlementCycle(tmp, { env, cycleId: 'CYCLE_NOT_THIS_ONE', now: new Date('2026-12-05T10:01:30.000Z') });
    assert.deepEqual({ completed: stale.completed, reason: stale.reason }, { completed: false, reason: 'cycle_changed' });
    assert.equal(readSettlementCycle(tmp, { env }).cycle.completed_at, undefined);

    // A record that cannot be read, or is gone, is rebuilt from the claims the
    // daemon approved in the last interval instead of stalling or resetting.
    const rebuiltRoot = fs.mkdtempSync(path.join(tmp, 'cycle-rebuild-'));
    const rebuiltEnv = {
        SETTLEMENT_CYCLE_FILE: path.join(rebuiltRoot, 'settlement-cycle.json'),
        PAYOUT_CLAIM_STORE: path.join(rebuiltRoot, 'payout-claims.json')
    };
    fs.writeFileSync(rebuiltEnv.PAYOUT_CLAIM_STORE, JSON.stringify({
        version: 1,
        claims: [{
            batch_id: 'BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbb01',
            rail: 'PAYONEER',
            revenue_event_ids: ['evt-rebuild-window'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: '2026-12-05T09:59:30.000Z'
        }]
    }));
    fs.writeFileSync(rebuiltEnv.SETTLEMENT_CYCLE_FILE, '{not json');
    const rebuilt = openSettlementCycle(rebuiltRoot, { env: rebuiltEnv, intervalMs: 60_000, now: new Date('2026-12-05T10:00:00.000Z') });
    assert.equal(rebuilt.started_at, '2026-12-05T09:59:30.000Z', 'the window starts at the earliest approval');
    assert.match(rebuilt.rebuilt.because, /could not be read/);
    assert.match(readSettlementCycle(rebuiltRoot, { env: rebuiltEnv }).cycle.rebuilt_because, /could not be read/,
        'the repair is persisted, so the next run joins the same window');

    // A deleted record behaves the same while its interval is still open.
    fs.rmSync(rebuiltEnv.SETTLEMENT_CYCLE_FILE);
    const deleted = openSettlementCycle(rebuiltRoot, { env: rebuiltEnv, intervalMs: 60_000, now: new Date('2026-12-05T10:00:20.000Z') });
    assert.equal(deleted.started_at, '2026-12-05T09:59:30.000Z');
    assert.match(deleted.rebuilt.because, /no cycle record existed/);

    // Past the interval there is nothing left to conserve: a window starting
    // now is the normal next cycle, not a reset.
    fs.rmSync(rebuiltEnv.SETTLEMENT_CYCLE_FILE);
    const later = openSettlementCycle(rebuiltRoot, { env: rebuiltEnv, intervalMs: 60_000, now: new Date('2026-12-05T10:01:00.000Z') });
    assert.equal(later.started_at, '2026-12-05T10:01:00.000Z');
    assert.equal(later.rebuilt, null);

    // Nothing to rebuild from, and nothing readable to rebuild with: only then
    // does the cycle fail closed.
    const emptyRoot = fs.mkdtempSync(path.join(tmp, 'cycle-empty-'));
    const emptyEnv = {
        SETTLEMENT_CYCLE_FILE: path.join(emptyRoot, 'settlement-cycle.json'),
        PAYOUT_CLAIM_STORE: path.join(emptyRoot, 'payout-claims.json')
    };
    const firstRun = openSettlementCycle(emptyRoot, { env: emptyEnv, intervalMs: 60_000, now: new Date('2026-12-05T10:00:00.000Z') });
    assert.equal(firstRun.rebuilt, null, 'a first run has no approvals to conserve');
    fs.rmSync(emptyEnv.SETTLEMENT_CYCLE_FILE);
    fs.writeFileSync(emptyEnv.SETTLEMENT_CYCLE_FILE, '{not json');
    fs.writeFileSync(emptyEnv.PAYOUT_CLAIM_STORE, '{ not json');
    assert.throws(
        () => openSettlementCycle(emptyRoot, { env: emptyEnv, intervalMs: 60_000, now: new Date('2026-12-05T10:00:10.000Z') }),
        /no cycle budget can be established/
    );
});

test('health reports the auto-approved budget the cap holds against', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_dddddddddddddddddddddddd',
            revenue_event_ids: ['evt-budget-earlier'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: new Date().toISOString()
        })
    ]);
    writeEvents([revenueEvent('evt-budget-1', 19)]);
    const healthFile = path.join(path.dirname(claimStore), 'daemon-health.json');
    const budget = () => daemon.getDaemonHealth()
        .auto_approval_budget.find(entry => entry.currency === 'USD');

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '100', AUTO_APPROVE_DAY_CAP: '100' }, async () => {
        await daemon.performSettlementCycle();

        assert.equal(readEvents()[0].status, 'export_ready', 'the batch is under both caps');
        let usd = budget();
        assert.equal(usd.cycle.approved, 19, 'what this cycle approved');
        assert.equal(usd.cycle.cap, 100);
        assert.equal(usd.cycle.remaining, 81);
        assert.equal(usd.day.approved, 59, 'the earlier auto-approved claim plus this cycle');
        assert.equal(usd.day.cap, 100);
        assert.equal(usd.day.remaining, 41);
        const firstCycleId = JSON.parse(fs.readFileSync(healthFile, 'utf8')).cycle_id;

        // A batch that no longer fits is held, and the total the hold reports
        // as already approved is the day figure health reported: one number.
        writeEvents([revenueEvent('evt-budget-2', 42)]);
        await daemon.performSettlementCycle();

        assert.equal(readEvents()[0].status, 'VERIFIED', 'the second batch is held, not paid');
        const line = readSettlementBlocks(process.cwd(), { env: process.env }).records
            .filter(entry => entry.reason === 'DAILY_PAYOUT_CAP_REACHED')
            .at(-1);
        assert.equal(line?.approved_so_far, usd.day.approved);
        assert.equal(line?.cap, usd.day.cap);

        usd = budget();
        // The first cycle finished, so the second opened its own cycle and its
        // own budget even though it began inside the first window; the batch it
        // held adds nothing.
        assert.equal(usd.cycle.approved, 0, 'a finished cycle does not spend the next one');
        assert.equal(usd.cycle.remaining, 100);
        assert.equal(usd.day.approved, 59, 'a held batch adds nothing to the day');
        assert.notEqual(
            JSON.parse(fs.readFileSync(healthFile, 'utf8')).cycle_id,
            firstCycleId,
            'the next run is a new cycle, not a join'
        );

        process.env.AUTO_APPROVE_DAY_CAP = '50';
        assert.equal(budget().day.remaining, 0, 'a cap below today\'s approvals leaves no room');
    });
});

test('the budget is published to a file an operator can read out-of-process', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const healthFile = path.join(path.dirname(claimStore), 'daemon-health.json');
    fs.rmSync(healthFile, { force: true });
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_eeeeeeeeeeeeeeeeeeeeeeee',
            revenue_event_ids: ['evt-health-earlier'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            // Before this cycle opens: the window counts a claim dated at or
            // after its start, and a claim written in the same millisecond as
            // the record would be ambiguous.
            claimed_at: new Date(Date.now() - 1000).toISOString()
        })
    ]);
    writeEvents([revenueEvent('evt-health-1', 19)]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '100', AUTO_APPROVE_DAY_CAP: '150' }, async () => {
        await daemon.performSettlementCycle();

        const snapshot = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
        assert.ok(Date.now() - Date.parse(snapshot.at) < 60_000, 'the file says when it was taken');
        assert.equal(snapshot.pid, process.pid);
        // Where the claim store lives is published with the budget, from the
        // same assessment the cycle's gate refuses on, so an operator reading
        // the file sees a store settlement will not pay from.
        assert.deepEqual(
            snapshot.payout_claim_store,
            daemon.getDaemonHealth().payout_claims.storage,
            'the file names the store class the gate measured'
        );
        assert.equal(snapshot.payout_claim_store.path, claimStore);
        assert.ok(snapshot.payout_claim_store.storage, 'the snapshot carries a class, not just a path');
        const fromFile = snapshot.auto_approval_budget.find(entry => entry.currency === 'USD');
        assert.deepEqual(
            fromFile,
            daemon.getDaemonHealth().auto_approval_budget.find(entry => entry.currency === 'USD'),
            'the file carries the figures the cap compares, not a second accounting'
        );
        assert.equal(fromFile.cycle.approved, 19);
        assert.equal(fromFile.day.approved, 59);
        assert.equal(fromFile.day.remaining, 91);
    });

    // An idle cycle still republishes it, and an explicit path wins over the
    // default beside the claim store.
    const explicit = path.join(tmp, 'operator-budget.json');
    await withEnvVars({ SETTLEMENT_HEALTH_FILE: explicit }, async () => {
        await daemon.performSettlementCycle();

        const snapshot = JSON.parse(fs.readFileSync(explicit, 'utf8'));
        assert.equal(
            snapshot.auto_approval_budget.find(entry => entry.currency === 'USD').cycle.approved,
            0,
            'a finished cycle gives the next run its own budget'
        );
    });
});

test('the audit finds no budget disagreement in the snapshot a cycle wrote itself', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // Two rails in one cycle, so both the cycle and the day figures are more
    // than a single batch's amount.
    writeEvents([
        revenueEvent('evt-e2e-budget-1', 19),
        revenueEvent('evt-e2e-budget-2', 2500, {
            verification_proof: {
                type: 'paypal_capture',
                psp_id: '5O190127TN364715H',
                amount: 2500,
                currency: 'USD',
                timestamp: hoursAgo(48)
            }
        })
    ]);

    await withEnvVars({ AUTO_APPROVE_CYCLE_CAP: '3000', AUTO_APPROVE_DAY_CAP: '3000' }, async () => {
        await daemon.performSettlementCycle();

        // The snapshot is the one the cycle wrote, not one built here, and the
        // audit is given no claim store or snapshot of its own: it reads these
        // files from the paths the daemon and the audit share.
        const healthFile = path.join(path.dirname(claimStore), 'daemon-health.json');
        const snapshot = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
        const usd = snapshot.auto_approval_budget.find(entry => entry.currency === 'USD');
        assert.equal(usd.cycle.approved, 2519);
        assert.equal(usd.day.approved, 2519);
        assert.equal(claims().length, 2, 'both batches were claimed');

        const audit = () => detectSilentFailures({ root: process.cwd(), env: process.env, now: new Date() });
        const result = audit();
        assert.equal(result.evidence.settlement_health?.path, healthFile,
            'the audit looked at the snapshot the cycle wrote');
        assert.ok(result.evidence.settlement_health.budget);
        const mismatch = result.findings.find(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH');
        assert.equal(mismatch, undefined,
            `published budget and claim store disagree: ${JSON.stringify(mismatch?.evidence?.mismatches)}`);

        // A figure the store does not support is reported from this same file,
        // which is what makes the clean result above meaningful.
        fs.writeFileSync(healthFile, JSON.stringify({
            ...snapshot,
            auto_approval_budget: [{
                currency: 'USD',
                cycle: { approved: 9999, cap: 3000, remaining: 0 },
                day: { approved: 9999, cap: 3000, remaining: 0 }
            }]
        }));
        const tampered = audit().findings.find(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH');
        assert.ok(tampered, 'the audit reads this snapshot, not a cached copy');
        assert.deepEqual(
            tampered.evidence.mismatches.map(row => [row.window, row.published, row.claim_store]),
            [['cycle', 9999, 2519], ['day', 9999, 2519]]
        );
    });
});

test('the audit raises SETTLEMENT_CYCLE_REBUILT from the daemon\'s own file', async () => {
    resetStop();
    resetClaims();

    // The cycle record is gone, but an auto-approved claim from a moment ago
    // is still in the store, so the daemon must rebuild the window around it
    // rather than granting a fresh budget. No revenue is due, so the cycle
    // only opens, publishes its health, and closes.
    const cycleFile = settlementCyclePath(process.cwd());
    fs.rmSync(cycleFile, { force: true });
    const claimTime = new Date(Date.now() - 20_000).toISOString();
    writeClaims([
        claimRecord({
            batch_id: 'BATCH_PAYONEER_cccccccccccccccccccccccc',
            revenue_event_ids: ['evt-rebuild-e2e'],
            amount: 40,
            currency: 'USD',
            status: 'closed',
            approval: 'auto',
            claimed_at: claimTime
        })
    ]);
    writeEvents([]);

    await daemon.performSettlementCycle();

    const healthFile = path.join(path.dirname(claimStore), 'daemon-health.json');
    const snapshot = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
    assert.equal(snapshot.cycle_started_at, claimTime,
        'the rebuilt window starts at the earliest recent approval');
    assert.ok(snapshot.cycle_rebuilt_at, 'the daemon recorded the repair in its own file');

    // The audit is given no claim store or snapshot of its own: it reads
    // the files the daemon wrote and raises the rebuild from them.
    const audit = () => detectSilentFailures({ root: process.cwd(), env: process.env, now: new Date() });
    const result = audit();
    assert.equal(result.evidence.settlement_health?.path, healthFile,
        'the audit looked at the snapshot the cycle wrote');
    const rebuilt = result.findings.find(finding => finding.code === 'SETTLEMENT_CYCLE_REBUILT');
    assert.ok(rebuilt, `no rebuild finding: ${result.findings.map(f => f.code).join(', ')}`);
    assert.equal(rebuilt.severity, 'medium');
    assert.match(rebuilt.detail, /rebuilt from the payout claims/);
    assert.match(rebuilt.detail, /no cycle record existed/);
    assert.equal(rebuilt.evidence.cycle_started_at, claimTime);

    // The rebuilt window owns the unstamped claim, so the store and the
    // published figure agree: no budget mismatch on top of the rebuild.
    assert.ok(!result.findings.some(finding => finding.code === 'SETTLEMENT_BUDGET_MISMATCH'),
        result.findings.map(f => f.code).join(', '));
});

test('a cycle that cannot read the claims publishes no budget', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const healthFile = path.join(path.dirname(claimStore), 'daemon-health.json');
    // A snapshot from an earlier, healthy cycle. Its `at` is the only thing a
    // reader has to tell a stale budget from a fresh one.
    const earlier = `${JSON.stringify({
        at: '2026-11-25T00:00:00.000Z',
        pid: 1,
        auto_approval_budget: []
    }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(healthFile), { recursive: true });
    fs.writeFileSync(healthFile, earlier);
    writeEvents([revenueEvent('evt-health-unreadable-1', 19)]);
    // The day's total cannot be read, so the cycle must not guess one.
    fs.writeFileSync(claimStore, '{ not json');

    await daemon.performSettlementCycle();

    assert.equal(
        fs.readFileSync(healthFile, 'utf8'),
        earlier,
        'a cycle that never read the day leaves the previous snapshot, and its `at`, alone'
    );
    assert.equal(readEvents()[0].status, 'VERIFIED', 'nothing is paid on a day total it could not read');
});

test('a declared currency is batched separately under its own ceiling', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const savedBankCurrencies = OWNER_ACCOUNTS.bank.currencies;
    const savedPayoneerCurrencies = OWNER_ACCOUNTS.payoneer.currencies;
    const savedCeiling = process.env.AUTO_APPROVE_THRESHOLD_EUR;
    delete process.env.AUTO_APPROVE_THRESHOLD_EUR;
    OWNER_ACCOUNTS.bank.currencies = ['USD', 'EUR'];
    OWNER_ACCOUNTS.payoneer.currencies = ['USD', 'EUR'];
    try {
        writeEvents([revenueEvent('evt-usd-split-1', 19), eurRevenueEvent('evt-eur-split-1', 19)]);
        await daemon.performSettlementCycle();

        // The dollar ceiling is not a euro ceiling: the euro batch waits.
        let rows = readEvents();
        assert.equal(rows.find(row => row.id === 'evt-usd-split-1').status, 'export_ready');
        assert.equal(rows.find(row => row.id === 'evt-eur-split-1').status, 'VERIFIED');
        assert.equal(exportFiles().length, 1, 'only the dollar batch is exported');

        // With a euro ceiling of its own it pays, as its own batch.
        process.env.AUTO_APPROVE_THRESHOLD_EUR = '50';
        await daemon.performSettlementCycle();

        rows = readEvents();
        assert.equal(rows.find(row => row.id === 'evt-eur-split-1').status, 'export_ready');
        assert.equal(exportFiles().length, 2, 'two currencies, two batches');
        assert.equal(
            new Set(rows.map(row => row.payout_batch_id)).size,
            2,
            'the rows did not share one batch id'
        );
    } finally {
        if (savedBankCurrencies === undefined) delete OWNER_ACCOUNTS.bank.currencies;
        else OWNER_ACCOUNTS.bank.currencies = savedBankCurrencies;
        if (savedPayoneerCurrencies === undefined) delete OWNER_ACCOUNTS.payoneer.currencies;
        else OWNER_ACCOUNTS.payoneer.currencies = savedPayoneerCurrencies;
        if (savedCeiling === undefined) delete process.env.AUTO_APPROVE_THRESHOLD_EUR;
        else process.env.AUTO_APPROVE_THRESHOLD_EUR = savedCeiling;
    }
});

test('a mixed-currency batch is refused before anything is written', async () => {
    await assert.rejects(
        daemon.createPayoutBatch('PAYONEER', [
            { id: 'evt-mix-usd', amount: 19, currency: 'USD' },
            { id: 'evt-mix-eur', amount: 19, currency: 'EUR' }
        ]),
        /MIXED_CURRENCY_BATCH/
    );
});

test('a row whose verification proof names another currency is left unsettled', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // The ledger says USD; the provider evidence verified a euro capture.
    writeEvents([revenueEvent('evt-proof-eur-1', 19, {
        verification_proof: {
            type: 'paypal_capture',
            psp_id: '5O190127TN364715T',
            amount: 19,
            currency: 'EUR',
            timestamp: hoursAgo(48)
        }
    })]);

    const errorsBefore = daemon.getDaemonHealth().errorCount;
    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'a disagreement is not paid');
    assert.equal(record.settled, false);
    assert.equal(record.payout_batch_id, undefined, 'it must not enter a payout batch');
    assert.deepEqual(exportFiles(), [], 'no payout instruction is written');
    assert.equal(stub.hits.length, 0);
    assert.ok(
        daemon.getDaemonHealth().errorCount > errorsBefore,
        'the refusal is reported instead of silently skipping the row'
    );
});

test('a batch refuses a row whose proof names another currency', async () => {
    await assert.rejects(
        daemon.createPayoutBatch('PAYONEER', [revenueEvent('evt-batch-proof-eur', 19, {
            verification_proof: {
                type: 'paypal_capture',
                psp_id: '5O190127TN364715T',
                amount: 19,
                currency: 'EUR',
                timestamp: hoursAgo(48)
            }
        })]),
        /CURRENCY_MISMATCH/
    );
});

test('a per-currency ceiling above the dollar tier is ignored unless acknowledged', () => {
    const saved = {
        threshold: process.env.AUTO_APPROVE_THRESHOLD_EUR,
        acknowledge: process.env.AUTO_APPROVE_THRESHOLD_EUR_ABOVE_USD
    };
    delete process.env.AUTO_APPROVE_THRESHOLD_EUR_ABOVE_USD;
    try {
        process.env.AUTO_APPROVE_THRESHOLD_EUR = '50';
        assert.equal(daemon.getCurrentAutoApproveThreshold('EUR'), 50, 'a ceiling under the dollar tier is used');

        // The default deployment tier is $5,000; a mistyped figure above it must
        // not raise the effective limit by itself.
        process.env.AUTO_APPROVE_THRESHOLD_EUR = '900000';
        assert.equal(daemon.getCurrentAutoApproveThreshold('EUR'), null, 'an outsized figure waits for a human');

        process.env.AUTO_APPROVE_THRESHOLD_EUR_ABOVE_USD = '1';
        assert.equal(
            daemon.getCurrentAutoApproveThreshold('EUR'),
            900000,
            'an acknowledged figure is used deliberately'
        );
    } finally {
        if (saved.threshold === undefined) delete process.env.AUTO_APPROVE_THRESHOLD_EUR;
        else process.env.AUTO_APPROVE_THRESHOLD_EUR = saved.threshold;
        if (saved.acknowledge === undefined) delete process.env.AUTO_APPROVE_THRESHOLD_EUR_ABOVE_USD;
        else process.env.AUTO_APPROVE_THRESHOLD_EUR_ABOVE_USD = saved.acknowledge;
    }
});

test('a block that disagrees with the row is refused before the payout', async () => {
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-mismatch-1', 19)]);
    // Ingest bound a block for 25 against a row that says 19. The daemon used to
    // pay this: its gate only checked that *a* block existed.
    blockOverrides.set('evt-mismatch-1', {
        eventId: 'evt-mismatch-1',
        proof: {
            type: 'psp_transaction_id',
            psp_id: '5O190127TN364715T',
            amount: 25,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });

    const errorsBefore = daemon.getDaemonHealth().errorCount;
    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'a row whose evidence disagrees is not exported');
    assert.equal(record.settled, false);
    assert.equal(record.payout_batch_id, undefined, 'it must not enter a payout batch');
    assert.deepEqual(exportFiles(), [], 'no payout instruction is written');
    assert.equal(stub.hits.length, 0);
    assert.ok(
        daemon.getDaemonHealth().errorCount > errorsBefore,
        'the refusal is reported instead of silently skipping the row'
    );
});

test('a batch item that changed after the cycle read it is not paid', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    // The cycle lists its events first and the gate re-reads the row later. Here
    // the row changed in between: the snapshot says 19, the row and its bound
    // evidence say 25. The gate approves 25, so paying the snapshot's 19 would
    // move money the gate never approved.
    const snapshot = revenueEvent('evt-stale-1', 19);
    writeEvents([revenueEvent('evt-stale-1', 25)]);

    const loggedErrors = [];
    const originalError = console.error;
    console.error = (...args) => { loggedErrors.push(args.map(String).join(' ')); originalError(...args); };
    const errorsBefore = daemon.getDaemonHealth().errorCount;
    try {
        await daemon.performSettlementCycle({ revenueEntity: { list: async () => [snapshot] } });
    } finally {
        console.error = originalError;
    }

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'the row is not marked for a payout it was not part of');
    assert.equal(record.settled, false);
    assert.equal(record.payout_batch_id, undefined, 'it must not enter a payout batch');
    assert.deepEqual(exportFiles(), [], 'no payout instruction is written');
    assert.ok(
        loggedErrors.some(line => line.includes('STALE_SNAPSHOT') && line.includes('25 USD') && line.includes('19 USD')),
        'the refusal names the approved amount and the batch item it disagrees with'
    );
    assert.ok(
        daemon.getDaemonHealth().errorCount > errorsBefore,
        'the refusal is reported instead of silently skipping the row'
    );
});

test('a payout whose rows were never marked is completed, not sent again', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const batchId = 'BATCH_PAYONEER_0123456789abcdef01234567';
    const execution = { method: 'manual_csv', export_filename: `payoneer_${batchId}.csv` };
    // The crash landed after the rail reported success and before the rows were
    // updated, so the recorded outcome is on the claim and the rows are not.
    writeClaims([claimRecord({ status: 'executed', execution })]);
    writeEvents([revenueEvent('evt-claimed-1', 19)]);

    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'export_ready', 'the paid rows are marked from the claim');
    assert.equal(record.settled, false);
    assert.equal(record.payout_batch_id, batchId);
    assert.equal(record.settlement_details.export_filename, execution.export_filename);

    assert.deepEqual(exportFiles(), [], 'the instruction was written before the crash; it is not written twice');
    assert.equal(stub.hits.length, 0);

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.execution.export_filename, `payoneer_${batchId}.csv`);
    assert.deepEqual(daemon.getDaemonHealth().payout_claims.open, []);
});

test('a claimed payout with an unknown outcome keeps its rows unpaid', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const batchId = 'BATCH_PAYONEER_0123456789abcdef01234567';
    writeClaims([claimRecord({ revenue_event_ids: ['evt-claimed-2'] })]);
    writeEvents([revenueEvent('evt-claimed-2', 19)]);

    const errorsBefore = daemon.getDaemonHealth().errorCount;
    await daemon.performSettlementCycle();
    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'the row must not be paid again on a guess');
    assert.equal(record.payout_batch_id, undefined);
    assert.deepEqual(exportFiles(), [], 'no second payout instruction');
    assert.equal(stub.hits.length, 0);

    const health = daemon.getDaemonHealth();
    assert.equal(health.payout_claims.open.length, 1, 'the claim is visible in health, not only in a log');
    assert.equal(health.payout_claims.open[0].batch_id, batchId);
    assert.deepEqual(health.payout_claims.open[0].revenue_event_ids, ['evt-claimed-2']);
    assert.ok(health.errorCount > errorsBefore, 'the unresolved claim is reported');
    assert.equal(claims()[0].status, 'in_flight', 'only a provider check may close it');
});

test('a rail that fails after the claim is not retried until it is resolved', async () => {
    resetClaims();
    // Writing the export fails: the rail throws after the claim was recorded,
    // which is exactly the ambiguous state a restart must not guess about.
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.writeFileSync(exportsDir, 'not a directory');
    writeEvents([revenueEvent('evt-claim-fail-1', 19)]);

    await daemon.performSettlementCycle();

    assert.equal(readEvents()[0].status, 'VERIFIED');
    assert.deepEqual(claims().map(record => record.status), ['in_flight']);
    assert.match(claims()[0].error, /not a directory|ENOTDIR|EEXIST/i);
    assert.ok(daemon.getDaemonHealth().errorCount > 0);

    // The filesystem recovers, but the attempt is still ambiguous: no retry.
    fs.rmSync(exportsDir, { force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    await daemon.performSettlementCycle();

    assert.deepEqual(exportFiles(), [], 'the ambiguous attempt is not sent again');
    assert.equal(readEvents()[0].status, 'VERIFIED');
    assert.equal(claims().length, 1);

    // Only an owner who confirmed the payout never arrived frees the rows.
    assert.equal(resolvePayoutClaim(tmp, claims()[0].batch_id).resolved, true);
    await daemon.performSettlementCycle();

    assert.equal(readEvents()[0].status, 'export_ready');
    assert.equal(exportFiles().length, 1);
    assert.equal(claims()[0].status, 'closed');
});

test('a payout the provider recorded is marked settled instead of staying stuck', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const batchId = 'BATCH_PAYONEER_0123456789abcdef01234567';
    writeClaims([claimRecord({ revenue_event_ids: ['evt-claimed-3'] })]);
    // The daemon died before recording the outcome, but PayPal's webhook left a
    // payout item for the row: the money did move.
    writeStore({
        revenueEvents: [revenueEvent('evt-claimed-3', 19)],
        payoutItems: [{
            id: 'pi-1',
            batch_id: 'PAYPAL-BATCH-9',
            revenue_event_id: 'evt-claimed-3',
            status: 'success',
            transaction_id: 'TXN-9'
        }]
    });

    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'paid_out', 'the provider says the payout happened');
    assert.equal(record.settled, true);
    assert.equal(record.payout_batch_id, batchId);
    assert.equal(record.settlement_details.method, 'payout_item_evidence');
    assert.equal(record.settlement_details.provider_batch_id, 'PAYPAL-BATCH-9');
    assert.deepEqual(exportFiles(), [], 'nothing is sent again');
    assert.equal(stub.hits.length, 0);

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.execution.method, 'payout_item_evidence', 'the claim records what paid the rows');
    assert.deepEqual(daemon.getDaemonHealth().payout_claims.open, []);
});

test('a batch the provider recorded as failed frees its rows to be paid', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    const batchId = 'BATCH_PAYONEER_0123456789abcdef01234567';
    writeClaims([claimRecord({ revenue_event_ids: ['evt-claimed-4'] })]);
    writeStore({
        revenueEvents: [revenueEvent('evt-claimed-4', 19)],
        payoutItems: [{ id: 'pi-1', batch_id: batchId, revenue_event_id: 'evt-claimed-4', status: 'failed' }]
    });

    await daemon.performSettlementCycle();

    const [record] = readEvents();
    assert.equal(record.status, 'export_ready', 'a payout the provider refused may be sent again');
    assert.equal(exportFiles().length, 1);
    assert.equal(stub.hits.length, 0);
});

// ============================================================================
// MANUAL CSV CONFIRMATION
// ============================================================================

/** Runs one cycle and returns the batch id its exported rows belong to. */
async function exportBatch(eventId, amount = 19) {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent(eventId, amount)]);
    await daemon.performSettlementCycle();
    const [record] = readEvents();
    assert.equal(record.status, 'export_ready');
    return record.payout_batch_id;
}

test('an exported batch is confirmed paid by an explicit step, and only then', async () => {
    const batchId = await exportBatch('evt-confirm-1');

    // Exporting is not paying: the batch waits for the operator in health.
    assert.deepEqual(
        daemon.getDaemonHealth().payout_claims.awaiting_confirmation.map(batch => batch.batch_id),
        [batchId]
    );

    const result = await daemon.confirmExportedBatch(batchId, { note: 'uploaded to Payoneer' });
    assert.deepEqual(result.confirmed, ['evt-confirm-1']);
    assert.deepEqual(result.already_paid, []);

    const [paid] = readEvents();
    assert.equal(paid.status, 'paid_out');
    assert.equal(paid.settled, true);
    assert.equal(paid.paid_out, true);
    assert.equal(typeof paid.settled_at, 'string');
    assert.equal(paid.confirmed_by, 'operator');
    assert.equal(paid.settlement_details.paid_confirmation_note, 'uploaded to Payoneer');
    assert.equal(paid.payout_batch_id, batchId, 'the payment stays tied to its batch');

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.resolution.outcome, 'paid');
    assert.equal(claim.resolution.resolved_by, 'operator');
    assert.deepEqual(daemon.getDaemonHealth().payout_claims.awaiting_confirmation, []);

    // Confirmed money is never selected or exported again.
    await daemon.performSettlementCycle();
    assert.equal(readEvents()[0].status, 'paid_out');
    assert.deepEqual(exportFiles(), [`payoneer_${batchId}.csv`]);
    assert.equal(stub.hits.length, 0);
});

test('confirming the same batch twice records one payment', async () => {
    const batchId = await exportBatch('evt-confirm-twice-1');

    await daemon.confirmExportedBatch(batchId);
    const again = await daemon.confirmExportedBatch(batchId);

    assert.deepEqual(again.confirmed, []);
    assert.deepEqual(again.already_paid, ['evt-confirm-twice-1']);
    assert.equal(claims().filter(claim => claim.batch_id === batchId).length, 1);
    assert.equal(readEvents()[0].status, 'paid_out');
});

test('a batch whose claim is still open is not confirmed as paid', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([revenueEvent('evt-confirm-open-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({ revenue_event_ids: ['evt-confirm-open-1'] })]);

    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_UNRESOLVED/);
    assert.equal(readEvents()[0].status, 'export_ready', 'a payout in flight is not a payment');
    assert.equal(claims()[0].resolution, undefined);
});

test('an open claim whose CSV export was recorded and whose file is on disk is confirmed paid', async () => {
    // The crash state: the export ran and was recorded, the rows are
    // export_ready, and the claim never closed. The file is the evidence the
    // operator uploaded, so the batch can be recorded as paid instead of being
    // stuck open forever.
    resetClaims();
    const batchId = claimRecord().batch_id;
    const filename = `payoneer_${batchId}.csv`;
    fs.writeFileSync(path.join(exportsDir, filename), 'id,amount\nevt-open-export-1,19\n');
    writeEvents([revenueEvent('evt-open-export-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({
        status: 'executed',
        execution: { method: 'manual_csv', export_filename: filename },
        revenue_event_ids: ['evt-open-export-1']
    })]);

    const result = await daemon.confirmExportedBatch(batchId, { note: 'uploaded to Payoneer' });
    assert.deepEqual(result.confirmed, ['evt-open-export-1']);

    const [paid] = readEvents();
    assert.equal(paid.status, 'paid_out');
    assert.equal(paid.settled, true);
    assert.equal(paid.paid_out, true);
    assert.equal(paid.settlement_details.paid_confirmation_note, 'uploaded to Payoneer');

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.resolution.outcome, 'paid');
    assert.equal(claim.resolution.note, 'uploaded to Payoneer');
    assert.equal(typeof claim.closed_at, 'string');

    fs.rmSync(path.join(exportsDir, filename), { force: true });
});

test('an open claim is not confirmed from a recorded export whose file is gone', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    const filename = `payoneer_${batchId}.csv`;
    fs.rmSync(path.join(exportsDir, filename), { force: true });
    writeEvents([revenueEvent('evt-open-missing-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({
        status: 'executed',
        execution: { method: 'manual_csv', export_filename: filename },
        revenue_event_ids: ['evt-open-missing-1']
    })]);

    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_EXPORT_MISSING/);

    assert.equal(readEvents()[0].status, 'export_ready', 'a missing file is not a payment');
    const [claim] = claims();
    assert.equal(claim.status, 'executed', 'the claim is left open, not closed on an unproven export');
    assert.equal(claim.resolution, undefined);
});

test('a batch closed as never sent has no payment to confirm', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([revenueEvent('evt-confirm-never-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({ revenue_event_ids: ['evt-confirm-never-1'] })]);
    assert.equal(resolvePayoutClaim(tmp, batchId, { note: 'nothing arrived' }).resolved, true);

    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_NEVER_SENT/);
    assert.equal(readEvents()[0].status, 'export_ready');
});

test('an unknown batch is refused instead of confirming untracked money', async () => {
    resetClaims();
    writeEvents([revenueEvent('evt-confirm-untracked-1', 19)]);

    await assert.rejects(daemon.confirmExportedBatch(''), /PAYOUT_BATCH_UNKNOWN/);
    await assert.rejects(daemon.confirmExportedBatch('BATCH_PAYONEER_ffffffffffffffffffffffff'), /PAYOUT_BATCH_UNKNOWN/);
    assert.equal(readEvents()[0].status, 'VERIFIED');
});

test('a row the batch cannot prove refuses the whole batch without writing', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([
        revenueEvent('evt-confirm-mine-1', 19, { status: 'export_ready', payout_batch_id: batchId }),
        // Another batch already owns this row: confirming the first batch must
        // not mark it paid.
        revenueEvent('evt-confirm-other-1', 19, {
            status: 'export_ready',
            payout_batch_id: 'BATCH_PAYONEER_111111111111111111111111'
        })
    ]);
    writeClaims([claimRecord({
        status: 'closed',
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' },
        revenue_event_ids: ['evt-confirm-mine-1', 'evt-confirm-other-1']
    })]);

    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_UNCONFIRMED/);

    const rows = readEvents();
    assert.equal(rows.find(row => row.id === 'evt-confirm-other-1').status, 'export_ready');
    assert.equal(rows.find(row => row.id === 'evt-confirm-mine-1').status, 'export_ready', 'a refused batch marks no row at all');
    assert.equal(claims()[0].resolution, undefined, 'a refused batch is not recorded as paid');
});

test('a batch a payout rail already paid is not confirmed by hand', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([revenueEvent('evt-confirm-rail-1', 19, {
        status: 'paid_out',
        settled: true,
        paid_out: true,
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({
        status: 'closed',
        closed_at: hoursAgo(1),
        execution: { method: 'payout_item_evidence', provider_batch_id: 'PAYPAL-BATCH-9' },
        revenue_event_ids: ['evt-confirm-rail-1']
    })]);

    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_NOT_EXPORTED/);
    assert.equal(claims()[0].resolution, undefined, 'the rail\'s payment stands, an operator does not restamp it');
});

test('--confirm-payout marks an exported batch paid from the command line', async () => {
    const batchId = await exportBatch('evt-confirm-cli-1');

    const confirmed = await runDaemon(['--confirm-payout', batchId, '--note', 'uploaded']);
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(confirmed.stdout, /marked paid_out/);
    assert.equal(readEvents()[0].status, 'paid_out');
    assert.equal(claims()[0].resolution.outcome, 'paid');

    const unknown = await runDaemon(['--confirm-payout', 'BATCH_UNKNOWN']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /PAYOUT_BATCH_UNKNOWN/);

    const missing = await runDaemon(['--confirm-payout']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /PAYOUT_BATCH_UNKNOWN/);
});

test('the claim-store command shows the differences and changes nothing without --restore', async () => {
    resetStop();
    resetClaims();
    const backup = payoutClaimStoreBackupPath(process.cwd());
    const shared = claimRecord({ batch_id: 'BATCH_PAYONEER_ssssssssssssssssssssssss', revenue_event_ids: ['evt-shared'] });
    const dropped = claimRecord({ batch_id: 'BATCH_PAYONEER_dddddddddddddddddddddddd', revenue_event_ids: ['evt-dropped'] });
    const added = claimRecord({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['evt-added'] });
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [dropped, { ...shared, status: 'closed' }] }, null, 2)}\n`);
    writeClaims([shared, added]);
    const before = fs.readFileSync(claimStore, 'utf8');

    const shown = await runDaemon(['--claim-store-backup']);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /only in the copy: BATCH_PAYONEER_dddddddddddddddddddddddd/);
    assert.match(shown.stdout, /only in the store: BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa/);
    assert.match(shown.stdout, /recorded differently: BATCH_PAYONEER_ssssssssssssssssssssssss/);
    assert.match(shown.stdout, /Run again with --restore/);
    assert.equal(fs.readFileSync(claimStore, 'utf8'), before, 'showing the differences writes nothing');
    assert.equal(fs.existsSync(backup), true);
});

test('a malformed store is shown, not overwritten, unless --restore confirms it', async () => {
    resetStop();
    resetClaims();
    const backup = payoutClaimStoreBackupPath(process.cwd());
    const good = claimRecord();
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [good] }, null, 2)}\n`);
    const malformed = `${JSON.stringify({ version: 1, claims: [good, { ...good }] }, null, 2)}\n`;
    writeClaims([good, { ...good }]);
    fs.writeFileSync(claimStore, malformed);

    // Without the flag the malformed store is reported and left exactly as it is:
    // the duplicate it holds may be the only record of a second payment.
    const shown = await runDaemon(['--claim-store-backup']);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /malformed: .*recorded more than once/);
    assert.equal(fs.readFileSync(claimStore, 'utf8'), malformed, 'the malformed store was overwritten without --restore');
    assert.equal(fs.readFileSync(backup, 'utf8'), `${JSON.stringify({ version: 1, claims: [good] }, null, 2)}\n`);

    const restored = await runDaemon(['--claim-store-backup', '--restore']);
    assert.equal(restored.status, 0, restored.stderr);
    assert.match(restored.stdout, /Restored .* from .*claims\.json\.bak/);
    const replaced = fs.readdirSync(path.dirname(claimStore)).filter(name => name.includes('.replaced-'));
    assert.equal(replaced.length, 1, 'the store that was replaced is kept');
    assert.equal(fs.readFileSync(path.join(path.dirname(claimStore), replaced[0]), 'utf8'), malformed);
    assert.deepEqual(claims().map(claim => claim.batch_id), [good.batch_id]);

    const again = await runDaemon(['--claim-store-backup', '--restore']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /already matches/);
});

test('--restore without the claim-store command is refused', async () => {
    resetStop();
    resetClaims();
    const refused = await runDaemon(['--restore']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--restore only applies to --claim-store-backup/);
    assert.equal(fs.existsSync(claimStore), false, 'nothing was restored or started');
});

test('the unresolved-claim remedy closes the claim and returns its rows to the settlement queue', async () => {
    // The remedy is prose, so two things are pinned about the text: the branch
    // that has no batch to check asks for the store to be restored, and the
    // not-sent instruction names the command that releases the rows.
    // Everything else is asserted by running the command the remedy names.
    const { remedy } = FINDING_CATALOG.PAYOUT_CLAIM_UNRESOLVED;
    assert.match(remedy, /restore `data\/financial\/payout-claims\.json`/);
    assert.match(remedy, /returns its rows to the settlement queue/);

    resetStop();
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([revenueEvent('evt-remedy-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({ revenue_event_ids: ['evt-remedy-1'] })]);

    // Follow the instruction the remedy gives for a batch that was never sent.
    assert.match(remedy, /--resolve-claim <batch_id>/);
    const closed = await runDaemon(['--resolve-claim', batchId, '--note', 'the provider holds no payout']);
    assert.equal(closed.status, 0, closed.stderr);
    assert.match(closed.stdout, /1 row\(s\) back in the settlement queue as VERIFIED/);

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.resolution.outcome, 'not_sent');
    assert.equal(claim.resolution.note, 'the provider holds no payout');
    assert.equal(typeof claim.closed_at, 'string');
    assert.equal(daemon.getDaemonHealth().payout_claims.open.length, 0);

    const [row] = readEvents();
    assert.equal(row.paid_out, false, 'closing a claim never records a payment');
    assert.equal(row.settled, false);
    assert.equal(row.status, 'VERIFIED', 'the selector can take the row again');
    assert.equal(row.payout_batch_id, null, 'nothing still ties the row to the closed batch');
    assert.equal(row.exported_at, null);
    assert.equal(row.export_released_batch_id, batchId);
    assert.equal(typeof row.export_released_at, 'string');

    // Running it again finishes a release rather than failing on a closed claim.
    const again = await runDaemon(['--resolve-claim', batchId]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already closed as never sent/);
    assert.match(again.stdout, /1 already back/);
});

test('released rows are selected again by the next settlement cycle', async () => {
    resetClaims();
    resetStop();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const batchId = claimRecord().batch_id;
    writeEvents([revenueEvent('evt-rerelease-1', 19, {
        status: 'export_ready',
        payout_batch_id: batchId
    })]);
    writeClaims([claimRecord({
        status: 'closed',
        closed_at: hoursAgo(2),
        execution: { method: 'manual_csv', export_filename: `payoneer_${batchId}.csv` },
        resolution: { outcome: 'not_sent', note: 'the bank statement has no such transfer', resolved_by: 'operator', at: hoursAgo(2) },
        revenue_event_ids: ['evt-rerelease-1']
    })]);

    const released = await daemon.resolveExportedBatch(batchId);
    assert.deepEqual(released.released, ['evt-rerelease-1']);
    assert.equal(released.already_closed, true);
    assert.equal(readEvents()[0].status, 'VERIFIED');

    await daemon.performSettlementCycle();

    const [refreshed] = readEvents();
    assert.equal(refreshed.status, 'export_ready', 'the released row was exported again');
    assert.equal(refreshed.settled, false);
    // A batch id is derived from the rows and the amount, so the re-export is a
    // new batch rather than a revival of the closed one.
    assert.match(refreshed.payout_batch_id, /^BATCH_PAYONEER_[0-9a-f]{24}$/);
    assert.deepEqual(exportFiles(), [`payoneer_${refreshed.payout_batch_id}.csv`]);

    // The new export is a new claim waiting for confirmation; it does not
    // inherit the not-sent resolution, which stays with the claim it replaced.
    const after = claims();
    const current = after.find(claim => claim.batch_id === refreshed.payout_batch_id);
    assert.ok(current, 'the re-export wrote a claim for its own batch');
    assert.equal(current.status, 'closed', 'the CSV export closes its claim at export_ready');
    assert.equal(current.resolution, undefined, 'it waits for confirmation, as a fresh export does');
    const replaced = after.find(claim => claim.batch_id === batchId);
    assert.equal(replaced.resolution.outcome, 'not_sent', 'the closed claim stays as history');
});

test('an exported batch nobody uploaded is released from its awaiting-confirmation claim', async () => {
    // A CSV export closes its own claim, so "closed, no resolution" is the
    // normal state of a batch waiting for the operator's word. Refusing that
    // state left a batch known never to have been sent stuck: no payment to
    // confirm, and no release either.
    resetStop();
    const batchId = await exportBatch('evt-awaiting-release-1');
    const [before] = claims();
    assert.equal(before.status, 'closed');
    assert.equal(before.resolution, undefined);
    assert.equal(before.execution.method, 'manual_csv');
    assert.deepEqual(
        daemon.getDaemonHealth().payout_claims.awaiting_confirmation.map(batch => batch.batch_id),
        [batchId]
    );

    const released = await runDaemon(['--resolve-claim', batchId, '--note', 'the file was never uploaded']);
    assert.equal(released.status, 0, released.stderr);
    assert.match(released.stdout, /was closed as an exported batch awaiting confirmation; recorded as never sent/);
    assert.match(released.stdout, /1 row\(s\) back in the settlement queue as VERIFIED/);

    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.equal(claim.resolution.outcome, 'not_sent');
    assert.equal(claim.resolution.note, 'the file was never uploaded');
    assert.equal(claim.execution.export_filename, `payoneer_${batchId}.csv`, 'the export stays on the claim');
    assert.deepEqual(daemon.getDaemonHealth().payout_claims.awaiting_confirmation, [], 'the batch leaves the operator queue');

    const [row] = readEvents();
    assert.equal(row.status, 'VERIFIED');
    assert.equal(row.settled, false);
    assert.equal(row.payout_batch_id, null);

    // The resolution is final: the batch can no longer be recorded as paid.
    await assert.rejects(daemon.confirmExportedBatch(batchId), /PAYOUT_BATCH_NEVER_SENT/);
    assert.equal(claim.resolution.outcome, 'not_sent');
});

test('a batch awaiting confirmation is not released from a missing export file', async () => {
    resetStop();
    const batchId = await exportBatch('evt-awaiting-missing-1');
    const [claim] = claims();
    fs.rmSync(path.join(exportsDir, claim.execution.export_filename), { force: true });

    await assert.rejects(daemon.resolveExportedBatch(batchId), /PAYOUT_BATCH_EXPORT_MISSING/);

    const [row] = readEvents();
    assert.equal(row.status, 'export_ready', 'nothing is released from an unproven export');
    const [after] = claims();
    assert.equal(after.resolution, undefined, 'the claim still waits for the operator');
});

test('a released batch is exported again under a new batch id', async () => {
    const firstId = await exportBatch('evt-reattempt-1');

    await daemon.resolveExportedBatch(firstId, { note: 'the file was never uploaded' });
    assert.equal(readEvents()[0].status, 'VERIFIED');

    await daemon.performSettlementCycle();

    const [row] = readEvents();
    assert.equal(row.status, 'export_ready');
    assert.ok(row.payout_batch_id && row.payout_batch_id !== firstId, 'the released id is not reused');
    assert.equal(exportFiles().length, 2, 'the new attempt has its own instruction file');

    const records = claims();
    assert.equal(records.length, 2);
    assert.equal(records[0].batch_id, firstId);
    assert.equal(records[0].resolution.outcome, 'not_sent', 'the released attempt keeps its resolution');
    assert.equal(records[1].batch_id, row.payout_batch_id);
    assert.equal(records[1].attempt, 1);
});

test('a claim is not closed when any of its rows cannot be released', async () => {
    resetClaims();
    const batchId = claimRecord().batch_id;
    writeEvents([
        revenueEvent('evt-release-paid-1', 19, {
            status: 'paid_out', settled: true, paid_out: true, payout_batch_id: batchId
        }),
        revenueEvent('evt-release-other-1', 19, {
            status: 'export_ready',
            payout_batch_id: 'BATCH_PAYONEER_111111111111111111111111'
        })
    ]);
    writeClaims([claimRecord({
        status: 'executed',
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' },
        revenue_event_ids: ['evt-release-paid-1', 'evt-release-other-1']
    })]);

    await assert.rejects(daemon.resolveExportedBatch(batchId), /PAYOUT_ROWS_NOT_RELEASED/);

    const rows = readEvents();
    assert.equal(rows.find(row => row.id === 'evt-release-paid-1').status, 'paid_out', 'a resolution never un-pays');
    assert.equal(rows.find(row => row.id === 'evt-release-other-1').status, 'export_ready', 'no row is released when one is refused');
    assert.equal(claims()[0].status, 'executed', 'a refused release leaves the claim open, so the finding stays');
    assert.equal(claims()[0].resolution, undefined);
});

// ============================================================================
// LEDGER READ FAILURES
// ============================================================================

/** A ledger whose `list` fails the way an outage or a bad token does. */
function unreadableLedger(message = 'Base44 503 Service Unavailable') {
    return { list: async () => { throw new Error(message); } };
}

test('a ledger read failure is an error, not an empty settlement queue', async () => {
    await assert.rejects(
        daemon.fetchReadyForSettlement({ entity: unreadableLedger() }),
        error => {
            assert.match(error.message, /REVENUE_EVENTS_UNREADABLE/);
            assert.match(error.message, /Base44 503/);
            return true;
        }
    );
});

test('an empty ledger is an empty queue, not a read failure', async () => {
    assert.deepEqual(await daemon.fetchReadyForSettlement({ entity: { list: async () => [] } }), []);
});

// Ingest writes the proof into `metadata`; the daemon's filter only looked at
// the top-level field, so proof-in-metadata rows were never queued even though
// the settlement gate (which reads metadata first) would have paid them.
test('a row whose proof lives only in metadata is queued for settlement', async () => {
    const metadataOnly = revenueEvent('evt-metadata-proof-1', 19, { verification_proof: null });
    metadataOnly.metadata = {
        verification_proof: {
            type: 'paypal_capture',
            psp_id: '5O190127TN364715T',
            amount: 19,
            currency: 'USD',
            timestamp: metadataOnly.created_at
        }
    };
    const noProof = revenueEvent('evt-no-proof-1', 19, { verification_proof: null });
    const legacy = revenueEvent('evt-legacy-proof-1', 19);

    const entity = {
        list: async (sort, limit, offset) => (offset === 0 ? [metadataOnly, noProof, legacy] : [])
    };
    const ready = await daemon.fetchReadyForSettlement({ entity });

    assert.deepEqual(
        ready.map(event => event.id).sort(),
        ['evt-legacy-proof-1', 'evt-metadata-proof-1'],
        'a proof in either place makes a row settleable; no proof at all does not'
    );
});

// Offset paging over a ledger that changes between reads can serve the same
// row on two pages. Without de-duplication that row was queued twice and could
// be counted against the ceiling and paid twice.
test('offset pagination that repeats a row is de-duplicated by id', async () => {
    const pageOne = [];
    for (let i = 0; i < 99; i++) pageOne.push(revenueEvent(`evt-page-${i}`, 19));
    const duplicate = revenueEvent('evt-page-dup', 19);
    pageOne.push(duplicate); // exactly 100 rows -> triggers a second page

    const entity = {
        list: async (sort, limit, offset) => {
            if (offset === 0) return pageOne;
            if (offset === 100) return [duplicate]; // the same row again
            return [];
        }
    };
    const ready = await daemon.fetchReadyForSettlement({ entity });
    const ids = ready.map(event => event.id);

    assert.equal(ids.length, new Set(ids).size, 'no row appears twice');
    assert.equal(ids.length, 100, 'all 100 unique rows are queued');
    assert.equal(ids.filter(id => id === 'evt-page-dup').length, 1, 'the repeated row is queued once');
});

test('a read failure is reported as a cycle error and nothing is settled', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-unreadable-1', 19)]);

    const logged = [];
    const loggedErrors = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => { logged.push(args.map(String).join(' ')); originalLog(...args); };
    console.error = (...args) => { loggedErrors.push(args.map(String).join(' ')); originalError(...args); };
    const errorsBefore = daemon.getDaemonHealth().errorCount;
    try {
        await daemon.performSettlementCycle({ revenueEntity: unreadableLedger() });
    } finally {
        console.log = originalLog;
        console.error = originalError;
    }

    assert.ok(daemon.getDaemonHealth().errorCount > errorsBefore, 'the read failure reaches health');
    assert.ok(
        loggedErrors.some(line => line.includes('REVENUE_EVENTS_UNREADABLE')),
        'the cycle reports which read failed, not an empty queue'
    );
    assert.ok(
        loggedErrors.some(line => line.includes('Settlement cycle error')),
        'the failure is a reported cycle error'
    );
    assert.ok(
        !logged.some(line => line.includes('No events ready for settlement')),
        'an unreadable ledger is never reported as an empty one'
    );
    assert.deepEqual(exportFiles(), [], 'nothing is paid from a ledger that could not be read');
    assert.equal(readEvents()[0].status, 'VERIFIED');
});

/** Daemon-health lines, newest last, as the payout sentinel would read them. */
function daemonHealthLines() {
    return readSettlementBlocks(tmp, { env: process.env }).records
        .filter(line => line.key === 'daemon:cycle');
}

test('a cycle failure is written to the settlement log the sentinel reads', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-cycle-log-1', 19)]);

    await daemon.performSettlementCycle({ revenueEntity: unreadableLedger() });

    const [failure] = daemonHealthLines().slice(-1);
    assert.equal(failure.outcome, 'daemon_error', 'the cycle failure is in the log, not only in memory');
    assert.equal(failure.phase, 'cycle');
    assert.match(failure.error, /REVENUE_EVENTS_UNREADABLE/);

    // A clean cycle closes the line, so the sentinel's finding follows the daemon.
    await daemon.performSettlementCycle();
    assert.equal(daemonHealthLines().at(-1).outcome, 'settled');
    assert.deepEqual(openSettlementBlocks(daemonHealthLines()), []);
});

test('a failed rail batch is written with its rail, not only to health', async () => {
    resetClaims();
    // Writing the export fails, after the claim was recorded: the rail throws.
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.writeFileSync(exportsDir, 'not a directory');
    writeEvents([revenueEvent('evt-batch-log-1', 19)]);

    try {
        await daemon.performSettlementCycle();
    } finally {
        resetClaims();
        fs.rmSync(exportsDir, { force: true });
        fs.mkdirSync(exportsDir, { recursive: true });
    }

    const [failure] = daemonHealthLines().slice(-1);
    assert.equal(failure.outcome, 'daemon_error');
    assert.equal(failure.phase, 'batch');
    assert.equal(failure.rail, 'PAYONEER');
});

test('a row the daemon cannot pay is held in the log the audit reads, and in health', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([eurRevenueEvent('evt-held-eur-1', 19)]);

    await daemon.performSettlementCycle();

    const [held] = daemon.getDaemonHealth().held_revenue;
    assert.equal(held.reason, 'NO_PAYABLE_OWNER_ACCOUNT');
    assert.equal(held.revenue_event_id, 'evt-held-eur-1');
    assert.equal(held.amount, 19);
    assert.equal(held.currency, 'EUR');
    assert.match(held.detail, /EUR/);

    const [line] = readSettlementBlocks(tmp, { env: process.env }).records
        .filter(record => record.key === 'evt-held-eur-1');
    assert.equal(line.outcome, 'held', 'the hold is where the sentinel can see it');
    assert.equal(line.reason, 'NO_PAYABLE_OWNER_ACCOUNT');

    // The row leaves the queue (here: quarantined), so the hold is closed on the
    // next cycle rather than outliving the condition it described.
    writeEvents([eurRevenueEvent('evt-held-eur-1', 19, { status: 'QUARANTINED' })]);
    await daemon.performSettlementCycle();

    assert.deepEqual(daemon.getDaemonHealth().held_revenue, []);
    const latest = readSettlementBlocks(tmp, { env: process.env }).records
        .filter(record => record.key === 'evt-held-eur-1')
        .at(-1);
    assert.equal(latest.outcome, 'settled');
    assert.equal(latest.reason, 'no longer held');
});

test('a batch waiting for manual approval is held instead of looking idle', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // Above the default USD auto-approve ceiling, so the batch is built and then
    // waits for a human — the state that used to be reported only to console.
    writeEvents([revenueEvent('evt-held-approval-1', 6000)]);

    await daemon.performSettlementCycle();

    const [held] = daemon.getDaemonHealth().held_revenue;
    assert.equal(held.reason, 'MANUAL_APPROVAL_REQUIRED');
    assert.equal(held.amount, 6000);
    assert.equal(held.currency, 'USD');
    assert.deepEqual(held.rows, ['evt-held-approval-1']);
    assert.match(held.detail, /ceiling/);
    assert.match(held.batch_id, /^BATCH_BANK_WIRE_[0-9a-f]{24}$/);

    assert.deepEqual(exportFiles(), [], 'an unapproved batch writes no instruction');
    assert.deepEqual(claims(), [], 'and no claim, so only the hold records it');

    const [line] = readSettlementBlocks(tmp, { env: process.env }).records
        .filter(record => record.key === held.key);
    assert.equal(line.outcome, 'held');
    assert.equal(line.reason, 'MANUAL_APPROVAL_REQUIRED');
    assert.equal(line.batch_id, held.batch_id);
});

test('a batch reads the reversal ledger once for all of its rows', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const firstCapture = '5O190127TN364715T';
    const secondCapture = '5O190127TN364715U';
    const captureProof = (pspId, amount) => ({
        verification_proof: {
            type: 'paypal_capture',
            psp_id: pspId,
            amount,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });
    const rows = [
        revenueEvent('evt-scan-1', 19, captureProof(firstCapture, 19)),
        revenueEvent('evt-scan-2', 25, captureProof(secondCapture, 25)),
        {
            id: 'rev-scan-refund-1',
            amount: -7,
            currency: 'USD',
            status: 'VERIFIED',
            settled: false,
            paid_out: false,
            created_at: hoursAgo(47),
            created_date: hoursAgo(47),
            occurred_at: hoursAgo(47),
            metadata: { reversal_of: firstCapture, reversal_type: 'refunded' }
        }
    ];
    writeStore({ revenueEvents: rows });

    // The gate's own per-row read is what this test is about: with one map built
    // for the cycle it must never be called, so this client is the only reader.
    let listCalls = 0;
    const client = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    filter: async (predicate = {}) =>
                        rows.filter(row => !predicate?.id || row.id === predicate.id),
                    list: async (_sort, limit = 50, offset = 0) => {
                        listCalls += 1;
                        return rows.slice(offset, offset + limit);
                    }
                }
            }
        }
    };

    await daemon.performSettlementCycle({ base44: client });

    // One read for the batch's totals and one re-check right before the
    // transfer, never one read per claim.
    assert.equal(listCalls, 2, 'two claims scan the ledger once per phase, not once each');
    assert.match(csvText(), /,12,USD,/, 'the refunded capture is paid net');
    assert.match(csvText(), /,25,USD,/, 'the untouched capture is paid in full');
    const settled = readEvents();
    assert.equal(settled.find(row => row.id === 'evt-scan-1').settlement_details.net_amount, 12);
    assert.equal(settled.find(row => row.id === 'evt-scan-2').settlement_details.net_amount, undefined,
        'a row paid in full carries no net/gross rewrite');
});

/**
 * Two captures whose refunds land after the batch's own scan: the re-read
 * before the claim sees them. `rows` is the ledger as each read finds it.
 */
function recheckClient(scanRows, freshRows) {
    let reads = 0;
    return {
        reads: () => reads,
        client: {
            asServiceRole: {
                entities: {
                    RevenueEvent: {
                        filter: async (predicate = {}) =>
                            freshRows.filter(row => !predicate?.id || row.id === predicate.id),
                        list: async (_sort, limit = 50, offset = 0) => {
                            reads += 1;
                            const rows = reads === 1 ? scanRows : freshRows;
                            return rows.slice(offset, offset + limit);
                        }
                    }
                }
            }
        }
    };
}

test('a refund that lands after the batch scan re-prices its row and pays the rest', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const refundedCapture = '5O190127TN364715C';
    const otherCapture = '5O190127TN364715D';
    const proof = (pspId, amount) => ({
        verification_proof: {
            type: 'paypal_capture',
            psp_id: pspId,
            amount,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });
    const captured = [
        revenueEvent('evt-replan-refunded', 19, proof(refundedCapture, 19)),
        revenueEvent('evt-replan-untouched', 25, proof(otherCapture, 25))
    ];
    // Written a moment ago for a capture two days old, so the late refund is
    // found by the re-read before the claim.
    const refund = {
        id: 'rev-replan-refund',
        amount: -7,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        created_at: hoursAgo(1),
        created_date: hoursAgo(1),
        occurred_at: hoursAgo(1),
        metadata: { reversal_of: refundedCapture, reversal_type: 'refunded' }
    };
    writeStore({ revenueEvents: captured });

    const ledger = recheckClient(captured, [...captured, refund]);
    await daemon.performSettlementCycle({ base44: ledger.client });

    assert.equal(ledger.reads(), 2, 'the batch scans once and re-checks once');
    assert.match(csvText(), /,12,USD,/, 'the refunded capture is paid the net its refund leaves');
    assert.match(csvText(), /,25,USD,/, 'the untouched capture is paid in full, not withheld');
    const settled = readEvents();
    assert.equal(settled.find(row => row.id === 'evt-replan-refunded').settlement_details.net_amount, 12);
    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.deepEqual(claim.revenue_event_ids.slice().sort(),
        ['evt-replan-refunded', 'evt-replan-untouched']);
    assert.equal(claim.amount, 37, 'the claim covers what was paid, not what was scanned');

    // The budget is spent by what the claim covers: 12 + 25, not the scanned
    // 19 + 25. Counting the gross published a total no claim agreed with.
    const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(claimStore), 'daemon-health.json'), 'utf8'));
    const usd = snapshot.auto_approval_budget.find(entry => entry.currency === 'USD');
    assert.equal(usd.cycle.approved, 37, 'the cycle budget is the claimed amount');
    assert.equal(usd.day.approved, 37, 'and so is the day budget');
});

test('a capture its refunds now cover is dropped and the rest of the batch is paid', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const returnedCapture = '5O190127TN364715E';
    const otherCapture = '5O190127TN364715F';
    const proof = (pspId, amount) => ({
        verification_proof: {
            type: 'paypal_capture',
            psp_id: pspId,
            amount,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });
    const captured = [
        revenueEvent('evt-replan-returned', 19, proof(returnedCapture, 19)),
        revenueEvent('evt-replan-kept', 25, proof(otherCapture, 25))
    ];
    const refund = {
        id: 'rev-replan-returned',
        amount: -19,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        created_at: hoursAgo(1),
        created_date: hoursAgo(1),
        occurred_at: hoursAgo(1),
        metadata: { reversal_of: returnedCapture, reversal_type: 'refunded' }
    };
    writeStore({ revenueEvents: captured });

    const ledger = recheckClient(captured, [...captured, refund]);
    await daemon.performSettlementCycle({ base44: ledger.client });

    assert.match(csvText(), /,25,USD,/, 'the untouched capture is paid');
    assert.doesNotMatch(csvText(), /,19,USD,/, 'the fully returned capture is not paid');
    const settled = readEvents();
    assert.equal(settled.find(row => row.id === 'evt-replan-returned').settled, false,
        'the dropped row stays unsettled for the next cycle');
    assert.equal(settled.find(row => row.id === 'evt-replan-kept').status, 'export_ready');
    const [claim] = claims();
    assert.equal(claim.status, 'closed');
    assert.deepEqual(claim.revenue_event_ids, ['evt-replan-kept']);
    assert.equal(claim.amount, 25);

    // The dropped row was never claimed, so it spends none of the budget.
    const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(claimStore), 'daemon-health.json'), 'utf8'));
    const usd = snapshot.auto_approval_budget.find(entry => entry.currency === 'USD');
    assert.equal(usd.cycle.approved, 25, 'the budget counts the claim, not the scanned batch');
});

test('the batch a re-plan rebuilt is checked against the owner directive before it is claimed', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const refundedCapture = '5O190127TN364715G';
    const otherCapture = '5O190127TN364715H';
    const proof = (pspId, amount) => ({
        verification_proof: {
            type: 'paypal_capture',
            psp_id: pspId,
            amount,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });
    const captured = [
        revenueEvent('evt-owner-refunded', 19, proof(refundedCapture, 19)),
        revenueEvent('evt-owner-untouched', 25, proof(otherCapture, 25))
    ];
    const refund = {
        id: 'rev-owner-refund',
        amount: -7,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        created_at: hoursAgo(1),
        created_date: hoursAgo(1),
        occurred_at: hoursAgo(1),
        metadata: { reversal_of: refundedCapture, reversal_type: 'refunded' }
    };
    writeStore({ revenueEvents: captured });

    // Step 4 checks the batch the scan built; this re-plan rebuilds it, so the
    // check has to run on that batch too, before its claim.
    const ledger = recheckClient(captured, [...captured, refund]);
    const checked = [];
    const violation = 'VIOLATION: Owner Revenue Directive. Unauthorized beneficiary: attacker@example.com';
    await daemon.performSettlementCycle({
        base44: ledger.client,
        ownerCheck: async ({ batch }) => {
            checked.push(batch.batch_id);
            if (checked.length === 2) throw new Error(violation);
        }
    });

    assert.equal(checked.length, 2, 'the scanned batch and the rebuilt one are both checked');
    assert.notEqual(checked[1], checked[0], 'a re-plan rebuilds a different transfer');
    assert.equal(claims().length, 0, 'a refused destination is never recorded as paid');
    assert.equal(fs.readdirSync(exportsDir).length, 0, 'nothing is exported for a refused destination');
    const settled = readEvents();
    assert.equal(settled.find(row => row.id === 'evt-owner-refunded').settled, false);
    assert.equal(settled.find(row => row.id === 'evt-owner-untouched').settled, false);
});

test('a row whose refunds cover its capture is recorded as returned instead of held forever', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const returnedCapture = '5O190127TN364715M';
    const keptCapture = '5O190127TN364715N';
    const proof = (pspId, amount) => ({
        verification_proof: {
            type: 'paypal_capture',
            psp_id: pspId,
            amount,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    });
    const captured = [
        revenueEvent('evt-writeoff-returned', 19, proof(returnedCapture, 19)),
        revenueEvent('evt-writeoff-kept', 25, proof(keptCapture, 25))
    ];
    const refund = {
        id: 'rev-writeoff-returned',
        amount: -19,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        created_at: hoursAgo(1),
        created_date: hoursAgo(1),
        occurred_at: hoursAgo(1),
        metadata: { reversal_of: returnedCapture, reversal_type: 'refunded' }
    };
    // The refund row is in the ledger the command reads, and lands only on the
    // re-check the settlement cycle performs, so the row is dropped and held.
    writeStore({ revenueEvents: [...captured, refund] });
    const ledger = recheckClient(captured, [...captured, refund]);
    await daemon.performSettlementCycle({ base44: ledger.client });

    const openHolds = () => openSettlementBlocks(readSettlementBlocks(tmp, { env: process.env }).records)
        .filter(record => record.revenue_event_id === 'evt-writeoff-returned');
    assert.ok(openHolds().length > 0, 'the fully returned row is held, not paid');
    assert.equal(readEvents().find(row => row.id === 'evt-writeoff-returned').status, 'VERIFIED',
        'the drop leaves the row in the queue for good');
    assert.equal(readEvents().find(row => row.id === 'evt-writeoff-kept').status, 'export_ready');

    // A row that is not the daemon's to pay cannot be recorded as returned.
    const notPayable = await runDaemon(['--write-off-row', 'evt-writeoff-kept']);
    assert.equal(notPayable.status, 1);
    assert.match(notPayable.stderr, /ROW_NOT_PAYABLE/);

    const written = await runDaemon(['--write-off-row', 'evt-writeoff-returned', '--note', 'buyer was refunded in full']);
    assert.equal(written.status, 0, written.stderr);
    assert.match(written.stdout, /recorded as returned in full/);
    const row = readEvents().find(item => item.id === 'evt-writeoff-returned');
    assert.equal(row.status, 'refunded');
    assert.equal(row.settled, false, 'recording a return is not recording income');
    assert.equal(row.paid_out, false);
    assert.equal(row.write_off.reason, 'refunds_cover_capture');
    assert.equal(row.write_off.capture_id, returnedCapture);
    assert.equal(row.write_off.returned_amount, 19);
    assert.equal(row.write_off.by, 'operator');
    assert.equal(row.write_off.note, 'buyer was refunded in full');

    // The row has left the queue, so the next cycle closes its hold instead of
    // dropping and holding it again forever.
    await daemon.performSettlementCycle();
    assert.deepEqual(openHolds(), []);
    assert.equal(readEvents().find(item => item.id === 'evt-writeoff-returned').status, 'refunded');

    // Running it again writes nothing.
    const again = await runDaemon(['--write-off-row', 'evt-writeoff-returned']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already recorded as returned in full/);
    assert.equal(readEvents().find(item => item.id === 'evt-writeoff-returned').written_off_at, row.written_off_at);
});

test('recording a row as returned refuses a partial refund, an unknown row and no id', async () => {
    resetStop();
    resetClaims();
    const capture = '5O190127TN364715P';
    const proof = {
        verification_proof: {
            type: 'paypal_capture',
            psp_id: capture,
            amount: 19,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    };
    writeStore({
        revenueEvents: [
            revenueEvent('evt-partly-returned', 19, proof),
            {
                id: 'rev-partly-returned',
                amount: -7,
                currency: 'USD',
                status: 'VERIFIED',
                settled: false,
                paid_out: false,
                created_at: hoursAgo(1),
                created_date: hoursAgo(1),
                occurred_at: hoursAgo(1),
                metadata: { reversal_of: capture, reversal_type: 'refunded' }
            }
        ]
    });

    const partial = await runDaemon(['--write-off-row', 'evt-partly-returned']);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /ROW_NOT_FULLY_RETURNED: capture .* has returned 7 of 19/);
    const untouched = readEvents().find(row => row.id === 'evt-partly-returned');
    assert.equal(untouched.status, 'VERIFIED');
    assert.equal(untouched.write_off, undefined, 'a refused row is left exactly as it was');

    const unknown = await runDaemon(['--write-off-row', 'evt-not-in-the-ledger']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /ROW_NOT_FOUND/);

    const missing = await runDaemon(['--write-off-row']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ROW_ID_REQUIRED/);
});

test('a batch only reads reversal rows back to its oldest capture', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const capture = '5O190127TN364715T';
    const proof = {
        verification_proof: {
            type: 'paypal_capture',
            psp_id: capture,
            amount: 19,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    };
    const rows = [
        // Written a moment ago for a capture two days old: a reversal can be
        // written long after the money moved, so the bound is the capture's own
        // row, never the reversal's date.
        {
            id: 'rev-scan-late',
            amount: -7,
            currency: 'USD',
            status: 'VERIFIED',
            settled: false,
            paid_out: false,
            created_at: hoursAgo(1),
            created_date: hoursAgo(1),
            occurred_at: hoursAgo(1),
            metadata: { reversal_of: capture, reversal_type: 'refunded' }
        },
        revenueEvent('evt-bound-1', 19, proof),
        // The ledger's tail is older than any capture in this batch.
        ...Array.from({ length: 1200 }, (_, i) => ({
            id: `old-row-${i}`,
            amount: 5,
            currency: 'USD',
            status: 'VERIFIED',
            settled: true,
            paid_out: true,
            created_date: hoursAgo(24 * 90 + i),
            occurred_at: hoursAgo(24 * 90 + i),
            metadata: {}
        }))
    ];
    writeStore({ revenueEvents: [revenueEvent('evt-bound-1', 19, proof)] });

    let listCalls = 0;
    const client = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    filter: async (predicate = {}) =>
                        rows.filter(row => !predicate?.id || row.id === predicate.id),
                    list: async (_sort, limit = 50, offset = 0) => {
                        listCalls += 1;
                        return rows.slice(offset, offset + limit);
                    }
                }
            }
        }
    };

    await daemon.performSettlementCycle({ base44: client });

    // Both reads are bounded by the oldest capture, so the 1,202-row ledger
    // costs at most two pages per phase, never a walk to its end.
    assert.ok(listCalls <= 4, `the two bounded scans read ${listCalls} pages of a 1,202-row ledger`);
    assert.match(csvText(), /,12,USD,/, 'the late reversal is still subtracted');
});

test('two rows naming one provider capture are paid once', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    const capture = '5O190127TN364715T';
    const proof = {
        verification_proof: {
            type: 'paypal_capture',
            psp_id: capture,
            amount: 19,
            currency: 'USD',
            timestamp: hoursAgo(48)
        }
    };
    const rows = [
        revenueEvent('evt-dup-1', 19, proof),
        revenueEvent('evt-dup-2', 19, proof)
    ];
    writeStore({ revenueEvents: rows });

    // The gate reads the ledger as it is now: after the first cycle the pair
    // must show what that cycle wrote, not the snapshot the test started with.
    const client = {
        asServiceRole: {
            entities: {
                RevenueEvent: {
                    filter: async (predicate = {}) =>
                        readEvents().filter(row => !predicate?.id || row.id === predicate.id),
                    list: async (_sort, limit = 50, offset = 0) =>
                        readEvents().slice(offset, offset + limit)
                }
            }
        }
    };

    await daemon.performSettlementCycle({ base44: client });

    assert.equal((csvText().match(/,19,USD,/g) || []).length, 1, 'one capture is one payout');
    const committed = readEvents().filter(row =>
        row.settled || row.paid_out || String(row.status || '').toLowerCase() === 'export_ready');
    assert.equal(committed.length, 1, 'only one row is committed to a payout');

    // The duplicate is still VERIFIED, so the next cycle offers it again; the
    // capture is now paid, and that must keep it out.
    await daemon.performSettlementCycle({ base44: client });
    assert.equal((csvText().match(/,19,USD,/g) || []).length, 1, 'the next cycle does not pay it again');
});

test('a capture refunded before settlement is exported net of the refund', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    // The capture is still VERIFIED and positive: the refund is its own negative
    // row, which is why the gross row used to be paid after the buyer was refunded.
    writeStore({
        revenueEvents: [
            revenueEvent('evt-net-1', 19),
            {
                id: 'rev-refund-1',
                amount: -7,
                currency: 'USD',
                status: 'VERIFIED',
                settled: false,
                paid_out: false,
                created_at: hoursAgo(47),
                created_date: hoursAgo(47),
                occurred_at: hoursAgo(47),
                metadata: { reversal_of: '5O190127TN364715T', reversal_type: 'refunded' }
            }
        ]
    });

    await daemon.performSettlementCycle();

    const row = readEvents().find(record => record.id === 'evt-net-1');
    assert.equal(row.status, 'export_ready');
    assert.equal(row.amount, 19, 'the ledger keeps the gross capture beside its reversal row');
    assert.equal(row.settlement_details.gross_amount, 19);
    assert.equal(row.settlement_details.net_amount, 12);

    assert.match(csvText(), /,12,USD,/, 'the transfer moves what is left after the refund');
    assert.doesNotMatch(csvText(), /,19,USD,/, 'the refunded 7 is never paid out');
});

test('a cycle that fails a batch clears its payout-run key so the next run retries', async () => {
    resetStop();
    resetClaims();
    writeEvents([revenueEvent('evt-release-1', 19)]);

    // The batch raises after the cycle's payout-run key was recorded: a file
    // stands where the CSV export directory goes, so the export instruction
    // cannot be written. That is the shape of a failed cycle the release exists
    // for — the key is on the record but the payouts it guards were not made.
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.writeFileSync(exportsDir, 'not a directory');
    try {
        await daemon.performSettlementCycle();
    } finally {
        fs.rmSync(exportsDir, { force: true });
        fs.mkdirSync(exportsDir, { recursive: true });
    }

    const record = readSettlementCycle(process.cwd()).cycle;
    assert.equal(record.payout_run_release_reason, 'cycle_failed');
    assert.ok(record.payout_run_released_key, 'the failed cycle kept the key it had claimed');
    assert.ok(!record.payout_run_key && !record.idempotency_key,
        'the key is cleared, so a run that joins this record retries the payouts instead of skipping');
    assert.ok(!record.completed_at, 'a failed cycle leaves its record open for the retry to join');
});

test('a failed cycle leaves its record open, so the next run joins it instead of opening a fresh budget', async () => {
    resetStop();
    resetClaims();
    writeEvents([revenueEvent('evt-open-1', 19)]);

    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.writeFileSync(exportsDir, 'not a directory');
    let completionCalls = 0;
    try {
        await daemon.performSettlementCycle({
            completeCycle: () => {
                completionCalls += 1;
                throw new Error('a failed cycle must not close its record');
            }
        });
    } finally {
        fs.rmSync(exportsDir, { force: true });
        fs.mkdirSync(exportsDir, { recursive: true });
    }

    assert.equal(completionCalls, 0, 'a failed cycle is never marked complete');
    const failedRun = readSettlementCycle(process.cwd()).cycle;
    assert.ok(!failedRun.completed_at, 'the failed record is left open');
    const cycleId = failedRun.cycle_id;

    // The queue still holds an unrelated row, so the retry has work to do.
    writeEvents([revenueEvent('evt-open-2', 19)]);
    await daemon.performSettlementCycle();

    const retried = readSettlementCycle(process.cwd()).cycle;
    assert.equal(retried.cycle_id, cycleId, 'the retry joined the failed cycle instead of opening a new one');
    assert.ok(retried.payout_run_key, 'the retry claimed the payouts the failed run was refused');
    assert.ok(retried.completed_at, 'a successful retry closes the cycle');
    assert.ok(exportFiles().some(name => name.includes('evt') || name.endsWith('.csv')), 'the retry exported the row');
});

test('a cycle whose completion cannot be written keeps its payout-run key', async () => {
    resetStop();
    resetClaims();
    writeEvents([revenueEvent('evt-unwritable-1', 19)]);
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });

    let completionCalls = 0;
    await daemon.performSettlementCycle({
        completeCycle: () => {
            completionCalls += 1;
            return { completed: false, reason: 'record_unwritable', error: 'disk full' };
        }
    });

    assert.equal(completionCalls, 1, 'a cycle that did not fail still tries to close its record');
    const record = readSettlementCycle(process.cwd()).cycle;
    assert.ok(!record.completed_at, 'the record stays open when the completion cannot be written');
    assert.ok(record.payout_run_key, 'the key stays, because this cycle did pay');
    assert.ok(exportFiles().length > 0, 'the batch was exported before the completion was attempted');
});

test('a persisted stop survives a restart and refuses --once until it is cleared', async () => {
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-stop-restart-1', 19)]);

    const latched = latchEmergencyStop(tmp, { reason: 'money behaviour under review', by: 'test' });
    assert.equal(latched.stopped, true);

    // A fresh process knows nothing about the stop until it reads the latch.
    const startRefused = await runDaemon([]);
    assert.equal(startRefused.status, 1, startRefused.stderr);
    assert.match(startRefused.stderr, /EMERGENCY_STOP/);

    const refused = await runDaemon(['--once']);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /EMERGENCY_STOP/);
    assert.equal(readEvents()[0].status, 'VERIFIED', 'the startup cycle must not pay');
    assert.deepEqual(exportFiles(), []);
    assert.deepEqual(claims(), [], 'nothing is even claimed while stopped');

    // Restarting again must not clear it either.
    const stillRefused = await runDaemon(['--once']);
    assert.equal(stillRefused.status, 1);

    // Only an explicit clear lets settlement run again.
    const cleared = await runDaemon(['--clear-emergency-stop']);
    assert.equal(cleared.status, 0, cleared.stderr);

    // Cleared, the cycle runs again instead of refusing. (The gate still holds
    // this row for its own reasons in a child process — its bound evidence is
    // stubbed inside this test — so the assertion is that settlement proceeds.)
    const resumed = await runDaemon(['--once']);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.doesNotMatch(resumed.stderr, /EMERGENCY_STOP/);
    assert.match(resumed.stdout, /Starting single settlement cycle/);
});

test('a persisted stop refuses a manual trigger in a fresh process', async () => {
    resetClaims();
    resetStop();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-stop-manual-1', 19)]);

    latchEmergencyStop(tmp, { reason: 'still under review' });

    assert.equal(await daemon.triggerManualSettlement(), false);
    assert.equal(readEvents()[0].status, 'VERIFIED');
    assert.deepEqual(exportFiles(), []);
    assert.equal(daemon.getDaemonHealth().emergencyStopped, true, 'the latch is now this process\'s state too');
});

/** A provider answer for a batch whose every item came back. */
function returnedPayout(statuses = ['RETURNED'], batchStatus = 'SUCCESS') {
    return {
        batch_header: { batch_status: batchStatus },
        items: statuses.map((status, index) => ({ payout_item_id: `pi-${index}`, transaction_status: status }))
    };
}

/** A closed claim for a PayPal batch the daemon recorded as paid. */
function paidOutClaim(batchId, rowIds, overrides = {}) {
    return claimRecord({
        batch_id: batchId,
        batch_key: batchId,
        rail: 'PAYPAL',
        revenue_event_ids: rowIds,
        status: 'closed',
        closed_at: hoursAgo(2),
        execution: { provider_batch_id: `PAYPAL-${batchId}` },
        ...overrides
    });
}

test('a payout the provider returned reopens its rows instead of staying paid', async () => {
    resetStop();
    resetClaims();
    const batchId = 'BATCH_PAYPAL_0123456789abcdef01234567';
    const paidAt = hoursAgo(2);
    writeStore({
        revenueEvents: [revenueEvent('evt-return-1', 19, {
            status: 'paid_out',
            settled: true,
            paid_out: true,
            payout_batch_id: batchId,
            settled_at: paidAt
        })]
    });
    writeClaims([paidOutClaim(batchId, ['evt-return-1'])]);

    const result = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => returnedPayout()
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.reopened.map(entry => entry.rows), [['evt-return-1']]);

    const [record] = readEvents();
    assert.equal(record.status, 'VERIFIED', 'returned money is owed again');
    assert.equal(record.settled, false);
    assert.equal(record.paid_out, false);
    assert.equal(record.payout_batch_id, null, 'the returned transfer no longer owns the row');
    assert.equal(record.payout_return_count, 1);
    assert.equal(record.payout_return_batch_id, batchId);
    assert.deepEqual(record.payout_return_statuses, ['returned']);

    const [claim] = claims();
    assert.equal(claim.resolution.outcome, 'returned');
    assert.equal(claim.resolution.provider_batch_id, `PAYPAL-${batchId}`);
    assert.deepEqual(claim.payout_return.reopened_rows, ['evt-return-1']);
    assert.deepEqual(claim.payout_return.held_rows, []);

    // The rows travel again, but the returned transfer's id is spent: a second
    // attempt is numbered so PayPal (and the claim store) never see the old one.
    assert.equal(releasedPayoutAttempts(tmp, batchId), 1);

    // A later cycle sees the claim as returned and does not reopen it twice.
    const again = await daemon.reconcileReturnedPayouts({ fetchDetails: async () => returnedPayout() });
    assert.deepEqual(again.reopened, []);
    assert.equal(readEvents()[0].payout_return_count, 1);
});

test('a payout that only partly came back is left paid', async () => {
    resetClaims();
    const batchId = 'BATCH_PAYPAL_bbbbbbbbbbbbbbbbbbbbbbbb';
    writeStore({
        revenueEvents: [revenueEvent('evt-partial-return-1', 19, {
            status: 'paid_out',
            settled: true,
            paid_out: true,
            payout_batch_id: batchId
        })]
    });
    writeClaims([paidOutClaim(batchId, ['evt-partial-return-1'])]);

    const result = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => returnedPayout(['RETURNED', 'SUCCESS'])
    });

    assert.deepEqual(result.reopened, [], 'one paid item means part of the money arrived');
    const [record] = readEvents();
    assert.equal(record.status, 'paid_out');
    assert.equal(record.settled, true);
    const [claim] = claims();
    assert.equal(claim.resolution, undefined, 'a partly paid batch is not recorded as returned');
    assert.equal(claim.return_check_outcome, 'not_returned', 'the provider answer is recorded');
    assert.equal(typeof claim.return_checked_at, 'string');

    // The same answer is not asked for again until the check interval passes.
    let calls = 0;
    await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => { calls += 1; return returnedPayout(); }
    });
    assert.equal(calls, 0, 'a batch checked this interval is not read again');
});

test('a row whose payout returns twice is held for a human instead of paid again', async () => {
    resetClaims();
    const batchId = 'BATCH_PAYPAL_cccccccccccccccccccccccc';
    writeStore({
        revenueEvents: [revenueEvent('evt-double-return-1', 19, {
            status: 'paid_out',
            settled: true,
            paid_out: true,
            payout_batch_id: batchId,
            payout_return_count: 1,
            payout_return_batch_id: 'BATCH_PAYPAL_000000000000000000000000'
        })]
    });
    writeClaims([paidOutClaim(batchId, ['evt-double-return-1'])]);

    const result = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => returnedPayout()
    });

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.reopened.map(entry => entry.held), [['evt-double-return-1']]);

    const [record] = readEvents();
    assert.equal(record.status, 'payout_returned', 'a bouncing destination is not paid automatically again');
    assert.equal(record.settled, false);
    assert.equal(record.paid_out, false);
    assert.equal(record.payout_return_count, 2);

    const [claim] = claims();
    assert.equal(claim.resolution.outcome, 'returned');
    assert.deepEqual(claim.payout_return.held_rows, ['evt-double-return-1']);
    assert.deepEqual(claim.payout_return.reopened_rows, []);
});

test('a provider state that cannot be read leaves every row as recorded', async () => {
    resetClaims();
    const batchId = 'BATCH_PAYPAL_dddddddddddddddddddddddd';
    writeStore({
        revenueEvents: [revenueEvent('evt-return-unreadable-1', 19, {
            status: 'paid_out',
            settled: true,
            paid_out: true,
            payout_batch_id: batchId
        })]
    });
    writeClaims([paidOutClaim(batchId, ['evt-return-unreadable-1'])]);

    const result = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => { throw new Error('PayPal 503'); }
    });

    assert.deepEqual(result.reopened, []);
    assert.match(result.unreadable[0], /PAYOUT_RETURN_UNVERIFIED/);
    assert.deepEqual(result.errors, [], 'an unreadable provider state does not fail the settlement cycle');
    const [record] = readEvents();
    assert.equal(record.status, 'paid_out', 'an unknown provider state never un-pays a row');

    const [claim] = claims();
    assert.equal(claim.resolution, undefined);
    assert.equal(claim.return_check_outcome, 'unreadable');
    assert.equal(typeof claim.return_checked_at, 'string', 'the check is stamped on the claim');

    // A batch the provider cannot answer for is not asked about again this
    // interval: a permanently unknown old batch costs one request, not one a cycle.
    let calls = 0;
    await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => { calls += 1; throw new Error('PayPal 503'); }
    });
    assert.equal(calls, 0);
});

test('a closed batch is read again once its check interval has passed', async () => {
    resetClaims();
    const batchId = 'BATCH_PAYPAL_eeeeeeeeeeeeeeeeeeeeeeee';
    writeStore({
        revenueEvents: [revenueEvent('evt-recheck-1', 19, {
            status: 'paid_out',
            settled: true,
            paid_out: true,
            payout_batch_id: batchId
        })]
    });
    writeClaims([paidOutClaim(batchId, ['evt-recheck-1'], {
        return_checked_at: hoursAgo(1),
        return_check_outcome: 'not_returned'
    })]);

    let calls = 0;
    const recent = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => { calls += 1; return returnedPayout(); }
    });
    assert.equal(calls, 0, 'a batch checked an hour ago is not read again');
    assert.deepEqual(recent.reopened, []);

    // Past the interval the same batch is read again, so a late return is not lost.
    writeClaims([paidOutClaim(batchId, ['evt-recheck-1'], {
        return_checked_at: hoursAgo(25),
        return_check_outcome: 'unreadable'
    })]);
    const stale = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => { calls += 1; return returnedPayout(); }
    });
    assert.equal(calls, 1);
    assert.equal(stale.reopened.length, 1);
    assert.equal(readEvents()[0].status, 'VERIFIED');
});

test('the emergency stop latches and refuses every later payout', async () => {
    resetStop();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeEvents([revenueEvent('evt-stopped-1', 19)]);

    daemon.emergencyStop({ reason: 'test stop' });

    assert.equal(fs.existsSync(stopFile), true, 'the stop is persisted, not only in memory');

    const health = daemon.getDaemonHealth();
    assert.equal(health.emergencyStopped, true);
    assert.equal(health.running, false);

    await daemon.performSettlementCycle();
    await daemon.performSettlementCycle();

    assert.equal(await daemon.triggerManualSettlement(), false, 'manual trigger must respect the stop');

    const [record] = readEvents();
    assert.equal(record.settled, false);
    assert.equal(record.status, 'VERIFIED', 'the stopped cycle must not touch the event');
    assert.deepEqual(exportFiles(), [], 'the stopped daemon writes no payout instruction');
    assert.equal(stub.hits.length, 0);
});

test('dry run prints the rows it would pay without claiming or exporting', async () => {
    resetStop();
    resetClaims();
    fs.rmSync(exportsDir, { recursive: true, force: true });
    fs.mkdirSync(exportsDir, { recursive: true });
    writeStore({ revenueEvents: [revenueEvent('evt-dry-run', 19)] });

    const result = await runDaemon(['--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /DRY RUN/);
    assert.match(result.stdout, /evt-dry-run/);
    assert.match(result.stdout, /19\.00/);
    assert.equal(claims().length, 0, 'a dry run claims nothing');
    assert.equal(fs.readdirSync(exportsDir).length, 0, 'a dry run exports nothing');
});

/**
 * The payout-run claim is a synchronous read-modify-write of the cycle record,
 * and its lock is held for microseconds between `openSettlementCycle` releasing
 * it and the claim taking it — so `record_locked` cannot be produced against the
 * real record on demand. These drive the retry through its injected claim.
 */
test('a locked payout-run claim is retried when the lock frees, not skipped', async () => {
    const cycle = { cycle_id: 'CYCLE_RETRY_TEST', epoch: 7 };
    const calls = [];
    const claim = options => {
        calls.push(options);
        return calls.length === 1
            ? { allowed: false, reason: 'record_locked', error: 'the record is held' }
            : { allowed: true, claimed: true, epoch: options.epoch };
    };

    const result = await daemon.claimSettlementCyclePayoutRun(cycle, { claim, retryDelayMs: 0 });

    assert.equal(result.allowed, true, 'the retry took the claim the second time');
    assert.equal(calls.length, 2, 'the locked attempt was retried, not treated as a refusal');
    assert.equal(calls[0].cycleId, 'CYCLE_RETRY_TEST');
    assert.equal(calls[1].epoch, 7, 'the retry names the same cycle and epoch');
});

test('only a locked record is retried; any other refusal is final', async () => {
    let calls = 0;
    const result = await daemon.claimSettlementCyclePayoutRun(
        { cycle_id: 'CYCLE_RETRY_TEST', epoch: 7 },
        { claim: () => { calls += 1; return { allowed: false, reason: 'already_claimed', idempotency_key: 'run-X' }; }, retryDelayMs: 0 }
    );

    assert.equal(result.reason, 'already_claimed');
    assert.equal(calls, 1, 'a cycle another run already claimed is not retried');
});

test('a lock that never frees is reported after the last attempt', async () => {
    let calls = 0;
    const result = await daemon.claimSettlementCyclePayoutRun(
        { cycle_id: 'CYCLE_RETRY_TEST', epoch: 7 },
        { claim: () => { calls += 1; return { allowed: false, reason: 'record_locked' }; }, retryDelayMs: 0 }
    );

    assert.equal(result.reason, 'record_locked');
    assert.equal(result.allowed, false);
    assert.equal(calls, 3, 'the retry has a bound');
});

// ============================================================================
// MALFORMED CLAIM STORE READERS
// ============================================================================

/**
 * A store the writers refuse: one batch id recorded twice, and closed with a
 * provider batch so every reader below would otherwise have something to do.
 */
function writeMalformedClaims(overrides = {}) {
    const record = claimRecord({ status: 'closed', execution: { provider_batch_id: 'PB-1' }, ...overrides });
    writeClaims([record, { ...record }]);
}

test('auto-approved totals are unknown, not zero, for a malformed claim store', () => {
    resetClaims();
    writeMalformedClaims();

    assert.throws(
        () => daemon.readAutoApprovedTotals('CYCLE_TEST', new Date().toISOString().slice(0, 10), new Date().toISOString()),
        error => {
            assert.match(error.message, /auto-approved totals are unknown: the payout claim store is malformed/);
            // The refusal says where the recoverable copy is, not only what broke.
            assert.ok(error.message.includes(`${claimStore}.bak`), error.message);
            return true;
        }
    );
});

test('claim reconciliation blocks on a malformed store instead of reading it as empty', async () => {
    resetClaims();
    writeMalformedClaims();

    const result = await daemon.reconcilePayoutClaims();

    assert.equal(result.blocked, true);
    assert.match(result.reason, /PAYOUT_CLAIM_STORE_MALFORMED/);
    assert.ok(result.reason.includes(`${claimStore}.bak`), 'the refusal names the recoverable copy');
    assert.equal(result.claimedEventIds.size, 0, 'no rows are withheld from or paid by an unknown store');
});

test('the provider return check skips a malformed store instead of reading it as empty', async () => {
    resetClaims();
    writeMalformedClaims();
    let fetched = 0;

    const result = await daemon.reconcileReturnedPayouts({
        fetchDetails: async () => {
            fetched += 1;
            return { batch_header: { batch_status: 'SUCCESS' }, items: [] };
        }
    });

    assert.deepEqual(result, { reopened: [], errors: [], unreadable: [] });
    assert.equal(fetched, 0, 'nothing is read from the provider for an unknown store');
});

test('ledger reconciliation reports a malformed store as unknown and reads no provider', async () => {
    resetClaims();
    writeMalformedClaims();
    let fetched = 0;

    const result = await daemon.reconcileSettlementLedger({
        fetchDetails: async () => {
            fetched += 1;
            throw new Error('unexpected provider read');
        }
    });

    assert.equal(fetched, 0);
    assert.equal(result.unreadable, true);
    assert.match(result.errors[0], /SETTLEMENT_LEDGER_RECONCILE_MALFORMED/);
    assert.ok(result.errors[0].includes(`${claimStore}.bak`));
});

test('confirming or releasing an export refuses a malformed claim store', async () => {
    resetClaims();
    writeMalformedClaims();
    const before = fs.readFileSync(claimStore, 'utf8');

    for (const refuse of [
        () => daemon.confirmExportedBatch(claimRecord().batch_id),
        () => daemon.resolveExportedBatch(claimRecord().batch_id)
    ]) {
        await assert.rejects(refuse, error => {
            assert.match(error.message, /PAYOUT_CLAIM_STORE_MALFORMED/);
            assert.ok(error.message.includes(`${claimStore}.bak`), 'the refusal names the recoverable copy');
            return true;
        });
    }
    assert.equal(fs.readFileSync(claimStore, 'utf8'), before, 'the malformed store was not rewritten');
});

test('opening a settlement cycle refuses to rebuild a budget from a malformed store', () => {
    resetClaims();
    fs.rmSync(settlementCyclePath(process.cwd()), { force: true });
    writeMalformedClaims();

    assert.throws(
        () => openSettlementCycle(process.cwd(), { intervalMs: 60_000 }),
        error => {
            assert.match(error.message, /payout claim store is malformed/);
            assert.ok(error.message.includes(`${claimStore}.bak`), 'the refusal names the recoverable copy');
            return true;
        }
    );
    assert.equal(fs.existsSync(settlementCyclePath(process.cwd())), false, 'no cycle record is written');
});
