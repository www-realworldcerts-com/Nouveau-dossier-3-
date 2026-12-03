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
