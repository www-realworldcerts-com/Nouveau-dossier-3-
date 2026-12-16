import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createPostgresStore,
    postgresUrlFromEnv,
    readSchemaSql
} from '../src/data/postgres-store.mjs';
import { getCheckoutOrderStore } from '../src/sales/checkout-order-store.mjs';

function fakeClient() {
    const calls = [];
    return {
        calls,
        async query(text, params) {
            calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), params });
            return { rows: [] };
        }
    };
}

test('the order is written before PayPal, keyed on the quote id', async () => {
    const client = fakeClient();
    const store = createPostgresStore({ client });
    await store.beginOrder({
        quoteId: 'q1',
        productId: 'p1',
        amountCents: 1900,
        currency: 'usd',
        requestId: 'acp_1'
    });

    const [call] = client.calls;
    assert.match(call.text, /^INSERT INTO orders/);
    assert.match(call.text, /ON CONFLICT \(quote_id\) DO NOTHING/);
    assert.deepEqual(call.params, ['q1', 'p1', 1900, 'USD', 'acp_1']);
});

test('markOrderCreated stamps the provider order id on the quote row', async () => {
    const client = fakeClient();
    const store = createPostgresStore({ client });
    await store.markOrderCreated({ quoteId: 'q1', providerOrderId: 'ORDER-1' });

    assert.match(client.calls[0].text, /^UPDATE orders/);
    assert.deepEqual(client.calls[0].params, ['q1', 'ORDER-1']);
});

test('the schema makes the quote and the provider order unique', () => {
    const sql = readSchemaSql();
    assert.match(sql, /quote_id\s+text NOT NULL UNIQUE/);
    assert.match(sql, /provider_order_id text UNIQUE/);
});

test('no database URL means no store', async () => {
    assert.equal(postgresUrlFromEnv({}), null);
    assert.equal(postgresUrlFromEnv({ DATABASE_URL: 'postgres://x' }), 'postgres://x');
    assert.equal(await getCheckoutOrderStore({}), null);
});
