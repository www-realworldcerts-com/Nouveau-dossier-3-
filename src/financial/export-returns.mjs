import { buildBase44Client } from '../base44-client.mjs';
import { getRevenueConfigFromEnv } from '../base44-revenue.mjs';
import {
    PAYOUT_CLAIM_CLOSED,
    claimStoreUnwritable,
    readPayoutClaims,
    recordPayoutReturn
} from './payout-claims.mjs';

/**
 * A manual CSV payout that came back.
 *
 * BANK_WIRE and PAYONEER stop at `export_ready`: the daemon writes a file, a
 * human uploads it, and `--confirm-payout` records the payment. When the wire
 * bounces afterwards, nothing looks at the row again — it stays `paid_out`
 * while the money is back with the owner, exactly the gap the provider-return
 * check closes for PayPal. There is no provider API to ask here, so the bounce
 * comes from the two places that can know it: the bank/Payoneer statement that
 * records a returned transfer, or an operator who was told the credit failed.
 *
 * A manual export cannot be checked automatically, so the two sources differ in
 * what they are allowed to do:
 *
 * - An operator's confirmation reopens the rows (`VERIFIED`), because a person
 *   said the transfer bounced and can already see why.
 * - A statement import holds the rows (`payout_returned`) instead of requeuing
 *   them: a returned credit is evidence the money came back, not evidence the
 *   next attempt will land, so re-exporting waits for someone to look.
 *
 * Either way the return is stamped on the row and the claim, the claim stops
 * counting as a paid export, and the next attempt for the same revenue travels
 * under a new batch id (the old sender reference is spent).
 */

function normalized(value) {
    return String(value ?? '').toLowerCase();
}

function referenceOf(claim) {
    return [claim?.batch_id, ...(claim?.revenue_event_ids ?? [])]
        .map(value => normalized(value).trim())
        .filter(value => value.length >= 3);
}

/**
 * The confirmed manual export a batch id or statement reference names.
 *
 * Only a closed claim paid by a recorded CSV export qualifies: a claim that was
 * never confirmed has no payment to return, and a provider-paid batch is not a
 * manual export. A statement line carries the reference the export wrote — the
 * revenue event id per row for both CSV rails, or the batch id — so either id
 * can identify the batch.
 */
export function findManualExportClaim(claims = [], { batchId = null, reference = null } = {}) {
    const eligible = (Array.isArray(claims) ? claims : []).filter(claim =>
        claim?.status === PAYOUT_CLAIM_CLOSED &&
        claim?.execution?.method === 'manual_csv' &&
        claim?.resolution?.outcome === 'paid'
    );

    const id = String(batchId ?? '').trim();
    if (id) return eligible.find(claim => String(claim?.batch_id ?? '') === id) ?? null;

    const text = normalized(reference);
    if (!text) return null;
    return eligible.find(claim => referenceOf(claim).some(ref => text.includes(ref))) ?? null;
}

function reopenLimit() {
    const value = Number(process.env.PAYOUT_RETURN_REOPEN_LIMIT ?? 1);
    return Number.isFinite(value) && value >= 0 ? value : 1;
}

/**
 * Record a manual export's return and move its rows.
 *
 * `reopen` decides where the rows go: `VERIFIED` back into the settlement
 * queue (an operator confirmed the bounce), or `payout_returned` held for a
 * human (a statement reported it). A row whose export has already bounced more
 * than the reopen limit is held even when `reopen` is true, so a destination
 * that keeps rejecting the transfer is never retried in a loop.
 *
 * Every row is read and checked before any is written. A row already returned
 * by this batch is recognised, so a crash between the writes and the claim
 * record can be finished by running the same command again.
 */
export async function applyManualExportReturn({
    batchId = null,
    reference = null,
    by = 'operator',
    note = null,
    source = 'operator',
    reopen = true,
    entity = null
} = {}) {
    const empty = { applied: false, reopened: [], held: [], batch_id: null, reason: null };
    const store = readPayoutClaims(process.cwd());
    if (store.error) return { ...empty, reason: 'claim_store_unreadable', error: store.error };
    // A store that parsed but is malformed is unknown, not empty: a claim the
    // reader cannot interpret may be the export this return names, and the
    // writers refuse to rewrite such a store. Recording the return would also
    // rewrite it, dropping the claim it could not read.
    if (claimStoreUnwritable(store)) {
        return { ...empty, reason: 'claim_store_malformed', integrity: store.integrity };
    }

    const claim = findManualExportClaim(store.claims, { batchId, reference });
    if (!claim) {
        const named = String(batchId ?? '').trim()
            ? store.claims.find(item => String(item?.batch_id ?? '') === String(batchId).trim())
            : null;
        if (named?.resolution?.outcome === 'returned') {
            return {
                ...empty,
                batch_id: named.batch_id,
                reason: 'already_returned',
                held: [...(named.payout_return?.held_rows ?? [])],
                claim: named
            };
        }
        if (named && named?.execution?.method !== 'manual_csv') {
            return { ...empty, batch_id: named.batch_id, reason: 'not_manual_export' };
        }
        if (named && named?.resolution?.outcome === 'not_sent') {
            return { ...empty, batch_id: named.batch_id, reason: 'never_sent' };
        }
        if (named) return { ...empty, batch_id: named.batch_id, reason: 'not_confirmed' };
        return { ...empty, reason: 'batch_unknown' };
    }

    const id = String(claim.batch_id);
    const rowIds = (claim.revenue_event_ids ?? []).map(String);

    let revenueEntity = entity;
    if (!revenueEntity) {
        try {
            revenueEntity =
                (await buildBase44Client()).asServiceRole.entities[getRevenueConfigFromEnv().entityName];
        } catch (error) {
            return { ...empty, batch_id: id, reason: 'ledger_unconfigured', error: String(error?.message ?? error) };
        }
    }

    const rows = [];
    const refused = [];
    try {
        for (const rowId of rowIds) {
            const found = await revenueEntity.filter({ id: rowId }, '-created_date', 1, 0);
            const row = Array.isArray(found) ? found[0] : null;
            if (!row) {
                refused.push(`${rowId} (no longer in the ledger)`);
                continue;
            }
            const alreadyReturned = String(row.payout_return_batch_id ?? '') === id;
            if (alreadyReturned) {
                rows.push({ row, alreadyReturned: true });
                continue;
            }
            const paid = row?.settled === true || row?.paid_out === true || row?.status === 'paid_out';
            if (!paid) {
                refused.push(`${rowId} (status ${row.status ?? 'unknown'}, not a paid row)`);
                continue;
            }
            if (String(row.payout_batch_id ?? '') !== id) {
                refused.push(`${rowId} (its payout batch is ${row.payout_batch_id ?? 'unrecorded'})`);
                continue;
            }
            rows.push({ row, alreadyReturned: false });
        }
    } catch (error) {
        return { ...empty, batch_id: id, reason: 'rows_unreadable', error: String(error?.message ?? error) };
    }

    if (refused.length > 0) {
        return { ...empty, batch_id: id, reason: 'rows_not_paid', detail: refused.join(', ') };
    }

    const at = new Date().toISOString();
    const limit = reopenLimit();
    const reopened = [];
    const held = [];
    for (const { row, alreadyReturned } of rows) {
        if (alreadyReturned) {
            reopened.push(String(row.id));
            continue;
        }

        const previous = Number(row.payout_return_count ?? 0);
        const nextCount = Number.isFinite(previous) && previous >= 0 ? previous + 1 : 1;
        const requeue = reopen && nextCount <= limit;
        try {
            await revenueEntity.update(row.id, {
                ...row,
                status: requeue ? 'VERIFIED' : 'payout_returned',
                settled: false,
                paid_out: false,
                payout_batch_id: null,
                settled_at: null,
                payout_returned_at: at,
                payout_return_batch_id: id,
                payout_return_provider_batch_id: null,
                payout_return_statuses: ['returned'],
                payout_return_source: source,
                payout_return_count: nextCount,
                settlement_details: {
                    ...(row.settlement_details ?? {}),
                    payout_returned_at: at,
                    payout_return_batch_id: id,
                    payout_return_statuses: ['returned'],
                    payout_return_source: source
                }
            });
            (requeue ? reopened : held).push(String(row.id));
        } catch (error) {
            return {
                ...empty,
                batch_id: id,
                reason: 'rows_not_written',
                error: String(error?.message ?? error),
                detail: `${reopened.length + held.length} of ${rows.length} row(s) changed; run the same command again to finish`
            };
        }
    }

    const recorded = recordPayoutReturn(process.cwd(), id, {
        providerBatchId: null,
        statuses: ['returned'],
        reopenedRows: reopened,
        heldRows: held,
        note: note ?? 'manual export returned',
        source
    });
    if (!recorded.recorded) {
        return {
            ...empty,
            batch_id: id,
            reason: 'return_not_recorded',
            error: recorded.reason ?? null,
            reopened,
            held
        };
    }

    return { applied: true, batch_id: id, reopened, held, claim: recorded.claim ?? claim };
}

/**
 * Apply statement-detected returns to the settlement ledger.
 *
 * Statement import already classifies a line as `returned`; this is what makes
 * that classification reach the revenue rows. Only a line that names a
 * confirmed manual export's revenue id or batch id matches, and a dry run
 * changes nothing. Rows are held rather than requeued: the statement proves the
 * transfer came back, not that a second one will arrive.
 */
export async function applyStatementReturns({
    report = {},
    source = null,
    dryRun = true,
    by = 'statement_import',
    entity = null
} = {}) {
    const result = { applied: [], skipped: [], issues: [] };
    if (dryRun) return result;

    const lines = [
        ...(report?.applied ?? []),
        ...(report?.unmatched ?? [])
    ].filter(row => String(row?.status ?? '').toLowerCase() === 'returned');

    for (const line of lines) {
        const reference = line?.reference ?? line?.payout ?? null;
        const outcome = await applyManualExportReturn({
            reference,
            source: source ?? report?.source ?? 'statement',
            by,
            reopen: false,
            note: `statement records this transfer as returned${line?.line ? ` (line ${line.line})` : ''}`,
            entity
        });
        if (outcome.applied) {
            result.applied.push(outcome);
        } else if (outcome.reason === 'batch_unknown') {
            // The line is a return for money this ledger does not own; the
            // payout ledger already recorded it and nothing here is unpaid.
            result.skipped.push({ reference, reason: outcome.reason });
        } else {
            result.issues.push({ reference, reason: outcome.reason, error: outcome.error ?? null });
        }
    }

    return result;
}
