// src/real/psp/paypal-capture-verifier.mjs
//
// PSP-backed confirmation for a money-moved gate. The verified-webhook
// registry and the evidence chain are records we hold; this asks the provider
// itself whether the capture exists with the recorded amount and currency,
// so a row can never be marked paid_out on a capture PayPal never confirmed.
//
// In tests and offline environments the real provider is replaced by a stub
// (MoneyMovedGate.verifyCapture). Production uses this implementation.
//
// Missing credentials are not a pass. A deployment that lost its PayPal
// secrets used to keep settling every capture on stored proof while this check
// quietly disappeared, so an absent configuration now refuses the capture.
// Skipping is a deliberate act: the operator sets
// `MONEY_GATE_ALLOW_UNVERIFIED_PSP=1`, and even then the result says the
// provider was never asked, so the gate can record and report the skip.
//
// The request itself goes through `paypalRequest` in `paypal-api.mjs`: the
// timeout, the bounded retry with backoff and the `retry-after` handling are
// one policy for every PayPal call, not a second copy here. Going through it
// also gets this check the token refresh on a 401 and the shared circuit
// breaker in front of a provider that keeps failing, and it keeps the
// settlement cycle from stalling behind a hung socket.

import {
    getPayPalAccessToken,
    getPayPalHttpTimeoutMs,
    getPayPalRetryAttempts,
    paypalRequest
} from '../../paypal-api.mjs';

/** The acknowledgement that allows a capture to be paid without the provider check. */
export const PSP_UNVERIFIED_SKIP_ENV = 'MONEY_GATE_ALLOW_UNVERIFIED_PSP';

/**
 * The settlement budget for one capture check.
 *
 * The shared policy allows a 10s timeout and three attempts — about thirty
 * seconds on a provider that hangs — which is a fine budget for a report and
 * too long for this call: the gate awaits it before any money moves, and every
 * settlement behind it waits too. Two attempts of five seconds each report a
 * hang in about ten seconds, still with one retry for a transient failure. An
 * operator who lowers `PAYPAL_HTTP_TIMEOUT_MS` or `PAYPAL_HTTP_RETRY_ATTEMPTS`
 * still lowers this call: these are ceilings, not overrides.
 */
export const CAPTURE_VERIFY_TIMEOUT_MS = 5000;
export const CAPTURE_VERIFY_ATTEMPTS = 2;

/**
 * The statuses `paypalRequest` retries. A request that failed with one of
 * these after its retries is a provider that could not be reached, not an
 * answer about the capture.
 */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function envFlag(value) {
    return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

/** One `{ value, currency_code }` money amount, or null when it is absent. */
function readAmount(node) {
    if (node == null) return null;
    const value = Number(node?.value ?? node);
    if (!Number.isFinite(value)) return null;
    const currency = node?.currency_code ?? node?.currency ?? null;
    return { value, currency: currency ? String(currency).toUpperCase() : null };
}

/**
 * How much of a capture PayPal says came back, or why that cannot be read.
 *
 * A refunded capture is still `COMPLETED` at its full amount, and a capture
 * refunded days after the sale can stay `COMPLETED` with the amount in
 * `seller_receivable_breakdown.total_refunded_amount`, so the paid-out amount
 * alone cannot tell a sale from a sale that was returned. A `REFUNDED` capture
 * that states no amount came back in full; a `PARTIALLY_REFUNDED` one that
 * states no amount is refused because a guess would be wrong in one direction
 * or the other.
 */
function refundedAmountOf(json, { gross, currency }) {
    const status = String(json?.status ?? '').toUpperCase();
    const breakdown = json?.seller_receivable_breakdown ?? {};
    const stated = readAmount(breakdown.total_refunded_amount)
        ?? readAmount(json?.total_refunded_amount)
        ?? readAmount(breakdown.refunded_amount);
    if (stated) {
        if (stated.value < 0) return { ok: false, reason: 'refund_amount_invalid' };
        if (stated.currency && currency && stated.currency !== currency) {
            return { ok: false, reason: 'refund_currency_mismatch', refunded_currency: stated.currency };
        }
        return { ok: true, amount: stated.value, currency: stated.currency ?? null };
    }
    if (status === 'REFUNDED') {
        const value = Math.abs(Number(gross));
        return Number.isFinite(value)
            ? { ok: true, amount: value, currency: null }
            : { ok: false, reason: 'refund_amount_missing' };
    }
    if (status === 'PARTIALLY_REFUNDED') return { ok: false, reason: 'refund_amount_missing' };
    return { ok: true, amount: 0, currency: null };
}

export async function verifyPayPalCapture(pspId, {
    amount,
    currency,
    env = process.env,
    getAccessToken = getPayPalAccessToken,
    request = paypalRequest
} = {}) {
    const id = String(pspId ?? '').trim();
    if (!id) return { ok: false, reason: 'missing_psp_id' };

    const clientId = String(env.PAYPAL_CLIENT_ID ?? '').trim();
    const clientSecret = String(env.PAYPAL_CLIENT_SECRET ?? '').trim();
    if (!clientId || !clientSecret) {
        // Without credentials the capture cannot be confirmed at all. Only an
        // explicit acknowledgement turns that into a skip, and the result
        // still says so, so the caller reports it instead of reading it as a
        // provider-confirmed capture.
        const reason = clientId
            ? 'paypal_client_secret_missing'
            : 'paypal_client_id_missing';
        if (!envFlag(env[PSP_UNVERIFIED_SKIP_ENV])) {
            return { ok: false, reason: 'psp_not_configured', detail: reason };
        }
        return { ok: true, skipped: true, reason: 'psp_not_configured', detail: reason };
    }

    let token;
    try {
        token = getAccessToken
            ? await getAccessToken()
            : await getPayPalAccessToken();
    } catch (err) {
        throw new Error(`paypal_token_unavailable: ${err?.message ?? err}`);
    }

    let json;
    const url = `/v2/payments/captures/${encodeURIComponent(id)}`;
    // The same policy, with the settlement budget on top: a hang is refused
    // in seconds rather than after the shared thirty-second ceiling.
    const timeoutMs = Math.min(CAPTURE_VERIFY_TIMEOUT_MS, getPayPalHttpTimeoutMs());
    const retryAttempts = Math.min(CAPTURE_VERIFY_ATTEMPTS, getPayPalRetryAttempts());
    try {
        json = await request(url, { token, timeoutMs, retryAttempts });
    } catch (err) {
        const status = Number(err?.status);
        if (Number.isFinite(status) && status > 0) {
            // A status the shared policy retried and then gave up on means
            // the provider could not be reached; any other status is an
            // answer that the capture is not there (404) or not ours to read,
            // which is the not-found refusal this verifier returned before.
            if (RETRYABLE_STATUSES.has(status)) {
                throw new Error(`paypal_capture_unreachable: HTTP ${status}`);
            }
            return { ok: false, reason: `capture_not_found (HTTP ${status})`, status };
        }
        // A hung provider aborts on the timeout and lands here, so the
        // attempt is reported rather than holding the settlement cycle.
        throw new Error(`paypal_capture_unreachable: ${err?.message ?? err}`);
    }

    // `paypalRequest` parses a JSON body and hands back text for anything
    // else, so a proxy that dropped the content type still parses here.
    if (typeof json === 'string') {
        try {
            json = JSON.parse(json);
        } catch (err) {
            throw new Error(`paypal_capture_unparseable: ${err?.message ?? err}`);
        }
    }

    const captureAmount = Number(json?.amount?.value);
    const captureCurrency = String(json?.amount?.currency_code ?? '').toUpperCase();
    const captureStatus = String(json?.status ?? '').toUpperCase();

    // A refunded capture is still money that moved, and how much came back is
    // read below; any other status means the money never left.
    if (captureStatus && captureStatus !== 'COMPLETED'
        && captureStatus !== 'REFUNDED' && captureStatus !== 'PARTIALLY_REFUNDED') {
        return {
            ok: false,
            reason: `capture_not_completed (${captureStatus})`,
            amount: Number.isFinite(captureAmount) ? captureAmount : null,
            currency: captureCurrency || null,
            status: captureStatus
        };
    }
    if (Number.isFinite(captureAmount) && captureAmount !== Number(amount)) {
        return {
            ok: false,
            reason: 'amount_mismatch',
            amount: captureAmount,
            currency: captureCurrency || null,
            status: captureStatus
        };
    }
    if (captureCurrency && captureCurrency !== String(currency ?? '').toUpperCase()) {
        return {
            ok: false,
            reason: 'currency_mismatch',
            amount: captureAmount,
            currency: captureCurrency,
            status: captureStatus
        };
    }

    const money = captureCurrency || String(currency ?? '').toUpperCase();
    const refunded = refundedAmountOf(json, {
        gross: Number.isFinite(captureAmount) ? captureAmount : amount,
        currency: money
    });
    if (!refunded.ok) {
        return {
            ok: false,
            reason: refunded.reason,
            amount: captureAmount,
            currency: money,
            refunded_currency: refunded.refunded_currency ?? null,
            status: captureStatus
        };
    }

    return {
        ok: true,
        amount: Number.isFinite(captureAmount) ? captureAmount : Number(amount),
        currency: money,
        refunded_amount: refunded.amount,
        status: captureStatus || 'COMPLETED'
    };
}
