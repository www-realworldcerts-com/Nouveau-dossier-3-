import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assessPayoutClaimStoreStorage } from '../src/financial/payout-claims.mjs';

/**
 * The payout claim store gate, tested where it lives.
 *
 * The ordering test needs a daemon that has not been asked to stop: a stop is
 * latch state on the daemon module that never clears in-process, and the daemon
 * suite latches one partway through. `node --test` gives each file its own
 * process, so this file keeps the proof independent of that suite's order
 * instead of depending on where in it a stop test happens to sit.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'payout-claim-gate-'));
const claimStore = path.join(tmp, 'data', 'financial', 'payout-claims.json');
const cycleFile = path.join(tmp, 'data', 'financial', 'settlement-cycle.json');
process.chdir(tmp);

Object.assign(process.env, {
    BASE44_OFFLINE: 'true',
    BASE44_OFFLINE_STORE_PATH: path.join(tmp, 'base44-store.json'),
    PAYOUT_CLAIM_STORE: claimStore,
    SETTLEMENT_EMERGENCY_STOP_FILE: path.join(tmp, 'data', 'financial', 'settlement-emergency-stop.json'),
    SETTLEMENT_HEALTH_FILE: path.join(tmp, 'data', 'financial', 'daemon-health.json'),
    SWARM_LIVE: 'false',
    SETTLEMENT_CHECK_INTERVAL_MS: '60000'
});

const daemon = await import('../auto_settlement_daemon.js');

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

test('production refuses to write a claim into instance-local storage', () => {
    const verdict = assessPayoutClaimStoreStorage({
        root: tmp,
        env: { NODE_ENV: 'production' },
        filesystemType: 0x01021994 // tmpfs
    });

    assert.equal(verdict.storage, 'instance_local');
    assert.equal(verdict.production, true);
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.reason, 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL');
});

test('instance-local storage is only fatal on a production host', () => {
    const verdict = assessPayoutClaimStoreStorage({
        root: tmp,
        env: {},
        filesystemType: 0x01021994 // tmpfs
    });

    assert.equal(verdict.production, false);
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.reason, null);
    assert.match(verdict.warning, /not production/);
});

test('an unmeasurable claim store is used with a warning, not refused', () => {
    const verdict = assessPayoutClaimStoreStorage({
        root: tmp,
        env: { NODE_ENV: 'production' },
        filesystemType: 0x01021997 // 9p proves neither sharing nor locality
    });

    assert.equal(verdict.storage, 'unknown');
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.reason, null);
    assert.match(verdict.warning, /PAYOUT_CLAIM_STORE_UNMEASURED/);
});

test('a measured shared claim store is used without a warning', () => {
    const verdict = assessPayoutClaimStoreStorage({
        root: tmp,
        env: { NODE_ENV: 'production' },
        filesystemType: 0x6969 // nfs
    });

    assert.equal(verdict.storage, 'shared');
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.warning, null);
});

test('the storage gate runs after claim recovery and before any claim or cycle is written', async () => {
    fs.rmSync(claimStore, { force: true });
    fs.rmSync(cycleFile, { force: true });

    let recovered = 0;
    await withEnvVars({ NODE_ENV: 'production', VERCEL: '1' }, async () => {
        await daemon.performSettlementCycle({
            base44: {},
            // A serverless instance mounts no shared filesystem, so the gate must
            // refuse; the spy proves recovery still ran before the refusal.
            reconcileClaims: async () => {
                recovered += 1;
                return { blocked: false, claimedEventIds: new Set() };
            }
        });
    });

    assert.equal(recovered, 1, 'claim recovery still runs on a store the cycle refuses to write to');
    assert.equal(fs.existsSync(claimStore), false, 'no claim is written into instance-local storage');
    assert.equal(fs.existsSync(cycleFile), false, 'the cycle is not opened before the store is judged');
});
