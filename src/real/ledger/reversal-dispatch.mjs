/**
 * Dispatch a verified PayPal refund, capture reversal or dispute to the ledger.
 *
 * `npm run ledger:reverse` reverses a saved event by hand. A live refund then
 * waits on a person, and until someone runs the command every total still
 * reports money PayPal already took back. This module is the automatic path:
 * the webhook server hands it the event PayPal just verified, so the negative,
 * capture-keyed event is written while that notification is processed.
 *
 * A dispute can cover several transactions, and each is money taken back from
 * its own capture, so the event is dispatched once per capture.
 *
 * It never throws into the webhook. A failed write is returned so the caller
 * must surface it, rather than turning an already-idempotent replay into a 500
 * that PayPal retries and the buyer's order path has to survive.
 */

import { mapPayPalWebhookToRevenueReversals } from '../../paypal-event-mapper.mjs';
import { applyRevenueReversal } from './reversals.mjs';

/** Where the revenue ledger lives, matching the CLI and the quarantine script. */
export function reversalLedgerDirectory(env = process.env) {
    return env.REVENUE_LEDGER_DIR || env.LEDGER_DIR || 'data/autonomous/ledger';
}

/**
 * Reverse every capture a verified event points at.
 *
 * Returns `{ dispatched: false, reason: 'not_a_reversal' }` for a capture
 * completion or any other notification, and otherwise one reversal report
 * (`applied`, `reason`, `finding`) plus the mapped reversal for each capture
 * the event names.
 */
export function dispatchVerifiedPayPalReversals(evt, {
    dir,
    apply = true,
    now,
    env = process.env
} = {}) {
    const reversals = mapPayPalWebhookToRevenueReversals(evt);
    if (!reversals.length) return { dispatched: false, reason: 'not_a_reversal', results: [] };

    return {
        dispatched: true,
        results: reversals.map((reversal) => {
            try {
                const report = applyRevenueReversal({
                    dir: dir ?? reversalLedgerDirectory(env),
                    reversal,
                    apply,
                    now
                });
                return { ...report, reversal };
            } catch (error) {
                return {
                    ok: false,
                    applied: false,
                    reason: 'reversal_failed',
                    error: error?.message ?? String(error),
                    reversal
                };
            }
        })
    };
}

/**
 * Reverse the first capture a verified event points at.
 *
 * The ledger path uses the plural so no transaction of a dispute is left
 * counted as revenue; this stays for a caller that handles one reversal.
 */
export function dispatchVerifiedPayPalReversal(evt, options = {}) {
    const batch = dispatchVerifiedPayPalReversals(evt, options);
    if (!batch.dispatched) return { dispatched: false, reason: batch.reason, reversal: null };
    return { dispatched: true, ...batch.results[0] };
}
