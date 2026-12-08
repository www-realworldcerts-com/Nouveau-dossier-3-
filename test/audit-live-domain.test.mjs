import assert from 'node:assert/strict';
import test from 'node:test';

import { probeLiveDomain } from '../scripts/audit-live-domain.mjs';

function fakeFetch(routes) {
    return async (url) => {
        const entry = routes[url] || routes['*'];
        if (!entry) throw new Error('no route');
        if (entry.throws) throw new Error(entry.throws);
        return {
            status: entry.status ?? 200,
            ok: (entry.status ?? 200) < 400,
            headers: { get: (name) => (entry.headers || {})[name.toLowerCase()] || null },
            text: async () => entry.body ?? ''
        };
    };
}

test('records a not_deployed verdict when /buy is missing', async () => {
    const fetchImpl = fakeFetch({
        'https://www.realworldcerts.com/': { status: 200, body: '<html></html>' },
        'https://www.realworldcerts.com/buy': { status: 404, body: 'not found' },
        'https://www.realworldcerts.com/buy/success': { status: 404, body: 'not found' },
        'https://www.realworldcerts.com/buy/cancel': { status: 404, body: 'not found' },
        'https://www.realworldcerts.com/data/store-prices.json': { status: 404, body: 'not found' },
        'https://www.realworldcerts.com/health': { status: 404, body: 'not found' }
    });
    const report = await probeLiveDomain({ fetchImpl });
    assert.equal(report.verdict, 'not_deployed');
    assert.equal(report.paths['/buy'].status, 404);
    assert.equal(report.price_payload.ok, false);
    assert.equal(report.readiness.present, false);
});

test('records live_and_ready when checkout, prices and readiness all pass', async () => {
    const fetchImpl = fakeFetch({
        'https://www.realworldcerts.com/': { status: 200, body: '<html></html>' },
        'https://www.realworldcerts.com/buy': { status: 200, body: '<html>buy</html>' },
        'https://www.realworldcerts.com/buy/success': { status: 200, body: 'ok' },
        'https://www.realworldcerts.com/buy/cancel': { status: 200, body: 'ok' },
        'https://www.realworldcerts.com/data/store-prices.json': {
            status: 200,
            body: JSON.stringify({ currency: 'USD', prices: { 'course-a': 19 } }),
            headers: { 'content-type': 'application/json' }
        },
        'https://www.realworldcerts.com/health': {
            status: 200,
            body: JSON.stringify({ money_readiness: { can_take_paid_order: true, missing: [] } })
        }
    });
    const report = await probeLiveDomain({ fetchImpl });
    assert.equal(report.verdict, 'live_and_ready');
    assert.equal(report.price_payload.course_count, 1);
    assert.equal(report.price_payload.currency, 'USD');
    assert.equal(report.readiness.present, true);
    assert.equal(report.readiness.can_take_paid_order, true);
});

test('records live_checkout_unverified_readiness when readiness is absent', async () => {
    const fetchImpl = fakeFetch({
        'https://www.realworldcerts.com/': { status: 200, body: '<html></html>' },
        'https://www.realworldcerts.com/buy': { status: 200, body: '<html>buy</html>' },
        'https://www.realworldcerts.com/buy/success': { status: 200, body: 'ok' },
        'https://www.realworldcerts.com/buy/cancel': { status: 200, body: 'ok' },
        'https://www.realworldcerts.com/data/store-prices.json': {
            status: 200,
            body: JSON.stringify({ currency: 'USD', prices: { 'course-a': 19 } })
        },
        'https://www.realworldcerts.com/health': { status: 404, body: 'not found' }
    });
    const report = await probeLiveDomain({ fetchImpl });
    assert.equal(report.verdict, 'live_checkout_unverified_readiness');
    assert.equal(report.readiness.present, false);
});

test('uses a separate server base for readiness when provided', async () => {
    const fetchImpl = async (url) => {
        if (url.startsWith('https://server.example/health')) {
            return { status: 200, ok: true, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ money_readiness: { can_take_paid_order: false, missing: ['PRICE_QUOTE_SECRET'] } }) };
        }
        const map = {
            'https://www.realworldcerts.com/': { status: 200, body: '<html></html>' },
            'https://www.realworldcerts.com/buy': { status: 200, body: '<html>buy</html>' },
            'https://www.realworldcerts.com/buy/success': { status: 200, body: 'ok' },
            'https://www.realworldcerts.com/buy/cancel': { status: 200, body: 'ok' },
            'https://www.realworldcerts.com/data/store-prices.json': { status: 200, body: JSON.stringify({ currency: 'USD', prices: { 'course-a': 19 } }) }
        };
        const entry = map[url];
        if (!entry) throw new Error('no route ' + url);
        return { status: entry.status, ok: true, headers: { get: () => null }, text: async () => entry.body };
    };
    const report = await probeLiveDomain({ serverBase: 'https://server.example', fetchImpl });
    assert.equal(report.server, 'https://server.example');
    assert.equal(report.readiness.present, true);
    assert.equal(report.readiness.can_take_paid_order, false);
    assert.deepEqual(report.readiness.missing, ['PRICE_QUOTE_SECRET']);
});

test('records a network error without crashing', async () => {
    const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
    const report = await probeLiveDomain({ fetchImpl });
    assert.equal(report.verdict, 'not_deployed');
    assert.ok(report.paths['/'].error);
});