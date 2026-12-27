import { CircuitBreaker } from "./swarm/circuit-breakers.mjs";

const PAYPAL_API_BASE =
  process.env.PAYPAL_API_BASE_URL || "https://api-m.paypal.com";

const globalCircuitBreaker = new CircuitBreaker(5, 60000);

// Access tokens are valid for hours; fetching one per request burns rate limit
// and invites 401 spikes. Cache per credential/base URL and refresh early.
const tokenCache = new Map();
const TOKEN_REFRESH_SAFETY_MS = 60000;

function tokenCacheKey(clientId) {
  return `${PAYPAL_API_BASE}|${clientId}`;
}

function isPlaceholderValue(value) {
  if (value == null) return true;
  const v = String(value).trim();
  if (!v) return true;
  if (/^\s*<\s*YOUR_[A-Z0-9_]+\s*>\s*$/i.test(v)) return true;
  if (/^\s*YOUR_[A-Z0-9_]+\s*$/i.test(v)) return true;
  if (/^\s*(REPLACE_ME|CHANGEME|TODO)\s*$/i.test(v)) return true;
  return false;
}

function getEnvOrThrow(name) {
  const v = process.env[name];
  if (v == null || String(v).trim() === "") throw new Error(`Missing required env var: ${name}`);
  if (isPlaceholderValue(v)) throw new Error(`Missing required env var: ${name}`);
  return v;
}

/**
 * The shared request timeout, and the ceiling for a caller with a tighter
 * budget (the settlement capture check passes a shorter one per request).
 */
export function getPayPalHttpTimeoutMs() {
  const ms = Number(process.env.PAYPAL_HTTP_TIMEOUT_MS ?? "10000");
  if (!ms || Number.isNaN(ms) || ms < 1000) return 10000;
  return ms;
}

/** How many times a retryable failure is attempted before the call fails. */
export function getPayPalRetryAttempts() {
  const attempts = Math.max(1, Math.floor(Number(process.env.PAYPAL_HTTP_RETRY_ATTEMPTS ?? "3")));
  return Number.isFinite(attempts) ? attempts : 3;
}

/** The backoff seed for a retried request. */
export function getPayPalRetryBaseDelayMs() {
  const ms = Math.floor(Number(process.env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS ?? "400"));
  return Number.isFinite(ms) && ms >= 50 ? ms : 400;
}

function base64BasicAuth(clientId, clientSecret) {
  const token = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

export async function getPayPalAccessToken({ forceRefresh = false } = {}) {
  const clientId = getEnvOrThrow("PAYPAL_CLIENT_ID");
  const clientSecret = getEnvOrThrow("PAYPAL_CLIENT_SECRET");
  const cacheKey = tokenCacheKey(clientId);
  const cached = tokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.token;
  const live = String(process.env.SWARM_LIVE ?? "false").toLowerCase() === "true";
  const paypalMode = String(process.env.PAYPAL_MODE ?? "live").toLowerCase();
  const paypalBase = String(process.env.PAYPAL_API_BASE_URL ?? "").toLowerCase();
  if (live && (paypalMode === "sandbox" || paypalBase.includes("sandbox.paypal.com"))) {
    throw new Error("LIVE MODE NOT GUARANTEED (PayPal sandbox configured)");
  }
  if (live && String(process.env.NO_PLATFORM_WALLET ?? "").toLowerCase() !== "true") {
    throw new Error("LIVE MODE NOT GUARANTEED (NO_PLATFORM_WALLET not true)");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getPayPalHttpTimeoutMs());
  let res;
  try {
    res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: base64BasicAuth(clientId, clientSecret),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials",
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`PayPal token request failed (${res.status}): ${text}`);
  }

  const json = await res.json();
  if (!json?.access_token) throw new Error("PayPal token response missing access_token");
  const expiresInMs = Number(json.expires_in) > 0 ? Number(json.expires_in) * 1000 : 300000;
  tokenCache.set(cacheKey, {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(0, expiresInMs - TOKEN_REFRESH_SAFETY_MS)
  });
  return json.access_token;
}

/** Drop a cached token (credential rotation, tests). */
export function clearPayPalTokenCache() {
  tokenCache.clear();
}

function paypalErrorMessage(status, method, path, text) {
  let name = null;
  let debugId = null;
  try {
    const parsed = JSON.parse(text);
    name = parsed?.name ?? null;
    debugId = parsed?.debug_id ?? null;
  } catch { /* non-JSON error body */ }
  const parts = [`PayPal request failed (${status}) ${method} ${path}`];
  if (name) parts.push(`[${name}]`);
  if (debugId) parts.push(`debug_id=${debugId}`);
  return `${parts.join(" ")}: ${text}`;
}

/**
 * One PayPal request behind the shared retry policy and circuit breaker.
 *
 * `timeoutMs`, `retryAttempts` and `retryBaseDelayMs` override the env-tuned
 * defaults for one call: a caller whose budget is tighter than the shared
 * 10s × 3 (the settlement capture check) bounds itself without changing the
 * policy every other PayPal call uses.
 */
export async function paypalRequest(path, {
  method = "GET",
  token,
  headers,
  body,
  timeoutMs,
  retryAttempts,
  retryBaseDelayMs
} = {}) {
  return globalCircuitBreaker.call("paypal_api", async () => {
    const requestedAttempts = Math.floor(Number(retryAttempts ?? getPayPalRetryAttempts()));
    const maxAttempts = Number.isFinite(requestedAttempts) && requestedAttempts > 0 ? requestedAttempts : 1;
    const requestedBase = Math.floor(Number(retryBaseDelayMs ?? getPayPalRetryBaseDelayMs()));
    const baseDelayMs = Number.isFinite(requestedBase) && requestedBase >= 50 ? requestedBase : 400;
    const requestTimeoutMs = Number(timeoutMs) >= 1000 ? Number(timeoutMs) : getPayPalHttpTimeoutMs();
    const retryable = new Set([429, 500, 502, 503, 504]);

    let lastErr = null;
    let authRetried = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
      let res;
      try {
        res = await fetch(`${PAYPAL_API_BASE}${path}`, {
          method,
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(headers ?? {})
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal
        });
      } catch (e) {
        lastErr = e;
        if (attempt >= maxAttempts) throw e;
        const delayMs = Math.floor(baseDelayMs * 2 ** (attempt - 1) + Math.random() * 200);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      } finally {
        clearTimeout(timeout);
      }

      if (!res.ok) {
        const status = Number(res.status);
        const text = await res.text().catch(() => "");

        // A 401 usually means the cached token expired early. Refresh once and
        // repeat the request without consuming a normal retry.
        if (status === 401 && token && !authRetried) {
          authRetried = true;
          try {
            token = await getPayPalAccessToken({ forceRefresh: true });
            attempt -= 1;
            continue;
          } catch { /* fall through to the original error */ }
        }

        const err = new Error(paypalErrorMessage(status, method, path, text));
        // The status, so a caller can tell an answer about the resource (a
        // 404 is not there) from a provider it could not reach (a retried
        // 5xx) without parsing the message.
        err.status = status;
        err.paypalPath = path;
        lastErr = err;

        const retryAfter = res.headers.get("retry-after");
        const retryAfterMs = retryAfter && /^[0-9]+$/.test(String(retryAfter).trim()) ? Number(retryAfter) * 1000 : null;

        if (attempt < maxAttempts && retryable.has(status)) {
          const delayMs = retryAfterMs != null ? retryAfterMs : Math.floor(baseDelayMs * 2 ** (attempt - 1) + Math.random() * 200);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }

      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("application/json")) return res.json();
      return res.text();
    }

    throw lastErr ?? new Error(`PayPal request failed: ${method} ${path}`);
  });
}

export function extractPayPalWebhookHeaders(reqHeaders) {
  const headers = reqHeaders ?? {};
  const get = (name) => {
    const target = String(name).toLowerCase();
    for (const k of Object.keys(headers)) {
      if (String(k).toLowerCase() === target) return headers[k];
    }
    return null;
  };

  const transmissionId = get("paypal-transmission-id");
  const transmissionTime = get("paypal-transmission-time");
  const transmissionSig = get("paypal-transmission-sig");
  const certUrl = get("paypal-cert-url");
  const authAlgo = get("paypal-auth-algo");

  return { transmissionId, transmissionTime, transmissionSig, certUrl, authAlgo };
}

function assertPayPalCertificateUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    throw new Error('Invalid PayPal certificate URL');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !(host === 'paypal.com' || host.endsWith('.paypal.com'))) {
    throw new Error(`Invalid PayPal certificate URL host: ${host || 'missing'}`);
  }
}

export async function verifyPayPalWebhookSignature({
  webhookId,
  headers,
  rawBody,
  webhookEvent
}) {
  assertPayPalCertificateUrl(headers?.certUrl);
  const token = await getPayPalAccessToken();
  const evt = webhookEvent ?? (() => {
    try {
      return JSON.parse(rawBody);
    } catch {
      throw new Error("Invalid JSON webhook body");
    }
  })();
  const body = {
    auth_algo: headers.authAlgo,
    cert_url: headers.certUrl,
    transmission_id: headers.transmissionId,
    transmission_sig: headers.transmissionSig,
    transmission_time: headers.transmissionTime,
    webhook_id: webhookId,
    webhook_event: evt
  };

  const result = await paypalRequest("/v1/notifications/verify-webhook-signature", {
    method: "POST",
    token,
    body
  });

  return result;
}

export async function getPayoutBatchDetails(batchId) {
  const token = await getPayPalAccessToken();
  return paypalRequest(`/v1/payments/payouts/${encodeURIComponent(batchId)}`, { token });
}

export async function createPayPalPayoutBatch({ senderBatchId, items, emailSubject, emailMessage } = {}) {
  const token = await getPayPalAccessToken();
  const body = {
    sender_batch_header: {
      sender_batch_id: String(senderBatchId ?? ""),
      ...(emailSubject ? { email_subject: String(emailSubject) } : {}),
      ...(emailMessage ? { email_message: String(emailMessage) } : {})
    },
    items: Array.isArray(items) ? items : []
  };
  return paypalRequest("/v1/payments/payouts", { method: "POST", token, body });
}

export async function refundPayPalCapture(captureId, { amount = null, currency = 'USD', noteToPayer = null } = {}) {
  const id = String(captureId ?? '').trim();
  if (!id) throw new Error('Missing PayPal capture id');
  const token = await getPayPalAccessToken();
  const body = {};
  if (amount != null && currency) {
    body.amount = { value: Number(amount).toFixed(2), currency_code: String(currency).toUpperCase() };
  }
  if (noteToPayer) body.note_to_payer = String(noteToPayer).slice(0, 255);
  return paypalRequest(`/v2/payments/captures/${encodeURIComponent(id)}/refund`, {
    method: 'POST',
    token,
    body: Object.keys(body).length ? body : undefined
  });
}

export async function getPayPalOrderDetails(orderId) {
  const id = String(orderId ?? "").trim();
  if (!id) throw new Error("Missing PayPal order id");
  const token = await getPayPalAccessToken();
  return paypalRequest(`/v2/checkout/orders/${encodeURIComponent(id)}`, { token });
}

const MAX_TRANSACTION_SEARCH_PAGES = 100;
const MAX_DISPUTE_LIST_PAGES = 50;

async function fetchTransactionWindow({ token, startDate, endDate, transactionId, fields, pageSize }) {
  const base = new URLSearchParams();
  base.append('start_date', startDate);
  base.append('end_date', endDate);
  if (transactionId) base.append('transaction_id', transactionId);
  if (fields) base.append('fields', fields);

  const details = [];
  let first = null;
  for (let page = 1; page <= MAX_TRANSACTION_SEARCH_PAGES; page += 1) {
    const params = new URLSearchParams(base);
    params.append('page_size', String(pageSize));
    params.append('page', String(page));
    const result = await paypalRequest(`/v1/reporting/transactions?${params.toString()}`, { token });
    if (!first) first = result;
    const rows = Array.isArray(result?.transaction_details) ? result.transaction_details : [];
    details.push(...rows);
    if (rows.length === 0) return { first, details, capped: false };
    const totalPages = Number(result?.total_pages);
    const hasMore = Number.isFinite(totalPages) && totalPages > 0
      ? page < totalPages
      : rows.length >= pageSize;
    if (!hasMore) return { first, details, capped: false };
  }
  return { first, details, capped: true };
}

export async function searchTransactions({ startDate, endDate, transactionId, fields, pageSize = 100 } = {}) {
  const token = await getPayPalAccessToken();
  // Default to last 30 days if not provided (required by API usually, but let's see)
  // Format: YYYY-MM-DDTHH:mm:ss.SSSZ
  if (!startDate) {
     const d = new Date();
     d.setDate(d.getDate() - 30);
     startDate = d.toISOString();
  }
  if (!endDate) {
     endDate = new Date().toISOString();
  }

  // The API returns one page at a time. Read every page so a busy window
  // cannot drop rows past the first page. If a window still reaches the page
  // cap, split it in half and fetch both halves instead of failing.
  const collect = async (from, to) => {
    const result = await fetchTransactionWindow({
      token,
      startDate: from,
      endDate: to,
      transactionId,
      fields,
      pageSize
    });
    if (!result.capped) return result;
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs - fromMs < 2) {
      throw new Error(
        `PayPal transaction search has more than ${MAX_TRANSACTION_SEARCH_PAGES} pages ` +
        `(${MAX_TRANSACTION_SEARCH_PAGES * pageSize} records) in a window that cannot be split further`
      );
    }
    const midMs = Math.floor((fromMs + toMs) / 2);
    const left = await collect(from, new Date(midMs).toISOString());
    const right = await collect(new Date(midMs + 1).toISOString(), to);
    return { first: left.first, details: [...left.details, ...right.details] };
  };
  const { first, details } = await collect(startDate, endDate);
  return { ...first, transaction_details: details };
}

async function fetchDisputeWindow({ token, startTime, updateTimeAfter, updateTimeBefore, pageSize }) {
  const base = new URLSearchParams();
  if (startTime) base.append('start_time', startTime);
  if (updateTimeAfter) base.append('update_time_after', updateTimeAfter);
  if (updateTimeBefore) base.append('update_time_before', updateTimeBefore);
  if (pageSize) base.append('page_size', String(pageSize));

  const items = [];
  let first = null;
  for (let page = 1; page <= MAX_DISPUTE_LIST_PAGES; page += 1) {
    const params = new URLSearchParams(base);
    params.append('page', String(page));
    const result = await paypalRequest(`/v1/customer/disputes?${params.toString()}`, { token });
    if (!first) first = result;
    const rows = Array.isArray(result?.items) ? result.items : [];
    items.push(...rows);
    if (rows.length === 0) return { first, items, capped: false };
    const links = Array.isArray(result?.links) ? result.links : [];
    const hasNext = links.some((link) => String(link?.rel ?? '').toLowerCase() === 'next');
    if (!hasNext) return { first, items, capped: false };
  }
  return { first, items, capped: true };
}

export async function listPayPalDisputes({ startTime, endTime, pageSize = 50 } = {}) {
  const token = await getPayPalAccessToken();
  // The list returns one page at a time (page_size max 50). Follow the
  // "next" link so a busy window cannot drop disputes past the first page.
  // If a window still reaches the page cap, split it in half by update time
  // and fetch both halves instead of failing. start_time is creation time;
  // update_time_after/before bound the same field on both sides of the split.
  const fromMs = startTime ? Date.parse(startTime) : NaN;
  const toMs = endTime ? Date.parse(endTime) : Date.now();
  const bounded = Number.isFinite(fromMs) && Number.isFinite(toMs);

  const collect = async (updateFromMs, updateToMs) => {
    const result = await fetchDisputeWindow({
      token,
      startTime,
      updateTimeAfter: bounded ? new Date(updateFromMs).toISOString() : undefined,
      updateTimeBefore: bounded ? new Date(updateToMs).toISOString() : undefined,
      pageSize
    });
    if (!result.capped) return result;
    if (!bounded || updateToMs - updateFromMs < 2) {
      throw new Error(
        `PayPal dispute list has more than ${MAX_DISPUTE_LIST_PAGES} pages ` +
        `(${MAX_DISPUTE_LIST_PAGES * pageSize} disputes) in a window that cannot be split further`
      );
    }
    const midMs = Math.floor((updateFromMs + updateToMs) / 2);
    const left = await collect(updateFromMs, midMs);
    const right = await collect(midMs + 1, updateToMs);
    return { first: left.first, items: [...left.items, ...right.items] };
  };
  const { first, items } = await collect(fromMs, toMs);
  return { ...first, items };
}

export async function getPayPalDisputeDetails(disputeId) {
  const id = String(disputeId ?? '').trim();
  if (!id) throw new Error('Missing PayPal dispute id');
  const token = await getPayPalAccessToken();
  return paypalRequest(`/v1/customer/disputes/${encodeURIComponent(id)}`, { token });
}

export async function getPayPalBalance() {
  const token = await getPayPalAccessToken();
  // https://developer.paypal.com/docs/api/reporting/v1/#balances_get
  const result = await paypalRequest("/v1/reporting/balances?currency_code=USD", { token });
  return result;
}
