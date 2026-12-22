import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

/**
 * `/health` must show where the fulfillment queue and the access revocation
 * rows live. These tests run the real handler in a child process with the
 * environments that matter: a correct Vercel deployment, a Vercel deployment
 * with no database, a queue file that Vercel ignores, and a development host.
 */
const HEALTH_PROBE = String.raw`
import { setPostgresPoolFactory } from './src/data/postgres-store.mjs';
const fakeMode = process.env.FAKE_PG_MODE || 'ok';
setPostgresPoolFactory(async () => {
  if (fakeMode === 'connect_error') throw new Error('connect ECONNREFUSED');
  return {
    query: async (sql) => {
      if (fakeMode === 'missing_table' && /fulfillment_queue/.test(String(sql))) {
        const error = new Error('relation "fulfillment_queue" does not exist');
        error.code = '42P01';
        throw error;
      }
      return { rows: [] };
    }
  };
});
const { default: handler } = await import('./api/index.mjs');

function call(url) {
  return new Promise(resolve => {
    const req = {
      method: 'GET',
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

const health = await call('/health');
process.stdout.write('RESULT ' + JSON.stringify(health) + '\n');
`;

const CONTROLLED = ['DATABASE_URL', 'VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY', 'FULFILLMENT_QUEUE_FILE', 'FAKE_PG_MODE'];

function health(envOverrides = {}) {
  const env = { ...process.env, PAYPAL_WEBHOOK_ID: 'WH-TEST-123' };
  for (const name of CONTROLLED) delete env[name];
  Object.assign(env, envOverrides);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', HEALTH_PROBE], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30000,
    env
  });
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split('\n').find(row => row.startsWith('RESULT '));
  assert.ok(line, run.stdout);
  const response = JSON.parse(line.slice('RESULT '.length));
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body);
}

test('a Vercel deployment with Postgres reports the Postgres backend for the queue and revocations', () => {
  const body = health({ VERCEL: '1', DATABASE_URL: 'postgres://fake/db' });

  const storage = body.fulfillment_storage;
  assert.equal(storage.fulfillment_queue_backend, 'postgres');
  assert.equal(storage.access_revocation_backend, 'postgres');
  assert.equal(storage.durable, true);
  assert.equal(storage.runtime, 'vercel');
  assert.equal(storage.database_url_configured, true);
  assert.equal(storage.postgres_connected, true);
  assert.equal(storage.queue_table_present, true);
  assert.equal(storage.store, 'postgres:fulfillment_queue');
  assert.deepEqual(storage.warnings, []);
});

test('a Vercel deployment with no DATABASE_URL shows the misconfiguration in /health', () => {
  const body = health({ VERCEL: '1' });

  const storage = body.fulfillment_storage;
  assert.equal(storage.fulfillment_queue_backend, 'postgres');
  assert.equal(storage.access_revocation_backend, 'postgres');
  assert.equal(storage.durable, false);
  assert.equal(storage.database_url_configured, false);
  assert.equal(storage.warnings.length, 1);
  assert.equal(storage.warnings[0].code, 'fulfillment_storage_unconfigured');
  assert.match(storage.warnings[0].error, /DATABASE_URL is not set/);
  assert.match(storage.warnings[0].error, /Vercel functions/);
});

test('a Vercel deployment ignores FULFILLMENT_QUEUE_FILE and /health says so', () => {
  const body = health({
    VERCEL: '1',
    DATABASE_URL: 'postgres://fake/db',
    FULFILLMENT_QUEUE_FILE: '/tmp/queue.log'
  });

  const storage = body.fulfillment_storage;
  assert.equal(storage.fulfillment_queue_backend, 'postgres');
  assert.equal(storage.queue_file_configured, true);
  assert.equal(storage.queue_file_ignored, true);
  assert.equal(storage.queue_file, null);
  assert.equal(storage.warnings.length, 1);
  assert.equal(storage.warnings[0].code, 'fulfillment_queue_file_ignored');
});

test('a development host reports the local file backend', () => {
  const body = health({ FULFILLMENT_QUEUE_FILE: '/tmp/dev-queue.log' });

  const storage = body.fulfillment_storage;
  assert.equal(storage.fulfillment_queue_backend, 'file');
  assert.equal(storage.access_revocation_backend, 'file');
  assert.equal(storage.durable, false);
  assert.equal(storage.runtime, null);
  assert.equal(storage.queue_file, '/tmp/dev-queue.log');
  assert.deepEqual(storage.warnings, []);
});

test('/health reports a bad Postgres connection string', () => {
  const body = health({
    VERCEL: '1',
    DATABASE_URL: 'postgres://bad-host/db',
    FAKE_PG_MODE: 'connect_error'
  });

  const storage = body.fulfillment_storage;
  assert.equal(storage.database_url_configured, true);
  assert.equal(storage.postgres_connected, false);
  assert.equal(storage.queue_table_present, null);
  assert.equal(storage.durable, false);
  assert.equal(body.storage_readiness.ready, false);
  assert.equal(body.storage_readiness.reason, 'STORAGE_CHECK_FAILED');
  assert.ok(storage.warnings.some((w) => w.code === 'fulfillment_storage_unreachable'));
});

test('/health reports a missing fulfillment_queue table', () => {
  const body = health({
    VERCEL: '1',
    DATABASE_URL: 'postgres://fake/db',
    FAKE_PG_MODE: 'missing_table'
  });

  const storage = body.fulfillment_storage;
  assert.equal(storage.postgres_connected, true);
  assert.equal(storage.queue_table_present, false);
  assert.equal(storage.durable, false);
  assert.equal(body.storage_readiness.reason, 'STORAGE_TABLES_MISSING');
  assert.ok(storage.warnings.some((w) => w.code === 'fulfillment_queue_table_missing'));
  assert.match(storage.warnings.find((w) => w.code === 'fulfillment_queue_table_missing').error, /npm run db:migrate/);
  assert.equal(body.storage_readiness.ready, false);
});
