import { createBase44RevenueReversal } from '../../base44-revenue.mjs';
import {
    closeUnmatchedReversal,
    openUnmatchedReversals,
    readUnmatchedReversals
} from '../../resilience/unmatched-reversals.mjs';
import { applyRevenueReversal } from './reversals.mjs';
import { reversalLedgerDirectory } from './reversal-dispatch.mjs';

/**
 * Apply every open unmatched reversal whose capture now exists.
 *
 * A refund can arrive before the capture row it names — a replayed capture
 * webhook, an import that runs later, eventual consistency in Base44. The
 * reversal is persisted rather than dropped, and this retry closes the loop:
 * the local copy is re-attempted, and the production row is written when a
 * Base44 client is available. Only production acceptance closes the pending
 * line, because the production ledger is what totals and settlement report.
 *
 * Never throws. A reversal that still has no capture stays open for the next
 * retry and stays visible to the audit.
 */
export async function retryOpenUnmatchedReversals({
    root = process.cwd(),
    env = process.env,
    base44 = null,
    revenueCfg = null,
    ledgerDir = null,
    now = new Date().toISOString()
} = {}) {
    const open = openUnmatchedReversals(readUnmatchedReversals(root, { env }).records);
    const summary = { attempted: 0, applied: 0, still_unmatched: 0, failed: 0, errors: [] };

    for (const record of open) {
        summary.attempted += 1;
        const reversal = {
            type: record.reversal_type,
            original_capture_id: record.capture_id,
            amount: record.amount,
            currency: record.currency,
            occurredAt: record.occurred_at,
            externalId: record.reversal_event_id,
            metadata: record.metadata && typeof record.metadata === 'object' ? record.metadata : {}
        };

        // The local copy is cheap and makes the refund visible to settlement on
        // this host even before production catches up. It is idempotent by the
        // reversal event id, so a write that already succeeded is a no-op.
        try {
            applyRevenueReversal({
                dir: ledgerDir ?? reversalLedgerDirectory(env),
                reversal,
                apply: true,
                now
            });
        } catch (error) {
            summary.errors.push({ capture_id: record.capture_id, error: String(error?.message ?? error) });
        }

        if (!base44 || !revenueCfg) {
            summary.still_unmatched += 1;
            continue;
        }

        try {
            const applied = await createBase44RevenueReversal(base44, revenueCfg, reversal);
            if (applied?.applied || applied?.reason === 'already_reversed') {
                closeUnmatchedReversal(root, { ...record, applied_at: now, applied_by: 'retry' }, env);
                summary.applied += 1;
            } else {
                summary.still_unmatched += 1;
            }
        } catch (error) {
            summary.failed += 1;
            summary.errors.push({ capture_id: record.capture_id, error: String(error?.message ?? error) });
        }
    }

    return summary;
}
