/**
 * Blocked-settlement log.
 *
 * `applyPayoutItemUpdate` refuses to mark a revenue row `paid_out` when the
 * money-moved gate does not pass. Until this log existed that refusal reached
 * the process's stderr and nothing else: on a serverless host nobody reads
 * stderr, so PayPal could report the payout as succeeded while the revenue row
 * stayed unpaid, and no incident was ever raised. The audit reads this log back
 * and reports an unresolved block as `REVENUE_SETTLEMENT_BLOCKED`.
 *
 * It is append-only and keyed by the revenue event a line is about. A later
 * `settled` line for the same key closes an earlier `blocked` line, the same
 * way a `DELIVERED` queue line closes an earlier retry: the latest line wins.
 * Nothing here may throw into the webhook path — the payout item has already
 * been written as PayPal reported it, and a full disk must not turn a recorded
 * payout into a failed webhook that PayPal retries.
 */

import fs from 'node:fs';
import path from 'node:path';

export const SETTLEMENT_BLOCK_LOG_ENV = 'SETTLEMENT_BLOCK_LOG';
export const SETTLEMENT_BLOCKED = 'blocked';
export const SETTLEMENT_SETTLED = 'settled';
/**
 * A revenue row was recorded without the evidence its payout is checked
 * against. No payout happened, so it is not a `blocked` line: nothing is
 * unaccounted for, the row is simply unsettleable until the block exists.
 */
export const SETTLEMENT_EVIDENCE_UNBOUND = 'evidence_unbound';
/**
 * A capture whose row claims an amount the verified webhook never recorded.
 * The block is refused for the same reason as `evidence_unbound` — the row is
 * unsettleable — but the remedy differs (the row is wrong, not the chain
 * volume), so the audit reports it as its own incident.
 */
export const SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH = 'evidence_amount_mismatch';
/**
 * A settlement cycle or rail batch failed. No revenue row is involved: the
 * daemon could not do its job at all, which used to reach only console.error
 * and an in-memory array, so a daemon failing every cycle looked idle.
 */
export const SETTLEMENT_DAEMON_ERROR = 'daemon_error';
/**
 * Revenue the settlement daemon deliberately did not settle: a currency no
 * owner account receives, a row whose proof contradicts its currency, or a
 * batch waiting for manual approval. No payout failed — the row is simply held —
 * but a hold only in console and memory was invisible on a serverless host, so
 * it is recorded here and the audit raises it until the row settles or the hold
 * is closed.
 */
export const SETTLEMENT_HELD = 'held';
/**
 * A capture paid while the provider was never asked whether it exists. The
 * money-moved gate only allows that when the operator acknowledged it
 * (`MONEY_GATE_ALLOW_UNVERIFIED_PSP`), but an acknowledged skip is still an
 * unconfirmed payment, so it is recorded here and the audit raises it until
 * the row settles with the check on.
 */
export const SETTLEMENT_PSP_UNVERIFIED = 'psp_unverified';
/**
 * Daemon-health lines are keyed on the daemon, not a revenue row: repeated
 * failures collapse into one open line and a clean cycle can close it.
 */
export const SETTLEMENT_DAEMON_KEY = 'daemon:cycle';

export function settlementBlockLogPath(root = process.cwd(), env = process.env) {
    return env[SETTLEMENT_BLOCK_LOG_ENV]
        || path.join(root, 'data', 'resilience', 'settlement-blocks.ndjson');
}

/**
 * The key is the revenue row id and nothing else.
 *
 * Every writer passes the same value from the same variable — the payout
 * item's revenue reference — so a refusal and a closing line always meet. A
 * fallback key (the payout transaction id, say) would be a line that can never
 * be closed: the closing writers always carry the revenue id, so they could
 * never match it.
 */
export function settlementBlockKey(record) {
    const revenueId = String(record?.revenue_event_id ?? '').trim();
    if (revenueId) return revenueId;
    // A daemon-health line names no revenue row; its explicit key is what lets
    // repeated failures collapse and a clean cycle meet the line it closes.
    return String(record?.key ?? '').trim() || null;
}

function append(root, record, env) {
    const key = settlementBlockKey(record);
    if (!key) return { recorded: false, reason: 'no_key' };
    const file = settlementBlockLogPath(root, env);
    const line = { key, at: record.at || new Date().toISOString(), ...record, key };
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(line) + '\n');
        return { recorded: true, path: file, key };
    } catch (error) {
        return { recorded: false, path: file, key, error: error?.message ?? String(error) };
    }
}

export function recordSettlementBlock(root = process.cwd(), record = {}, env = process.env) {
    return append(root, { ...record, outcome: SETTLEMENT_BLOCKED }, env);
}

/**
 * An unsettleable capture, recorded where the audit will find it.
 *
 * Capture ingest writes the block its payout is authorised by. When that write
 * fails the capture is still recorded (the buyer paid) but the failure used to
 * reach stderr only, which a serverless host discards: the order would sit
 * unpaid forever with no incident. It is appended here instead, keyed by the
 * revenue row, so the audit raises it and a later settlement of the same row
 * (once the evidence is bound) closes it.
 */
export function recordSettlementEvidenceUnbound(root = process.cwd(), record = {}, env = process.env) {
    return append(root, { ...record, outcome: SETTLEMENT_EVIDENCE_UNBOUND }, env);
}

/**
 * A capture recorded at an amount the provider contradicts, where the audit
 * can see it.
 *
 * Ingest refused to bind this row's evidence from the start, so the refusal was
 * a return value only: the row sat unsettleable and no incident named it. It is
 * appended here instead, keyed by the revenue row, so the audit raises it and a
 * later settlement of the same row (once the amount is reconciled) closes it.
 */
export function recordSettlementEvidenceAmountMismatch(root = process.cwd(), record = {}, env = process.env) {
    return append(root, { ...record, outcome: SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH }, env);
}

/**
 * A closing line only means something next to a block, so it is never written
 * into a log that does not exist: a deployment that has never refused a
 * settlement keeps no file at all. Once a block exists the log is the record,
 * and every settlement appends a line because only the latest line per row
 * decides whether that row is still open.
 */
export function recordSettlementSettled(root = process.cwd(), record = {}, env = process.env) {
    if (!fs.existsSync(settlementBlockLogPath(root, env))) {
        return { recorded: false, reason: 'no_log' };
    }
    return append(root, { ...record, outcome: SETTLEMENT_SETTLED }, env);
}

/**
 * A capture paid without asking the provider, recorded where the audit reads
 * it. Keyed by the revenue row like any other block, so a later settlement of
 * the same row (with the check on) closes it.
 */
export function recordSettlementPspUnverified(root = process.cwd(), record = {}, env = process.env) {
    return append(root, { ...record, outcome: SETTLEMENT_PSP_UNVERIFIED }, env);
}

/**
 * A settlement cycle or rail batch failed, recorded where the audit reads it.
 *
 * The line is keyed on the daemon rather than a revenue row: a failure here is
 * not one unsettleable capture, it is settlement not running. The latest line
 * for the key wins, so a failing loop produces one open line, not one per tick.
 * Never throws; a disk that refuses the append is reported to the caller.
 */
export function recordSettlementDaemonError(root = process.cwd(), record = {}, env = process.env) {
    return append(root, {
        ...record,
        key: SETTLEMENT_DAEMON_KEY,
        outcome: SETTLEMENT_DAEMON_ERROR
    }, env);
}

/**
 * Close the daemon line after a cycle that completed without a cycle or batch
 * failure. Written only when such a line is still open: a healthy daemon keeps
 * no file and does not append a line per tick.
 */
export function recordSettlementCycleOk(root = process.cwd(), record = {}, env = process.env) {
    const open = openSettlementBlocks(readSettlementBlocks(root, { env }).records)
        .some(line => line.outcome === SETTLEMENT_DAEMON_ERROR);
    if (!open) return { recorded: false, reason: 'no_open_error' };
    return append(root, {
        ...record,
        key: SETTLEMENT_DAEMON_KEY,
        outcome: SETTLEMENT_SETTLED
    }, env);
}

export function readSettlementBlocks(root = process.cwd(), { env = process.env } = {}) {
    const file = settlementBlockLogPath(root, env);
    const records = [];
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return { path: file, records };
    }
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object') records.push(parsed);
        } catch {
            // A torn final line is a partial append, not a settlement record.
        }
    }
    return { path: file, records };
}

/**
 * Write the holds a settlement cycle decided on, and close the ones it no longer
 * holds.
 *
 * The log is append-only and the latest line per key wins, so a hold is written
 * only when it changed: an unchanged hold would otherwise append a line every
 * cycle. Keys are the revenue row for a refused row and `batch:<key>` for a
 * batch waiting for approval; a hold whose key is absent from this cycle's set
 * is closed, which is what stops a finding from outliving the condition.
 * Never throws: a log that cannot be written is returned as an error for the
 * caller to report, so a frozen disk cannot halt settlement.
 */
export function flushSettlementHolds(root = process.cwd(), records = [], env = process.env) {
    const file = settlementBlockLogPath(root, env);
    const latest = new Map();
    for (const line of readSettlementBlocks(root, { env }).records) {
        const key = line?.key || settlementBlockKey(line);
        if (key) latest.set(key, line);
    }

    const held = new Map();
    const errors = [];
    let written = 0;
    let closed = 0;

    for (const record of Array.isArray(records) ? records : []) {
        const key = settlementBlockKey(record);
        if (!key) continue;
        held.set(key, record);
        const last = latest.get(key);
        if (last?.outcome === SETTLEMENT_HELD && last.reason === record.reason) continue;
        const result = append(root, { ...record, key, outcome: SETTLEMENT_HELD }, env);
        if (result.recorded) written += 1;
        else errors.push(`the hold on ${key} could not be written (${result.reason || result.error || 'unknown'})`);
    }

    for (const [key, line] of latest) {
        if (line?.outcome !== SETTLEMENT_HELD || held.has(key)) continue;
        const result = append(root, {
            key,
            at: new Date().toISOString(),
            outcome: SETTLEMENT_SETTLED,
            reason: 'no longer held'
        }, env);
        if (result.recorded) closed += 1;
        else errors.push(`the hold on ${key} could not be closed (${result.reason || result.error || 'unknown'})`);
    }

    return { path: file, written, closed, errors, held: [...held.keys()] };
}

/** The latest line per revenue row, keeping only rows left blocked. */
export function openSettlementBlocks(records = []) {
    const latest = new Map();
    for (const record of records) {
        const key = record?.key || settlementBlockKey(record);
        if (!key) continue;
        latest.set(key, record);
    }
    return [...latest.values()].filter(record => record.outcome !== SETTLEMENT_SETTLED);
}
