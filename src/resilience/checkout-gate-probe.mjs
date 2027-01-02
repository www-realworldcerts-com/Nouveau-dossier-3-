/**
 * Deployed checkout-gate probe.
 *
 * A deployment whose replay protection is not durable answers 503 on every
 * checkout order creation before PayPal is called, so the store takes no money
 * while the loop, the heartbeat and the deployment all look alive. Only the
 * deployment knows its own gate, so `/health`'s `config.checkout_attempts` is
 * read directly instead of inferring the verdict from the runner's
 * environment.
 *
 * The same response carries `money_readiness`, the deployment's own verdict on
 * whether it can complete a paid order (quote key, PayPal order-create and
 * capture credentials, fulfillment and Resend). It is reported separately from
 * the gate so a deployment that answers checkouts but cannot finish them is not
 * mistaken for a sellable one.
 *
 * It is read-only: one GET, no credentials, no money movement.
 */

import { normalizeDeadLetterOldestAgeHours } from '../financial/paypal-webhook-dead-letter.mjs';

export function resolveCheckoutGateUrl({ flag = null, env = process.env } = {}) {
    const explicit = String(flag ?? '').trim();
    if (explicit) return explicit;
    const configured = String(env.CHECKOUT_HEALTH_URL ?? '').trim();
    if (configured) return configured;
    const origin = String(env.APP_ORIGIN ?? '').trim();
    if (origin) return `${origin.replace(/\/+$/, '')}/health`;
    return null;
}

function readWebhookMetrics(body) {
    const metrics = body?.paypal_webhook_metrics ?? null;
    const reported = metrics?.available === true;
    const failedRevocations = {};
    if (reported && metrics.revoke_failed && typeof metrics.revoke_failed === 'object') {
        for (const [reason, value] of Object.entries(metrics.revoke_failed)) {
            const count = Number(value);
            if (Number.isFinite(count) && count > 0) failedRevocations[reason] = count;
        }
    }
    const alertFailed = reported ? Number(metrics.alert?.failed ?? 0) : 0;
    return {
        reported,
        revoke_failed: failedRevocations,
        alert_failed: Number.isFinite(alertFailed) && alertFailed > 0 ? alertFailed : 0
    };
}

// Return the pending and stuck counts, or null when they are unknown. A
// deployment that cannot read the dead-letter table reports `available: false`,
// and a missing or unreadable field is just as unknown as a failed request.
function readDeadLetters(body) {
    const candidate = body?.paypal_webhook_dead_letters;
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        return { available: true, pending: Math.max(0, Math.floor(candidate)), stuck: 0, last_retry_at: null, oldest_age_hours: null, error: null };
    }
    if (candidate && typeof candidate === 'object' && candidate.available !== false) {
        const pending = Number(candidate.pending);
        const stuck = Number(candidate.stuck ?? 0);
        const oldestAge = normalizeDeadLetterOldestAgeHours(candidate.oldest_age_hours);
        if (candidate.pending != null && Number.isFinite(pending) && Number.isFinite(stuck)) {
            const states = (value) => Array.isArray(value)
                ? value.filter((name) => typeof name === 'string')
                : null;
            const failedStates = {
                escalation_alert_failed_states: states(candidate.escalation_alert_failed_states),
                stuck_alert_failed_states: states(candidate.stuck_alert_failed_states),
                backlog_alert_failed_states: states(candidate.backlog_alert_failed_states),
                cleanup_alert_failed_states: states(candidate.cleanup_alert_failed_states),
                audit_gap_alert_failed_states: states(candidate.audit_gap_alert_failed_states),
                requeued_failed_alert_failed_states: states(candidate.requeued_failed_alert_failed_states)
            };
            for (const key of Object.keys(failedStates)) {
                if (failedStates[key] == null) delete failedStates[key];
            }
            const backoffFields = {};
            if (candidate.waiting_on_backoff != null) {
                const w = Number(candidate.waiting_on_backoff);
                if (Number.isFinite(w)) backoffFields.waiting_on_backoff = Math.max(0, Math.floor(w));
            }
            if (typeof candidate.next_retry_at === 'string') backoffFields.next_retry_at = candidate.next_retry_at;
            return {
                available: true,
                pending: Math.max(0, Math.floor(pending)),
                stuck: Math.max(0, Math.floor(stuck)),
                last_retry_at: typeof candidate.last_retry_at === 'string' ? candidate.last_retry_at : null,
                oldest_age_hours: oldestAge,
                ...failedStates,
                ...backoffFields,
                error: null
            };
        }
    }
    return null;
}

/**
 * Read the deployed gate. `reported` is false when the response carries no
 * gate verdict, so a 404, an HTML page or a partial body can never be read as
 * an open gate.
 */
export async function probeCheckoutGate(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
    const unreadMoney = { reported: false, can_take_paid_order: false, missing: [] };
    const unreadWebhookMetrics = { reported: false, revoke_failed: {}, alert_failed: 0 };
    const unread = (target, error) => ({
        url: target,
        status: null,
        reported: false,
        blocks: false,
        block_reason: null,
        replay_protection: null,
        money: unreadMoney,
        webhookMetrics: unreadWebhookMetrics,
        deadLetters: null,
        error
    });

    let target;
    try {
        target = new URL(url).toString();
    } catch {
        return unread(String(url), `invalid URL: ${url}`);
    }

    try {
        const response = await fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs) });
        const body = await response.json().catch(() => null);
        const attempts = body?.config?.checkout_attempts ?? null;
        const money = body?.money_readiness ?? null;
        return {
            url: target,
            status: response.status,
            reported: typeof attempts?.blocks_checkout === 'boolean',
            blocks: attempts?.blocks_checkout === true,
            block_reason: attempts?.block_reason ?? null,
            replay_protection: attempts?.replay_protection ?? null,
            money: {
                reported: typeof money?.can_take_paid_order === 'boolean',
                can_take_paid_order: money?.can_take_paid_order === true,
                missing: Array.isArray(money?.missing) ? money.missing : []
            },
            webhookMetrics: readWebhookMetrics(body),
            deadLetters: readDeadLetters(body),
            error: null
        };
    } catch (error) {
        return unread(target, error?.message ?? String(error));
    }
}

export default probeCheckoutGate;
