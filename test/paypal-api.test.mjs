import assert from 'node:assert/strict';
import test from 'node:test';

process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';
delete process.env.PAYPAL_MODE;

const {
    getPayPalAccessToken,
    paypalRequest,
    clearPayPalTokenCache,
    searchTransactions,
    listPayPalDisputes,
    getPayPalDisputeDetails
} = await import('../src/paypal-api.mjs');

function response({ ok, status, body, headers = {} }) {
    return {
        ok,
        status,
        headers: { get: name => headers[String(name).toLowerCase()] ?? null },
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        json: async () => (typeof body === 'string' ? JSON.parse(body) : body)
    };
}

function installFetch(handler) {
    const original = globalThis.fetch;
    globalThis.fetch = handler;
    return () => { globalThis.fetch = original; };
}

test('access tokens are cached until shortly before expiry', async () => {
    clearPayPalTokenCache();
    let tokenCalls = 0;
    const restore = installFetch(async () => {
        tokenCalls += 1;
        return response({ ok: true, status: 200, body: { access_token: 'token-1', expires_in: 3600 } });
    });
    try {
        assert.equal(await getPayPalAccessToken(), 'token-1');
        assert.equal(await getPayPalAccessToken(), 'token-1');
        assert.equal(tokenCalls, 1);
    } finally {
        restore();
    }
});

test('a 401 forces one token refresh and repeats the request', async () => {
    clearPayPalTokenCache();
    let tokenCalls = 0;
    let apiCalls = 0;
    const restore = installFetch(async url => {
        if (String(url).includes('/v1/oauth2/token')) {
            tokenCalls += 1;
            return response({ ok: true, status: 200, body: { access_token: `token-${tokenCalls}`, expires_in: 3600 } });
        }
        apiCalls += 1;
        if (apiCalls === 1) return response({ ok: false, status: 401, body: { name: 'AUTHENTICATION_FAILURE' } });
        return response({ ok: true, status: 200, body: { ok: true }, headers: { 'content-type': 'application/json' } });
    });
    try {
        const token = await getPayPalAccessToken();
        const result = await paypalRequest('/v1/checkout/orders/ORDER-1', { token });
        assert.deepEqual(result, { ok: true });
        assert.equal(apiCalls, 2);
        assert.equal(tokenCalls, 2);
    } finally {
        restore();
    }
});

test('API errors expose the PayPal debug_id for support', async () => {
    clearPayPalTokenCache();
    const restore = installFetch(async url => {
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        return response({
            ok: false,
            status: 422,
            body: { name: 'UNPROCESSABLE_ENTITY', message: 'bad', debug_id: 'abc123def456' }
        });
    });
    try {
        const token = await getPayPalAccessToken();
        await assert.rejects(
            () => paypalRequest('/v1/checkout/orders', { method: 'POST', token, body: {} }),
            error => /debug_id=abc123def456/.test(error.message) &&
                /UNPROCESSABLE_ENTITY/.test(error.message) &&
                error.status === 422
        );
    } finally {
        restore();
    }
});

test('a request that never answers is abandoned on the timeout', async () => {
    clearPayPalTokenCache();
    const saved = {
        timeout: process.env.PAYPAL_HTTP_TIMEOUT_MS,
        attempts: process.env.PAYPAL_HTTP_RETRY_ATTEMPTS
    };
    process.env.PAYPAL_HTTP_TIMEOUT_MS = '1000';
    process.env.PAYPAL_HTTP_RETRY_ATTEMPTS = '1';
    const restore = installFetch(async (url, options = {}) => {
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        // A provider that never answers: only the request's own abort signal
        // can end this promise.
        return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
        });
    });
    try {
        const token = await getPayPalAccessToken();
        const started = Date.now();
        await assert.rejects(
            () => paypalRequest('/v2/payments/captures/5O190127TN364715T', { token }),
            /aborted/
        );
        assert.ok(Date.now() - started < 5000, 'the call is bounded by the timeout');
    } finally {
        restore();
        if (saved.timeout === undefined) delete process.env.PAYPAL_HTTP_TIMEOUT_MS;
        else process.env.PAYPAL_HTTP_TIMEOUT_MS = saved.timeout;
        if (saved.attempts === undefined) delete process.env.PAYPAL_HTTP_RETRY_ATTEMPTS;
        else process.env.PAYPAL_HTTP_RETRY_ATTEMPTS = saved.attempts;
    }
});

test('a per-request timeout and attempt limit bound one call', async () => {
    clearPayPalTokenCache();
    let apiCalls = 0;
    const restore = installFetch(async (url, options = {}) => {
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        apiCalls += 1;
        return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
        });
    });
    try {
        const token = await getPayPalAccessToken();
        const started = Date.now();
        await assert.rejects(
            () => paypalRequest('/v2/payments/captures/5O190127TN364715T', {
                token,
                timeoutMs: 1000,
                retryAttempts: 2
            }),
            /aborted/
        );
        assert.equal(apiCalls, 2, 'the per-call attempt limit is honoured');
        assert.ok(Date.now() - started < 5000, 'two one-second attempts stay inside the budget');
    } finally {
        restore();
    }
});

test('listPayPalDisputes asks for the dispute window and page size', async () => {
    clearPayPalTokenCache();
    const calls = [];
    const restore = installFetch(async (url, options = {}) => {
        calls.push({ url: String(url), options });
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        if (String(url).includes('/v1/customer/disputes')) {
            return response({
                ok: true,
                status: 200,
                body: { items: [{ dispute_id: 'PP-D-1' }] },
                headers: { 'content-type': 'application/json' }
            });
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    try {
        const result = await listPayPalDisputes({ startTime: '2026-12-01T00:00:00.000Z' });
        assert.deepEqual(result, { items: [{ dispute_id: 'PP-D-1' }] });
        const call = calls.find((entry) => entry.url.includes('/v1/customer/disputes'));
        assert.ok(call, 'the disputes endpoint is called');
        const url = new URL(call.url);
        assert.equal(url.pathname, '/v1/customer/disputes');
        assert.equal(url.searchParams.get('start_time'), '2026-12-01T00:00:00.000Z');
        assert.equal(url.searchParams.get('page_size'), '50');
        assert.equal(url.searchParams.get('page'), '1');
        assert.equal(call.options.method, 'GET');
        assert.equal(call.options.headers.Authorization, 'Bearer token');
    } finally {
        restore();
    }
});

test('transaction search and dispute list follow every page', async () => {
    clearPayPalTokenCache();
    const seen = { transactions: [], disputes: [] };
    const restore = installFetch(async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === '/v1/oauth2/token') {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        const page = Number(parsed.searchParams.get('page'));
        if (parsed.pathname === '/v1/reporting/transactions') {
            seen.transactions.push(page);
            const id = page === 1 ? 'TX-1' : 'TX-2';
            return response({
                ok: true,
                status: 200,
                body: { transaction_details: [{ transaction_info: { transaction_id: id } }], total_pages: 2 },
                headers: { 'content-type': 'application/json' }
            });
        }
        if (parsed.pathname === '/v1/customer/disputes') {
            seen.disputes.push(page);
            const id = page === 1 ? 'PP-D-1' : 'PP-D-2';
            return response({
                ok: true,
                status: 200,
                body: {
                    items: [{ dispute_id: id }],
                    links: page === 1 ? [{ rel: 'next', href: '/v1/customer/disputes?page=2' }] : []
                },
                headers: { 'content-type': 'application/json' }
            });
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    try {
        const transactions = await searchTransactions({
            startDate: '2026-12-01T00:00:00.000Z',
            endDate: '2026-12-20T00:00:00.000Z'
        });
        assert.deepEqual(
            transactions.transaction_details.map((row) => row.transaction_info.transaction_id),
            ['TX-1', 'TX-2']
        );
        const disputes = await listPayPalDisputes({ startTime: '2026-12-01T00:00:00.000Z' });
        assert.deepEqual(disputes.items.map((item) => item.dispute_id), ['PP-D-1', 'PP-D-2']);
        assert.deepEqual(seen, { transactions: [1, 2], disputes: [1, 2] });
    } finally {
        restore();
    }
});

test('transaction search splits the date window when it reaches the page cap', async () => {
    clearPayPalTokenCache();
    const start = '2026-12-01T00:00:00.000Z';
    const end = '2026-12-31T00:00:00.000Z';
    const splitWindows = [];
    let fullWindowCalls = 0;
    const restore = installFetch(async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === '/v1/oauth2/token') {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        const from = parsed.searchParams.get('start_date');
        const to = parsed.searchParams.get('end_date');
        if (from === start && to === end) {
            fullWindowCalls += 1;
            return response({
                ok: true,
                status: 200,
                body: {
                    transaction_details: [{ transaction_info: { transaction_id: 'TX-FULL' } }],
                    total_pages: 101
                },
                headers: { 'content-type': 'application/json' }
            });
        }
        splitWindows.push({ from, to });
        return response({
            ok: true,
            status: 200,
            body: {
                transaction_details: [{ transaction_info: { transaction_id: `TX-${from}` } }],
                total_pages: 1
            },
            headers: { 'content-type': 'application/json' }
        });
    });
    try {
        const transactions = await searchTransactions({ startDate: start, endDate: end });
        assert.equal(fullWindowCalls, 100);
        assert.deepEqual(splitWindows, [
            { from: start, to: '2026-12-16T00:00:00.000Z' },
            { from: '2026-12-16T00:00:00.001Z', to: end }
        ]);
        assert.deepEqual(
            transactions.transaction_details.map((row) => row.transaction_info.transaction_id),
            ['TX-2026-12-01T00:00:00.000Z', 'TX-2026-12-16T00:00:00.001Z']
        );
    } finally {
        restore();
    }
});

test('dispute list splits the update-time window when it reaches the page cap', async () => {
    clearPayPalTokenCache();
    const start = '2026-12-01T00:00:00.000Z';
    const end = '2026-12-31T00:00:00.000Z';
    const splitWindows = [];
    let fullWindowCalls = 0;
    const restore = installFetch(async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === '/v1/oauth2/token') {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        const after = parsed.searchParams.get('update_time_after');
        const before = parsed.searchParams.get('update_time_before');
        const nextLink = [{ rel: 'next', href: '/v1/customer/disputes?page=2' }];
        if (after === start && before === end) {
            fullWindowCalls += 1;
            return response({
                ok: true,
                status: 200,
                body: { items: [{ dispute_id: 'PP-D-FULL' }], links: nextLink },
                headers: { 'content-type': 'application/json' }
            });
        }
        splitWindows.push({ after, before });
        return response({
            ok: true,
            status: 200,
            body: { items: [{ dispute_id: `PP-D-${after}` }] },
            headers: { 'content-type': 'application/json' }
        });
    });
    try {
        const disputes = await listPayPalDisputes({ startTime: start, endTime: end });
        assert.equal(fullWindowCalls, 50);
        assert.deepEqual(splitWindows, [
            { after: start, before: '2026-12-16T00:00:00.000Z' },
            { after: '2026-12-16T00:00:00.001Z', before: end }
        ]);
        assert.deepEqual(
            disputes.items.map((item) => item.dispute_id),
            ['PP-D-2026-12-01T00:00:00.000Z', 'PP-D-2026-12-16T00:00:00.001Z']
        );
    } finally {
        restore();
    }
});

test('a dispute page cap in a window that cannot be split further is an error', async () => {
    clearPayPalTokenCache();
    let disputeCalls = 0;
    const restore = installFetch(async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === '/v1/oauth2/token') {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        if (parsed.pathname === '/v1/customer/disputes') {
            disputeCalls += 1;
            return response({
                ok: true,
                status: 200,
                body: {
                    items: [{ dispute_id: `PP-D-${disputeCalls}` }],
                    links: [{ rel: 'next', href: '/v1/customer/disputes?page=2' }]
                },
                headers: { 'content-type': 'application/json' }
            });
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
    try {
        await assert.rejects(
            () => listPayPalDisputes({
                startTime: '2026-12-01T00:00:00.000Z',
                endTime: '2026-12-01T00:00:00.000Z'
            }),
            /dispute list has more than 50 pages/
        );
        assert.equal(disputeCalls, 50);
    } finally {
        restore();
    }
});

test('getPayPalDisputeDetails encodes the dispute id and rejects an empty id', async () => {
    clearPayPalTokenCache();
    const urls = [];
    const restore = installFetch(async (url) => {
        urls.push(String(url));
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        return response({
            ok: true,
            status: 200,
            body: { dispute_id: 'PP-D/1 2', disputed_transactions: [{ seller_transaction_id: 'CAP-1' }] },
            headers: { 'content-type': 'application/json' }
        });
    });
    try {
        await assert.rejects(() => getPayPalDisputeDetails('   '), /Missing PayPal dispute id/);
        const details = await getPayPalDisputeDetails('PP-D/1 2');
        assert.equal(details.dispute_id, 'PP-D/1 2');
        assert.ok(
            urls.some((url) => url.endsWith('/v1/customer/disputes/PP-D%2F1%202')),
            `the dispute id must be URL-encoded: ${urls.join(', ')}`
        );
    } finally {
        restore();
    }
});

test('a transient failure is retried with backoff before the request gives up', async () => {
    clearPayPalTokenCache();
    const saved = {
        attempts: process.env.PAYPAL_HTTP_RETRY_ATTEMPTS,
        delay: process.env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS
    };
    process.env.PAYPAL_HTTP_RETRY_ATTEMPTS = '2';
    process.env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS = '50';
    let apiCalls = 0;
    const restore = installFetch(async url => {
        if (String(url).includes('/v1/oauth2/token')) {
            return response({ ok: true, status: 200, body: { access_token: 'token', expires_in: 3600 } });
        }
        apiCalls += 1;
        if (apiCalls === 1) return response({ ok: false, status: 503, body: { name: 'SERVICE_UNAVAILABLE' } });
        return response({
            ok: true,
            status: 200,
            body: { status: 'COMPLETED' },
            headers: { 'content-type': 'application/json' }
        });
    });
    try {
        const token = await getPayPalAccessToken();
        const result = await paypalRequest('/v2/payments/captures/5O190127TN364715T', { token });
        assert.deepEqual(result, { status: 'COMPLETED' });
        assert.equal(apiCalls, 2, 'the retry is what made the capture answer');
    } finally {
        restore();
        if (saved.attempts === undefined) delete process.env.PAYPAL_HTTP_RETRY_ATTEMPTS;
        else process.env.PAYPAL_HTTP_RETRY_ATTEMPTS = saved.attempts;
        if (saved.delay === undefined) delete process.env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS;
        else process.env.PAYPAL_HTTP_RETRY_BASE_DELAY_MS = saved.delay;
    }
});
