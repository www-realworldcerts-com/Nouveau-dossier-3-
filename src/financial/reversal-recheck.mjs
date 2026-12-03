/**
 * Whether the money already returned from a claimed capture changed after the
 * settlement batch read it.
 *
 * The batch reads every capture's reversals once, before it claims the rows and
 * hands them to the rail. A refund can still land between that read and the
 * transfer, and the row would then be paid for money the buyer already has
 * back. Right before the rail is called the totals are read again; this
 * compares what the gate approved for each claim with what it now sees.
 *
 * `authorized` maps a capture id to the gross the gate verified and the net it
 * approved; `fresh` maps it to the reversal total just re-read. `null` changes
 * nothing when the fresh read failed: the caller refuses the batch instead of
 * paying gross, because unknown numbers are never paid.
 *
 * Returns the changed captures (both numbers), or null when nothing changed.
 */
export function changedCaptureReversals(authorized, fresh) {
    if (!(authorized instanceof Map) || authorized.size === 0) return null;
    const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

    if (!(fresh instanceof Map)) {
        return [...authorized.entries()].map(([captureId, terms]) => ({
            capture_id: captureId,
            authorized_net: money(terms?.net),
            fresh_total: null,
            reason: 'reversals_unreadable'
        }));
    }

    const changed = [];
    for (const [captureId, terms] of authorized.entries()) {
        // A capture the fresh read does not name has no reversal, exactly as
        // the batch read saw it; only a different total is a change.
        const freshTotal = Number(fresh.get(captureId)?.total ?? 0);
        const freshNet = money(Number(terms?.gross) - freshTotal);
        if (freshNet !== money(terms?.net)) {
            changed.push({
                capture_id: captureId,
                authorized_net: money(terms?.net),
                fresh_total: freshTotal,
                fresh_net: freshNet
            });
        }
    }
    return changed.length ? changed : null;
}

/**
 * What is left of a batch once the re-check found changed reversals.
 *
 * The re-check compares what the gate approved for each capture with what the
 * capture has returned by transfer time. Refusing the whole batch then blocked
 * every other row for a change that names one capture: nothing was paid and
 * the batch waited for an operator, while the untouched rows were due.
 *
 * So each changed capture is re-planned against what it now returns. One that
 * is only partly returned is *re-priced*: it is paid the smaller net, which is
 * what the gate would have approved had it read the ledger a moment later.
 * One whose total could not be re-read, or whose reversals now cover the whole
 * capture, is *dropped* from this batch and left unsettled for the next cycle:
 * an unknown net is never paid, and a fully returned capture has nothing left
 * to pay. The remaining rows are paid, and every dropped row is named.
 *
 * `captures` maps a capture id to the batch row that pays it. A changed
 * capture with no row of its own cannot be re-planned, and then the batch must
 * still be refused: that row would be paid gross among the others.
 *
 * Returns `{ reprice, drop }` (each a list, possibly empty), `{ refused }`
 * when the batch cannot be re-planned, or null when nothing changed.
 */
export function replanChangedReversals(changed, captures = new Map()) {
    if (!Array.isArray(changed) || changed.length === 0) return null;
    if (!(captures instanceof Map)) {
        return { refused: 'the changed captures cannot be matched to the batch rows' };
    }
    const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    const reprice = [];
    const drop = [];

    for (const entry of changed) {
        const captureId = String(entry?.capture_id ?? '').trim();
        const eventId = String(captures.get(captureId) ?? '').trim();
        if (!captureId || !eventId) {
            return {
                refused: `capture ${captureId || 'unknown'} changed after the batch scan but no row in this batch names it`
            };
        }
        const stated = {
            authorized_net: money(entry?.authorized_net),
            fresh_total: entry?.fresh_total ?? null
        };
        if (entry?.reason === 'reversals_unreadable') {
            drop.push({ capture_id: captureId, event_id: eventId, reason: 'REVERSALS_UNREADABLE', fresh_net: null, ...stated });
            continue;
        }
        const freshNet = Number(entry?.fresh_net);
        if (!Number.isFinite(freshNet) || !(freshNet > 0)) {
            // Fully returned: `fresh_net` is zero or less, so there is nothing
            // left to pay and a non-positive amount is never a payout.
            drop.push({
                capture_id: captureId,
                event_id: eventId,
                reason: 'REVERSALS_COVER_CAPTURE',
                fresh_net: Number.isFinite(freshNet) ? money(freshNet) : null,
                ...stated
            });
            continue;
        }
        reprice.push({
            capture_id: captureId,
            event_id: eventId,
            amount: money(freshNet),
            ...stated
        });
    }

    return { reprice, drop };
}