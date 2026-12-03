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
 * The local write and the production write can both report the same reversal,
 * and so can a webhook replay beside an import: each can carry its own event
 * id for one refund. The provider refund/dispute id is the stable identity, so
 * it is keyed first and a retry closes the line the webhook opened instead of
 * opening a second one and applying the return twice. A record with no
 * provider identity falls back to its event id, then to the capture and its
 * amount so an older writer still produces a stable key.
 */
export function unmatchedReversalKey(record = {}) {
    const refundId = String(record?.metadata?.paypal_refund_id ?? '').trim();
    if (refundId) return `refund:${refundId}`;
    const disputeId = String(record?.metadata?.paypal_dispute_id ?? '').trim();
    // One dispute id covers every transaction the dispute names, and each is a
    // line of its own: a multi-transaction dispute also keys the transaction.
    const transactionId = String(record?.metadata?.paypal_dispute_transaction_id ?? '').trim();
    if (disputeId) return transactionId ? `dispute:${disputeId}:${transactionId}` : `dispute:${disputeId}`;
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

/**
 * The keys a line can still be found by, including the event id a line
 * written before provider-id keying was stored under. A retry must close that
 * older line rather than leaving it open beside a new one.
 */
function unmatchedReversalIdentities(record = {}) {
    const keys = [unmatchedReversalKey(record)];
    const eventId = String(record?.reversal_event_id ?? '').trim();
    if (eventId && !keys.includes(eventId)) keys.push(eventId);
    return keys.filter(Boolean);
}

function append(root, record, env) {
    const key = String(record?.key ?? '').trim() || unmatchedReversalKey(record);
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
    const identities = new Set(unmatchedReversalIdentities(record));
    const existing = openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)
        .find(open => identities.has(open.key));
    if (existing && existing.reason === record.reason) {
        return { recorded: false, reason: 'already_open', key };
    }
    return append(root, { ...record, key, outcome: UNMATCHED_REVERSAL }, env);
}

/**
 * Close the pending line a production reversal has satisfied.
 *
 * The close has to find the line by the identity it was keyed by — the provider
 * refund or dispute id — and a caller that only knows the reversal and its
 * applied result otherwise derives the event id. A `refund:<id>` line is then
 * never found and the audit keeps raising a refund that was already netted, so
 * the provider id travels with the closing record.
 */
export function closeAppliedUnmatchedReversal(root = process.cwd(), {
    reversal = {},
    applied = {},
    env = process.env
} = {}) {
    return closeUnmatchedReversal(root, {
        capture_id: reversal?.original_capture_id ?? null,
        reversal_event_id: applied?.reversal_event_id ?? reversal?.externalId ?? null,
        reversal_type: reversal?.type ?? null,
        amount: reversal?.amount ?? null,
        currency: reversal?.currency ?? null,
        metadata: reversal?.metadata && typeof reversal.metadata === 'object' ? reversal.metadata : null
    }, env);
}

/** Close a pending reversal after it has been applied to the production ledger. */
export function closeUnmatchedReversal(root = process.cwd(), record = {}, env = process.env) {
    const key = unmatchedReversalKey(record);
    if (!key) return { recorded: false, reason: 'no_key' };
    const identities = new Set(unmatchedReversalIdentities(record));
    const open = openUnmatchedReversals(readUnmatchedReversals(root, { env }).records)
        .find(line => identities.has(line.key));
    if (!open) return { recorded: false, reason: 'not_open', key };
    // The closing line reuses the open line's key, so a line written under its
    // event id is the one this closes and the audit stops raising it.
    return append(root, { ...record, key: open.key, outcome: UNMATCHED_REVERSAL_APPLIED }, env);
}
