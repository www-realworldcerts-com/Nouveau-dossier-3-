import fs from 'node:fs';
import path from 'node:path';

/**
 * Verified refunds, reversals and disputes whose capture no ledger holds.
 *
 * They used to reach stderr only: on a serverless host nobody read it, and the
 * money PayPal returned stayed counted as revenue. A reversal cannot be netted
 * against a capture that does not exist yet, but it must not be dropped either —
 * the capture may arrive later from a replayed webhook or an import. This log is
 * the durable record: the audit raises every open line, and a retry applies the
 * reversal once the capture appears.
 */

export const UNMATCHED_REVERSAL_LOG_ENV = 'UNMATCHED_REVERSAL_LOG';
export const UNMATCHED_REVERSAL = 'unmatched';
export const UNMATCHED_REVERSAL_APPLIED = 'applied';

export function unmatchedReversalLogPath(root = process.cwd(), { env = process.env } = {}) {
    return env[UNMATCHED_REVERSAL_LOG_ENV]
        || path.join(root, 'data', 'resilience', 'unmatched-reversals.ndjson');
}

/**
 * One reversal event is one line, whatever failed to record it.
 *
 * The local write and the production write can both report the same reversal;
 * keying on the provider refund/dispute identity keeps one open record instead
 * of two. A record with no event id falls back to the capture and its amount so
 * an older writer still produces a stable key.
 */
export function unmatchedReversalKey(record = {}) {
    const eventId = String(record?.reversal_event_id ?? '').trim();
    if (eventId) return eventId;
    const captureId = String(record?.capture_id ?? '').trim();
    if (!captureId) return null;
    return [
        captureId,
        String(record?.reversal_type ?? '').trim().toLowerCase(),
        record?.amount ?? '',
        String(record?.currency ?? '').trim().toUpperCase()
    ].join('|');
}

function append(root, record, env) {
    const key = unmatchedReversalKey(record);
    if (!key) return { recorded: false, reason: 'no_key' };
    const file = unmatchedReversalLogPath(root, { env });
    const line = { ...record, key, at: record?.at || new Date().toISOString() };
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(line) + '\n');
        return { recorded: true, path: file, key };
    } catch (error) {
        return { recorded: false, path: file, key, error: error?.message ?? String(error) };
    }
}

export function readUnmatchedReversals(root = process.cwd(), { env = process.env } = {}) {
    const file = unmatchedReversalLogPath(root, { env });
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
            const record = JSON.parse(line);
            if (record && typeof record === 'object') records.push(record);
        } catch {
            // A malformed line is not allowed to hide the lines beside it.
        }
    }
    return { path: file, records };
}

/** The latest line per reversal, still open. */
export function openUnmatchedReversals(records = []) {
    const latest = new Map();
    for (const record of records) {
        const key = String(record?.key ?? unmatchedReversalKey(record) ?? '');
        if (!key) continue;
        latest.set(key, record);
    }
    return [...latest.values()].filter(record => record?.outcome === UNMATCHED_REVERSAL);
}

/**
 * Persist a reversal nobody could net.
 *
 * An identical open line is not appended again: a webhook PayPal retries, or
 * both writer paths reporting the same event, must not grow the log without
 * changing what it means. The write never throws; the caller keeps serving.
 */
export function recordUnmatchedReversal(root = process.cwd(), record = {}, env = process.env) {
    const key = unmatchedReversalKey(record);
    if (!key) return { recorded: false, reason: 'no_key' };
    const existing = openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)
        .find(open => open.key === key);
    if (existing && existing.reason === record.reason) {
        return { recorded: false, reason: 'already_open', key };
    }
    return append(root, { ...record, outcome: UNMATCHED_REVERSAL }, env);
}

/** Close a pending reversal after it has been applied to the production ledger. */
export function closeUnmatchedReversal(root = process.cwd(), record = {}, env = process.env) {
    const key = unmatchedReversalKey(record);
    if (!key) return { recorded: false, reason: 'no_key' };
    const open = openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)
        .some(line => line.key === key);
    if (!open) return { recorded: false, reason: 'not_open', key };
    return append(root, { ...record, outcome: UNMATCHED_REVERSAL_APPLIED }, env);
}
