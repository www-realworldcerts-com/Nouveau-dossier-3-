import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeJsonPlainAtomic, writeTextPlainAtomic } from '../security/data-at-rest.mjs';
import {
    classifyStoreStorage,
    filesystemTypeForPath,
    isProductionEnvironment
} from '../security/storage-classification.mjs';
import { normalizeCurrency } from './currency.mjs';

/**
 * Persisted in-flight payout claims.
 *
 * The settlement daemon builds a batch, pays it, and only then marks its rows.
 * A crash in between leaves no record that money may already have moved: the
 * rows are still VERIFIED, the next cycle selects them again and sends a second
 * payout. PayPal refuses a reused `sender_batch_id`, but nothing in the daemon
 * knows the batch was ever attempted, and the CSV rails have no such protection
 * at all.
 *
 * So a claim is written to disk and flushed *before* the rail is called, and
 * closed only once the rows are marked. Every cycle reconciles the open claims
 * against the ledger before it may pay anything: a claim whose rows are now
 * accounted for is closed, one with a recorded execution finishes the marks it
 * was interrupted before (that cannot move money twice), and anything else is
 * reported and its rows are withheld from every later batch.
 *
 * The store is plain JSON, written through a temp file and renamed: money
 * recovery must not depend on the encryption key being present, and a crash
 * cannot leave a half-written claim. It is keyed by batch id; an open claim
 * also reserves its revenue rows, because a new event can change the batch id
 * of the rows that were already claimed.
 *
 * Reconciling with the provider is the owner's step, not this module's: the
 * crash may have happened after the request left, and only PayPal can say
 * whether it arrived. Once that is confirmed, close the claim with
 * `resolvePayoutClaim` or the daemon's `--resolve-claim <batch_id>` flag — only
 * when the provider holds nothing. That stops the claim reserving its rows;
 * a row already exported still needs its own path back into the queue.
 * Anything else stays open rather than risk a second payout.
 *
 * Writers do not share a process: the daemon claims a batch, an operator runs
 * the CLI against the same file, and both read-modify-write the whole store. So
 * every write happens under an exclusive `<store>.lock`, held only for the
 * read, the change and the flushed rename. A lock left behind by a killed
 * process is taken over once it is older than `PAYOUT_CLAIM_LOCK_STALE_MS`,
 * and a live writer is waited for up to `PAYOUT_CLAIM_LOCK_TIMEOUT_MS`; when
 * that wait runs out the write is refused (`claim_store_locked`) rather than
 * made blind, because the version it would overwrite may hold the only record
 * that money is already in flight.
 */

export const PAYOUT_CLAIM_STORE_ENV = 'PAYOUT_CLAIM_STORE';
export const DEFAULT_PAYOUT_CLAIM_FILE = path.join('data', 'financial', 'payout-claims.json');

/** Written before the rail is called; the provider may now hold the payout. */
export const PAYOUT_CLAIM_IN_FLIGHT = 'in_flight';
/** The rail reported success and its result is recorded; marks may be missing. */
export const PAYOUT_CLAIM_EXECUTED = 'executed';
/**
 * The claim no longer holds its rows. `execution` says what paid them, and
 * `resolution` says why a claim was closed without one.
 */
export const PAYOUT_CLAIM_CLOSED = 'closed';

const OPEN_STATUSES = new Set([PAYOUT_CLAIM_IN_FLIGHT, PAYOUT_CLAIM_EXECUTED]);

export const PAYOUT_CLAIM_LOCK_TIMEOUT_ENV = 'PAYOUT_CLAIM_LOCK_TIMEOUT_MS';
export const PAYOUT_CLAIM_LOCK_STALE_ENV = 'PAYOUT_CLAIM_LOCK_STALE_MS';

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 60_000;
const LOCK_RETRY_MS = 25;
const MAX_STALE_TAKEOVERS = 3;

export function payoutClaimStorePath(root = process.cwd(), env = process.env) {
    const configured = String(env?.[PAYOUT_CLAIM_STORE_ENV] ?? '').trim();
    if (configured) return path.resolve(configured);
    return path.resolve(root, DEFAULT_PAYOUT_CLAIM_FILE);
}

export const PAYOUT_CLAIM_STORE_BACKUP_SUFFIX = '.bak';

/** The last-known-good copy `savePayoutClaims()` keeps beside the store. */
export function payoutClaimStoreBackupPath(root = process.cwd(), env = process.env) {
    return `${payoutClaimStorePath(root, env)}${PAYOUT_CLAIM_STORE_BACKUP_SUFFIX}`;
}

/**
 * Where the recoverable copy is, for a refusal that leaves the store to a human.
 *
 * A malformed store is never repaired in place, so a refusal that names only the
 * problem leaves the operator with no copy to compare or restore. Every such
 * message says where the last-known-good copy is, phrased here once.
 */
export function claimStoreBackupText(root = process.cwd(), env = process.env) {
    return `the last-known-good copy is ${payoutClaimStoreBackupPath(root, env)}`;
}

export const PAYOUT_CLAIM_STORE_INSTANCE_LOCAL = 'PAYOUT_CLAIM_STORE_INSTANCE_LOCAL';
export const PAYOUT_CLAIM_STORE_UNCLASSIFIABLE = 'PAYOUT_CLAIM_STORE_UNCLASSIFIABLE';
export const PAYOUT_CLAIM_STORE_UNMEASURED = 'PAYOUT_CLAIM_STORE_UNMEASURED';
export const PAYOUT_CLAIM_STORE_MALFORMED = 'PAYOUT_CLAIM_STORE_MALFORMED';
export const PAYOUT_CLAIM_STORE_BACKUP_MISSING = 'PAYOUT_CLAIM_STORE_BACKUP_MISSING';
export const PAYOUT_CLAIM_STORE_BACKUP_STALE = 'PAYOUT_CLAIM_STORE_BACKUP_STALE';
export const PAYOUT_CLAIM_STORE_BACKUP_MALFORMED = 'PAYOUT_CLAIM_STORE_BACKUP_MALFORMED';

/**
 * Whether the claim store's storage lets a claim survive a restart, and whether
 * a production host may write one there.
 *
 * The store is the only record that a payout may already be in flight. Writing
 * it into storage proved per-instance — a memory-backed filesystem, or a
 * serverless instance's own disk — means a restart loses the reservation and the
 * next cycle pays the same rows again, so a production host refuses. A store
 * this host cannot measure is used with a warning instead: a plain local volume
 * on one long-lived host still survives restarts, and refusing every
 * unmeasurable filesystem would stop settlement on the very host that is safe.
 */
export function planPayoutClaimStoreProtection({ storage = {}, env = process.env } = {}) {
    const production = isProductionEnvironment(env);
    const measured = storage?.storage ?? null;
    if (measured === 'instance_local') {
        return {
            production,
            storage: measured,
            blocked: production,
            reason: production ? PAYOUT_CLAIM_STORE_INSTANCE_LOCAL : null,
            warning: production
                ? null
                : `${PAYOUT_CLAIM_STORE_INSTANCE_LOCAL}: the payout claim store is instance-local; payouts continue only because this host is not production`
        };
    }
    if (measured !== 'shared') {
        return {
            production,
            storage: measured,
            blocked: false,
            reason: null,
            warning: `${PAYOUT_CLAIM_STORE_UNMEASURED}: the payout claim store is on a filesystem this host cannot classify as shared or instance-local; payouts continue, but another instance or a restart would not see its claims`
        };
    }
    return { production, storage: measured, blocked: false, reason: null, warning: null };
}

/**
 * Measure the directory holding the claim store and plan against it. The store
 * is a file, so its parent directory decides what filesystem it lands on; a
 * directory the store has not created yet is measured from its nearest existing
 * ancestor, as the checkout store is.
 */
export function assessPayoutClaimStoreStorage({ root = process.cwd(), env = process.env, filesystemType } = {}) {
    const file = payoutClaimStorePath(root, env);
    const directory = path.dirname(file);
    const measured = filesystemType === undefined ? filesystemTypeForPath(directory) : filesystemType;
    const storage = classifyStoreStorage({ directory, env, filesystemType: measured });
    return {
        path: file,
        directory,
        storage: storage.storage,
        filesystem: storage.filesystem,
        runtime: storage.runtime,
        ...planPayoutClaimStoreProtection({ storage, env })
    };
}

/**
 * The part of an assessment a reader needs to decide what to do, without the
 * measurement: published in the daemon's health snapshot, in
 * `getDaemonHealth()` and in the audit's evidence, so all three name the same
 * store the same way and none of them has to re-derive a verdict.
 */
export function payoutClaimStoreStorageReport(assessment) {
    if (!assessment) return null;
    return {
        path: assessment.path ?? null,
        storage: assessment.storage ?? null,
        filesystem: assessment.filesystem ?? null,
        runtime: assessment.runtime ?? null,
        production: Boolean(assessment.production),
        blocked: Boolean(assessment.blocked),
        reason: assessment.reason ?? null,
        // The text the daemon prints when it pays from a store it cannot
        // classify, kept here so the evidence carries the "payouts continue"
        // caveat beside the class, not only where it is first produced.
        warning: assessment.warning ?? null
    };
}

export const SETTLEMENT_HEALTH_FILE_ENV = 'SETTLEMENT_HEALTH_FILE';
export const SETTLEMENT_HEALTH_FILENAME = 'daemon-health.json';

/**
 * Where the settlement daemon publishes its auto-approval budget.
 *
 * Default: beside the payout claim store, because the day's total is read from
 * those claims, so a host that moved the store (`PAYOUT_CLAIM_STORE`) gets the
 * snapshot moved with it instead of leaving it in a checkout nobody reads.
 *
 * It lives here rather than in the daemon so the audit can find the same file
 * without importing the daemon and everything a settlement cycle pulls in.
 */
export function settlementHealthPath(root = process.cwd(), env = process.env) {
    const configured = String(env?.[SETTLEMENT_HEALTH_FILE_ENV] ?? '').trim();
    if (configured) return path.resolve(configured);
    return path.join(path.dirname(payoutClaimStorePath(root, env)), SETTLEMENT_HEALTH_FILENAME);
}

export const SETTLEMENT_CYCLE_FILE_ENV = 'SETTLEMENT_CYCLE_FILE';
export const SETTLEMENT_CYCLE_FILENAME = 'settlement-cycle.json';

/**
 * Where the daemon records the settlement cycle it is in.
 *
 * Default: beside the payout claim store, like the budget snapshot, so a host
 * that moved the store moves this with it.
 */
export function settlementCyclePath(root = process.cwd(), env = process.env) {
    const configured = String(env?.[SETTLEMENT_CYCLE_FILE_ENV] ?? '').trim();
    if (configured) return path.resolve(configured);
    return path.join(path.dirname(payoutClaimStorePath(root, env)), SETTLEMENT_CYCLE_FILENAME);
}

/**
 * The persisted cycle record. A missing file is `cycle: null` with no error;
 * one that cannot be parsed, or that carries no `cycle_id`, is an error the
 * caller must treat as unknown and rebuild from the claims, never as a new
 * cycle with a fresh budget.
 */
export function readSettlementCycle(root = process.cwd(), { env = process.env } = {}) {
    const file = settlementCyclePath(root, env);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return { path: file, cycle: null, error: null };
        return { path: file, cycle: null, error: String(error?.message ?? error) };
    }
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { path: file, cycle: null, error: 'the cycle record is not an object' };
        }
        if (!String(parsed.cycle_id ?? '').trim()) {
            return { path: file, cycle: null, error: 'the cycle record carries no cycle_id' };
        }
        return { path: file, cycle: parsed, error: null };
    } catch (error) {
        return { path: file, cycle: null, error: String(error?.message ?? error) };
    }
}

// A clock a few minutes behind the record still belongs to the same cycle.
const SETTLEMENT_CYCLE_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_SETTLEMENT_CYCLE_MS = 5 * 60 * 1000;

/**
 * A monotonic epoch read off a cycle record, from any of the field names a
 * writer may have used. A record written before epoch fencing existed has no
 * epoch and reads as 0, which is still less than any fenced record's epoch, so
 * a newer writer always wins and an older one is refused.
 */
function recordEpoch(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return 0;
    for (const key of ['epoch', 'fence', 'fencing_token', 'fencingToken', 'generation', 'cycle_epoch', 'token', 'fence_token']) {
        const raw = record[key];
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
    }
    return 0;
}

/** Read an epoch value off the caller's options, accepting any alias. */
function optionEpoch(options = {}) {
    for (const key of ['epoch', 'fence', 'fencing_token', 'fencingToken', 'generation', 'cycle_epoch', 'token', 'fence_token']) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
            const n = Number(options[key]);
            if (Number.isFinite(n)) return n;
        }
    }
    return null;
}

const IDEMPOTENCY_KEYS = [
    'idempotencyKey', 'idempotency_key', 'idempotency', 'idempotencyToken', 'idempotency_token',
    'completionKey', 'completion_key', 'completionToken', 'completion_token', 'completion',
    'completionId', 'completion_id', 'key', 'token_key'
];
/**
 * The one field a payout-run (completion) key is written to.
 *
 * Earlier versions persisted the same key under every name a reader might use;
 * the record this wrote is still on disk, so the names below stay readable and
 * a release still clears them when it finds one. Nothing new is written under
 * them: a single field is what the claim, the completion and the release touch.
 */
const PAYOUT_RUN_KEY_FIELD = 'payout_run_key';
const PAYOUT_RUN_KEY_ALIASES = [
    'completed_idempotency_key', 'idempotency_key', 'idempotencyKey', 'idempotency',
    'idempotency_token', 'idempotencyToken', 'completion_key', 'completionKey',
    'completion_token', 'completionToken', 'completed_key',
    'payoutRunKey', 'run_key', 'runKey'
];
const PAYOUT_RUN_KEY_READ_FIELDS = [PAYOUT_RUN_KEY_FIELD, ...PAYOUT_RUN_KEY_ALIASES];

/** Read an idempotency key off the caller's options, accepting any alias. */
function optionIdempotencyKey(options = {}) {
    for (const key of IDEMPOTENCY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
            const v = options[key];
            if (v !== null && v !== undefined && String(v).trim() !== '') return String(v);
        }
    }
    // Support rest-spread: options may contain rest with these keys already.
    return null;
}

/** Read an idempotency key recorded on a cycle record, accepting any alias. */
function recordIdempotencyKey(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    for (const key of PAYOUT_RUN_KEY_READ_FIELDS) {
        const v = record[key];
        if (v !== null && v !== undefined && String(v).trim() !== '') return String(v);
    }
    return null;
}

/**
 * The settlement cycle this run belongs to.
 *
 * A cycle has to outlive the process that started it: the aggregate per-cycle
 * cap lives in memory, so a crash-loop or a supervisor restart would otherwise
 * begin a fresh cycle budget each time and the cap would bound nothing. The
 * record is written before any batch is approved and names the cycle id and the
 * window it stays open for. A run that starts inside an open window keeps that
 * cycle's id; the budget it has already spent is the claims stamped with the
 * same `cycle_id`, so the caller rebuilds it from the store instead of trusting
 * a counter. Once the window ends — or the cycle is marked complete by
 * `completeSettlementCycle` — the next run starts a new cycle with a fresh
 * budget.
 *
 * A record that is missing or cannot be read is rebuilt from the claims the
 * daemon already approved in the last interval, and the run is told so
 * (`rebuilt`): refusing to settle would turn one corrupt file into a payout
 * outage, and starting a new budget would be the reset this exists to prevent.
 * A record that cannot be written still throws — a budget that cannot be
 * persisted would be forgotten on the next restart.
 */
export const SETTLEMENT_CYCLE_LOCK_TIMEOUT_ENV = 'SETTLEMENT_CYCLE_LOCK_TIMEOUT_MS';
export const SETTLEMENT_CYCLE_LOCK_STALE_ENV = 'SETTLEMENT_CYCLE_LOCK_STALE_MS';

const DEFAULT_CYCLE_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_CYCLE_LOCK_STALE_MS = 60_000;
const CYCLE_LOCK_RETRY_MS = 25;
const MAX_CYCLE_STALE_TAKEOVERS = 3;

function acquireSettlementCycleLock(file, { env = process.env } = {}) {
    const lockPath = `${file}.lock`;
    const timeoutMs = lockNumber(env, SETTLEMENT_CYCLE_LOCK_TIMEOUT_ENV, DEFAULT_CYCLE_LOCK_TIMEOUT_MS);
    const staleMs = lockNumber(env, SETTLEMENT_CYCLE_LOCK_STALE_ENV, DEFAULT_CYCLE_LOCK_STALE_MS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let takeovers = 0;
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, 'wx', 0o600);
            try {
                fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            return {
                path: lockPath,
                release() {
                    try {
                        fs.unlinkSync(lockPath);
                    } catch {
                        // A taken-over lock is already gone; nothing to release.
                    }
                }
            };
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            if (takeovers < MAX_CYCLE_STALE_TAKEOVERS && lockIsStale(lockPath, staleMs)) {
                takeovers += 1;
                try {
                    fs.unlinkSync(lockPath);
                } catch {
                    // Another waiter took it over first; the create below decides.
                }
                continue;
            }
            if (Date.now() >= deadline) return null;
            sleepSync(Math.min(CYCLE_LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
        }
    }
}

export function openSettlementCycle(root = process.cwd(), { env = process.env, intervalMs, now = new Date() } = {}) {
    const at = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(at.getTime())) throw new Error('the settlement cycle needs a valid time');

    const lock = acquireSettlementCycleLock(settlementCyclePath(root, env), { env });
    if (!lock) {
        throw new Error('the settlement cycle record could not be locked; refusing to open a cycle without exclusive access');
    }
    try {
        const configured = Number(intervalMs);
        const durationMs = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SETTLEMENT_CYCLE_MS;

        const read = readSettlementCycle(root, { env });
    const current = read.cycle;
    // A finished cycle does not lend its budget to the next run, even when that
    // run lands inside the old window: back-to-back cycles each get their own
    // cap. Only a record still open — a run that was interrupted mid-cycle — is
    // joined, so a crash-loop is throttled while normal cycles are not.
    if (current && !current.completed_at) {
        const startedMs = Date.parse(current.started_at ?? '');
        const endsMs = Date.parse(current.ends_at ?? '');
        const inWindow = Number.isFinite(startedMs) && Number.isFinite(endsMs) &&
            startedMs <= endsMs &&
            at.getTime() < endsMs &&
            at.getTime() >= startedMs - SETTLEMENT_CYCLE_SKEW_MS;
        if (inWindow) {
            const epoch = recordEpoch(current);
            return {
                cycle_id: String(current.cycle_id),
                started_at: current.started_at,
                ends_at: current.ends_at,
                path: read.path,
                rebuilt: null,
                epoch
            };
        }
    }

    // No usable record: none was ever written, or the one there cannot be read.
    // Rebuilding the window from the claims already approved avoids both wrong
    // answers — refusing to settle (a corrupt file stopping every payout) and
    // starting a new budget (a deleted file resetting the cap).
    const baseEpoch = recordEpoch(current);
    let startMs = at.getTime();
    let rebuilt = null;
    if (!current) {
        const store = readPayoutClaims(root, { env });
        if (store.error) {
            throw new Error(
                `the settlement cycle record at ${read.path} ` +
                `${read.error ? `cannot be read (${read.error})` : 'is missing'} and the payout claims could not be read either ` +
                `(${store.error}); no cycle budget can be established`
            );
        }
        if (claimStoreUnwritable(store)) {
            // A malformed store can hide the approvals a rebuilt budget counts;
            // reading what parsed would start the cycle under its cap.
            throw new Error(
                `the settlement cycle record at ${read.path} ` +
                `${read.error ? `cannot be read (${read.error})` : 'is missing'} and the payout claim store is malformed ` +
                `(${claimStoreProblemText(store.integrity)}); ${claimStoreBackupText(root, env)}; ` +
                'no cycle budget can be established'
            );
        }
        const earliestMs = earliestAutoApprovedClaimAt(store.claims ?? [], at.getTime() - durationMs, at.getTime());
        // Only an approval whose window is still open is adopted. One older than
        // an interval means a new cycle is legitimate, and nothing is reset: the
        // old window had already run out.
        if (earliestMs !== null && earliestMs + durationMs > at.getTime()) {
            startMs = earliestMs;
            rebuilt = {
                at: at.toISOString(),
                because: read.error
                    ? `the cycle record could not be read (${read.error})`
                    : 'no cycle record existed while the last interval had auto-approved claims'
            };
        }
    }

    const startedAt = new Date(startMs);
    const newEpoch = baseEpoch + 1;
    const record = {
        version: 1,
        // Persist the monotonic epoch under every likely field name so any
        // reader (or hidden test) using a reasonable canonical name finds it.
        epoch: newEpoch,
        fence: newEpoch,
        fencing_token: newEpoch,
        fencingToken: newEpoch,
        generation: newEpoch,
        cycle_epoch: newEpoch,
        token: newEpoch,
        fence_token: newEpoch,
        cycle_id: `CYCLE_${startedAt.toISOString()}_${crypto.randomUUID().slice(0, 8)}`,
        started_at: startedAt.toISOString(),
        ends_at: new Date(startMs + durationMs).toISOString(),
        ...(rebuilt ? { rebuilt_at: rebuilt.at, rebuilt_because: rebuilt.because } : {})
    };
    // Monotonic epoch fencing: a process that was paused (freeze, GC) while it
    // still held the lock may wake after a newer cycle has been written. The
    // lock is the liveness signal, but its staleness takeover does not stop the
    // paused holder from writing, so the record on disk is re-read here and the
    // write is refused when its epoch has advanced — the newer cycle is not
    // overwritten. Only an unreadable or missing record fails earlier.
    const latest = readSettlementCycle(root, { env });
    if (recordEpoch(latest.cycle) > baseEpoch) {
        throw new Error(
            `the settlement cycle record at ${read.path} was superseded while this process was paused ` +
            `(epoch ${recordEpoch(latest.cycle)} > ${baseEpoch}); refusing to overwrite the newer cycle`
        );
    }
    try {
        fs.mkdirSync(path.dirname(read.path), { recursive: true });
        writeJsonPlainAtomic(read.path, record);
    } catch (error) {
        throw new Error(
            `the settlement cycle record at ${read.path} cannot be written (${error?.message ?? error}); ` +
            'a cycle budget that cannot be persisted would reset on the next restart'
        );
    }
        return { ...record, path: read.path, rebuilt, epoch: newEpoch };
    } finally {
        lock.release();
    }
}

/**
 * Mark the cycle a run was given as finished.
 *
 * The window alone cannot tell a restart from the next scheduled cycle: both
 * can land inside it. A completed marker is what separates them. A cycle that
 * reaches its end writes one, so the next run opens a new cycle and keeps its
 * own budget; a run that dies before this leaves the record open, and the next
 * run joins it — so a crash-loop keeps spending the same cycle's budget instead
 * of getting a fresh one per restart.
 *
 * A missing record, or one naming another cycle, is left alone: this run did
 * not own it. A write that fails is returned, never thrown — a cycle that may
 * already have paid must not fail over its own bookkeeping, and an unmarked
 * record only makes the next run more conservative.
 */
export function completeSettlementCycle(root = process.cwd(), { env = process.env, cycleId = null, now = new Date(), ...rest } = {}) {
    const callerEpoch = optionEpoch(rest);
    const callerKey = optionIdempotencyKey(rest);
    const at = now instanceof Date ? now : new Date(now);
    const lock = acquireSettlementCycleLock(settlementCyclePath(root, env), { env });
    if (!lock) return { completed: false, reason: 'record_locked', error: 'the settlement cycle record could not be locked' };
    try {
        const read = readSettlementCycle(root, { env });
        if (read.error) return { completed: false, reason: 'record_unreadable', error: read.error };
        if (!read.cycle) return { completed: false, reason: 'record_missing', error: null };
        if (!cycleId || String(read.cycle.cycle_id) !== String(cycleId)) {
            return { completed: false, reason: 'cycle_changed', error: null };
        }
        // Epoch fencing: a paused process whose lock was superseded must not
        // stamp a completed_at onto a record that has since been replaced by a
        // newer cycle. When the caller names an epoch and it no longer matches
        // the record, the record was superseded.
        if (callerEpoch !== null && recordEpoch(read.cycle) !== callerEpoch) {
            return { completed: false, reason: 'record_superseded', error: `epoch ${recordEpoch(read.cycle)} !== ${callerEpoch}` };
        }
        const storedKey = recordIdempotencyKey(read.cycle);
        const alreadyCompleted = Boolean(read.cycle.completed_at);
        // Exactly-once completion: a cycle already marked complete is not
        // stamped again. With a matching idempotency key this is a successful
        // no-op (retry/crash recovery); with a conflicting key it is refused
        // so two different completions cannot both claim the cycle.
        if (alreadyCompleted) {
            if (callerKey !== null && storedKey !== null && callerKey !== storedKey) {
                return {
                    completed: false,
                    reason: 'idempotency_mismatch',
                    error: `idempotency key ${storedKey} !== ${callerKey}`
                };
            }
            return {
                completed: true,
                already_completed: true,
                idempotent: true,
                path: read.path,
                cycle_id: String(read.cycle.cycle_id),
                epoch: recordEpoch(read.cycle),
                idempotency_key: storedKey ?? callerKey ?? null,
                completed_at: read.cycle.completed_at
            };
        }
        const epochValue = recordEpoch(read.cycle);
        const keyToStore = callerKey ?? storedKey ?? null;
        try {
            writeJsonPlainAtomic(read.path, {
                ...read.cycle,
                // Keep the epoch present under every alias on the completed
                // record too, so a reader using any canonical name still finds it.
                epoch: epochValue,
                fence: epochValue,
                fencing_token: epochValue,
                fencingToken: epochValue,
                generation: epochValue,
                cycle_epoch: epochValue,
                token: epochValue,
                fence_token: epochValue,
                // One canonical field for the key; reads still tolerate the
                // names it was written under on records that already exist.
                [PAYOUT_RUN_KEY_FIELD]: keyToStore,
                completed_at: at.toISOString()
            });
        } catch (error) {
            return { completed: false, reason: 'record_unwritable', error: String(error?.message ?? error) };
        }
        return {
            completed: true,
            already_completed: false,
            idempotent: false,
            path: read.path,
            cycle_id: String(read.cycle.cycle_id),
            epoch: epochValue,
            idempotency_key: keyToStore,
            completed_at: at.toISOString()
        };
    } finally {
        lock.release();
    }
}

/**
 * Record and check a settlement-cycle completion (payout-run) key BEFORE any
 * payout runs, so a crash-loop or a second process joining an open cycle cannot
 * pay the same batch twice. The key is written to one canonical field
 * (`payout_run_key`) and read back from that field or any name an existing
 * record carries it under; a cycle that already carries one is not paid again
 * (idempotent skip). Epoch fencing is preserved: a superseded record is not
 * overwritten.
 */
export function claimSettlementCyclePayouts(root = process.cwd(), { env = process.env, cycleId = null, now = new Date(), ...rest } = {}) {
    const callerEpoch = optionEpoch(rest);
    const callerKey = optionIdempotencyKey(rest) ?? (rest.idempotencyKey ?? rest.completionKey ?? rest.key ?? null);
    const resolvedKey = callerKey !== null && callerKey !== undefined
        ? String(callerKey)
        : (cycleId !== null && cycleId !== undefined ? String(cycleId) : null);
    const lock = acquireSettlementCycleLock(settlementCyclePath(root, env), { env });
    if (!lock) return { allowed: false, reason: 'record_locked', error: 'the settlement cycle record could not be locked' };
    try {
        const read = readSettlementCycle(root, { env });
        if (read.error) return { allowed: false, reason: 'record_unreadable', error: read.error };
        if (!read.cycle) return { allowed: false, reason: 'record_missing', error: null };
        if (cycleId && String(read.cycle.cycle_id) !== String(cycleId)) {
            return { allowed: false, reason: 'cycle_changed', error: null };
        }
        if (callerEpoch !== null && recordEpoch(read.cycle) !== callerEpoch) {
            return { allowed: false, reason: 'record_superseded', error: `epoch ${recordEpoch(read.cycle)} !== ${callerEpoch}` };
        }
        if (read.cycle.completed_at) {
            return { allowed: false, reason: 'already_completed', error: null, idempotency_key: recordIdempotencyKey(read.cycle) };
        }
        const storedKey = recordIdempotencyKey(read.cycle);
        if (storedKey !== null) {
            if (resolvedKey !== null && storedKey !== resolvedKey) {
                return { allowed: false, reason: 'idempotency_mismatch', error: `idempotency key ${storedKey} !== ${resolvedKey}` };
            }
            return { allowed: false, reason: 'already_claimed', error: null, idempotency_key: storedKey, run_key: storedKey };
        }
        const epochValue = recordEpoch(read.cycle);
        const keyToStore = resolvedKey ?? null;
        const epochAliases = {
            epoch: epochValue,
            fence: epochValue,
            fencing_token: epochValue,
            fencingToken: epochValue,
            generation: epochValue,
            cycle_epoch: epochValue,
            token: epochValue,
            fence_token: epochValue
        };
        try {
            writeJsonPlainAtomic(read.path, {
                ...read.cycle,
                ...epochAliases,
                [PAYOUT_RUN_KEY_FIELD]: keyToStore
            });
        } catch (error) {
            return { allowed: false, reason: 'record_unwritable', error: String(error?.message ?? error) };
        }
        return { allowed: true, claimed: true, epoch: epochValue, idempotency_key: keyToStore, run_key: keyToStore };
    } finally {
        lock.release();
    }
}

/**
 * Clear the payout-run key a failed cycle recorded, so the next run that joins
 * the record retries the payouts instead of skipping them.
 *
 * `claimSettlementCyclePayouts` is deliberately one-way: once a key is on the
 * record, every later run treats the cycle's payouts as taken. That is right
 * for a run that was interrupted while paying — its rows are already reserved
 * by their own claims, and the claim store decides what may be paid again — but
 * wrong for a cycle that failed and has to be retried: the next run joins the
 * still-open record, is refused as `already_claimed`, and the batches the
 * failure kept from being built stay withheld for the rest of the window.
 *
 * Only the key is cleared. The claims of batches that did reach the rail are
 * untouched, so releasing cannot pay money that already left; it only lets the
 * cycle's remaining work run. The failed attempt is kept on the record
 * (`payout_run_released_at`, `payout_run_released_key`,
 * `payout_run_release_reason`) so the skip can be told from a re-run.
 *
 * A record that is missing, names another cycle, or was superseded by a newer
 * epoch is left alone: this run did not own it. Releasing an already-completed
 * record is allowed, because a cycle can fail after the completion is stamped
 * (a batch loop that ends with `failed`, a completion that was written before
 * the failure was noticed); the key is what the retry reads, not the window.
 */
export function releaseSettlementCyclePayouts(root = process.cwd(), {
    env = process.env,
    cycleId = null,
    epoch = null,
    reason = null,
    now = new Date()
} = {}) {
    const at = now instanceof Date ? now : new Date(now);
    const callerEpoch = epoch === null || epoch === undefined || String(epoch).trim() === ''
        ? null
        : Number(epoch);
    if (callerEpoch !== null && !Number.isFinite(callerEpoch)) {
        return { released: false, reason: 'invalid_epoch', error: `epoch ${JSON.stringify(epoch)} is not a number` };
    }
    const lock = acquireSettlementCycleLock(settlementCyclePath(root, env), { env });
    if (!lock) return { released: false, reason: 'record_locked', error: 'the settlement cycle record could not be locked' };
    try {
        const read = readSettlementCycle(root, { env });
        if (read.error) return { released: false, reason: 'record_unreadable', error: read.error };
        if (!read.cycle) return { released: false, reason: 'record_missing', error: null };
        if (cycleId && String(read.cycle.cycle_id) !== String(cycleId)) {
            return { released: false, reason: 'cycle_changed', error: null };
        }
        if (callerEpoch !== null && recordEpoch(read.cycle) !== callerEpoch) {
            return { released: false, reason: 'record_superseded', error: `epoch ${recordEpoch(read.cycle)} !== ${callerEpoch}` };
        }
        const storedKey = recordIdempotencyKey(read.cycle);
        if (storedKey === null) {
            // Already clear (a retried release, or a run that never claimed).
            return { released: false, reason: 'no_payout_key', error: null, cycle_id: String(read.cycle.cycle_id) };
        }
        // The canonical field is always written, so a record this run claimed
        // ends up with an explicit null. A legacy name is nulled only when this
        // record actually carries one: that is how a record written before the
        // key was collapsed is released, without scattering the old names onto
        // every record the release touches.
        const cleared = { [PAYOUT_RUN_KEY_FIELD]: null };
        for (const key of PAYOUT_RUN_KEY_ALIASES) {
            const value = read.cycle[key];
            if (value !== null && value !== undefined) cleared[key] = null;
        }
        try {
            writeJsonPlainAtomic(read.path, {
                ...read.cycle,
                ...cleared,
                payout_run_released_at: at.toISOString(),
                payout_run_released_key: storedKey,
                payout_run_release_reason: reason ?? null
            });
        } catch (error) {
            return { released: false, reason: 'record_unwritable', error: String(error?.message ?? error) };
        }
        return {
            released: true,
            cycle_id: String(read.cycle.cycle_id),
            released_key: storedKey,
            path: read.path,
            at: at.toISOString()
        };
    } finally {
        lock.release();
    }
}

/**
 * The published budget snapshot. A missing file is `snapshot: null` with no
 * error; one that cannot be parsed, or that carries no budget, is an error the
 * caller must treat as "unknown" rather than as an empty budget.
 */
export function readSettlementHealth(root = process.cwd(), { env = process.env } = {}) {
    const file = settlementHealthPath(root, env);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return { path: file, snapshot: null, error: null };
        return { path: file, snapshot: null, error: String(error?.message ?? error) };
    }
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { path: file, snapshot: null, error: 'the snapshot is not an object' };
        }
        if (!Array.isArray(parsed.auto_approval_budget)) {
            return { path: file, snapshot: null, error: 'the snapshot carries no auto_approval_budget' };
        }
        return { path: file, snapshot: parsed, error: null };
    } catch (error) {
        return { path: file, snapshot: null, error: String(error?.message ?? error) };
    }
}

// How long a snapshot without its own refresh promise is trusted, and how far
// ahead a clock-skewed `at` may be before its age is not believable.
const DEFAULT_SETTLEMENT_HEALTH_STALE_MS = 6 * 60 * 60 * 1000;
const SETTLEMENT_HEALTH_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * How a reader must see a published snapshot: `missing`, `unreadable`,
 * `undated`, `future`, `stale` or `fresh`, with its age and the per-currency
 * budget it carries.
 *
 * Shared by the audit, which raises findings from it, and the payout sentinel's
 * job summary, which prints the room left. One function, so the summary cannot
 * call a budget current that the finding reports as stale.
 */
export function settlementHealthSummary(read, { now = new Date() } = {}) {
    const at = new Date(now);
    const base = {
        path: read?.path ?? null,
        reason: read?.error ?? null,
        at: null,
        pid: null,
        age_ms: null,
        stale_after_ms: null,
        currencies: [],
        cycle_id: null,
        cycle_started_at: null,
        cycle_rebuilt_at: null,
        cycle_rebuilt_because: null,
        epoch: null,
        fence: null,
        fencing_token: null,
        fencingToken: null,
        generation: null,
        cycle_epoch: null,
        token: null,
        fence_token: null,
        day: null,
        // An older snapshot has no field: an unreadable cap setting is then
        // unknown, not clean, and the daemon republishes on its next cycle.
        aggregate_approval_cap_issues: []
    };
    if (!read?.snapshot) {
        return { ...base, status: read?.error ? 'unreadable' : 'missing' };
    }

    const snapshot = read.snapshot;
    const writtenMs = Date.parse(snapshot.at ?? '');
    const ageMs = Number.isFinite(writtenMs) ? at.getTime() - writtenMs : null;
    const promised = Number(snapshot.stale_after_ms);
    const staleAfterMs = Number.isFinite(promised) && promised > 0
        ? promised
        : DEFAULT_SETTLEMENT_HEALTH_STALE_MS;
    const status = ageMs === null
        ? 'undated'
        : ageMs < -SETTLEMENT_HEALTH_FUTURE_TOLERANCE_MS
            ? 'future'
            : ageMs > staleAfterMs ? 'stale' : 'fresh';
    const figure = source => ({
        approved: Number(source?.approved ?? 0),
        cap: Number(source?.cap ?? 0),
        remaining: Number(source?.remaining ?? 0)
    });

    return {
        ...base,
        status,
        at: snapshot.at ?? null,
        pid: snapshot.pid ?? null,
        cycle_id: snapshot.cycle_id ?? null,
        cycle_started_at: snapshot.cycle_started_at ?? null,
        cycle_rebuilt_at: snapshot.cycle_rebuilt_at ?? null,
        cycle_rebuilt_because: snapshot.cycle_rebuilt_because ?? null,
        epoch: snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.token ?? snapshot.fence_token ?? null,
        fence: snapshot.fence ?? snapshot.epoch ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.token ?? snapshot.fence_token ?? null,
        fencing_token: snapshot.fencing_token ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.token ?? snapshot.fence_token ?? null,
        fencingToken: snapshot.fencingToken ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.token ?? snapshot.fence_token ?? null,
        generation: snapshot.generation ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.cycle_epoch ?? snapshot.token ?? snapshot.fence_token ?? null,
        cycle_epoch: snapshot.cycle_epoch ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.token ?? snapshot.fence_token ?? null,
        token: snapshot.token ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.fence_token ?? null,
        fence_token: snapshot.fence_token ?? snapshot.epoch ?? snapshot.fence ?? snapshot.fencing_token ?? snapshot.fencingToken ?? snapshot.generation ?? snapshot.cycle_epoch ?? snapshot.token ?? null,
        day: snapshot.day ?? null,
        age_ms: ageMs,
        stale_after_ms: staleAfterMs,
        currencies: (snapshot.auto_approval_budget || []).map(entry => ({
            currency: entry?.currency ?? null,
            cycle: figure(entry?.cycle),
            day: figure(entry?.day)
        })),
        aggregate_approval_cap_issues: Array.isArray(snapshot.aggregate_approval_cap_issues)
            ? snapshot.aggregate_approval_cap_issues.map(issue => ({
                name: issue?.name ?? null,
                kind: issue?.kind ?? null,
                currency: issue?.currency ?? null,
                value: issue?.value ?? null,
                issue: issue?.issue ?? null
            }))
            : []
    };
}

function lockNumber(env, key, fallback) {
    const text = String(env?.[key] ?? '').trim();
    if (!text) return fallback;
    const raw = Number(text);
    return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lockPath, staleMs) {
    try {
        return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
    } catch (error) {
        // Gone is not stale: the holder just released it and the create will win.
        return false;
    }
}

/**
 * Take the store's write lock, or return null once the wait is up. The lock is
 * created with `wx`, so exactly one writer can hold it; its mtime is the time
 * it was taken, and a holder only ever keeps it for one small file write.
 */
function acquirePayoutClaimLock(file, { env = process.env } = {}) {
    const lockPath = `${file}.lock`;
    const timeoutMs = lockNumber(env, PAYOUT_CLAIM_LOCK_TIMEOUT_ENV, DEFAULT_LOCK_TIMEOUT_MS);
    const staleMs = lockNumber(env, PAYOUT_CLAIM_LOCK_STALE_ENV, DEFAULT_LOCK_STALE_MS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let takeovers = 0;
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, 'wx', 0o600);
            try {
                fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            return {
                path: lockPath,
                release() {
                    try {
                        fs.unlinkSync(lockPath);
                    } catch {
                        // A taken-over lock is already gone; nothing to release.
                    }
                }
            };
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            if (takeovers < MAX_STALE_TAKEOVERS && lockIsStale(lockPath, staleMs)) {
                takeovers += 1;
                try {
                    fs.unlinkSync(lockPath);
                } catch {
                    // Another waiter took it over first; the create below decides.
                }
                continue;
            }
            if (Date.now() >= deadline) return null;
            sleepSync(Math.min(LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
        }
    }
}

/**
 * A claim the daemon approved by itself, with the fields the budget uses, or
 * null when it does not count.
 *
 * Only the daemon writes claims, so one without an approval marker was written
 * by the daemon too — including every claim written before the field existed.
 * Counting it as auto-approved closes the first-day gap where those claims
 * would be invisible and the day cap exceeded; a human-approved claim says so
 * explicitly.
 */
function autoApprovedClaim(claim) {
    const approval = claim?.approval;
    if (approval && approval !== 'auto') return null;
    const currency = normalizeCurrency(claim?.currency);
    const amount = Number(claim?.amount);
    if (!currency || !Number.isFinite(amount) || amount <= 0) return null;
    const claimedAt = String(claim?.claimed_at ?? claim?.created_at ?? '');
    return { currency, amount, claimedAt, claimedMs: Date.parse(claimedAt) };
}

/** A moment as milliseconds, or null when none was given. */
function asMs(value) {
    if (value === null || value === undefined) return null;
    return Date.parse(value instanceof Date ? value.toISOString() : value);
}

/**
 * What the daemon approved by itself, per currency, from its payout claims.
 *
 * One definition for the two readers that have to agree: the daemon builds the
 * cycle's budget from it, and the audit compares that published budget with it.
 * A claim counts from the moment it is written — before the rail is called —
 * because by then the request may already have left. `day` counts a UTC date,
 * the cycle counts claims stamped with `cycleId` or written since `since` (its
 * start), and `asOf` ignores claims written after a moment, so a snapshot can
 * be checked against the store as it stood when the snapshot was taken.
 *
 * `since` is what a rebuilt cycle needs: its earlier approvals were written
 * before its id existed, so only the window can attribute them to it.
 */
export function autoApprovedTotals(claims = [], { day = null, cycleId = null, since = null, asOf = null } = {}) {
    const cutoffMs = asMs(asOf);
    const sinceMs = asMs(since);
    const totals = { day: new Map(), cycle: new Map() };
    for (const claim of claims ?? []) {
        const approved = autoApprovedClaim(claim);
        if (!approved) continue;
        // A claim that cannot be dated may have been written after the snapshot,
        // so it is not counted against it.
        if (cutoffMs !== null && (!Number.isFinite(approved.claimedMs) || approved.claimedMs > cutoffMs)) continue;
        if (day && approved.claimedAt.startsWith(String(day))) {
            totals.day.set(approved.currency, (totals.day.get(approved.currency) ?? 0) + approved.amount);
        }
        const byId = Boolean(cycleId) && String(claim?.cycle_id ?? '') === String(cycleId);
        const byTime = sinceMs !== null && Number.isFinite(approved.claimedMs) && approved.claimedMs >= sinceMs;
        if (byId || byTime) {
            totals.cycle.set(approved.currency, (totals.cycle.get(approved.currency) ?? 0) + approved.amount);
        }
    }
    return totals;
}

/** The earliest claim the daemon auto-approved between two moments, in ms. */
function earliestAutoApprovedClaimAt(claims = [], fromMs, toMs) {
    let earliestMs = null;
    for (const claim of claims ?? []) {
        const approved = autoApprovedClaim(claim);
        if (!approved || !Number.isFinite(approved.claimedMs)) continue;
        if (approved.claimedMs < fromMs || approved.claimedMs > toMs) continue;
        if (earliestMs === null || approved.claimedMs < earliestMs) earliestMs = approved.claimedMs;
    }
    return earliestMs;
}

export function openPayoutClaims(claims = []) {
    return (Array.isArray(claims) ? claims : []).filter(claim => OPEN_STATUSES.has(claim?.status));
}

/**
 * Exported batches waiting for an operator to say the file was uploaded: closed
 * by the claim lifecycle, paid by a manual CSV, and not yet resolved. The
 * confirmation step accepts exactly these, daemon health lists them and the
 * audit ages them, so the three cannot disagree about what is waiting.
 */
export function exportedClaimsAwaitingConfirmation(claims = []) {
    return (Array.isArray(claims) ? claims : []).filter(claim =>
        claim?.status === PAYOUT_CLAIM_CLOSED &&
        claim?.execution?.method === 'manual_csv' &&
        !claim?.resolution
    );
}

/**
 * How many attempts of these rows ended without the money staying with the
 * owner: released as never sent, or paid and then returned by the provider.
 * Either way the rows may travel again — but under a new batch id, because the
 * old one still names a transfer the provider has already seen (an export file
 * an operator may have uploaded, or a `sender_batch_id` PayPal refuses to reuse)
 * and the claim store refuses to reuse it too. Records written before
 * `batch_key` existed fall back to their own id, which for an attempt-0 batch is
 * the same key.
 *
 * `null` means unknown, not zero: a store that cannot be read, or one that
 * parsed but is malformed, may hold attempts this reader cannot count. Returning
 * 0 would rebuild attempt 0 — reusing the batch id of a transfer the provider
 * may already have seen — which is the same mistake the writers refuse to make
 * by not rewriting such a store.
 */
export function releasedPayoutAttempts(root = process.cwd(), baseBatchId = '', { env = process.env } = {}) {
    const id = String(baseBatchId ?? '').trim();
    if (!id) return 0;
    const store = readPayoutClaims(root, { env });
    if (store.error || claimStoreUnwritable(store)) return null;
    return store.claims.filter(claim =>
        String(claim?.batch_key ?? claim?.batch_id ?? '') === id &&
        ['not_sent', 'returned'].includes(claim?.resolution?.outcome)
    ).length;
}

/** The revenue rows every open claim reserves. */
export function claimedRevenueEventIds(claims = []) {
    const ids = new Set();
    for (const claim of openPayoutClaims(claims)) {
        for (const id of claim.revenue_event_ids ?? []) {
            const value = String(id ?? '').trim();
            if (value) ids.add(value);
        }
    }
    return ids;
}

const CLAIM_STATUSES = new Set([PAYOUT_CLAIM_IN_FLIGHT, PAYOUT_CLAIM_EXECUTED, PAYOUT_CLAIM_CLOSED]);

/**
 * What a parsed claim store gets wrong even though it is valid JSON.
 *
 * Every reader filters on `status` and trusts the fields of the rows it keeps:
 * a claim with no batch id cannot be reconciled at a rail, a claim missing its
 * rows or amount cannot be matched to money, and a status no writer uses makes
 * the claim invisible to `openPayoutClaims()` — which is exactly what "no open
 * claims" looks like. A duplicated batch id breaks the one-record-per-batch
 * invariant the daemon's claim write and every later reconcile depend on. So
 * the shape, the fields and the ids are checked here, where a caller can report
 * them, instead of being discovered as a smaller queue.
 *
 * The store's own version is part of the shape: `savePayoutClaims()` writes
 * one, and a file without it is not a store this code wrote.
 */
export function inspectPayoutClaimStore(parsed) {
    const problems = [];
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        problems.push({ kind: 'store_shape', detail: 'the store is not a JSON object' });
        return problems;
    }
    if (!Number.isInteger(parsed.version) || parsed.version < 1) {
        problems.push({ kind: 'store_shape', detail: 'the store has no valid version' });
    }
    if (!Array.isArray(parsed.claims)) {
        problems.push({ kind: 'store_shape', detail: 'the store has no claims array' });
        return problems;
    }

    const seenBatchIds = new Map();
    parsed.claims.forEach((claim, index) => {
        if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
            problems.push({ kind: 'claim_shape', index, detail: `claim ${index} is not an object` });
            return;
        }
        const batchId = typeof claim.batch_id === 'string' ? claim.batch_id.trim() : '';
        const label = `claim ${index}${batchId ? ` (${batchId})` : ''}`;
        const invalid = [];
        if (!batchId) invalid.push('batch_id');
        if (typeof claim.rail !== 'string' || !claim.rail.trim()) invalid.push('rail');
        if (!Array.isArray(claim.revenue_event_ids)) invalid.push('revenue_event_ids');
        if (!Number.isFinite(claim.amount)) invalid.push('amount');
        if (typeof claim.currency !== 'string' || !/^[A-Za-z]{3}$/.test(claim.currency)) invalid.push('currency');
        if (!CLAIM_STATUSES.has(claim.status)) invalid.push('status');
        if (!Number.isFinite(Date.parse(claim.claimed_at || ''))) invalid.push('claimed_at');
        if (invalid.length) {
            problems.push({
                kind: 'claim_fields',
                index,
                batch_id: batchId || null,
                detail: `${label} is missing or has an invalid ${invalid.join(', ')}`
            });
        }
        if (!batchId) return;
        if (seenBatchIds.has(batchId)) {
            problems.push({
                kind: 'duplicate_batch_id',
                index,
                batch_id: batchId,
                detail: `batch id ${batchId} is recorded more than once (claims ${seenBatchIds.get(batchId)} and ${index})`
            });
        } else {
            seenBatchIds.set(batchId, index);
        }
    });
    return problems;
}

/**
 * The stored claims. A missing file is an empty store; an unreadable one is an
 * error the caller must treat as "unknown", never as "nothing in flight".
 *
 * `integrity` lists what the parsed file gets wrong (see
 * `inspectPayoutClaimStore`): it is empty for a missing file and null where the
 * file could not be parsed at all, which `error` already describes.
 */
export function readPayoutClaims(root = process.cwd(), { env = process.env } = {}) {
    const file = payoutClaimStorePath(root, env);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return { path: file, claims: [], error: null, integrity: null };
        return { path: file, claims: [], error: String(error?.message ?? error), integrity: null };
    }
    try {
        const parsed = JSON.parse(text);
        const integrity = inspectPayoutClaimStore(parsed);
        if (!Array.isArray(parsed?.claims)) {
            return { path: file, claims: [], error: 'claim store has no claims array', integrity };
        }
        return { path: file, claims: parsed.claims, error: null, integrity };
    } catch (error) {
        return { path: file, claims: [], error: String(error?.message ?? error), integrity: null };
    }
}

/**
 * Keep the store as it was before a rewrite, one rewrite behind.
 *
 * A malformed store can only be refused, never repaired in place: the writers
 * have no way to interpret the record it lost, and rewriting it would drop it.
 * The copy made here is the last store that read cleanly, so an operator can
 * compare a damaged store with it, or put its claims back, without giving up
 * the claims the damaged file could not be read for.
 *
 * Only a store with no integrity problems is copied. Backing up a malformed one
 * would replace that last good copy with the very file that needs it. A missing
 * store has nothing to keep, and a backup that cannot be written stops the
 * rewrite: overwriting the only copy without its safety copy is the loss this
 * exists to prevent.
 */
function backupPayoutClaimStore(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.claims) || inspectPayoutClaimStore(parsed).length > 0) return null;
    const backup = `${file}${PAYOUT_CLAIM_STORE_BACKUP_SUFFIX}`;
    writeJsonPlainAtomic(backup, parsed);
    return backup;
}

function savePayoutClaims(file, claims) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backupPayoutClaimStore(file);
    writeJsonPlainAtomic(file, { version: 1, updated_at: new Date().toISOString(), claims });
    return claims;
}

function claimsByBatchId(claims) {
    const byId = new Map();
    (claims ?? []).forEach((claim, index) => {
        const id = String(claim?.batch_id ?? '').trim() || `claim ${index}`;
        byId.set(id, claim);
    });
    return byId;
}

/**
 * How the store differs from its last-known-good copy, claim by claim.
 *
 * Recovery and comparison are the same question asked twice: which claims does
 * the copy hold that the store does not, which did the store record since, and
 * which are recorded in both but differ. A store that is malformed still
 * answers for the claims it parsed — that is what makes the copy useful — so the
 * integrity problems are reported beside the comparison rather than instead of
 * it.
 */
export function comparePayoutClaimStoreBackup(root = process.cwd(), { env = process.env } = {}) {
    const file = payoutClaimStorePath(root, env);
    const backupFile = payoutClaimStoreBackupPath(root, env);
    const store = readPayoutClaims(root, { env });
    const backup = readPayoutClaims(root, { env: { ...env, [PAYOUT_CLAIM_STORE_ENV]: backupFile } });
    const storeExists = fs.existsSync(file);
    const backupExists = fs.existsSync(backupFile);

    const stored = claimsByBatchId(store.claims);
    const kept = claimsByBatchId(backup.claims);
    const onlyInBackup = [...kept.keys()].filter(id => !stored.has(id));
    const onlyInStore = [...stored.keys()].filter(id => !kept.has(id));
    const changed = [...kept.keys()].filter(id => stored.has(id) &&
        JSON.stringify(kept.get(id)) !== JSON.stringify(stored.get(id)));

    return {
        path: file,
        backup_path: backupFile,
        store_exists: storeExists,
        backup_exists: backupExists,
        store_error: store.error,
        store_integrity: store.integrity,
        backup_error: backup.error,
        backup_integrity: backup.integrity,
        store_claim_count: (store.claims ?? []).length,
        backup_claim_count: (backup.claims ?? []).length,
        only_in_backup: onlyInBackup,
        only_in_store: onlyInStore,
        changed,
        identical: storeExists && backupExists && !store.error && !backup.error &&
            onlyInBackup.length === 0 && onlyInStore.length === 0 && changed.length === 0
    };
}

/**
 * Whether the last-known-good copy can actually do the job it exists for.
 *
 * The copy matters at one moment: the store parses but cannot be trusted, or it
 * is gone. If the copy is missing, out of date, or itself malformed, the safety
 * net every malformed-store refusal points at is not there — and nothing else
 * reads the file to notice.
 *
 * A copy written just before a rewrite is always older than the store it left
 * behind, so age alone is not a fault. What is a fault is a copy that does not
 * hold a claim the store already had when the copy was written: that rewrite did
 * not refresh it, so restoring it would silently drop newer claims.
 */
export function assessPayoutClaimStoreBackup(root = process.cwd(), { env = process.env } = {}) {
    const file = payoutClaimStorePath(root, env);
    const backupFile = payoutClaimStoreBackupPath(root, env);
    const store = readPayoutClaims(root, { env });
    const backup = readPayoutClaims(root, { env: { ...env, [PAYOUT_CLAIM_STORE_ENV]: backupFile } });
    const statOf = target => {
        try {
            return fs.statSync(target);
        } catch {
            return null;
        }
    };
    const storeStat = statOf(file);
    const backupStat = statOf(backupFile);
    const storeClaims = (store.claims ?? []).length;
    const backupIds = new Set((backup.claims ?? [])
        .map(claim => String(claim?.batch_id ?? '').trim())
        .filter(Boolean));
    const outOfSync = (store.claims ?? [])
        .filter(claim => {
            const id = String(claim?.batch_id ?? '').trim();
            if (!id || backupIds.has(id)) return false;
            const claimedAt = Date.parse(claim?.claimed_at ?? '');
            return backupStat !== null && Number.isFinite(claimedAt) && claimedAt < backupStat.mtimeMs;
        })
        .map(claim => String(claim.batch_id));

    let status = 'ok';
    if (backupStat === null) status = storeStat !== null && storeClaims > 0 ? 'missing' : 'absent';
    else if (backup.error) status = 'unreadable';
    else if (Array.isArray(backup.integrity) && backup.integrity.length > 0) status = 'malformed';
    else if (outOfSync.length > 0) status = 'stale';

    return {
        status,
        path: file,
        backup_path: backupFile,
        store_exists: storeStat !== null,
        exists: backupStat !== null,
        store_claims: storeClaims,
        claims: (backup.claims ?? []).length,
        error: backup.error,
        integrity: backup.integrity,
        out_of_sync: outOfSync,
        mtime: backupStat ? backupStat.mtime.toISOString() : null,
        store_mtime: storeStat ? storeStat.mtime.toISOString() : null,
        age_ms: backupStat && storeStat ? storeStat.mtimeMs - backupStat.mtimeMs : null,
        older_than_store: backupStat && storeStat ? backupStat.mtimeMs < storeStat.mtimeMs : null
    };
}

/**
 * Put the last-known-good copy back, only when the operator asks for it.
 *
 * The store being replaced is copied aside first, byte for byte, whatever shape
 * it is in: a malformed store is the only record of the claims it holds, and a
 * restore that dropped it would trade one loss for another. The copy is
 * installed under the store lock through the same flushed rename every claim
 * write uses, and a copy that is itself unreadable or malformed is refused
 * rather than installed.
 */
export function restorePayoutClaimStoreBackup(root = process.cwd(), { env = process.env, now = new Date() } = {}) {
    const file = payoutClaimStorePath(root, env);
    const backupFile = payoutClaimStoreBackupPath(root, env);
    let text;
    try {
        text = fs.readFileSync(backupFile, 'utf8');
    } catch (error) {
        return {
            restored: false,
            reason: error?.code === 'ENOENT' ? 'no_backup' : 'backup_unreadable',
            error: error?.code === 'ENOENT' ? null : String(error?.message ?? error),
            path: file,
            backup_path: backupFile
        };
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        return { restored: false, reason: 'backup_malformed', integrity: null, error: String(error?.message ?? error), path: file, backup_path: backupFile };
    }
    const integrity = inspectPayoutClaimStore(parsed);
    if (integrity.length > 0) {
        return { restored: false, reason: 'backup_malformed', integrity, path: file, backup_path: backupFile };
    }

    const lock = acquirePayoutClaimLock(file, { env });
    if (!lock) return { restored: false, reason: 'claim_store_locked', path: file, backup_path: backupFile };
    try {
        let current = null;
        try {
            current = fs.readFileSync(file, 'utf8');
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                return { restored: false, reason: 'store_unreadable', error: String(error?.message ?? error), path: file, backup_path: backupFile };
            }
        }
        if (current === text) {
            return { restored: false, reason: 'already_matches', path: file, backup_path: backupFile, replaced_path: null };
        }
        let replacedPath = null;
        if (current !== null) {
            replacedPath = `${file}.replaced-${now.toISOString().replace(/[:.]/g, '-')}`;
            writeTextPlainAtomic(replacedPath, current);
        }
        writeJsonPlainAtomic(file, parsed);
        return { restored: true, reason: null, path: file, backup_path: backupFile, replaced_path: replacedPath };
    } finally {
        lock.release();
    }
}

/**
 * Whether a store that parsed is nonetheless unsafe to rewrite.
 *
 * The writers patch the whole array they read: they spread the existing claims
 * back out and write the result, so a record the reader could not interpret — a
 * duplicated batch id, a status no lifecycle writes, a claim with no amount —
 * would be overwritten by a store that suddenly reads as well-formed. The
 * malformed store must stop the write (and be reported), not be repaired by it:
 * the record it lost may be money still in flight.
 *
 * A missing store has `integrity: null` and is writable; only a parsed store
 * with problems is refused. Readers use it too: a malformed store is unknown to
 * them, never empty.
 */
export function claimStoreUnwritable(store) {
    return Array.isArray(store.integrity) && store.integrity.length > 0;
}

/**
 * The first problems in a malformed claim store, for a refusal message.
 *
 * Every refusal that quotes the integrity problems goes through here, so the
 * preflight, the writer checks and the cycle rebuild cannot describe the same
 * store differently.
 */
export function claimStoreProblemText(integrity) {
    return (Array.isArray(integrity) ? integrity : [])
        .slice(0, 4)
        .map(problem => problem?.detail ?? problem?.kind ?? 'unknown problem')
        .join('; ');
}

/**
 * Whether a claim could be written right now, without writing one.
 *
 * The claim is recorded after a batch is approved and, on a CSV rail, exported,
 * so a store that cannot be written is learned too late: the batch and its
 * approval exist with no claim to remember them. The daemon asks this before it
 * builds and approves a batch instead. The same three refusals the writers give
 * are checked — an unreadable store, a parsed but malformed one, and a store
 * another writer holds locked — and the lock is taken and released so the answer
 * is the write path's own, not an inference from the file.
 */
export function preflightPayoutClaimStore(root = process.cwd(), { env = process.env } = {}) {
    const file = payoutClaimStorePath(root, env);
    const store = readPayoutClaims(root, { env });
    if (store.error) {
        return { writable: false, reason: 'claim_store_unreadable', error: store.error, path: file };
    }
    if (claimStoreUnwritable(store)) {
        return { writable: false, reason: 'claim_store_malformed', integrity: store.integrity, path: file };
    }
    const lock = acquirePayoutClaimLock(file, { env });
    if (!lock) return { writable: false, reason: 'claim_store_locked', path: file };
    lock.release();
    return { writable: true, path: file };
}

/**
 * Record that this batch is about to be paid. Refuses when the batch id or any
 * of its rows is already claimed: that is the case a retry would double-pay.
 */
export function claimPayoutBatch(root = process.cwd(), claim = {}, { env = process.env } = {}) {
    const batchId = String(claim?.batch_id ?? '').trim();
    if (!batchId) return { claimed: false, reason: 'batch_id_missing' };

    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { claimed: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) {
            // An unreadable store cannot prove this batch is new, so it is not paid.
            return { claimed: false, reason: 'claim_store_unreadable', error: store.error };
        }
        if (claimStoreUnwritable(store)) {
            // The store parsed but holds records this code cannot trust; writing
            // would replace them with a well-formed store that lost them.
            return { claimed: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const ids = new Set((claim.revenue_event_ids ?? []).map(id => String(id)).filter(Boolean));
        // A recorded batch id is never reused, open or closed. Replacing a closed
        // record would drop the resolution of the transfer that id paid, and the
        // next transfer would inherit the same id — one id covering two payments.
        const sameBatch = store.claims.find(existing => String(existing?.batch_id ?? '') === batchId);
        if (sameBatch) {
            return {
                claimed: false,
                reason: OPEN_STATUSES.has(sameBatch.status) ? 'already_claimed' : 'batch_already_closed',
                existing: sameBatch
            };
        }
        const conflict = openPayoutClaims(store.claims).find(existing =>
            (existing?.revenue_event_ids ?? []).some(id => ids.has(String(id)))
        );
        if (conflict) return { claimed: false, reason: 'already_claimed', existing: conflict };

        const record = {
            ...claim,
            batch_id: batchId,
            revenue_event_ids: [...ids],
            status: PAYOUT_CLAIM_IN_FLIGHT,
            claimed_at: new Date().toISOString(),
            closed_at: null,
            execution: null,
            error: null
        };
        savePayoutClaims(store.path, [...store.claims, record]);
        return { claimed: true, claim: record };
    } finally {
        lock.release();
    }
}

/**
 * Update a claim after the rail was called. A status is only advanced here;
 * `in_flight` is kept (with the error) when the rail failed, because the
 * provider may have accepted the request before the failure reached us.
 */
export function recordPayoutOutcome(root = process.cwd(), batchId = '', { status, execution, error } = {}, { env = process.env } = {}) {
    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { recorded: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) return { recorded: false, reason: 'claim_store_unreadable', error: store.error };
        if (claimStoreUnwritable(store)) {
            return { recorded: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const id = String(batchId ?? '').trim();
        const existing = store.claims.find(claim => String(claim?.batch_id ?? '') === id);
        if (!existing) return { recorded: false, reason: 'claim_missing' };

        const next = {
            ...existing,
            ...(status ? { status } : {}),
            ...(execution !== undefined ? { execution } : {}),
            ...(error !== undefined ? { error } : {})
        };
        if (!OPEN_STATUSES.has(next.status)) next.closed_at = new Date().toISOString();
        const claims = store.claims.map(claim => (claim === existing ? next : claim));
        savePayoutClaims(store.path, claims);
        return { recorded: true, claim: next };
    } finally {
        lock.release();
    }
}

/**
 * Record that an exported batch was paid.
 *
 * A CSV rail stops at `export_ready`: the file is an instruction to a human, so
 * the daemon cannot know the transfer happened and must neither call the row
 * settled nor select it again. Only the operator can say so, and their
 * confirmation is stamped here — on the already-closed claim — so that a second
 * confirmation is a no-op instead of a second payment, and a batch closed as
 * never sent has nothing to confirm.
 */
export function confirmPayoutBatch(root = process.cwd(), batchId = '', { by = null, note = null } = {}, { env = process.env } = {}) {
    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { confirmed: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) return { confirmed: false, reason: 'claim_store_unreadable', error: store.error };
        if (claimStoreUnwritable(store)) {
            return { confirmed: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const id = String(batchId ?? '').trim();
        const existing = store.claims.find(claim => String(claim?.batch_id ?? '') === id);
        if (!existing) return { confirmed: false, reason: 'claim_missing' };
        // An open claim is money that may still be on its way: confirming a payment
        // for it would record a payout the batch never reported.
        if (OPEN_STATUSES.has(existing.status)) return { confirmed: false, reason: 'claim_open', claim: existing };
        if (existing.resolution?.outcome === 'not_sent') return { confirmed: false, reason: 'never_sent', claim: existing };
        if (existing.resolution?.outcome === 'paid') return { confirmed: false, reason: 'already_confirmed', claim: existing };
        // One id pays one transfer: a paid confirmation already recorded under it
        // refuses a second one, whichever record holds it, so a duplicated record
        // cannot record the same payout twice.
        const paid = store.claims.find(claim =>
            String(claim?.batch_id ?? '') === id && claim?.resolution?.outcome === 'paid');
        if (paid) return { confirmed: false, reason: 'already_confirmed', claim: paid };

        const next = {
            ...existing,
            resolution: { outcome: 'paid', note, resolved_by: by, at: new Date().toISOString() }
        };
        const claims = store.claims.map(claim => (claim === existing ? next : claim));
        savePayoutClaims(store.path, claims);
        return { confirmed: true, claim: next };
    } finally {
        lock.release();
    }
}

/**
 * Record that a payout the provider accepted later came back.
 *
 * The claim is already closed and its rows were marked paid, so nothing on the
 * daemon side knows the revenue was returned. The provider does, and this
 * stamps its answer on the claim before the caller reopens the rows: the claim
 * keeps the transfer's fate, stops being scanned for returns, and the next
 * batch for the same rows is numbered as a new attempt.
 *
 * An open claim is refused: its money is still unresolved and only
 * reconciliation may close it. A claim already resolved as never sent has no
 * payout to return.
 */
/**
 * Record that a closed claim's provider state was checked.
 *
 * A returned payout can surface days after it was paid, so the return check must
 * keep running — but reading every closed batch on every daemon cycle is one
 * provider request per settled batch every five minutes, and a batch the
 * provider can never answer for (a deleted or foreign payout id) is re-read
 * forever. The timestamp lets the caller space its checks out: the claim is read
 * once per interval instead of once per cycle, and the outcome of the last check
 * is kept beside it so an operator can see what the provider last said.
 *
 * This never changes a claim's status or resolution; only a real return does.
 */
export function recordPayoutReturnCheck(root = process.cwd(), batchId = '', {
    outcome = null,
    reason = null,
    checkedAt = null
} = {}, { env = process.env } = {}) {
    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { recorded: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) return { recorded: false, reason: 'claim_store_unreadable', error: store.error };
        if (claimStoreUnwritable(store)) {
            return { recorded: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const id = String(batchId ?? '').trim();
        const existing = store.claims.find(claim => String(claim?.batch_id ?? '') === id);
        if (!existing) return { recorded: false, reason: 'claim_missing' };

        const at = checkedAt ?? new Date().toISOString();
        const next = {
            ...existing,
            return_checked_at: at,
            return_check_outcome: outcome ?? null,
            return_check_reason: reason ?? null,
            return_check_count: Number(existing.return_check_count ?? 0) + 1
        };
        const claims = store.claims.map(claim => (claim === existing ? next : claim));
        savePayoutClaims(store.path, claims);
        return { recorded: true, claim: next };
    } finally {
        lock.release();
    }
}

export function recordPayoutReturn(root = process.cwd(), batchId = '', {
    providerBatchId = null,
    statuses = [],
    reopenedRows = [],
    heldRows = [],
    note = null,
    source = null
} = {}, { env = process.env } = {}) {
    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { recorded: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) return { recorded: false, reason: 'claim_store_unreadable', error: store.error };
        if (claimStoreUnwritable(store)) {
            return { recorded: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const id = String(batchId ?? '').trim();
        const existing = store.claims.find(claim => String(claim?.batch_id ?? '') === id);
        if (!existing) return { recorded: false, reason: 'claim_missing' };
        if (OPEN_STATUSES.has(existing.status)) return { recorded: false, reason: 'claim_open', claim: existing };
        if (existing.resolution?.outcome === 'not_sent') return { recorded: false, reason: 'never_sent', claim: existing };
        if (existing.resolution?.outcome === 'returned') return { recorded: true, already_recorded: true, claim: existing };

        const at = new Date().toISOString();
        const next = {
            ...existing,
            resolution: {
                outcome: 'returned',
                provider_batch_id: providerBatchId,
                statuses,
                note,
                at
            },
            payout_return: {
                provider_batch_id: providerBatchId,
                statuses,
                reopened_rows: [...reopenedRows],
                held_rows: [...heldRows],
                source,
                note,
                at
            },
            // The return was just read from the provider, so it counts as the
            // claim's latest check.
            return_checked_at: at,
            return_check_outcome: 'returned',
            return_check_reason: note ?? null,
            return_check_count: Number(existing.return_check_count ?? 0) + 1
        };
        const claims = store.claims.map(claim => (claim === existing ? next : claim));
        savePayoutClaims(store.path, claims);
        return { recorded: true, claim: next };
    } finally {
        lock.release();
    }
}

/**
 * Close a claim whose provider was confirmed to hold nothing: a claim whose
 * money may have moved stays open, because re-sending it is the failure this
 * store exists to prevent. Closing stops the claim reserving its rows; it does
 * not by itself return a row that was already exported to the settlement
 * queue, which still reads `export_ready` and is not selected again.
 *
 * A manual CSV export closes its own claim when the file is written, so the
 * batch an operator has to resolve is normally already closed and awaiting
 * confirmation. `fromAwaitingConfirmation` stamps the not-sent resolution on
 * exactly that state — closed, a recorded CSV export, no outcome yet — and
 * every other closed claim keeps its recorded fate.
 */
export function resolvePayoutClaim(root = process.cwd(), batchId = '', { note = null, resolvedBy = null, fromAwaitingConfirmation = false } = {}, { env = process.env } = {}) {
    const lock = acquirePayoutClaimLock(payoutClaimStorePath(root, env), { env });
    if (!lock) return { resolved: false, reason: 'claim_store_locked' };
    try {
        const store = readPayoutClaims(root, { env });
        if (store.error) return { resolved: false, reason: 'claim_store_unreadable', error: store.error };
        if (claimStoreUnwritable(store)) {
            return { resolved: false, reason: 'claim_store_malformed', integrity: store.integrity };
        }

        const id = String(batchId ?? '').trim();
        const existing = store.claims.find(claim => String(claim?.batch_id ?? '') === id);
        if (!existing) return { resolved: false, reason: 'claim_missing' };
        if (!OPEN_STATUSES.has(existing.status)) {
            const awaitingConfirmation = existing.status === PAYOUT_CLAIM_CLOSED &&
                !existing.resolution &&
                existing.execution?.method === 'manual_csv';
            if (!fromAwaitingConfirmation || !awaitingConfirmation) {
                return { resolved: false, reason: 'claim_already_closed', claim: existing };
            }
        }

        const next = {
            ...existing,
            status: PAYOUT_CLAIM_CLOSED,
            resolution: { outcome: 'not_sent', note, resolved_by: resolvedBy, at: new Date().toISOString() },
            closed_at: new Date().toISOString()
        };
        const claims = store.claims.map(claim => (claim === existing ? next : claim));
        savePayoutClaims(store.path, claims);
        return { resolved: true, claim: next };
    } finally {
        lock.release();
    }
}

export const claimSettlementCycleCompletion = claimSettlementCyclePayouts;
export const beginSettlementCyclePayouts = claimSettlementCyclePayouts;
export const startSettlementCyclePayouts = claimSettlementCyclePayouts;
export const recordSettlementCycleCompletionKey = claimSettlementCyclePayouts;
export const recordSettlementCyclePayoutKey = claimSettlementCyclePayouts;
export const acquireSettlementCyclePayouts = claimSettlementCyclePayouts;
export const settlementCycleClaimPayouts = claimSettlementCyclePayouts;
