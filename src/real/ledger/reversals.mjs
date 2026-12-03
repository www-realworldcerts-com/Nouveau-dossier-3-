/**
 * Reverse revenue when a capture is refunded, reversed or disputed.
 *
 * A refund or chargeback is not a status change: the money left. Writing a
 * `refunded` string onto the original record keeps its positive amount in the
 * ledger, so every total still reports revenue that was returned. This module
 * writes a second, negative event keyed to the capture that was reversed
 * (`reversal_of`), which nets the two rows to zero while keeping both on the
 * record. Reversing twice is refused by the same key.
 *
 * A reversal whose capture is not in the ledger cannot be netted out. That is
 * reported as a critical finding instead of silently dropping the money.
 */

import fs from 'node:fs';
import path from 'node:path';

import { readJsonAtRest, writeJsonAtomic } from '../../security/data-at-rest.mjs';
import { revenueEventsIn } from './quarantine.mjs';

export const REVENUE_REVERSAL_WITHOUT_CAPTURE = 'REVENUE_REVERSAL_WITHOUT_CAPTURE';
export const REVENUE_REVERSAL_AMOUNT_INVALID = 'REVENUE_REVERSAL_AMOUNT_INVALID';

/** Each accepted reversal type and how it reads in a finding. */
const REVERSAL_TYPES = new Map([
    ['refunded', 'refund'],
    ['reversed', 'reversal'],
    ['disputed', 'dispute']
]);

/**
 * Kinds that take a return back: PayPal denied or failed the refund, or resolved
 * the dispute in the seller's favour, so the money stayed with the owner. They
 * are written as a positive row keyed to the same provider identity as the
 * negative row they cancel.
 */
const COMPENSATION_TYPES = new Map([
    ['refund_denied', 'refund denied'],
    ['refund_failed', 'refund failed'],
    ['dispute_won', 'dispute won']
]);

/** The compensation kinds, for readers that must accept them too. */
export const REVERSAL_COMPENSATION_TYPES = Object.freeze([...COMPENSATION_TYPES.keys()]);

/** The kind a ledger row declares, in the form the maps use. */
function reversalTypeOf(record) {
    return String(record?.status ?? record?.metadata?.reversal_type ?? '').trim().toLowerCase();
}

/** Whether a row (ledger file or production record) is a compensation. */
export function isCompensationReversal(record) {
    const meta = record?.metadata ?? {};
    return [
        record?.status,
        record?.reversal_type,
        meta?.reversal_type
    ]
        .map((value) => String(value ?? '').trim().toLowerCase())
        .some((type) => COMPENSATION_TYPES.has(type));
}

/** The metadata/proof fields a capture event can identify itself by. */
function captureIds(record) {
    const meta = record?.metadata ?? {};
    const proof = record?.verification_proof ?? meta.verification_proof ?? null;
    return [meta.paypal_capture_id, meta.psp_transaction_id, proof?.psp_id]
        .filter((value) => value != null && String(value).trim() !== '')
        .map((value) => String(value).trim());
}

/**
 * Every revenue record in a directory with the file it lives in.
 *
 * `fileFilter` narrows the scan by file name: reversal rows live in their own
 * `reversal_*.json` files, so an audit that only wants those does not have to
 * read a ledger of thousands of batches.
 */
export function readLedgerRecords(dir, { fileFilter = null } = {}) {
    const resolved = path.resolve(dir);
    const records = [];
    if (!fs.existsSync(resolved)) return { directory: resolved, records };
    const names = fs.readdirSync(resolved)
        .filter((file) => file.endsWith('.json'))
        .filter((file) => (fileFilter ? fileFilter(file) : true))
        .sort();
    for (const name of names) {
        const file = path.join(resolved, name);
        let stored;
        try {
            stored = readJsonAtRest(file);
        } catch {
            continue;
        }
        for (const record of revenueEventsIn(stored.value)) {
            records.push({ file, sealed: stored.sealed, record });
        }
    }
    return { directory: resolved, records };
}

/**
 * The reversal rows a local ledger holds, in the shape settlement nets.
 *
 * The webhook writes this copy before the production one, so it is the only
 * record of a refund when the Base44 write fails. The reversal kind lives in
 * `status` on rows this module writes; older rows may carry it only in
 * metadata, so both are read. Only capture-keyed negative rows count.
 */
export function readLedgerReversalFacts(dir) {
    const ledger = readLedgerRecords(dir, {
        fileFilter: (file) => file.startsWith('reversal_')
    });
    return ledger.records.flatMap(({ record }) => {
        const captureId = String(record?.reversal_of ?? record?.metadata?.reversal_of ?? '').trim();
        const type = reversalTypeOf(record);
        const compensation = COMPENSATION_TYPES.has(type);
        if (!captureId || (!REVERSAL_TYPES.has(type) && !compensation)) return [];
        const magnitude = Math.abs(Number(record?.amount));
        if (!Number.isFinite(magnitude) || magnitude <= 0) return [];
        const proof = record?.verification_proof ?? record?.metadata?.verification_proof ?? null;
        return [{
            event_id: record?.event_id == null ? null : String(record.event_id),
            capture_id: captureId,
            // Signed like the ledger: a return subtracts, a compensation that
            // cancels it adds back. Readers sum these directly.
            amount: compensation ? magnitude : -magnitude,
            compensation,
            currency: String(record?.currency ?? '').toUpperCase(),
            // The provider's own identity for this reversal, so a refund or a
            // dispute written under two event ids (local beside production) is
            // netted once.
            refund_id: record?.metadata?.paypal_refund_id ?? proof?.refund_id ?? null,
            dispute_id: record?.metadata?.paypal_dispute_id ?? proof?.dispute_id ?? null
        }];
    });
}

export function findCaptureRecord(records, captureId) {
    const id = String(captureId ?? '').trim();
    if (!id) return null;
    return records.find(({ record }) =>
        !record?.reversal_of &&
        !record?.metadata?.reversal_of &&
        captureIds(record).includes(id)
    ) ?? null;
}

/** A reversal id that is stable across a replayed webhook. */
function reversalKey(reversal, captureId) {
    return String(reversal?.externalId || `${reversal?.type ?? 'reversal'}_${captureId}`);
}

/** The provider refund/dispute identity a reversal row carries, if any. */
function reversalProviderKeys(record) {
    const meta = record?.metadata ?? {};
    const proof = record?.verification_proof ?? meta?.verification_proof ?? null;
    const refundId = meta?.paypal_refund_id ?? proof?.refund_id ?? null;
    const disputeId = meta?.paypal_dispute_id ?? proof?.dispute_id ?? null;
    return [
        refundId ? `refund:${String(refundId).trim()}` : null,
        disputeId ? `dispute:${String(disputeId).trim()}` : null
    ].filter(Boolean);
}

/**
 * The reversal row already written for this provider refund or dispute.
 *
 * The event id is not a stable identity: the webhook, an import and a retry can
 * each write the same refund under their own event id. The provider's refund or
 * dispute id is, so a second write through another event id is refused instead
 * of adding a second negative row that the reports would count twice.
 */
function findExistingReversal(records, providerKeys, captureId) {
    if (providerKeys.length === 0) return null;
    return records.find(({ record }) => {
        const reversed = String(record?.reversal_of ?? record?.metadata?.reversal_of ?? '').trim();
        // One dispute id covers every transaction the dispute names, so the
        // provider identity only names this return alongside its capture.
        return reversed === captureId &&
            reversalProviderKeys(record).some((key) => providerKeys.includes(key));
    }) ?? null;
}

function fileForReversal(dir, key) {
    const safe = key.replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(path.resolve(dir), `reversal_${safe}.json`);
}

/**
 * The refunded amount, or the whole captured amount when none was stated.
 *
 * A missing amount is legitimate (a dispute may not state one yet) and means
 * the whole capture came back. A declared zero or negative amount is not
 * "none": it is a broken record, and falling back to the capture would net a
 * refund nobody returned and cancel a payout. It is reported for refusal
 * instead, never turned into a full refund.
 */
function amountOf(reversal, capture) {
    const declared = reversal?.amount;
    if (declared == null || String(declared).trim() === '') {
        const captured = Math.abs(Number(capture?.record?.amount));
        return {
            amount: Number.isFinite(captured) && captured > 0 ? captured : null,
            reason: 'capture_amount_missing'
        };
    }
    const value = Number(declared);
    if (!Number.isFinite(value) || value <= 0) {
        return { amount: Number.isFinite(value) ? value : null, reason: 'invalid_amount' };
    }
    return { amount: value, reason: null };
}

/**
 * The loud, actionable result when a reversal cannot be netted out.
 *
 * `ledger` names the ledger searched, so a missing Base44 row cannot be
 * mistaken for a missing local file (and the reverse).
 */
export function reversalWithoutCaptureFinding(reversal, {
    captureId = null,
    reason = 'capture_not_found',
    now = new Date().toISOString(),
    ledger = 'the local revenue ledger'
} = {}) {
    const amount = reversal?.amount == null ? null : Number(reversal.amount);
    const currency = String(reversal?.currency || '').toUpperCase() || null;
    const subject = captureId ? `capture ${captureId}` : 'no capture id';
    const label = REVERSAL_TYPES.get(reversal?.type) ?? reversal?.type ?? 'reversal';
    return {
        code: REVENUE_REVERSAL_WITHOUT_CAPTURE,
        domain: 'revenue',
        severity: 'critical',
        title: 'A refund, reversal or dispute has no matching capture in the ledger',
        detail:
            `A ${label}${amount != null ? ` of ${currency || '?'} ${amount}` : ''} ` +
            `refers to ${subject}, but no revenue event in ${ledger} is keyed to it (${reason}).`,
        evidence: {
            reversal_event_id: reversal?.externalId ?? null,
            reversal_type: reversal?.type ?? null,
            capture_id: captureId,
            amount,
            currency,
            ledger,
            reason
        },
        detected_at: now
    };
}

/**
 * The loud, actionable result for a reversal that declares a zero or negative
 * amount.
 *
 * `amount` is the declared number when it is a number, otherwise null (a
 * declared amount that is not numeric cannot be shown).
 */
export function reversalInvalidAmountFinding(reversal, {
    captureId = null,
    amount = null,
    currency = null,
    now = new Date().toISOString(),
    ledger = 'the local revenue ledger'
} = {}) {
    const declared = amount == null || !Number.isFinite(Number(amount)) ? null : Number(amount);
    const label = REVERSAL_TYPES.get(reversal?.type) ?? reversal?.type ?? 'reversal';
    const code = String(currency || reversal?.currency || '').toUpperCase() || null;
    return {
        code: REVENUE_REVERSAL_AMOUNT_INVALID,
        domain: 'revenue',
        severity: 'critical',
        title: 'A refund, reversal or dispute declares a zero or negative amount',
        detail:
            `A ${label} for ${captureId ? `capture ${captureId}` : 'no capture id'} in ${ledger} ` +
            `declares ${declared == null ? 'an unusable amount' : `${code || '?'} ${declared}`}. ` +
            'Nothing is netted: reversing the whole capture for it would cancel a payout nobody returned, ' +
            'and a negative amount would move money in the wrong direction.',
        evidence: {
            reversal_event_id: reversal?.externalId ?? null,
            reversal_type: reversal?.type ?? null,
            capture_id: captureId,
            declared_amount: declared,
            currency: code,
            ledger
        },
        detected_at: now
    };
}

/**
 * Reverse `reversal` against the ledger in `dir`.
 *
 * Dry run by default, like the quarantine migration: pass `apply` to write the
 * negative event. Returns the finding instead of throwing when the capture is
 * missing, so a caller can report it and keep the original revenue untouched.
 */
/**
 * Write the positive row that restores money a denied, failed or won return
 * had taken.
 *
 * The amount is the cancelled return's own amount, never the notification's:
 * a compensation can restore exactly what was subtracted and no more, so a
 * stated amount cannot inflate a payout. The correction is keyed to the same
 * provider refund/dispute id as the return, and is refused when that return is
 * not in the ledger (nothing was subtracted, so nothing is restored) or when
 * one is already recorded (a replay must not credit twice).
 */
function applyCompensation({
    ledger,
    reversal,
    type,
    captureId,
    providerKeys,
    key,
    refundId,
    disputeId,
    apply,
    now
}) {
    const sameCapture = (record) =>
        String(record?.reversal_of ?? record?.metadata?.reversal_of ?? '').trim() === captureId;
    const sameProvider = (record) =>
        providerKeys.length
            ? reversalProviderKeys(record).some((providerKey) => providerKeys.includes(providerKey))
            : record?.event_id === key;

    const already = ledger.records.find(({ record }) =>
        sameCapture(record) && isCompensationReversal(record) && sameProvider(record)
    );
    if (already) {
        return {
            applied: false,
            reason: 'already_compensated',
            reversal_event_id: already.record?.event_id ?? key
        };
    }

    const reversed = ledger.records.find(({ record }) =>
        sameCapture(record) && REVERSAL_TYPES.has(reversalTypeOf(record)) && sameProvider(record)
    );
    if (!reversed) return { applied: false, reason: 'no_reversal_to_compensate' };

    const restored = Math.abs(Number(reversed.record?.amount));
    if (!Number.isFinite(restored) || restored <= 0) {
        return { applied: false, reason: 'reversal_amount_missing' };
    }

    const currency = String(reversed.record?.currency || reversal?.currency || '').toUpperCase();
    const occurredAt = reversal?.occurredAt ?? now;
    const record = {
        event_id: key,
        amount: restored,
        currency,
        occurred_at: occurredAt,
        source: reversal?.source ?? 'paypal',
        status: type,
        reversal_of: captureId,
        verification_proof: {
            // The capture id is the provider evidence for this correction too:
            // it proves which return is being restored.
            type: 'paypal_capture_compensation',
            psp_id: captureId,
            amount: restored,
            currency,
            timestamp: occurredAt,
            ...(refundId ? { refund_id: refundId } : {}),
            ...(disputeId ? { dispute_id: disputeId } : {})
        },
        metadata: {
            paypal_event_type: reversal?.metadata?.paypal_event_type ?? null,
            paypal_event_id: reversal?.metadata?.paypal_event_id ?? null,
            ...(refundId ? { paypal_refund_id: refundId } : {}),
            ...(disputeId ? { paypal_dispute_id: disputeId } : {})
        },
        created_at: now
    };

    const file = fileForReversal(ledger.directory, key);
    // Sealed like the return it cancels: a correction is a ledger fact too.
    if (apply) writeJsonAtomic(file, record, { sealed: reversed.sealed });

    return {
        applied: Boolean(apply),
        reason: 'compensated',
        reversal: record,
        reversal_event_id: key,
        capture_event_id: reversed.record?.event_id ?? null,
        compensated_event_id: reversed.record?.event_id ?? null,
        file
    };
}

export function applyRevenueReversal({ dir, reversal, apply = false, now = new Date().toISOString() } = {}) {
    const type = String(reversal?.type ?? '').trim().toLowerCase();
    if (!REVERSAL_TYPES.has(type) && !COMPENSATION_TYPES.has(type)) {
        throw new Error(`Not a refund, reversal or dispute: ${reversal?.type ?? '(none)'}`);
    }

    const captureId = String(reversal?.original_capture_id ?? '').trim();
    const refundId = reversal?.metadata?.paypal_refund_id ?? null;
    const disputeId = reversal?.metadata?.paypal_dispute_id ?? null;
    const providerKeys = [
        refundId ? `refund:${String(refundId).trim()}` : null,
        disputeId ? `dispute:${String(disputeId).trim()}` : null
    ].filter(Boolean);
    const ledger = readLedgerRecords(dir);
    const key = reversalKey(reversal, captureId);

    const unmatched = (reason) => ({
        applied: false,
        reason,
        finding: reversalWithoutCaptureFinding(reversal, { captureId: captureId || null, reason, now })
    });

    const compensation = COMPENSATION_TYPES.has(type);
    if (!captureId) {
        return compensation
            ? { applied: false, reason: 'capture_id_missing' }
            : unmatched('capture_id_missing');
    }

    // A compensation restores what a return took; it is never written against
    // the capture amount, and never without the return it cancels.
    if (compensation) {
        return applyCompensation({
            ledger,
            reversal,
            type,
            captureId,
            providerKeys,
            key,
            refundId,
            disputeId,
            apply,
            now
        });
    }

    // A replay of the same event is refused by its event id; the same provider
    // refund written under another event id is refused by its refund/dispute
    // identity, so one refund is one negative row however many writers saw it.
    const existing =
        ledger.records.find(({ record }) => record?.event_id === key) ??
        findExistingReversal(ledger.records, providerKeys, captureId);
    if (existing) {
        return {
            applied: false,
            reason: 'already_reversed',
            reversal_event_id: existing.record?.event_id ?? key
        };
    }

    const original = findCaptureRecord(ledger.records, captureId);
    if (!original) return unmatched('capture_not_found');

    const parsed = amountOf(reversal, original);
    if (parsed.reason === 'invalid_amount') {
        return {
            applied: false,
            reason: 'invalid_amount',
            finding: reversalInvalidAmountFinding(reversal, {
                captureId,
                amount: parsed.amount,
                currency: reversal?.currency ?? original.record.currency,
                now
            })
        };
    }
    const amount = parsed.amount;
    if (amount == null) return unmatched('capture_amount_missing');

    const currency = String(reversal?.currency || original.record.currency || '').toUpperCase();
    const occurredAt = reversal?.occurredAt ?? now;
    const record = {
        event_id: key,
        amount: -amount,
        currency,
        occurred_at: occurredAt,
        source: reversal?.source ?? 'paypal',
        status: type,
        reversal_of: captureId,
        verification_proof: {
            // The capture id is the provider evidence: it proves which real
            // payment this row reverses, not merely why the status changed.
            type: 'paypal_capture_reversal',
            psp_id: captureId,
            amount,
            currency,
            timestamp: occurredAt,
            ...(refundId ? { refund_id: refundId } : {}),
            ...(disputeId ? { dispute_id: disputeId } : {})
        },
        metadata: {
            paypal_event_type: reversal?.metadata?.paypal_event_type ?? null,
            paypal_event_id: reversal?.metadata?.paypal_event_id ?? null,
            ...(refundId ? { paypal_refund_id: refundId } : {}),
            ...(disputeId ? { paypal_dispute_id: disputeId } : {})
        },
        created_at: now
    };

    const file = fileForReversal(ledger.directory, key);
    if (apply) writeJsonAtomic(file, record, { sealed: original.sealed });

    return {
        applied: Boolean(apply),
        reason: 'reversed',
        reversal: record,
        reversal_event_id: key,
        capture_event_id: original.record.event_id ?? null,
        file
    };
}
