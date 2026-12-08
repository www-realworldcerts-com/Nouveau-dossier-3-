import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    PAYOUT_CLAIM_CLOSED,
    PAYOUT_CLAIM_EXECUTED,
    claimPayoutBatch,
    claimSettlementCyclePayouts,
    claimedRevenueEventIds,
    comparePayoutClaimStoreBackup,
    completeSettlementCycle,
    confirmPayoutBatch,
    openPayoutClaims,
    openSettlementCycle,
    payoutClaimStoreBackupPath,
    preflightPayoutClaimStore,
    readPayoutClaims,
    readSettlementCycle,
    recordPayoutOutcome,
    recordPayoutReturn,
    recordPayoutReturnCheck,
    releaseSettlementCyclePayouts,
    releasedPayoutAttempts,
    resolvePayoutClaim,
    restorePayoutClaimStoreBackup
} from '../src/financial/payout-claims.mjs';

/**
 * The claim store is the daemon's only memory that a payout may already have
 * left: these tests pin what it must refuse, not how it stores it.
 */
function tempStore(t) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'payout-claims-')), 'claims.json');
    t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
    return { file, env: { PAYOUT_CLAIM_STORE: file } };
}

/** A cycle record of its own, so the run-key tests never touch a real one. */
function tempCycle(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'settlement-cycle-'));
    const file = path.join(root, 'cycle.json');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, env: { SETTLEMENT_CYCLE_FILE: file } };
}

function claim(overrides = {}) {
    return {
        batch_id: 'BATCH_PAYONEER_0123456789abcdef01234567',
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1', 'rev-2'],
        amount: 19,
        currency: 'USD',
        ...overrides
    };
}

test('a claim reserves its batch and every row in it', t => {
    const { env } = tempStore(t);

    const first = claimPayoutBatch('/root', claim(), { env });
    assert.equal(first.claimed, true);
    assert.equal(first.claim.status, 'in_flight');

    assert.equal(claimPayoutBatch('/root', claim(), { env }).reason, 'already_claimed');

    // A new event changes the batch id, so the rows must be reserved by id too.
    const overlap = claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_ffffffffffffffffffffffff', revenue_event_ids: ['rev-2', 'rev-3'] }), { env });
    assert.equal(overlap.claimed, false);
    assert.equal(overlap.reason, 'already_claimed');

    assert.equal(
        claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-9'] }), { env }).claimed,
        true,
        'an unrelated batch is not blocked'
    );

    const { claims } = readPayoutClaims('/root', { env });
    assert.deepEqual([...claimedRevenueEventIds(claims)].sort(), ['rev-1', 'rev-2', 'rev-9']);
});

test('a store that cannot be read refuses the claim instead of paying blind', t => {
    const { file, env } = tempStore(t);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"claims": [');

    const read = readPayoutClaims('/root', { env });
    assert.match(read.error, /JSON/i);
    assert.deepEqual(read.claims, []);

    const refused = claimPayoutBatch('/root', claim(), { env });
    assert.equal(refused.claimed, false);
    assert.equal(refused.reason, 'claim_store_unreadable');
});

test('an absent store is an empty store, not an error', () => {
    const read = readPayoutClaims('/root', { env: { PAYOUT_CLAIM_STORE: path.join(os.tmpdir(), 'never-written', 'claims.json') } });
    assert.equal(read.error, null);
    assert.deepEqual(read.claims, []);
});

test('a claim stays open until the rows are marked', t => {
    const { env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });

    const executed = recordPayoutOutcome('/root', claim().batch_id, {
        status: PAYOUT_CLAIM_EXECUTED,
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' }
    }, { env });
    assert.equal(executed.recorded, true);
    assert.equal(openPayoutClaims(readPayoutClaims('/root', { env }).claims).length, 1, 'money may have moved');

    recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED, error: null }, { env });
    const { claims } = readPayoutClaims('/root', { env });
    assert.deepEqual(openPayoutClaims(claims), []);
    assert.equal(claims[0].closed_at != null, true);
    assert.equal(claims[0].execution.export_filename, 'payoneer_x.csv', 'the recorded payout survives closing');

    assert.equal(recordPayoutOutcome('/root', 'BATCH_UNKNOWN', { status: PAYOUT_CLAIM_CLOSED }, { env }).reason, 'claim_missing');
});

test('only a confirmed non-send closes a claim and frees its rows', t => {
    const { env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });

    assert.equal(resolvePayoutClaim('/root', 'BATCH_UNKNOWN', {}, { env }).reason, 'claim_missing');

    const resolved = resolvePayoutClaim('/root', claim().batch_id, { note: 'PayPal has no such batch', resolvedBy: 'owner' }, { env });
    assert.equal(resolved.resolved, true);
    assert.equal(resolved.claim.status, PAYOUT_CLAIM_CLOSED);
    assert.equal(resolved.claim.resolution.outcome, 'not_sent');
    assert.equal(resolved.claim.resolution.resolved_by, 'owner');

    const { claims } = readPayoutClaims('/root', { env });
    assert.deepEqual(openPayoutClaims(claims), []);
    assert.deepEqual([...claimedRevenueEventIds(claims)], []);
    assert.equal(resolvePayoutClaim('/root', claim().batch_id, {}, { env }).reason, 'claim_already_closed');

    // The released id itself is spent — it still names the export file — so the
    // rows travel again under a new attempt id, never the old one.
    const reuse = claimPayoutBatch('/root', claim(), { env });
    assert.equal(reuse.claimed, false);
    assert.equal(reuse.reason, 'batch_already_closed');
    assert.equal(
        claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb', batch_key: claim().batch_id, attempt: 1 }), { env }).claimed,
        true
    );
});

test('a closed batch id is never claimed again, so its resolution survives', t => {
    const { env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });
    recordPayoutOutcome('/root', claim().batch_id, {
        status: PAYOUT_CLAIM_EXECUTED,
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' }
    }, { env });
    recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED, error: null }, { env });

    const again = claimPayoutBatch('/root', claim(), { env });
    assert.equal(again.claimed, false);
    assert.equal(again.reason, 'batch_already_closed');

    const { claims } = readPayoutClaims('/root', { env });
    assert.equal(claims.length, 1, 'the closed record is not replaced');
    assert.equal(claims[0].status, 'closed');
    assert.equal(claims[0].execution.export_filename, 'payoneer_x.csv', 'the transfer it paid is still recorded');
});

test('a second paid confirmation for the same id is refused', t => {
    const { file, env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });
    recordPayoutOutcome('/root', claim().batch_id, {
        status: PAYOUT_CLAIM_EXECUTED,
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' }
    }, { env });
    recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED, error: null }, { env });
    assert.equal(confirmPayoutBatch('/root', claim().batch_id, { by: 'owner' }, { env }).confirmed, true);

    // An older store can hold two records for the id, one of them already paid.
    // That store is malformed and cannot be rewritten: the paid one wins, but only
    // by refusing the write outright, so the duplicate is reported instead of
    // dropped by a rewrite.
    const { claims } = readPayoutClaims('/root', { env });
    const duplicated = JSON.stringify({
        version: 1,
        claims: [
            { ...claims[0], resolution: null },
            claims[0]
        ]
    }, null, 2);
    fs.writeFileSync(file, duplicated);

    const second = confirmPayoutBatch('/root', claim().batch_id, {}, { env });
    assert.equal(second.confirmed, false);
    assert.equal(second.reason, 'claim_store_malformed');
    assert.equal(second.integrity.some(problem => problem.kind === 'duplicate_batch_id'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), duplicated, 'the duplicate record was not dropped');
});

test('only a released attempt moves the next attempt number', t => {
    const { env } = tempStore(t);
    const base = claim().batch_id;

    assert.equal(releasedPayoutAttempts('/root', base, { env }), 0);

    claimPayoutBatch('/root', claim({ batch_key: base, attempt: 0 }), { env });
    recordPayoutOutcome('/root', base, {
        status: PAYOUT_CLAIM_EXECUTED,
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' }
    }, { env });
    recordPayoutOutcome('/root', base, { status: PAYOUT_CLAIM_CLOSED, error: null }, { env });
    assert.equal(releasedPayoutAttempts('/root', base, { env }), 0, 'an export awaiting confirmation is not released');

    resolvePayoutClaim('/root', base, { note: 'never uploaded', fromAwaitingConfirmation: true }, { env });
    assert.equal(releasedPayoutAttempts('/root', base, { env }), 1);

    claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_cccccccccccccccccccccccc', batch_key: base, attempt: 1 }), { env });
    assert.equal(releasedPayoutAttempts('/root', base, { env }), 1, 'a live attempt is not released');
});

test('a malformed or unreadable store leaves the released-attempt count unknown, not zero', t => {
    const { file, env } = tempStore(t);
    const base = claim().batch_id;

    claimPayoutBatch('/root', claim({ batch_key: base, attempt: 0 }), { env });
    resolvePayoutClaim('/root', base, { note: 'never uploaded', fromAwaitingConfirmation: true }, { env });
    assert.equal(releasedPayoutAttempts('/root', base, { env }), 1);

    // A duplicated batch id is a store the writers refuse to rewrite: the
    // reader must not answer "no released attempts", which would rebuild
    // attempt 0 under an id the store already names.
    const { claims } = readPayoutClaims('/root', { env });
    fs.writeFileSync(file, JSON.stringify({
        version: 1,
        claims: [claims[0], { ...claims[0], resolution: null }]
    }, null, 2));
    assert.equal(releasedPayoutAttempts('/root', base, { env }), null);

    // An unreadable store is equally unknown.
    fs.writeFileSync(file, '{ not json');
    assert.equal(releasedPayoutAttempts('/root', base, { env }), null);
});

test('only a closed export can be confirmed as paid, and only once', t => {
    const { env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });

    // Money may still be on its way: the claim is open.
    const early = confirmPayoutBatch('/root', claim().batch_id, { by: 'owner' }, { env });
    assert.equal(early.confirmed, false);
    assert.equal(early.reason, 'claim_open');

    recordPayoutOutcome('/root', claim().batch_id, {
        status: PAYOUT_CLAIM_EXECUTED,
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' }
    }, { env });
    recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED, error: null }, { env });

    const confirmed = confirmPayoutBatch('/root', claim().batch_id, { by: 'owner', note: 'uploaded' }, { env });
    assert.equal(confirmed.confirmed, true);
    assert.equal(confirmed.claim.status, PAYOUT_CLAIM_CLOSED);
    assert.equal(confirmed.claim.resolution.outcome, 'paid');
    assert.equal(confirmed.claim.resolution.resolved_by, 'owner');
    assert.equal(typeof confirmed.claim.resolution.at, 'string');
    assert.equal(confirmed.claim.paid_at, undefined, 'the confirmation time lives once, in the resolution');
    assert.equal(confirmed.claim.execution.export_filename, 'payoneer_x.csv', 'the exported file survives confirmation');

    const again = confirmPayoutBatch('/root', claim().batch_id, {}, { env });
    assert.equal(again.confirmed, false);
    assert.equal(again.reason, 'already_confirmed');
    assert.equal(again.claim.resolution.outcome, 'paid');

    assert.equal(confirmPayoutBatch('/root', 'BATCH_UNKNOWN', {}, { env }).reason, 'claim_missing');
});

test('a held lock makes the other writers refuse instead of overwriting', t => {
    const { file, env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });

    // A writer that is mid-read-modify-write holds the store's lock.
    const lockPath = `${file}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const busy = { ...env, PAYOUT_CLAIM_LOCK_TIMEOUT_MS: '0' };

    const refusedClaim = claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_ffffffffffffffffffffffff', revenue_event_ids: ['rev-9'] }), { env: busy });
    assert.equal(refusedClaim.claimed, false);
    assert.equal(refusedClaim.reason, 'claim_store_locked');

    assert.equal(recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED }, { env: busy }).reason, 'claim_store_locked');
    assert.equal(confirmPayoutBatch('/root', claim().batch_id, {}, { env: busy }).reason, 'claim_store_locked');
    assert.equal(resolvePayoutClaim('/root', claim().batch_id, {}, { env: busy }).reason, 'claim_store_locked');

    // Nothing was written out from under the holder: its claim is still exactly
    // the one in flight and no new rows were reserved.
    const { claims } = readPayoutClaims('/root', { env });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, 'in_flight');
    assert.deepEqual([...claimedRevenueEventIds(claims)].sort(), ['rev-1', 'rev-2']);
    assert.equal(fs.existsSync(lockPath), true, 'a refused writer does not release someone else\'s lock');

    // The way out is the holder finishing, and then the next writer proceeds.
    fs.unlinkSync(lockPath);
    assert.equal(recordPayoutOutcome('/root', claim().batch_id, { status: PAYOUT_CLAIM_CLOSED }, { env }).recorded, true);
    assert.equal(fs.existsSync(lockPath), false, 'the write releases its own lock');
});

test('a lock abandoned by a killed process is taken over', t => {
    const { file, env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });

    const lockPath = `${file}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: '2020-01-01T00:00:00.000Z' }));
    const longAgo = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lockPath, longAgo, longAgo);

    const claimed = claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_ffffffffffffffffffffffff', revenue_event_ids: ['rev-7'] }), { env });
    assert.equal(claimed.claimed, true, 'an abandoned lock does not wedge payments forever');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(readPayoutClaims('/root', { env }).claims.length, 2);
});

test('a claim write is flushed to disk and to its directory', t => {
    const { env } = tempStore(t);
    const realFsync = fs.fsyncSync;
    const synced = [];
    fs.fsyncSync = fd => {
        synced.push(fd);
        return realFsync(fd);
    };
    try {
        assert.equal(claimPayoutBatch('/root', claim(), { env }).claimed, true);
    } finally {
        fs.fsyncSync = realFsync;
    }
    // The lock, the claim bytes before the rename, and the directory entry the
    // rename created: without the last two a power loss can keep the rename
    // and lose the in-flight claim it was meant to preserve.
    assert.ok(synced.length >= 3, `expected the lock, claim file and directory to be fsynced, saw ${synced.length}`);
});

test('a rewrite keeps the store it replaced as a last-known-good copy', t => {
    const { env } = tempStore(t);
    const backup = payoutClaimStoreBackupPath('/root', env);

    claimPayoutBatch('/root', claim(), { env });
    assert.equal(fs.existsSync(backup), false, 'the first write replaces nothing');

    claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-9'] }), { env });

    const kept = readPayoutClaims('/root', { env: { ...env, PAYOUT_CLAIM_STORE: backup } });
    assert.equal(kept.error, null);
    assert.deepEqual(kept.integrity, []);
    assert.deepEqual(kept.claims.map(entry => entry.batch_id), [claim().batch_id], 'the copy is the store before this rewrite');
    assert.equal(readPayoutClaims('/root', { env }).claims.length, 2, 'the live store carries both claims');
});

test('a malformed store cannot replace the last-known-good copy', t => {
    const { file, env } = tempStore(t);
    const backup = payoutClaimStoreBackupPath('/root', env);

    claimPayoutBatch('/root', claim(), { env });
    claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-9'] }), { env });
    const good = fs.readFileSync(backup, 'utf8');

    // The store is damaged after the copy was made. The writers refuse it, so no
    // later rewrite can copy the damage over the claims that still read cleanly.
    const { claims } = readPayoutClaims('/root', { env });
    fs.writeFileSync(file, `${JSON.stringify({ version: 1, claims: [claims[0], claims[0]] }, null, 2)}\n`);

    const refused = claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb', revenue_event_ids: ['rev-11'] }), { env });
    assert.equal(refused.reason, 'claim_store_malformed');
    assert.equal(fs.readFileSync(backup, 'utf8'), good, 'the last-known-good copy was rewritten');
    assert.deepEqual(
        readPayoutClaims('/root', { env: { ...env, PAYOUT_CLAIM_STORE: backup } }).claims.map(entry => entry.batch_id),
        [claim().batch_id],
        'the copy still names the claim the damaged store can no longer be read for'
    );
});

test('the store diff names what only the copy and only the store hold', t => {
    const { file, env } = tempStore(t);
    const backup = payoutClaimStoreBackupPath('/root', env);
    const dropped = claim({ batch_id: 'BATCH_PAYONEER_dddddddddddddddddddddddd', revenue_event_ids: ['rev-drop'] });
    const shared = claim({ batch_id: 'BATCH_PAYONEER_ssssssssssssssssssssssss', revenue_event_ids: ['rev-share'] });
    const added = claim({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-add'] });

    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [dropped, shared] }, null, 2)}\n`);
    fs.writeFileSync(file, `${JSON.stringify({ version: 1, claims: [{ ...shared, amount: 20 }, added] }, null, 2)}\n`);

    const diff = comparePayoutClaimStoreBackup('/root', { env });
    assert.equal(diff.identical, false);
    assert.deepEqual(diff.only_in_backup, [dropped.batch_id], 'the claim only the copy can still answer for');
    assert.deepEqual(diff.only_in_store, [added.batch_id]);
    assert.deepEqual(diff.changed, [shared.batch_id]);
    assert.equal(diff.store_claim_count, 2);
    assert.equal(diff.backup_claim_count, 2);
});

test('a restore puts the copy back and keeps the store it replaced', t => {
    const { file, env } = tempStore(t);
    const backup = payoutClaimStoreBackupPath('/root', env);
    const good = claim({ status: 'in_flight', claimed_at: '2026-01-01T00:00:00.000Z' });
    const damaged = `${JSON.stringify({ version: 1, claims: [good, good] }, null, 2)}\n`;
    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [good] }, null, 2)}\n`);
    fs.writeFileSync(file, damaged);

    const result = restorePayoutClaimStoreBackup('/root', { env });
    assert.equal(result.restored, true);
    assert.ok(result.replaced_path?.startsWith(file), 'the replaced store is kept beside it');
    assert.equal(fs.readFileSync(result.replaced_path, 'utf8'), damaged, 'the malformed store survives byte for byte');

    const read = readPayoutClaims('/root', { env });
    assert.deepEqual(read.integrity, []);
    assert.deepEqual(read.claims.map(entry => entry.batch_id), [good.batch_id]);
    assert.equal(fs.readFileSync(backup, 'utf8'), `${JSON.stringify({ version: 1, claims: [good] }, null, 2)}\n`, 'the copy is left alone');

    assert.equal(restorePayoutClaimStoreBackup('/root', { env }).reason, 'already_matches');
});

test('a malformed or missing copy is never installed', t => {
    const { file, env } = tempStore(t);
    const backup = payoutClaimStoreBackupPath('/root', env);
    const current = `${JSON.stringify({ version: 1, claims: [claim()] }, null, 2)}\n`;
    fs.writeFileSync(file, current);

    assert.equal(restorePayoutClaimStoreBackup('/root', { env }).reason, 'no_backup');
    assert.equal(fs.readFileSync(file, 'utf8'), current, 'a missing copy changes nothing');

    fs.writeFileSync(backup, JSON.stringify({ version: 1, claims: [claim(), claim()] }, null, 2));
    const refused = restorePayoutClaimStoreBackup('/root', { env });
    assert.equal(refused.restored, false);
    assert.equal(refused.reason, 'backup_malformed');
    assert.equal(refused.integrity.some(problem => problem.kind === 'duplicate_batch_id'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), current, 'a malformed copy is not installed over the store');
});

test('a claim closed as never sent cannot be confirmed as paid', t => {
    const { env } = tempStore(t);
    claimPayoutBatch('/root', claim(), { env });
    resolvePayoutClaim('/root', claim().batch_id, { note: 'provider holds nothing' }, { env });

    const refused = confirmPayoutBatch('/root', claim().batch_id, { by: 'owner' }, { env });
    assert.equal(refused.confirmed, false);
    assert.equal(refused.reason, 'never_sent');
    assert.equal(refused.claim.resolution.outcome, 'not_sent');
});

/**
 * The payout-run key is cleared by a failed cycle so the next run retries its
 * payouts. These pin the release, not the storage: a key that is gone lets the
 * claim through, and a record this run did not own is left alone.
 */
test('a released payout-run key lets the same cycle be claimed again', t => {
    const { root, env } = tempCycle(t);
    const opened = openSettlementCycle(root, { env, intervalMs: 60_000 });

    const first = claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, epoch: opened.epoch, idempotencyKey: 'run-A' });
    assert.equal(first.allowed, true);
    assert.equal(claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, epoch: opened.epoch, idempotencyKey: 'run-A' }).reason, 'already_claimed');

    const released = releaseSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, epoch: opened.epoch, reason: 'cycle_failed' });
    assert.equal(released.released, true);
    assert.equal(released.released_key, 'run-A');

    // The retry the release exists for: the same record, claimed again.
    const retried = claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, epoch: opened.epoch, idempotencyKey: 'run-A' });
    assert.equal(retried.allowed, true);
    assert.equal(retried.reason, undefined);

    // The failed attempt stays on the record, so a skip can be told from a re-run.
    const record = readSettlementCycle(root, { env }).cycle;
    assert.equal(record.payout_run_released_key, 'run-A');
    assert.equal(record.payout_run_release_reason, 'cycle_failed');
});

test('a store that parsed but is malformed is refused, not overwritten', t => {
    const { file, env } = tempStore(t);
    const closed = {
        batch_id: 'BATCH_PAYONEER_0123456789abcdef01234567',
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1'],
        amount: 19,
        currency: 'USD',
        status: 'closed',
        claimed_at: '2026-01-01T00:00:00.000Z',
        closed_at: '2026-01-01T00:05:00.000Z',
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' },
        error: null
    };
    // A duplicate batch id is exactly the record the store must never lose: one
    // id would cover two payments. Every writer patches the whole array it read,
    // so rewriting this store would drop the copy and hide the problem.
    const original = `${JSON.stringify({ version: 1, claims: [closed, closed] }, null, 2)}\n`;
    fs.writeFileSync(file, original);

    const id = closed.batch_id;
    const refusals = [
        ['claimPayoutBatch', claimPayoutBatch('/root', claim({ batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-9'] }), { env })],
        ['recordPayoutOutcome', recordPayoutOutcome('/root', id, { status: 'executed' }, { env })],
        ['confirmPayoutBatch', confirmPayoutBatch('/root', id, { by: 'ops' }, { env })],
        ['recordPayoutReturnCheck', recordPayoutReturnCheck('/root', id, { outcome: 'paid' }, { env })],
        ['recordPayoutReturn', recordPayoutReturn('/root', id, { statuses: ['returned'] }, { env })],
        ['resolvePayoutClaim', resolvePayoutClaim('/root', id, { note: 'never sent' }, { env })]
    ];
    for (const [name, result] of refusals) {
        assert.equal(result.reason, 'claim_store_malformed', `${name} wrote to a malformed store`);
        assert.equal(result.integrity.some(problem => problem.kind === 'duplicate_batch_id'), true, `${name} did not report why`);
        assert.equal(result.claimed ?? result.recorded ?? result.confirmed ?? result.resolved, false);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'a refused write changed the store');
});

test('the claim-store preflight reports a malformed store instead of writing it', t => {
    const { file, env } = tempStore(t);
    const closed = {
        batch_id: 'BATCH_PAYONEER_0123456789abcdef01234567',
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1'],
        amount: 19,
        currency: 'USD',
        status: 'closed',
        claimed_at: '2026-01-01T00:00:00.000Z',
        closed_at: '2026-01-01T00:05:00.000Z',
        execution: { method: 'manual_csv', export_filename: 'payoneer_x.csv' },
        error: null
    };
    const original = `${JSON.stringify({ version: 1, claims: [closed, closed] }, null, 2)}\n`;
    fs.writeFileSync(file, original);

    const preflight = preflightPayoutClaimStore('/root', { env });
    assert.equal(preflight.writable, false);
    assert.equal(preflight.reason, 'claim_store_malformed');
    assert.equal(preflight.integrity.some(problem => problem.kind === 'duplicate_batch_id'), true);
    assert.equal(preflight.path, file);
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'the preflight changed the store');
});

test('a released key is cleared from every name a reader may use', t => {
    const { root, env } = tempCycle(t);
    const opened = openSettlementCycle(root, { env, intervalMs: 60_000 });
    claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-B' });

    releaseSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id });

    const record = readSettlementCycle(root, { env }).cycle;
    for (const field of ['idempotency_key', 'idempotencyKey', 'completed_idempotency_key', 'payout_run_key', 'payoutRunKey', 'run_key', 'runKey']) {
        assert.ok(!record[field], `${field} still carries the released key`);
    }
    for (const field of ['idempotency_key', 'idempotencyKey', 'completed_idempotency_key', 'payoutRunKey', 'run_key', 'runKey']) {
        assert.ok(!Object.prototype.hasOwnProperty.call(record, field), `${field} was written for a key that only lives in payout_run_key`);
    }
    assert.equal(releaseSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id }).reason, 'no_payout_key');
});

test('a release does not touch a record this run did not own', t => {
    const { root, env } = tempCycle(t);
    const first = openSettlementCycle(root, { env, intervalMs: 60_000, now: new Date(Date.now() - 120_000) });
    claimSettlementCyclePayouts(root, { env, cycleId: first.cycle_id, idempotencyKey: 'run-C' });
    const second = openSettlementCycle(root, { env, intervalMs: 60_000 });

    // A paused process from the old cycle must not clear the new cycle's record.
    assert.equal(
        releaseSettlementCyclePayouts(root, { env, cycleId: first.cycle_id }).reason,
        'cycle_changed'
    );
    assert.equal(
        releaseSettlementCyclePayouts(root, { env, cycleId: second.cycle_id, epoch: first.epoch }).reason,
        'record_superseded'
    );

    claimSettlementCyclePayouts(root, { env, cycleId: second.cycle_id, idempotencyKey: 'run-D' });
    assert.equal(releaseSettlementCyclePayouts(root, { env, cycleId: second.cycle_id }).released, true);
});

test('a claim writes the payout-run key to one canonical field', t => {
    const { root, env } = tempCycle(t);
    const opened = openSettlementCycle(root, { env, intervalMs: 60_000 });

    const claimed = claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-F' });
    assert.equal(claimed.allowed, true);

    const record = readSettlementCycle(root, { env }).cycle;
    assert.equal(record.payout_run_key, 'run-F');
    for (const field of ['completed_idempotency_key', 'idempotency_key', 'idempotencyKey', 'idempotency',
        'idempotency_token', 'idempotencyToken', 'completion_key', 'completionKey',
        'completion_token', 'completionToken', 'completed_key', 'payoutRunKey', 'run_key', 'runKey']) {
        assert.ok(!Object.prototype.hasOwnProperty.call(record, field), `${field} was written alongside the canonical field`);
    }
});

test('a record written before the key was collapsed is still read and released', t => {
    const { root, env } = tempCycle(t);
    const opened = openSettlementCycle(root, { env, intervalMs: 60_000 });
    // A record from an older version: the key under a name nothing writes today.
    const legacy = JSON.parse(fs.readFileSync(env.SETTLEMENT_CYCLE_FILE, 'utf8'));
    delete legacy.payout_run_key;
    legacy.idempotency_key = 'run-G';
    fs.writeFileSync(env.SETTLEMENT_CYCLE_FILE, JSON.stringify(legacy, null, 2));

    const refused = claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-G' });
    assert.equal(refused.reason, 'already_claimed', 'the old name still counts as this cycle\'s key');
    assert.equal(refused.idempotency_key, 'run-G');

    const released = releaseSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id });
    assert.equal(released.released, true);
    assert.equal(released.released_key, 'run-G');

    const record = readSettlementCycle(root, { env }).cycle;
    assert.ok(!record.idempotency_key, 'the name the record actually carries is cleared, or the retry still reads it');
    assert.equal(record.payout_run_key, null);
    assert.equal(claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-G' }).allowed, true);
});

test('a completed cycle can still release its key when its pass failed', t => {
    const { root, env } = tempCycle(t);
    const opened = openSettlementCycle(root, { env, intervalMs: 60_000 });
    claimSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-E' });
    completeSettlementCycle(root, { env, cycleId: opened.cycle_id, idempotencyKey: 'run-E' });

    // A batch loop can fail after the completion was stamped; the next run reads
    // the key, not the window, so the release must still apply.
    assert.equal(releaseSettlementCyclePayouts(root, { env, cycleId: opened.cycle_id }).released, true);
    assert.equal(readSettlementCycle(root, { env }).cycle.payout_run_key, null);
});
