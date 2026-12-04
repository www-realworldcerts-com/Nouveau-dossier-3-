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

import { getPayPalAccessToken } from '../../paypal-api.mjs';

/** The acknowledgement that allows a capture to be paid without the provider check. */
export const PSP_UNVERIFIED_SKIP_ENV = 'MONEY_GATE_ALLOW_UNVERIFIED_PSP';

const PAYPAL_API_BASE =
    process.env.PAYPAL_API_BASE_URL || 'https://api-m.paypal.com';

function envFlag(value) {
    return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * The request timeout, the same env var and floor `paypal-api.mjs` uses.
 *
 * A capture that never answers must not hold the settlement cycle: the gate
 * awaits this call before any money moves, and a socket that hangs would stop
 * every settlement behind it.
 */
function getHttpTimeoutMs(env) {
    const ms = Number(env.PAYPAL_HTTP_TIMEOUT_MS ?? '10000');
    if (!ms || Number.isNaN(ms) || ms < 1000) return 10000;
    return ms;
}

/** How many times a failed request is attempted, matching `paypal-api.mjs`. */
function getRetryAttempts(env) {
    return Math.max(1, Math.floor(Number(env.PAYPAL_HTTP_RETRY_ATTEMPTS ?? '3')));
}

/** The backoff seed, matching `paypal-api.mjs` and its floor. */
function getRetryBaseDelayMs(env) {
    const ms = Math.floor(Number(env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS ?? '400'));
    return Number.isFinite(ms) && ms >= 50 ? ms : 400;
}

function retryDelayMs(attempt, baseDelayMs) {
    return Math.floor(baseDelayMs * 2 ** (attempt - 1) + Math.random() * 200);
}

/** A provider's `retry-after`, in milliseconds, when it sends a whole number. */
function retryAfterMs(response) {
    const raw = response?.headers?.get?.('retry-after') ?? null;
    return raw && /^[0-9]+$/.test(String(raw).trim()) ? Number(raw) * 1000 : null;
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
    fetchImpl = globalThis.fetch,
    getAccessToken,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    env = process.env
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

    const maxAttempts = getRetryAttempts(env);
    const baseDelayMs = getRetryBaseDelayMs(env);
    const timeoutMs = getHttpTimeoutMs(env);
    const retryable = new Set([429, 500, 502, 503, 504]);
    const url = `${PAYPAL_API_BASE}/v2/payments/captures/${encodeURIComponent(id)}`;

    let response = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            response = await fetchImpl(url, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                signal: controller.signal
            });
        } catch (err) {
            // A hung provider aborts on the timeout and lands here, so the
            // attempt is abandoned and retried a bounded number of times
            // rather than holding the settlement cycle forever.
            response = null;
            if (attempt >= maxAttempts) {
                throw new Error(`paypal_capture_unreachable: ${err?.message ?? err}`);
            }
            await sleep(retryDelayMs(attempt, baseDelayMs));
            continue;
        } finally {
            clearTimeout(timer);
        }

        if (response.ok) break;

        const status = Number(response.status);
        if (!retryable.has(status)) break;
        if (attempt >= maxAttempts) {
            // Every attempt met a transient provider error, so the capture's
            // state is unknown rather than absent.
            throw new Error(`paypal_capture_unreachable: HTTP ${status}`);
        }
        const after = retryAfterMs(response);
        await sleep(after != null ? after : retryDelayMs(attempt, baseDelayMs));
        response = null;
    }

    if (!response || !response.ok) {
        const status = response?.status ?? 'unknown';
        return { ok: false, reason: `capture_not_found (HTTP ${status})`, status };
    }

    let json;
    try {
        json = await response.json();
    } catch (err) {
        throw new Error(`paypal_capture_unparseable: ${err?.message ?? err}`);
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
