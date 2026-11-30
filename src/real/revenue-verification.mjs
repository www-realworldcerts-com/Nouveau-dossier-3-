/**
 * What may be called verified revenue.
 *
 * A revenue event is verified only when the money can be traced to a payment
 * provider transaction id, a bank/Payoneer reference or an on-chain transfer.
 * An id the system produced about itself — `autonomous_execution`, a `PROOF_*`
 * id, a local `LIVE_*` event id, a settlement batch — is not evidence, and an
 * event carrying one is reported as unverified rather than counted as revenue.
 */

const SELF_ISSUED_TYPES = new Set([
    'autonomous_execution',
    'autonomous',
    'self',
    'self_issued',
    'generated',
    'synthetic',
    'simulation',
    'mock'
]);

/** The id shapes a provider actually issues. Anything else is not a receipt. */
const PROVIDER_PATTERNS = [
    ['crypto', /^(?:0x)?[a-f0-9]{64}$/i],
    ['stripe', /^(?:pi|ch|txn|re|py|in)_[A-Za-z0-9]{6,}$/],
    ['paypal', /^[A-Z0-9]{17}$/],
    ['payoneer', /^\d{8,24}$/],
    ['bank', /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/]
];

const VERIFIED_STATUSES = new Set(['verified', 'confirmed', 'settled', 'paid_out', 'paid', 'completed']);

/**
 * The verification proof a revenue event carries, from the one place that
 * decides where it lives.
 *
 * Ingest writes the proof into `metadata`; older rows carry it at the top
 * level, and a row can have both with different content (a replayed capture, a
 * repaired row). Metadata wins everywhere — ingest, the settlement gate, the
 * settlement-evidence block, the money-moved gate, the daemon's currency check
 * and the repair scripts — so a row cannot be judged by one proof on one path
 * and another proof on the next.
 */
export function revenueVerificationProof({ metadata = null, verification_proof = null } = {}) {
    const meta = metadata && typeof metadata === 'object' ? metadata : {};
    return meta.verification_proof ?? verification_proof ?? null;
}

/** Statuses that claim the money is real and so require provider evidence. */
export function detailProvider(value) {
    const id = String(value ?? '').trim();
    if (!id) return null;
    for (const [provider, test] of PROVIDER_PATTERNS) {
        if (test.test(id)) return { provider, psp_id: id };
    }
    return null;
}

export function isProviderTransactionId(value) {
    return Boolean(detailProvider(value));
}

function looksSelfIssued(id, type) {
    if (SELF_ISSUED_TYPES.has(String(type || '').trim().toLowerCase())) return true;
    return /^(?:PROOF|SELF|AUTO|SIM|MOCK|SYNTH)[_-]/i.test(String(id || '').trim());
}

/**
 * Classify one `verification_proof` object.
 * Returns `{ verified, reason, provider, psp_id }` and never throws.
 */
export function classifyRevenueProof(proof) {
    if (!proof || typeof proof !== 'object') {
        return { verified: false, reason: 'proof_missing', provider: null, psp_id: null };
    }
    const type = String(proof.type || '').trim();
    const id = String(proof.psp_id ?? proof.tx_hash ?? '').trim();
    if (!id) {
        return { verified: false, reason: 'psp_id_missing', provider: null, psp_id: null };
    }
    if (looksSelfIssued(id, type)) {
        return { verified: false, reason: 'self_issued_proof', provider: null, psp_id: id };
    }
    const provider = detailProvider(id);
    if (!provider) {
        return { verified: false, reason: 'psp_id_not_provider_transaction', provider: null, psp_id: id };
    }
    return { verified: true, reason: null, provider: provider.provider, psp_id: id };
}

const METADATA_ID_FIELDS = [
    'psp_transaction_id',
    'paypal_transaction_id',
    // The capture id is what PayPal settles; the webhook mapper records only this.
    'paypal_capture_id',
    'transaction_id',
    'bank_reference',
    'bank_ref',
    'tx_hash'
];

/**
 * The verification state of a revenue event. Provider ids in metadata win over
 * a proof object, and a self-issued proof is reported as such rather than
 * treated as missing evidence.
 */
export function verifyRevenueEvent({ metadata = {}, verification_proof: proof = null } = {}) {
    const meta = metadata && typeof metadata === 'object' ? metadata : {};
    for (const field of METADATA_ID_FIELDS) {
        const raw = meta[field];
        if (!raw) continue;
        const provider = detailProvider(raw);
        if (provider) {
            return { verified: true, reason: null, provider: provider.provider, psp_id: provider.psp_id, source: field };
        }
    }
    const candidate = proof || meta.verification_proof || null;
    const classified = candidate
        ? classifyRevenueProof(candidate)
        : { verified: false, reason: 'no_provider_transaction_id', provider: null, psp_id: null };
    const present = METADATA_ID_FIELDS.map(field => [field, meta[field]]).filter(([, value]) => value);
    if (!classified.verified && present.length && classified.reason === 'no_provider_transaction_id') {
        return { ...classified, reason: 'psp_id_not_provider_transaction', psp_id: String(present[0][1]), source: present[0][0] };
    }
    return { ...classified, source: candidate ? 'verification_proof' : null };
}

export class RevenueNotProviderVerifiedError extends Error {
    constructor(reason, { label = 'revenue event', id = null, amount = null, currency = null } = {}) {
        super(
            `Refusing to record ${label}${id ? ` ${id}` : ''}` +
            `${amount != null ? ` (${currency || 'USD'} ${amount})` : ''}: ` +
            `no payment-provider transaction id (${reason})`
        );
        this.name = 'RevenueNotProviderVerifiedError';
        this.code = 'REVENUE_NOT_PROVIDER_VERIFIED';
        this.reason = reason;
        this.subject = { label, id, amount, currency };
    }
}

/**
 * The creation-time gate. Demoting at the ledger write still leaves a record
 * that payout batches can pick up, so revenue and earnings are refused here
 * unless a provider transaction id backs them.
 */
export function requireProviderBackedRevenue(event = {}, { label = 'revenue event' } = {}) {
    const verdict = classifyRevenueEvent(event);
    if (!verdict.verified) {
        throw new RevenueNotProviderVerifiedError(verdict.reason, {
            label,
            id: event?.externalId ?? event?.event_id ?? null,
            amount: event?.amount ?? null,
            currency: event?.currency ?? null
        });
    }
    return verdict;
}

export function classifyRevenueEvent(event = {}) {
    return verifyRevenueEvent({
        metadata: event?.metadata,
        verification_proof: revenueVerificationProof({
            metadata: event?.metadata,
            verification_proof: event?.verification_proof
        })
    });
}

/**
 * The status an unverified event may carry. A claim of VERIFIED (or settled,
 * paid out, completed) becomes UNVERIFIED; a blank status keeps the existing
 * HALLUCINATION demotion; an honest intermediate status is left alone.
 */
export function demoteUnverifiedStatus(status) {
    const raw = status == null ? '' : String(status).trim();
    if (!raw) return { status: 'hallucination', changed: true };
    if (VERIFIED_STATUSES.has(raw.toLowerCase())) {
        return { status: 'UNVERIFIED', changed: raw !== 'UNVERIFIED' };
    }
    return { status: raw, changed: false };
}

/**
 * The storage invariant: a record that claims a verified status must be backed
 * by a provider transaction id. Read-side demotion keeps totals honest but
 * leaves a file asserting money that never arrived, so anything writing a
 * revenue record calls this and refuses instead of persisting the claim.
 */
export function assertStorableRevenueStatus(event = {}, { label = 'revenue event' } = {}) {
    const raw = event?.status == null ? '' : String(event.status).trim();
    if (!VERIFIED_STATUSES.has(raw.toLowerCase())) {
        return { status: raw || null, verdict: null };
    }
    const verdict = classifyRevenueEvent(event);
    if (verdict.verified) return { status: raw, verdict };
    throw new RevenueNotProviderVerifiedError(verdict.reason, {
        label,
        id: event?.event_id ?? event?.externalId ?? null,
        amount: event?.amount ?? null,
        currency: event?.currency ?? null
    });
}

/** Verified vs unverified totals, so an audit never sums the system's own output. */
export function summarizeRevenueEvents(events = []) {
    const byCurrency = new Map();
    const reasons = {};
    let verified = 0;
    let unverified = 0;

    for (const event of events) {
        const verdict = classifyRevenueEvent(event);
        const amount = Number(event?.amount ?? 0) || 0;
        const currency = String(event?.currency || 'USD').toUpperCase();
        if (verdict.verified) verified += 1;
        else {
            unverified += 1;
            reasons[verdict.reason] = (reasons[verdict.reason] || 0) + 1;
        }
        const bucket = byCurrency.get(currency) || { currency, verified: 0, unverified: 0 };
        bucket[verdict.verified ? 'verified' : 'unverified'] += amount;
        byCurrency.set(currency, bucket);
    }

    return {
        events: events.length,
        verified,
        unverified,
        reasons,
        by_currency: [...byCurrency.values()]
    };
}
