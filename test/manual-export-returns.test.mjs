import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    applyManualExportReturn,
    applyStatementReturns,
    findManualExportClaim
} from '../src/financial/export-returns.mjs';
import { releasedPayoutAttempts } from '../src/financial/payout-claims.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'export-returns-'));
const claimStore = path.join(tmp, 'payout-claims.json');
process.env.PAYOUT_CLAIM_STORE = claimStore;

const BATCH = 'BATCH_PAYONEER_0123456789abcdef01234567';

function hoursAgo(hours) {
    return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

/** A confirmed manual CSV export: the state a bounced wire comes back from. */
function claim(overrides = {}) {
    return {
        batch_id: BATCH,
        batch_key: BATCH,
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1', 'rev-2'],
        amount: 38,
        currency: 'USD',
        status: 'closed',
        claimed_at: hoursAgo(48),
        closed_at: hoursAgo(24),
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' },
        resolution: { outcome: 'paid', at: hoursAgo(2), resolved_by: 'operator' },
        ...overrides
    };
}

function writeClaims(records) {
    fs.mkdirSync(path.dirname(claimStore), { recursive: true });
    fs.writeFileSync(claimStore, JSON.stringify({ version: 1, claims: records }, null, 2));
}

function claims() {
    return JSON.parse(fs.readFileSync(claimStore, 'utf8')).claims;
}

function paidRow(id, overrides = {}) {
    return {
        id,
        amount: 19,
        currency: 'USD',
        status: 'paid_out',
        settled: true,
        paid_out: true,
        payout_batch_id: BATCH,
        settled_at: hoursAgo(2),
        ...overrides
    };
}

function entityWith(rows) {
    return {
        rows,
        async filter(query) {
            return rows.filter(row => String(row.id) === String(query.id));
        },
        async update(id, patch) {
            const index = rows.findIndex(row => String(row.id) === String(id));
            if (index < 0) throw new Error(`missing row ${id}`);
            rows[index] = { ...rows[index], ...patch };
            return rows[index];
        }
    };
}

test('an operator return reopens a confirmed manual export for a new attempt', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2')];
    writeClaims([claim()]);

    const result = await applyManualExportReturn({
        batchId: BATCH,
        note: 'the wire bounced',
        entity: entityWith(rows)
    });

    assert.equal(result.applied, true);
    assert.deepEqual(result.reopened, ['rev-1', 'rev-2']);
    assert.deepEqual(result.held, []);

    for (const row of rows) {
        assert.equal(row.status, 'VERIFIED', 'returned money is owed again');
        assert.equal(row.settled, false);
        assert.equal(row.paid_out, false);
        assert.equal(row.payout_batch_id, null);
        assert.equal(row.payout_return_count, 1);
        assert.equal(row.payout_return_source, 'operator');
        assert.deepEqual(row.payout_return_statuses, ['returned']);
        assert.equal(typeof row.payout_returned_at, 'string');
    }

    const [record] = claims();
    assert.equal(record.resolution.outcome, 'returned');
    assert.equal(record.payout_return.source, 'operator');
    assert.deepEqual(record.payout_return.reopened_rows, ['rev-1', 'rev-2']);
    assert.deepEqual(record.payout_return.held_rows, []);

    // The returned batch is an attempt that did not keep the money: the next
    // export of these rows must not reuse its reference.
    assert.equal(releasedPayoutAttempts(process.cwd(), BATCH), 1);

    const again = await applyManualExportReturn({ batchId: BATCH, entity: entityWith(rows) });
    assert.equal(again.applied, false);
    assert.equal(again.reason, 'already_returned', 'a repeated confirmation changes nothing');
    assert.equal(rows[0].payout_return_count, 1);
});

test('a malformed claim store is unknown, so a return is not applied to it', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2')];
    // A duplicated batch id is a store the writers refuse to rewrite; the return
    // path must not read it as "the export is not there" and must not rewrite
    // it, either.
    writeClaims([claim(), { ...claim(), resolution: null }]);
    const before = fs.readFileSync(claimStore, 'utf8');

    const result = await applyManualExportReturn({ batchId: BATCH, entity: entityWith(rows) });
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'claim_store_malformed');
    assert.equal(result.integrity.some(problem => problem.kind === 'duplicate_batch_id'), true);
    assert.equal(fs.readFileSync(claimStore, 'utf8'), before, 'the malformed store was not rewritten');
    for (const row of rows) {
        assert.equal(row.status, 'paid_out', 'no row moved on an unknown store');
        assert.equal(row.payout_return_count, undefined);
    }

    const report = {
        source: 'attijari',
        applied: [{ status: 'returned', reference: `VIREMENT RECU rev-2 RETOUR` }]
    };
    const applied = await applyStatementReturns({ report, dryRun: false, entity: entityWith(rows) });
    assert.deepEqual(applied.applied, []);
    assert.equal(applied.issues[0]?.reason, 'claim_store_malformed', 'a statement line is held as an issue, not skipped');
});

test('a statement return holds the rows instead of re-exporting them', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2')];
    writeClaims([claim()]);

    const result = await applyManualExportReturn({
        reference: 'VIREMENT RECU rev-2 RETOUR',
        source: 'attijari',
        reopen: false,
        entity: entityWith(rows)
    });

    assert.equal(result.applied, true);
    assert.deepEqual(result.reopened, [], 'a statement does not decide to pay again');
    assert.deepEqual(result.held, ['rev-1', 'rev-2']);

    for (const row of rows) {
        assert.equal(row.status, 'payout_returned');
        assert.equal(row.settled, false);
        assert.equal(row.paid_out, false);
        assert.equal(row.payout_return_count, 1);
        assert.equal(row.payout_return_source, 'attijari');
    }

    const [record] = claims();
    assert.equal(record.resolution.outcome, 'returned');
    assert.deepEqual(record.payout_return.held_rows, ['rev-1', 'rev-2']);
});

test('a return for an unconfirmed, provider-paid or unknown batch is refused', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2')];

    writeClaims([claim({ resolution: undefined })]);
    let result = await applyManualExportReturn({ batchId: BATCH, entity: entityWith(rows) });
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'not_confirmed');
    assert.equal(rows[0].status, 'paid_out', 'an unconfirmed export has no payment to return');

    writeClaims([claim({ execution: { method: 'payout_item_evidence', provider_batch_id: 'PAYPAL-1' } })]);
    result = await applyManualExportReturn({ batchId: BATCH, entity: entityWith(rows) });
    assert.equal(result.reason, 'not_manual_export');

    writeClaims([claim()]);
    result = await applyManualExportReturn({ reference: 'nothing this ledger owns', entity: entityWith(rows) });
    assert.equal(result.reason, 'batch_unknown');
    assert.equal(rows[0].status, 'paid_out');
});

test('a row another batch paid refuses the whole return', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2', { payout_batch_id: 'BATCH_OTHER' })];
    writeClaims([claim()]);

    const result = await applyManualExportReturn({ batchId: BATCH, entity: entityWith(rows) });

    assert.equal(result.applied, false);
    assert.equal(result.reason, 'rows_not_paid');
    assert.match(result.detail, /rev-2/);
    assert.equal(rows[0].status, 'paid_out', 'no row is changed when the batch cannot be returned whole');

    const [record] = claims();
    assert.equal(record.resolution.outcome, 'paid', 'the claim is left as recorded');
});

test('statement import applies only returned lines, and only on a real run', async () => {
    const rows = [paidRow('rev-1'), paidRow('rev-2')];
    writeClaims([claim()]);
    const report = {
        source: 'payoneer',
        applied: [{ line: 1, status: 'credited', reference: 'rev-1' }],
        unmatched: [
            { line: 4, status: 'returned', reference: 'rev-2' },
            { line: 5, status: 'returned', reference: 'someone-else' }
        ]
    };

    const dry = await applyStatementReturns({ report, dryRun: true, entity: entityWith(rows) });
    assert.deepEqual(dry.applied, []);
    assert.equal(rows[0].status, 'paid_out', 'a dry run touches nothing');

    const applied = await applyStatementReturns({ report, dryRun: false, entity: entityWith(rows) });
    assert.equal(applied.applied.length, 1);
    assert.equal(applied.applied[0].batch_id, BATCH);
    assert.deepEqual(applied.applied[0].held, ['rev-1', 'rev-2']);
    assert.equal(applied.skipped.length, 1, 'a return for money this ledger does not own is skipped');
    assert.equal(rows[0].status, 'payout_returned');
    assert.equal(rows[1].status, 'payout_returned');
});

test('only a confirmed manual export is matched by a batch id or reference', () => {
    const confirmed = claim();
    const pending = claim({ batch_id: 'B2', revenue_event_ids: ['rev-9'], resolution: undefined });

    assert.equal(findManualExportClaim([confirmed, pending], { batchId: BATCH }), confirmed);
    assert.equal(findManualExportClaim([confirmed, pending], { reference: 'pay ref rev-1' }), confirmed);
    assert.equal(findManualExportClaim([confirmed, pending], { reference: 'rev-9' }), null);
    assert.equal(findManualExportClaim([confirmed], { batchId: 'B9' }), null);
});
