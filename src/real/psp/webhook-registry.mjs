import path from 'node:path';

import { appendNdjson, readNdjson } from '../../sales/catalog.mjs';
import { getPostgresClient, postgresUrlFromEnv } from '../../data/postgres-store.mjs';

/**
 * Registry of webhooks we actually received and PayPal actually verified.
 *
 * `assertPSPWebhookExists()` used to accept any id longer than five characters,
 * so a proof that named a made-up capture id passed as "confirmed". This store
 * is the authority instead: only an id that appears in a webhook whose
 * signature PayPal returned SUCCESS for can confirm money.
 *
 * A file works on a host with a real disk. A serverless instance has no shared
 * filesystem, so `PSP_WEBHOOK_REGISTRY_URL` moves the registry to a durable
 * append-only endpoint; otherwise `registryStatus()` reports the store as not
 * durable and `/health` says so, rather than letting it look healthy while
 * every receipt dies with the instance.
 */

const SERVERLESS_ENV = ['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY'];

export function normalizeWebhookId(value) {
    return String(value ?? '').trim();
}

export function webhookRegistryFile(env = process.env) {
    const configured = normalizeWebhookId(env.PSP_WEBHOOK_REGISTRY_FILE);
    if (configured) return path.resolve(configured);
    return path.resolve('data/psp/verified-webhooks.ndjson');
}

export function isServerlessRuntime(env = process.env) {
    return SERVERLESS_ENV.some(name => Boolean(String(env?.[name] ?? '').trim()));
}

/**
 * The amount and currency PayPal verified in the webhook, or null when the
 * event carried none.
 *
 * This is the only number on the money path that the provider itself stated: a
 * revenue row's amount is what we recorded, not what arrived. It is persisted
 * with the receipt so a later bind or settlement can compare against it.
 */
function verifiedAmountFromPayPalEvent(evt) {
    const amount = evt?.resource?.amount ?? {};
    const value = Number(amount?.value);
    const currency = normalizeWebhookId(amount?.currency_code ?? amount?.currency).toUpperCase();
    if (!Number.isFinite(value) || value <= 0 || !currency) return null;
    return { amount: value, currency };
}

/** Which PayPal identifiers can name a received webhook. */
export function identifiersFromPayPalEvent(evt, transmissionId = '') {
    const resource = evt?.resource ?? {};
    const verified = verifiedAmountFromPayPalEvent(evt);
    return {
        provider: 'paypal',
        psp_id: normalizeWebhookId(resource?.id || resource?.transaction_id || resource?.capture_id),
        event_id: normalizeWebhookId(evt?.id),
        transmission_id: normalizeWebhookId(transmissionId),
        ...(verified ? { amount: verified.amount, currency: verified.currency } : {})
    };
}

export function entryMatchesId(entry, id) {
    const target = normalizeWebhookId(id);
    if (!target) return false;
    return [entry?.psp_id, entry?.event_id, entry?.transmission_id]
        .some(value => normalizeWebhookId(value) === target);
}

/** Parse a remote registry answer: array, `{webhooks}`, `{data}` or ndjson. */
export function parseRegistryEntries(text, contentType = '') {
    const body = String(text ?? '').trim();
    if (!body) return [];
    if (contentType.includes('json') || body.startsWith('[') || body.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(body);
        } catch {
            parsed = undefined; // ndjson that happens to start with a brace
        }
        if (Array.isArray(parsed)) return parsed;
        if (Array.isArray(parsed?.webhooks)) return parsed.webhooks;
        if (Array.isArray(parsed?.data)) return parsed.data;
        if (parsed && typeof parsed === 'object') return [parsed];
    }
    return body.split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));
}

function readEntries(file) {
    try {
        return readNdjson(file);
    } catch {
        // A corrupted registry must not read as a confirmation.
        return [];
    }
}

export function fileWebhookRegistry({ file = webhookRegistryFile(), env = process.env } = {}) {
    const serverless = isServerlessRuntime(env);
    return {
        kind: 'file',
        file,
        durable: !serverless,
        reason: serverless ? 'serverless_instance_has_no_shared_filesystem' : null,
        async record(entry) {
            const existing = readEntries(file);
            if (existing.some(row => entryMatchesId(row, entry.psp_id) && normalizeWebhookId(row.psp_id) === normalizeWebhookId(entry.psp_id))) {
                return { recorded: false, reason: 'already_recorded', entry };
            }
            appendNdjson(file, [entry]);
            return { recorded: true, entry };
        },
        async entries() {
            return readEntries(file);
        },
        async has(id) {
            return readEntries(file).some(row => entryMatchesId(row, id));
        }
    };
}

/**
 * An HTTP registry. `POST {webhooks:[entry]}` appends; `GET` returns the
 * registry as a JSON array, `{webhooks:[...]}` or ndjson. Optional bearer token.
 */
export function remoteWebhookRegistry({ url, token = '', fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
    if (!url) throw new Error('remoteWebhookRegistry requires a url');
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const signal = () => (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined);
    return {
        kind: 'remote',
        url,
        durable: true,
        reason: null,
        async record(entry) {
            const response = await fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ webhooks: [entry] }),
                signal: signal()
            });
            if (!response?.ok) {
                throw new Error(`webhook registry rejected the receipt (HTTP ${response?.status ?? 'unknown'})`);
            }
            return { recorded: true, entry };
        },
        async entries() {
            const response = await fetchImpl(url, { headers, signal: signal() });
            if (!response?.ok) {
                throw new Error(`webhook registry read failed (HTTP ${response?.status ?? 'unknown'})`);
            }
            const text = typeof response.text === 'function' ? await response.text() : '';
            return parseRegistryEntries(text, response.headers?.get?.('content-type') || '');
        },
        async has(id) {
            const rows = await this.entries();
            return rows.some(row => entryMatchesId(row, id));
        }
    };
}

export function postgresWebhookRegistry({ client = null, env = process.env } = {}) {
    const getClient = async () => client || await getPostgresClient(env);
    return {
        kind: 'postgres',
        durable: true,
        reason: null,
        target: 'postgres:webhook_receipts',
        async record(entry) {
            const conn = await getClient();
            const pspId = normalizeWebhookId(entry?.psp_id);
            if (!pspId) return { recorded: false, reason: 'no_provider_transaction_id', entry };
            const eventId = normalizeWebhookId(entry?.event_id) || null;
            const transmissionId = normalizeWebhookId(entry?.transmission_id) || null;
            const amountCents = Number.isFinite(Number(entry?.amount)) ? Math.round(Number(entry.amount) * 100) : null;
            const currency = entry?.currency ? String(entry.currency).trim().toUpperCase() : null;
            const verifiedAt = entry?.verified_at ? new Date(entry.verified_at).toISOString() : new Date().toISOString();
            const payload = { ...entry, psp_id: pspId, verified_at: verifiedAt };
            const result = await conn.query(
                `INSERT INTO webhook_receipts (psp_id, provider, event_id, transmission_id, amount_cents, currency, verified_at, payload)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::jsonb)
                 ON CONFLICT (psp_id) DO NOTHING
                 RETURNING psp_id`,
                [pspId, normalizeWebhookId(entry?.provider) || 'paypal', eventId, transmissionId, amountCents, currency, verifiedAt, JSON.stringify(payload)]
            );
            if (!result?.rows?.length) {
                return { recorded: false, reason: 'already_recorded', entry: payload };
            }
            return { recorded: true, entry: payload };
        },
        async entries() {
            const conn = await getClient();
            const result = await conn.query(
                `SELECT psp_id, provider, event_id, transmission_id, amount_cents, currency, verified_at, payload
                   FROM webhook_receipts
                  ORDER BY verified_at ASC`
            );
            return (result?.rows ?? []).map((row) => {
                const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
                const entry = { ...payload };
                entry.psp_id = row.psp_id;
                entry.provider = row.provider || entry.provider || 'paypal';
                entry.event_id = row.event_id ?? entry.event_id;
                entry.transmission_id = row.transmission_id ?? entry.transmission_id;
                if (row.amount_cents != null) entry.amount = Number(row.amount_cents) / 100;
                if (row.currency) entry.currency = row.currency;
                entry.verified_at = row.verified_at ? new Date(row.verified_at).toISOString() : entry.verified_at;
                return entry;
            });
        },
        async has(id) {
            const target = normalizeWebhookId(id);
            if (!target) return false;
            const conn = await getClient();
            const result = await conn.query(
                `SELECT 1 FROM webhook_receipts WHERE psp_id = $1 OR event_id = $1 OR transmission_id = $1 LIMIT 1`,
                [target]
            );
            return (result?.rows?.length || 0) > 0;
        }
    };
}

export function resolveWebhookRegistry({ env = process.env, fetchImpl } = {}) {
    if (normalizeWebhookId(env.PSP_WEBHOOK_REGISTRY_FILE)) {
        return fileWebhookRegistry({ env });
    }
    if (postgresUrlFromEnv(env)) {
        return postgresWebhookRegistry({ env });
    }
    const url = normalizeWebhookId(env.PSP_WEBHOOK_REGISTRY_URL);
    if (url) {
        return remoteWebhookRegistry({
            url,
            token: normalizeWebhookId(env.PSP_WEBHOOK_REGISTRY_TOKEN),
            fetchImpl
        });
    }
    return fileWebhookRegistry({ env });
}

export function registryStatus(store = resolveWebhookRegistry()) {
    return {
        kind: store?.kind ?? null,
        durable: store?.durable === true,
        target: store?.kind === 'remote'
          ? store.url
          : (store?.kind === 'postgres' ? (store.target ?? 'postgres:webhook_receipts') : (store?.file ?? null)),
        reason: store?.reason ?? null
    };
}

/**
 * Record one SUCCESS-verified webhook. A receipt without a provider
 * transaction id is refused: it could never confirm money.
 */
export async function recordVerifiedWebhook(record, { registry } = {}) {
    const pspId = normalizeWebhookId(record?.psp_id);
    if (!pspId) {
        return { recorded: false, reason: 'no_provider_transaction_id' };
    }
    const store = registry ?? resolveWebhookRegistry();
    return store.record({
        ...record,
        psp_id: pspId,
        provider: normalizeWebhookId(record?.provider) || 'paypal',
        verified_at: record?.verified_at ?? new Date().toISOString()
    });
}

/** The receipt a provider id names, or null. Errors propagate: a registry that
 * cannot be read has not confirmed anything. */
export async function findVerifiedWebhook(id, { registry } = {}) {
    const target = normalizeWebhookId(id);
    if (!target) return null;
    const store = registry ?? resolveWebhookRegistry();
    const rows = await store.entries();
    return rows.find(row => entryMatchesId(row, target)) ?? null;
}

export async function isRegisteredWebhookId(id, { registry } = {}) {
    const target = normalizeWebhookId(id);
    if (!target) return false;
    const store = registry ?? resolveWebhookRegistry();
    return store.has(target);
}
