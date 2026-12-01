/**
 * What the provider says about a payout the daemon already recorded as paid.
 *
 * A payout is marked settled when the rail accepts it, but money can come back
 * afterwards: the recipient's account was closed, the address was wrong, the
 * provider reversed the transfer. Nothing read that later state, so a returned
 * payout stayed `paid_out` forever — the revenue counted as received and the
 * owner was never paid for it.
 *
 * `assessReturnedPayout` is deliberately conservative. It calls a payout
 * returned only when *every* item the provider lists has come back, or when the
 * provider denies the batch outright: one success means at least part of the
 * money arrived, and re-paying the batch would pay that part twice. A pending
 * or unclaimed item is not a return either — the money may still be travelling
 * — and an empty item list proves nothing at all.
 */

export const PAYOUT_RETURNED = 'returned';
export const PAYOUT_NOT_RETURNED = 'not_returned';
export const PAYOUT_RETURN_UNRESOLVED = 'unresolved';

/** A payout item whose money came back to the sender. */
const RETURNED_STATUSES = new Set([
    'returned',
    'failed',
    'denied',
    'cancelled',
    'canceled',
    'reversed',
    'refunded'
]);

/** A payout item whose money reached the recipient. */
const SETTLED_STATUSES = new Set([
    'success',
    'succeeded',
    'paid',
    'paid_out',
    'completed',
    'settled',
    'credited'
]);

/** A batch the provider refused or took back as a whole. */
const RETURNED_BATCH_STATUSES = new Set(['denied', 'canceled', 'cancelled', 'returned', 'failed']);

function itemStatus(item) {
    return String(item?.transaction_status ?? item?.payout_item?.transaction_status ?? '').trim().toLowerCase();
}

export function assessReturnedPayout(details = {}) {
    const batchStatus = String(details?.batch_header?.batch_status ?? '').trim().toLowerCase();
    const items = Array.isArray(details?.items) ? details.items : [];
    const statuses = items.map(itemStatus);
    const record = { batch_status: batchStatus || null, statuses };

    if (RETURNED_BATCH_STATUSES.has(batchStatus)) {
        return {
            outcome: PAYOUT_RETURNED,
            ...record,
            reason: `the provider records the batch as ${batchStatus}`
        };
    }
    if (items.length === 0) {
        return {
            outcome: PAYOUT_RETURN_UNRESOLVED,
            ...record,
            reason: 'the provider listed no payout items, so a return cannot be told from a missing answer'
        };
    }
    if (statuses.some(status => !status)) {
        return {
            outcome: PAYOUT_RETURN_UNRESOLVED,
            ...record,
            reason: 'a payout item has no transaction status'
        };
    }
    if (statuses.every(status => RETURNED_STATUSES.has(status))) {
        return {
            outcome: PAYOUT_RETURNED,
            ...record,
            reason: 'every payout item came back'
        };
    }
    if (statuses.some(status => SETTLED_STATUSES.has(status))) {
        return {
            outcome: PAYOUT_NOT_RETURNED,
            ...record,
            reason: 'the provider records at least one item as paid'
        };
    }
    return {
        outcome: PAYOUT_RETURN_UNRESOLVED,
        ...record,
        reason: `the payout is not final (${[...new Set(statuses)].join(', ')})`
    };
}
