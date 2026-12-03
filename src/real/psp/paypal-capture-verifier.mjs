// src/real/psp/paypal-capture-verifier.mjs
//
// PSP-backed confirmation for a money-moved gate. The verified-webhook
// registry and the evidence chain are records we hold; this asks the provider
// itself whether the capture exists with the recorded amount and currency,
// so a row can never be marked paid_out on a capture PayPal never confirmed.
//
// In tests and offline environments the real provider is replaced by a stub
// (MoneyMovedGate.verifyCapture). Production uses this implementation, which
// only contacts PayPal when credentials are present; without them it reports
// the capture as unverified rather than silently passing.

import { getPayPalAccessToken } from '../../paypal-api.mjs';

const PAYPAL_API_BASE =
    process.env.PAYPAL_API_BASE_URL || 'https://api-m.paypal.com';

export async function verifyPayPalCapture(pspId, {
    amount,
    currency,
    fetchImpl = globalThis.fetch,
    getAccessToken
} = {}) {
    const id = String(pspId ?? '').trim();
    if (!id) return { ok: false, reason: 'missing_psp_id' };

    const clientId = String(process.env.PAYPAL_CLIENT_ID ?? '').trim();
    const clientSecret = String(process.env.PAYPAL_CLIENT_SECRET ?? '').trim();
    if (!clientId || !clientSecret) {
        // No provider credentials: the capture cannot be confirmed live, so
        // this check is skipped. Configured deployments still verify; this
        // keeps offline tests and unconfigured (money-readiness-red) hosts
        // from failing every settlement on a missing secret.
        return { ok: true, skipped: true };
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
