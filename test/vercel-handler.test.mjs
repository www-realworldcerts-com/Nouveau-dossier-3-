import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST-123';
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.SWARM_LIVE = 'false';

const probe = String.raw`
import handler from './api/index.mjs';

function call(url, method) {
  return new Promise(resolve => {
    const req = {
      method,
      url,
      headers: { host: 'localhost', 'user-agent': 'test', accept: '*/*' },
      socket: { remoteAddress: '127.0.0.1' }
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      getHeader(key) { return this.headers[key]; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
      end(body) { resolve({ status: this.statusCode, body: String(body) }); }
    };
    handler(req, res).catch(error => resolve({ status: 0, error: error.message }));
  });
}

const health = await call('/health', 'GET');
const webhook = await call('/api/webhooks/paypal', 'GET');
process.stdout.write(JSON.stringify({ health, webhook }) + '\n');
`;

test('the Vercel wrapper serves /health and the webhook alias without binding a port', () => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VERCEL: '1' }
    });
    assert.equal(run.status, 0, run.stderr);
    const lastLine = run.stdout.trim().split('\n').at(-1);
    const result = JSON.parse(lastLine);
    assert.equal(result.health.status, 200);
    assert.equal(result.webhook.status, 405);
    assert.match(run.stdout, /"embedded":true/);
    assert.doesNotMatch(run.stdout, /"listening":true/);
});

function jsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
        text: async () => JSON.stringify(body),
        json: async () => body
    };
}

function mockResponse() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(key, value) { this.headers[key] = value; },
        getHeader(key) { return this.headers[key]; },
        writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
        end(body) { this.body = String(body ?? ''); this.done = true; }
    };
}

test('the handler reads the exact raw bytes from a request stream', async () => {
    const { readRawBody } = await import('../src/paypal-webhook-server.mjs');
    const raw = '{\n  "id": "WH-EVT-1",   "nested": { "b": 2, "a": 1 }\n}';
    const req = Readable.from([Buffer.from(raw, 'utf8')]);
    assert.equal(await readRawBody(req, { limitBytes: 10000 }), raw);

    await assert.rejects(
        () => readRawBody({ readableEnded: true, body: { id: 'WH-EVT-1' } }, { limitBytes: 10000 }),
        /parsed before signature verification/
    );
    assert.equal(
        await readRawBody({ readableEnded: true, rawBody: Buffer.from(raw, 'utf8') }, { limitBytes: 10000 }),
        raw
    );
});

function globRegex(pattern) {
    let out = '';
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                out += '.*';
                i += 1;
            } else {
                out += '[^/]*';
            }
        } else if (ch === '?') {
            out += '[^/]';
        } else {
            out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return out;
}

// Read .vercelignore as a gitignore-style allow/deny list: `*` drops
// everything, a `!path` line puts a path back, and the last matching rule wins.
function deployRules() {
    return fs.readFileSync(path.join(process.cwd(), '.vercelignore'), 'utf8')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'))
        .map(line => {
            const include = line.startsWith('!');
            const pattern = include ? line.slice(1) : line;
            const regex = new RegExp(`^${globRegex(pattern)}$`);
            return {
                include,
                matches(relPath) {
                    const target = pattern.includes('/') ? relPath : path.posix.basename(relPath);
                    return regex.test(target);
                }
            };
        });
}

function deployIncludes(relPath, rules) {
    const parts = relPath.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        let included = true;
        for (const rule of rules) {
            if (rule.matches(current)) included = rule.include;
        }
        // A file inside an excluded directory is excluded too.
        if (!included) return false;
    }
    return true;
}

function buildDeployBundle(rules) {
    const root = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-bundle-'));
    const copy = (abs, rel) => {
        const stat = fs.statSync(abs);
        if (stat.isDirectory()) {
            for (const entry of fs.readdirSync(abs)) {
                const childRel = rel ? `${rel}/${entry}` : entry;
                if (deployIncludes(childRel, rules)) copy(path.join(abs, entry), childRel);
            }
            return;
        }
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(abs, target);
    };
    for (const entry of fs.readdirSync(root)) {
        if (entry === '.git') continue;
        if (deployIncludes(entry, rules)) copy(path.join(root, entry), entry);
    }
    return dir;
}

test('the deploy rules include the sellable list and every course guide', () => {
    const rules = deployRules();
    const root = process.cwd();
    const listFile = path.join(root, 'content', 'authored-courses.json');
    const coursesDir = path.join(root, 'content', 'courses');
    const authored = JSON.parse(fs.readFileSync(listFile, 'utf8')).slugs;
    const htmlFiles = fs.readdirSync(coursesDir).filter(name => name.endsWith('.html'));

    assert.equal(authored.length, 3);
    assert.equal(deployIncludes('content/authored-courses.json', rules), true,
        '.vercelignore must keep content/authored-courses.json');
    for (const slug of authored) {
        assert.ok(htmlFiles.includes(`${slug}.html`), `missing authored guide for ${slug}`);
    }
    for (const file of htmlFiles) {
        assert.equal(deployIncludes(`content/courses/${file}`, rules), true,
            `.vercelignore must keep content/courses/${file}`);
    }

    // The allow list must stay narrow: secrets and runtime financial state stay out.
    assert.equal(deployIncludes('.env', rules), false);
    assert.equal(deployIncludes('data/financial/settlement_ledger.json', rules), false);
    assert.equal(deployIncludes('data/store-prices.json', rules), true);

    const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
    const fn = vercel.functions['api/index.mjs'];
    assert.match(String(fn.includeFiles), /content\/\*\*/, 'the function bundle must include content/**');
    assert.doesNotMatch(String(fn.excludeFiles), /content/, 'the function must not exclude content');
});

test('the checkout gate finds the three sellable courses from a bundled deploy', () => {
    const rules = deployRules();
    const bundleDir = buildDeployBundle(rules);
    try {
        const authored = JSON.parse(
            fs.readFileSync(path.join(bundleDir, 'content', 'authored-courses.json'), 'utf8')
        ).slugs;
        for (const slug of authored) {
            assert.equal(fs.existsSync(path.join(bundleDir, 'content', 'courses', `${slug}.html`)), true,
                `the bundle must contain the guide for ${slug}`);
        }

        const probe = String.raw`
import handler from './api/index.mjs';
import { createAccessToken } from './src/financial/fulfillment-service.mjs';
import { setPostgresPoolFactory } from './src/data/postgres-store.mjs';

setPostgresPoolFactory(async () => ({ query: async () => ({ rows: [] }) }));

function call(url, method = 'GET') {
  return new Promise(resolve => {
    const req = {
      method,
      url,
      headers: { host: 'localhost', 'user-agent': 'test', accept: '*/*' },
      socket: { remoteAddress: '127.0.0.1' },
      readableEnded: true,
      rawBody: ''
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      getHeader(key) { return this.headers[key]; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); return this; },
      end(body) { resolve({ status: this.statusCode, body: String(body) }); }
    };
    handler(req, res).catch(error => resolve({ status: 0, error: error.message }));
  });
}

const redirect = 'return_url=' + encodeURIComponent('https://www.realworldcerts.com/buy/success')
  + '&cancel_url=' + encodeURIComponent('https://www.realworldcerts.com/buy/cancel');
const discovery = await call('/acp/v1/discovery');
const quote = await call('/acp/v1/price-quote?product_id=solidworks-certification-preptest&' + redirect);
const blocked = await call('/acp/v1/price-quote?product_id=financial-risk-manager-test-bank&' + redirect);
const token = createAccessToken(
  { orderId: 'ORDER-BUNDLE-1', productId: 'solidworks-certification-preptest' },
  process.env.FULFILLMENT_ACCESS_SECRET
);
const access = await call('/access/' + encodeURIComponent(token));
process.stdout.write(JSON.stringify({ discovery, quote, blocked, access }) + '\n');
`;
        const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
            cwd: bundleDir,
            encoding: 'utf8',
            timeout: 60000,
            env: {
                ...process.env,
                VERCEL: '1',
                NODE_ENV: 'test',
                PRICE_QUOTE_SECRET: 'bundle-quote-secret',
                FULFILLMENT_ACCESS_SECRET: 'bundle-access-secret',
                APP_ORIGIN: 'https://www.realworldcerts.com',
                STOREFRONT_URL: 'https://www.realworldcerts.com',
                CHECKOUT_PRICE_ORIGIN_URL: '',
                PAYPAL_RETURN_URL: '',
                PAYPAL_CANCEL_URL: '',
                DATABASE_URL: 'postgres://bundle/test'
            }
        });
        assert.equal(run.status, 0, run.stderr);
        const result = JSON.parse(run.stdout.trim().split('\n').at(-1));

        assert.equal(result.discovery.status, 200, JSON.stringify(result.discovery));
        const discovery = JSON.parse(result.discovery.body);
        assert.deepEqual(
            discovery.products.map(row => row.id).sort(),
            authored.slice().sort(),
            'discovery must list the three authored courses from the bundled sellable list'
        );

        assert.equal(result.quote.status, 200, JSON.stringify(result.quote));
        assert.equal(JSON.parse(result.quote.body).ok, true);

        assert.equal(result.blocked.status, 409, JSON.stringify(result.blocked));
        assert.equal(JSON.parse(result.blocked.body).code, 'COURSE_NOT_SELLABLE');

        assert.equal(result.access.status, 200, JSON.stringify(result.access));
        assert.match(result.access.body, /ORDER-BUNDLE-1/);
        assert.match(result.access.body, /Self-check/);
        assert.doesNotMatch(result.access.body, /Access link unavailable/);
    } finally {
        fs.rmSync(bundleDir, { recursive: true, force: true });
    }
});

test('a streamed webhook body reaches signature verification intact', async () => {
    const { default: handler } = await import('../api/index.mjs');
    const raw = '{\n  "id": "WH-EVT-42",  "event_type": "PAYMENT.CAPTURE.COMPLETED",\n  "resource": { "id": "CAP-42" }\n}';
    let verifiedEvent = null;
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async (url, init) => {
        if (String(url).includes('/v1/oauth2/token')) {
            return jsonResponse({ access_token: 'token', expires_in: 3600 });
        }
        if (String(url).includes('/verify-webhook-signature')) {
            verifiedEvent = JSON.parse(init.body).webhook_event;
            return jsonResponse({ verification_status: 'FAILURE' });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };

    try {
        const req = Readable.from([Buffer.from(raw, 'utf8')]);
        Object.assign(req, {
            method: 'POST',
            url: '/api/webhooks/paypal',
            headers: {
                host: 'localhost',
                'user-agent': 'test',
                accept: '*/*',
                'content-type': 'application/json',
                'paypal-transmission-id': 'txn-evt-42',
                'paypal-transmission-time': '2026-12-26T00:00:00Z',
                'paypal-transmission-sig': 'sig',
                'paypal-cert-url': 'https://api.paypal.com/cert',
                'paypal-auth-algo': 'SHA256withRSA'
            },
            socket: { remoteAddress: '127.0.0.1' }
        });
        const res = mockResponse();
        await handler(req, res);

        // A FAILURE (401) proves the body was read and verified; an empty or
        // unreadable body would have stopped earlier with a 400.
        assert.equal(res.statusCode, 401);
        assert.equal(verifiedEvent.id, 'WH-EVT-42');
        assert.equal(verifiedEvent.event_type, 'PAYMENT.CAPTURE.COMPLETED');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('/access refuses a signed token for a refunded order', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-revoked-'));
    const queueFile = path.join(dir, 'fulfillment_queue.log');
    const previousSecret = process.env.FULFILLMENT_ACCESS_SECRET;
    const previousQueueFile = process.env.FULFILLMENT_QUEUE_FILE;
    try {
        fs.writeFileSync(queueFile, JSON.stringify({ order_id: 'ORDER-REVOKED-1', status: 'REFUNDED' }) + '\n');
        process.env.FULFILLMENT_ACCESS_SECRET = 'revoked-test-secret';
        process.env.FULFILLMENT_QUEUE_FILE = queueFile;

        const { createAccessToken } = await import('../src/financial/fulfillment-service.mjs');
        const { default: handler } = await import('../api/index.mjs');
        const token = createAccessToken(
            { orderId: 'ORDER-REVOKED-1', productId: 'solidworks-certification-preptest' },
            process.env.FULFILLMENT_ACCESS_SECRET
        );
        const req = {
            method: 'GET',
            url: '/access/' + encodeURIComponent(token),
            headers: { host: 'localhost', 'user-agent': 'test', accept: '*/*' },
            socket: { remoteAddress: '127.0.0.1' },
            readableEnded: true,
            rawBody: ''
        };
        const res = mockResponse();
        await handler(req, res);

        assert.equal(res.statusCode, 410);
        assert.match(res.body, /refunded/i);
        assert.doesNotMatch(res.body, /Self-check/);
    } finally {
        if (previousSecret === undefined) delete process.env.FULFILLMENT_ACCESS_SECRET;
        else process.env.FULFILLMENT_ACCESS_SECRET = previousSecret;
        if (previousQueueFile === undefined) delete process.env.FULFILLMENT_QUEUE_FILE;
        else process.env.FULFILLMENT_QUEUE_FILE = previousQueueFile;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
