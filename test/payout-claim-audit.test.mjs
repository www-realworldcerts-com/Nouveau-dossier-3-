import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claimPayoutBatch, recordPayoutOutcome } from '../src/financial/payout-claims.mjs';
import { DEFAULT_EXPORT_CONFIRM_DAYS } from '../src/resilience/silent-failure.mjs';
import { detectSilentFailures } from '../src/resilience/silent-failure.mjs';

const NOW = new Date('2026-11-24T12:00:00Z');
const DAY = 86400000;

function tempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'payout-claim-audit-'));
}

/** A clean audit apart from whatever the test puts in the claim store. */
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

/** Writes the claim store directly: the audit reads it, so its ages must be exact. */
function writeClaims(root, claims) {
    const file = path.join(root, 'data', 'financial', 'payout-claims.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, claims }));
}

/** A CSV batch the daemon exported `daysAgo` days ago and nobody has confirmed. */
function exportedClaim({ daysAgo = 5, ...overrides } = {}) {
    const exportedAt = new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    return {
        batch_id: 'BATCH_PAYONEER_0123456789abcdef01234567',
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1', 'rev-2'],
        amount: 38,
        currency: 'USD',
        status: 'closed',
        claimed_at: exportedAt,
        closed_at: exportedAt,
        execution: { method: 'manual_csv', export_filename: 'payoneer_BATCH_PAYONEER_0123456789abcdef01234567.csv' },
        resolution: null,
        error: null,
        ...overrides
    };
}

const BATCH_ID = 'BATCH_PAYONEER_0123456789abcdef01234567';

function claim(root, overrides = {}) {
    return claimPayoutBatch(root, {
        batch_id: BATCH_ID,
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1', 'rev-2'],
        amount: 38,
        currency: 'USD',
        ...overrides
    }, { env: {} });
}

test('an unresolved claim is a critical finding the audit raises', () => {
    const root = tempRoot();
    claim(root);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_UNRESOLVED');
    assert.ok(finding, 'money whose fate is unknown must be an incident');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /BATCH_PAYONEER_0123456789abcdef01234567/);

    const [row] = finding.evidence.rows;
    assert.equal(row.batch_id, BATCH_ID);
    assert.equal(row.rail, 'PAYONEER');
    assert.equal(row.status, 'in_flight');
    assert.deepEqual(row.revenue_event_ids, ['rev-1', 'rev-2']);
    assert.equal(row.amount, 38);
    assert.equal(evidence.payout_claims.open, 1);
    assert.equal(evidence.payout_claims.path, path.join(root, 'data', 'financial', 'payout-claims.json'));

    // No payout was refused, so the settlement-block finding must not claim one.
    assert.equal(findings.some(item => item.code === 'REVENUE_SETTLEMENT_BLOCKED'), false);
});

test('a claim that was paid and marked is no longer a finding', () => {
    const root = tempRoot();
    claim(root);
    recordPayoutOutcome(root, BATCH_ID, { status: 'settled' }, { env: {} });

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(findings.some(item => item.code === 'PAYOUT_CLAIM_UNRESOLVED'), false);
    assert.equal(evidence.payout_claims.open, 0);
});

test('an exported batch past the confirmation window is a finding the audit raises', () => {
    const root = tempRoot();
    writeClaims(root, [exportedClaim({ daysAgo: DEFAULT_EXPORT_CONFIRM_DAYS + 2 })]);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_EXPORT_UNCONFIRMED');
    assert.ok(finding, 'revenue exported but never confirmed must be an incident');
    assert.equal(finding.severity, 'high');
    assert.match(finding.detail, /BATCH_PAYONEER_0123456789abcdef01234567/);

    const [row] = finding.evidence.rows;
    assert.equal(row.batch_id, BATCH_ID);
    assert.equal(row.rail, 'PAYONEER');
    assert.equal(row.amount, 38);
    assert.equal(row.export_filename, `payoneer_${BATCH_ID}.csv`);
    assert.equal(row.age_days, DEFAULT_EXPORT_CONFIRM_DAYS + 2);
    assert.equal(finding.evidence.threshold_days, DEFAULT_EXPORT_CONFIRM_DAYS);
    assert.equal(evidence.payout_claims.awaiting_confirmation, 1);

    // An export is not a payout in flight: it must not also be reported as
    // money whose fate is unknown.
    assert.equal(findings.some(item => item.code === 'PAYOUT_CLAIM_UNRESOLVED'), false);
});

test('a fresh export and a confirmed or never-sent one are not findings', () => {
    const root = tempRoot();
    const paidAt = new Date(NOW.getTime() - 30 * DAY).toISOString();
    writeClaims(root, [
        exportedClaim({ batch_id: 'BATCH_PAYONEER_fresh000000000000000000', daysAgo: 1 }),
        exportedClaim({
            batch_id: 'BATCH_PAYONEER_paid0000000000000000000',
            resolution: { outcome: 'paid', note: 'uploaded', resolved_by: 'owner', at: paidAt }
        }),
        exportedClaim({
            batch_id: 'BATCH_PAYONEER_neversent00000000000000',
            resolution: { outcome: 'not_sent', note: 'nothing arrived', resolved_by: 'owner', at: paidAt }
        })
    ]);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(findings.some(item => item.code === 'PAYOUT_EXPORT_UNCONFIRMED'), false);
    assert.equal(evidence.payout_claims.awaiting_confirmation, 1, 'only the fresh export is still waiting');
});

test('an export with no readable age is reported rather than assumed young', () => {
    const root = tempRoot();
    writeClaims(root, [exportedClaim({ closed_at: 'not-a-date', claimed_at: null })]);

    const { findings } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_EXPORT_UNCONFIRMED');
    assert.ok(finding);
    assert.match(finding.detail, /age unknown/);
    assert.equal(finding.evidence.rows[0].age_days, null);
});

test('the confirmation window is configurable', () => {
    const root = tempRoot();
    writeClaims(root, [exportedClaim({ daysAgo: 2 })]);

    assert.equal(
        detectSilentFailures(cleanOptions(root)).findings.some(item => item.code === 'PAYOUT_EXPORT_UNCONFIRMED'),
        false,
        'two days is inside the default window'
    );
    assert.equal(
        detectSilentFailures(cleanOptions(root, { exportConfirmDays: 1 })).findings
            .some(item => item.code === 'PAYOUT_EXPORT_UNCONFIRMED'),
        true
    );
});

const claimStoreClasses = (root, overrides = {}) => ({
    path: path.join(root, 'data', 'financial', 'payout-claims.json'),
    storage: 'unknown',
    filesystem: '9p',
    runtime: null,
    production: true,
    blocked: false,
    reason: null,
    ...overrides
});

test('a claim store proved instance-local is the refusal the daemon makes, not a stderr line', () => {
    const root = tempRoot();
    writeClaims(root, []);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root, {
            storage: 'instance_local',
            filesystem: 'tmpfs',
            blocked: true,
            reason: 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL'
        })
    }));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL');
    assert.ok(finding, 'a store the daemon refuses must be an incident, not silence');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /refuses every payout/);
    assert.match(finding.detail, /tmpfs/);
    assert.equal(evidence.payout_claims.storage.blocked, true);
});

test('an unclassifiable claim store is an advisory finding, never a critical one', () => {
    const root = tempRoot();
    writeClaims(root, []);

    const unknown = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root)
    }));
    const advisory = unknown.findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_UNCLASSIFIABLE');
    assert.ok(advisory, 'a class this host cannot confirm must still be reported, not silenced');
    assert.equal(advisory.severity, 'low');
    assert.equal(
        unknown.findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL'),
        false,
        'the daemon and doctor:money both pay from an unclassifiable store, so it is not the refusal'
    );
    assert.equal(unknown.evidence.payout_claims.storage.storage, 'unknown');
    assert.equal(unknown.evidence.payout_claims.storage.filesystem, '9p');

    const shared = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root, { storage: 'shared', filesystem: 'nfs' })
    }));
    assert.equal(
        shared.findings.some(item => item.code.startsWith('PAYOUT_CLAIM_STORE_')),
        false,
        'a shared store is durable and silent'
    );
    assert.equal(shared.evidence.payout_claims.storage.storage, 'shared');
});

test('the class the daemon published is reported beside the one the audit measured', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const storePath = path.join(root, 'data', 'financial', 'payout-claims.json');

    const { findings, evidence } = detectSilentFailures(cleanOptions(root, {
        // The daemon's last cycle refused; this audit host now sees the same
        // store as shared (a volume was mounted and another cycle completed).
        payoutClaimStorage: claimStoreClasses(root, { storage: 'shared', filesystem: 'nfs' }),
        settlementHealth: {
            path: path.join(root, 'data', 'financial', 'daemon-health.json'),
            error: null,
            snapshot: {
                at: NOW.toISOString(),
                pid: 1,
                auto_approval_budget: [],
                payout_claim_store: {
                    path: storePath,
                    storage: 'instance_local',
                    filesystem: 'tmpfs',
                    runtime: null,
                    production: true,
                    blocked: true,
                    reason: 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL'
                }
            }
        }
    }));

    assert.equal(
        findings.some(item => item.code.startsWith('PAYOUT_CLAIM_STORE_')),
        false,
        'the verdict is this host\'s measurement, not the published file\'s'
    );
    assert.equal(evidence.payout_claims.storage.storage, 'shared');
    assert.equal(evidence.payout_claims.published_storage.storage, 'instance_local');

    // A class that changed under one host is signalled, but only as a warning:
    // a finding would escalate and leave a mismatched pair of hosts red.
    const disagreement = evidence.payout_claims.storage_disagreement;
    assert.ok(disagreement, 'a volume that changed under one host must be visible');
    assert.equal(disagreement.measured_storage, 'shared');
    assert.equal(disagreement.published_storage, 'instance_local');
    assert.match(disagreement.summary, /published instance_local/);
    assert.match(disagreement.summary, /measured shared/);
});

test('a daemon publishing a different claim store is warned about, never escalated', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const measuredPath = path.join(root, 'data', 'financial', 'payout-claims.json');
    const publishedPath = '/srv/settlement/payout-claims.json';

    const { findings, evidence } = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root, { storage: 'shared', filesystem: 'nfs' }),
        settlementHealth: {
            path: path.join(root, 'data', 'financial', 'daemon-health.json'),
            error: null,
            snapshot: {
                at: NOW.toISOString(),
                pid: 1,
                auto_approval_budget: [],
                payout_claim_store: {
                    path: publishedPath,
                    storage: 'shared',
                    filesystem: 'nfs',
                    runtime: null,
                    production: true,
                    blocked: false,
                    reason: null
                }
            }
        }
    }));

    assert.equal(
        findings.some(item => item.code.startsWith('PAYOUT_CLAIM_STORE_')),
        false,
        'two hosts resolving different stores is a warning, not a finding'
    );
    const disagreement = evidence.payout_claims.storage_disagreement;
    assert.ok(disagreement, 'the two stores must be compared');
    assert.equal(disagreement.measured_path, measuredPath);
    assert.equal(disagreement.published_path, publishedPath);
    assert.match(disagreement.summary, /different store paths/);
    assert.ok(disagreement.summary.includes(publishedPath), 'the warning names the store the daemon published');
});

test('matching store paths and classes produce no disagreement', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const storePath = path.join(root, 'data', 'financial', 'payout-claims.json');

    const { evidence } = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root, { storage: 'shared', filesystem: 'nfs' }),
        settlementHealth: {
            path: path.join(root, 'data', 'financial', 'daemon-health.json'),
            error: null,
            snapshot: {
                at: NOW.toISOString(),
                pid: 1,
                auto_approval_budget: [],
                payout_claim_store: {
                    path: storePath,
                    storage: 'shared',
                    filesystem: 'nfs',
                    runtime: null,
                    production: true,
                    blocked: false,
                    reason: null
                }
            }
        }
    }));

    assert.equal(evidence.payout_claims.storage_disagreement, null);
});

test('a host that cannot classify the store is not disagreeing with a daemon that can', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const storePath = path.join(root, 'data', 'financial', 'payout-claims.json');

    const snapshot = storage => ({
        path: path.join(root, 'data', 'financial', 'daemon-health.json'),
        error: null,
        snapshot: {
            at: NOW.toISOString(),
            pid: 1,
            auto_approval_budget: [],
            payout_claim_store: {
                path: storePath,
                storage,
                filesystem: storage === 'shared' ? 'nfs' : '9p',
                runtime: null,
                production: true,
                blocked: false,
                reason: null
            }
        }
    });

    // This audit host runs somewhere statfs proves nothing (gVisor's 9p), so it
    // measures `unknown`; the daemon on a shared volume published a real class.
    // That is a measurement this host cannot make, not a store that changed.
    const auditCannotConfirm = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root),
        settlementHealth: snapshot('shared')
    }));
    assert.equal(
        auditCannotConfirm.evidence.payout_claims.storage_disagreement,
        null,
        'an unclassifiable audit host must not warn on every run against a classifiable daemon'
    );
    assert.equal(auditCannotConfirm.evidence.payout_claims.storage.storage, 'unknown');
    assert.equal(auditCannotConfirm.evidence.payout_claims.published_storage.storage, 'shared');
    assert.equal(
        auditCannotConfirm.findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL'),
        false,
        'a class this host cannot confirm is not the refusal'
    );
    assert.equal(
        auditCannotConfirm.findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_UNCLASSIFIABLE')?.severity,
        'low'
    );

    // The other direction is the same fact: the daemon could not confirm its
    // class, the audit measured one, and nothing proves the store changed.
    const daemonCannotConfirm = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root, { storage: 'shared', filesystem: 'nfs' }),
        settlementHealth: snapshot('unknown')
    }));
    assert.equal(daemonCannotConfirm.evidence.payout_claims.storage_disagreement, null);
});

test('a path mismatch is still reported when the audit cannot classify the store', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const publishedPath = '/srv/settlement/payout-claims.json';

    const { evidence } = detectSilentFailures(cleanOptions(root, {
        payoutClaimStorage: claimStoreClasses(root),
        settlementHealth: {
            path: path.join(root, 'data', 'financial', 'daemon-health.json'),
            error: null,
            snapshot: {
                at: NOW.toISOString(),
                pid: 1,
                auto_approval_budget: [],
                payout_claim_store: {
                    path: publishedPath,
                    storage: 'shared',
                    filesystem: 'nfs',
                    runtime: null,
                    production: true,
                    blocked: false,
                    reason: null
                }
            }
        }
    }));

    const disagreement = evidence.payout_claims.storage_disagreement;
    assert.ok(disagreement, 'different stores are a real disagreement whatever the classes are');
    assert.equal(disagreement.classes_comparable, false);
    assert.deepEqual(disagreement.unconfirmed_sides, ['measured']);
    assert.match(disagreement.summary, /different store paths/);
    assert.match(disagreement.summary, /not compared/);
});

test('a host with no claim store claims no storage class for it', () => {
    const root = tempRoot();

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(findings.some(item => item.code.startsWith('PAYOUT_CLAIM_STORE_')), false);
    assert.equal(evidence.payout_claims.storage, null, 'the audit says it did not look');
});

test('a configured claim store is assessed before its file exists', () => {
    const root = tempRoot();
    const configured = path.join(root, 'data', 'financial', 'payout-claims.json');
    // The daemon has written no claim yet, so there is no store file to find:
    // naming the path is what makes this host a settlement host, and its
    // directory is what the class is measured from.
    const { findings, evidence } = detectSilentFailures(cleanOptions(root, {
        env: { PAYOUT_CLAIM_STORE: configured, SWARM_LIVE: 'true' }
    }));

    assert.equal(
        findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_UNMEASURED'),
        false,
        'an unclassifiable store is evidence, not a finding'
    );
    assert.ok(
        evidence.payout_claims.storage,
        'the class is assessed from the directory even though a blocked daemon never writes the file'
    );
    assert.equal(evidence.payout_claims.storage.path, configured);
    assert.equal(evidence.payout_claims.storage.production, true);
    assert.equal(
        findings.some(item => item.code === 'SETTLEMENT_DAEMON_STALE'),
        false,
        'with no store file there is no snapshot to read, so the class is the only evidence'
    );
});

test('a claim store that cannot be read is a finding, not a clean audit', () => {
    const root = tempRoot();
    const file = path.join(root, 'data', 'financial', 'payout-claims.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"claims": [');

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_UNRESOLVED');
    assert.ok(finding);
    assert.match(finding.detail, /could not be read/);
    assert.match(evidence.payout_claims.store_error, /JSON/i);
});

test('a store that parses but holds invalid or duplicated claims is a critical finding', () => {
    const root = tempRoot();
    const file = path.join(root, 'data', 'financial', 'payout-claims.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const claimedAt = NOW.toISOString();
    fs.writeFileSync(file, JSON.stringify({
        version: 1,
        claims: [
            // No rail: the row cannot be reconciled at a provider.
            { batch_id: 'BATCH_DUPLICATE_1', revenue_event_ids: ['rev-1'], amount: 10, currency: 'USD', status: 'closed', claimed_at: claimedAt },
            // The same batch id twice: one id would cover two payments.
            { batch_id: 'BATCH_DUPLICATE_1', rail: 'PAYONEER', revenue_event_ids: ['rev-2'], amount: 10, currency: 'USD', status: 'closed', claimed_at: claimedAt }
        ]
    }));

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_MALFORMED');
    assert.ok(finding, 'valid JSON is not a valid store');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /BATCH_DUPLICATE_1/);
    assert.match(finding.detail, /no open claims/);

    const kinds = evidence.payout_claims.integrity.map(problem => problem.kind);
    assert.ok(kinds.includes('claim_fields'), 'a missing claim field is reported');
    assert.ok(kinds.includes('duplicate_batch_id'), 'a reused batch id is reported');
    assert.match(
        evidence.payout_claims.integrity.find(problem => problem.kind === 'duplicate_batch_id').detail,
        /BATCH_DUPLICATE_1/
    );
});

test('a claim store with claims but no last-known-good copy is reported', () => {
    const root = tempRoot();
    writeClaims(root, [exportedClaim({ daysAgo: 5 })]);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_BACKUP_MISSING');
    assert.ok(finding, 'a recovery copy nobody wrote is reported');
    assert.equal(finding.severity, 'low');
    assert.match(finding.detail, /payout-claims\.json\.bak/);
    assert.equal(evidence.payout_claims.backup.status, 'missing');
    assert.equal(evidence.payout_claims.backup.claims, 0);
});

test('a copy that predates claims the store already had is reported as stale', () => {
    const root = tempRoot();
    const old = exportedClaim({ daysAgo: 10, batch_id: 'BATCH_PAYONEER_aaaaaaaaaaaaaaaaaaaaaaaa', revenue_event_ids: ['rev-old'] });
    const missed = exportedClaim({ daysAgo: 7, batch_id: 'BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb', revenue_event_ids: ['rev-missed'] });
    writeClaims(root, [old, missed]);
    const backup = path.join(root, 'data', 'financial', 'payout-claims.json.bak');
    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [old] })}\n`);
    // The copy says it was written five days ago, when the store already held
    // the claim it lacks: that rewrite did not refresh it.
    const between = new Date(NOW.getTime() - 5 * DAY);
    fs.utimesSync(backup, between, between);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_BACKUP_STALE');
    assert.ok(finding, 'a copy older than a claim it should hold is stale');
    assert.equal(finding.severity, 'medium');
    assert.match(finding.detail, /BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb/);
    assert.deepEqual(evidence.payout_claims.backup.out_of_sync, ['BATCH_PAYONEER_bbbbbbbbbbbbbbbbbbbbbbbb']);
    assert.equal(evidence.payout_claims.backup.older_than_store, true);
});

test('a last-known-good copy that cannot recover the store is a high finding', () => {
    const root = tempRoot();
    const row = exportedClaim({ daysAgo: 5 });
    writeClaims(root, [row]);
    const backup = path.join(root, 'data', 'financial', 'payout-claims.json.bak');
    fs.writeFileSync(backup, JSON.stringify({ version: 1, claims: [row, row] }));

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_BACKUP_MALFORMED');
    assert.ok(finding, 'a copy that does not parse is reported, not trusted');
    assert.equal(finding.severity, 'high');
    assert.match(finding.detail, /BATCH_PAYONEER_0123456789abcdef01234567/);
    assert.equal(evidence.payout_claims.backup.status, 'malformed');
    assert.equal(
        findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_BACKUP_MISSING'),
        false,
        'one bad copy is not also reported as missing'
    );
});

test('a copy that matches the store is not a finding', () => {
    const root = tempRoot();
    const row = exportedClaim({ daysAgo: 5 });
    writeClaims(root, [row]);
    const backup = path.join(root, 'data', 'financial', 'payout-claims.json.bak');
    fs.writeFileSync(backup, `${JSON.stringify({ version: 1, claims: [row] })}\n`);

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    assert.equal(evidence.payout_claims.backup.status, 'ok');
    for (const code of ['PAYOUT_CLAIM_STORE_BACKUP_MISSING', 'PAYOUT_CLAIM_STORE_BACKUP_STALE', 'PAYOUT_CLAIM_STORE_BACKUP_MALFORMED']) {
        assert.equal(findings.some(item => item.code === code), false, `${code} was raised for a usable copy`);
    }
});

test('the daemon\'s refused claim write is reported, and enriches a malformed-store finding', () => {
    const root = tempRoot();
    const claimedAt = NOW.toISOString();
    const duplicated = {
        batch_id: 'BATCH_DUPLICATE_1',
        rail: 'PAYONEER',
        revenue_event_ids: ['rev-1'],
        amount: 10,
        currency: 'USD',
        status: 'closed',
        claimed_at: claimedAt
    };
    writeClaims(root, [duplicated, duplicated]);
    const refusal = {
        at: NOW.toISOString(),
        reason: 'claim_store_malformed',
        phase: 'claim',
        batch_id: 'BATCH_REFUSED_1',
        rail: 'PAYONEER',
        path: path.join(root, 'data', 'financial', 'payout-claims.json'),
        problems: [{ kind: 'duplicate_batch_id', detail: 'BATCH_DUPLICATE_1 is recorded more than once' }]
    };
    const healthFile = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(healthFile), { recursive: true });
    fs.writeFileSync(healthFile, JSON.stringify({
        at: NOW.toISOString(),
        stale_after_ms: 6 * 60 * 60 * 1000,
        auto_approval_budget: [],
        payout_claim_write_refusal: refusal
    }));

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const malformed = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_MALFORMED');
    assert.ok(malformed, 'the store is still reported once');
    assert.match(malformed.detail, /BATCH_REFUSED_1/, 'the daemon\'s refused batch is named');
    assert.equal(evidence.payout_claims.write_refusal.batch_id, 'BATCH_REFUSED_1');
    assert.equal(
        findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_WRITE_REFUSED'),
        false,
        'one cause is not reported as two findings when this host can see it'
    );
});

test('a published refusal is a finding when this host reads no malformed store', () => {
    const root = tempRoot();
    writeClaims(root, []);
    const refusal = {
        at: NOW.toISOString(),
        reason: 'claim_store_malformed',
        phase: 'claim',
        batch_id: 'BATCH_REFUSED_2',
        rail: 'PAYONEER',
        path: path.join(root, 'data', 'financial', 'payout-claims.json'),
        problems: [{ kind: 'duplicate_batch_id', detail: 'BATCH_LOST_1 is recorded more than once' }]
    };
    const healthFile = path.join(root, 'data', 'financial', 'daemon-health.json');
    fs.mkdirSync(path.dirname(healthFile), { recursive: true });
    fs.writeFileSync(healthFile, JSON.stringify({
        at: NOW.toISOString(),
        stale_after_ms: 6 * 60 * 60 * 1000,
        auto_approval_budget: [],
        payout_claim_write_refusal: refusal
    }));

    const { findings, evidence } = detectSilentFailures(cleanOptions(root));

    const finding = findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_WRITE_REFUSED');
    assert.ok(finding, 'a daemon that stopped paying is reported even when the store reads clean here');
    assert.equal(finding.severity, 'critical');
    assert.match(finding.detail, /BATCH_REFUSED_2/);
    assert.match(finding.detail, /BATCH_LOST_1/);
    assert.equal(evidence.payout_claims.write_refusal.reason, 'claim_store_malformed');
});

test('a store missing its claims array is reported as malformed, not just unreadable', () => {
    const root = tempRoot();
    const file = path.join(root, 'data', 'financial', 'payout-claims.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, store: {} }));

    const malformed = detectSilentFailures(cleanOptions(root));
    const finding = malformed.findings.find(item => item.code === 'PAYOUT_CLAIM_STORE_MALFORMED');
    assert.ok(finding, 'a shape that is not the store is reported');
    assert.deepEqual(
        malformed.evidence.payout_claims.integrity.map(problem => problem.kind),
        ['store_shape']
    );
    assert.equal(
        malformed.findings.some(item => item.code === 'PAYOUT_CLAIM_UNRESOLVED'),
        true,
        'the read still fails closed, so both facts are reported'
    );

    const cleanRoot = tempRoot();
    writeClaims(cleanRoot, []);
    const clean = detectSilentFailures(cleanOptions(cleanRoot));
    assert.equal(clean.findings.some(item => item.code === 'PAYOUT_CLAIM_STORE_MALFORMED'), false);
    assert.deepEqual(clean.evidence.payout_claims.integrity, [], 'a healthy store has no problems');
});
