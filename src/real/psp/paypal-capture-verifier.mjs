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

export async function verifyPayPalCapture(pspId, {
    amount,
    currency,
    fetchImpl = globalThis.fetch,
    getAccessToken,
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

    let response;
    try {
        response = await fetchImpl(`${PAYPAL_API_BASE}/v2/payments/captures/${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            }
        });
    } catch (err) {
        throw new Error(`paypal_capture_unreachable: ${err?.message ?? err}`);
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

    if (captureStatus && captureStatus !== 'COMPLETED') {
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

    return {
        ok: true,
        amount: Number.isFinite(captureAmount) ? captureAmount : Number(amount),
        currency: captureCurrency || String(currency ?? '').toUpperCase(),
        status: captureStatus || 'COMPLETED'
    };
}
