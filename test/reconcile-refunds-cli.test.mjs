import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI = path.join(process.cwd(), 'scripts', 'reconcile-refunds.mjs');

async function startStub({
  refunds = [],
  disputes = [],
  disputeDetails = {},
  refundError = null,
  alertStatus = 200
} = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      let body = null;
      if (url.pathname === '/resend/emails' && raw) {
        try { body = JSON.parse(raw); } catch {}
      }
      requests.push({ method: req.method, path: url.pathname, body });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (url.pathname === '/v1/oauth2/token') {
        return send(200, { access_token: 'token', expires_in: 3600 });
      }
      if (url.pathname === '/v1/reporting/transactions') {
        if (refundError) {
          return send(refundError.status, {
            name: refundError.name,
            message: 'reporting down',
            debug_id: 'dbg123'
          });
        }
        return send(200, { transaction_details: refunds });
      }
      if (url.pathname === '/v1/customer/disputes') {
        return send(200, { items: disputes });
      }
      if (url.pathname.startsWith('/v1/customer/disputes/')) {
        const id = decodeURIComponent(url.pathname.slice('/v1/customer/disputes/'.length));
        if (disputeDetails[id]) return send(200, disputeDetails[id]);
        return send(404, { name: 'RESOURCE_NOT_FOUND' });
      }
      if (url.pathname === '/resend/emails') {
        return send(alertStatus, alertStatus === 200 ? { id: 'email-1' } : { message: 'alert down' });
      }
      return send(404, { name: 'NOT_FOUND' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function refundDetail({ id, captureId, amount = '-19.00', currency = 'USD' }) {
  return {
    transaction_info: {
      transaction_id: id,
      transaction_status: 'S',
      transaction_event_code: 'T1107',
      paypal_reference_id: captureId,
      transaction_initiation_date: '2026-12-20T09:00:00.000Z',
      transaction_amount: { value: amount, currency_code: currency }
    }
  };
}

function tempQueue(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-cli-'));
  const file = path.join(dir, 'fulfillment_queue.log');
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return { dir, file };
}

function cliEnv(baseUrl, overrides = {}) {
  const env = { ...process.env };
  for (const name of ['DATABASE_URL', 'VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY', 'FULFILLMENT_QUEUE_FILE']) {
    delete env[name];
  }
  return {
    ...env,
    PAYPAL_API_BASE_URL: baseUrl,
    PAYPAL_CLIENT_ID: 'test-client',
    PAYPAL_CLIENT_SECRET: 'test-secret',
    PAYPAL_MODE: 'sandbox',
    SWARM_LIVE: 'false',
    PAYPAL_HTTP_RETRY_ATTEMPTS: '1',
    RESEND_API_BASE_URL: `${baseUrl}/resend`,
    RESEND_API_KEY: 're_test',
    FULFILLMENT_FROM_EMAIL: 'billing@realworldcerts.com',
    FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com',
    ...overrides
  };
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('reconcile-refunds exits 0 and reports a clean scan when every refund is revoked', async (t) => {
  const stub = await startStub({
    refunds: [refundDetail({ id: 'REF-CLEAN', captureId: 'CAP-CLEAN' })]
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-CLEAN', capture_id: 'CAP-CLEAN', status: 'REFUNDED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Refund reconciliation/);
  assert.ok(run.stdout.includes(`queue: file:${file}`), run.stdout);
  assert.match(run.stdout, /scanned 1 refund\(s\) and 0 dispute transaction\(s\)/);
  assert.match(run.stdout, /no refunded order with live access\./);
  assert.equal(stub.requests.some((request) => request.path === '/resend/emails'), false);
});

test('reconcile-refunds exits 2, prints the reference, and emails support when a disputed reference matches no queue row', async (t) => {
  const stub = await startStub({
    disputes: [{ dispute_id: 'PP-D-LIVE' }],
    disputeDetails: {
      'PP-D-LIVE': {
        dispute_id: 'PP-D-LIVE',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
        create_time: '2026-12-20T09:00:00.000Z',
        disputed_transactions: [{ seller_transaction_id: 'CAP-NO-ROW' }]
      }
    }
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /scanned 0 refund\(s\) and 1 dispute transaction\(s\)/);
  assert.match(run.stdout, /LIVE ACCESS: 1/);
  assert.ok(run.stdout.includes('reference CAP-NO-ROW — NO_QUEUE_ROW — dispute PP-D-LIVE (status RESOLVED, outcome RESOLVED_SELLER_FAVOUR)'), run.stdout);
  assert.match(run.stdout, /support alert: sent/);

  const emails = stub.requests.filter((request) => request.path === '/resend/emails');
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].body.to, ['support@realworldcerts.com']);
  assert.match(emails[0].body.subject, /ACTION REQUIRED/);
  assert.match(emails[0].body.text, /CAP-NO-ROW/);
  assert.match(emails[0].body.text, /dispute PP-D-LIVE \(status RESOLVED, outcome RESOLVED_SELLER_FAVOUR\)/);
});

test('reconcile-refunds shows the total refund amount and currency in the finding line and alert email', async (t) => {
  const stub = await startStub({
    refunds: [
      refundDetail({ id: 'REF-AMOUNT', captureId: 'CAP-NO-ROW', amount: '-19.00' }),
      refundDetail({ id: 'REF-AMOUNT-2', captureId: 'CAP-NO-ROW', amount: '-6.50' })
    ]
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 2, run.stderr);
  assert.ok(run.stdout.includes('reference CAP-NO-ROW — NO_QUEUE_ROW — refund REF-AMOUNT (1 of 2 refunds) — total refund -25.50 USD'), run.stdout);
  const emails = stub.requests.filter((request) => request.path === '/resend/emails');
  assert.equal(emails.length, 1);
  assert.match(emails[0].body.text, /refund REF-AMOUNT \(1 of 2 refunds\); total refund amount -25\.50 USD/);
});

test('reconcile-refunds exits 1 when the support alert cannot be sent', async (t) => {
  const stub = await startStub({
    disputes: [{ dispute_id: 'PP-D-LIVE' }],
    disputeDetails: {
      'PP-D-LIVE': {
        dispute_id: 'PP-D-LIVE',
        create_time: '2026-12-20T09:00:00.000Z',
        disputed_transactions: [{ seller_transaction_id: 'CAP-NO-ROW' }]
      }
    },
    alertStatus: 500
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /LIVE ACCESS: 1/);
  assert.match(run.stdout, /support alert: failed \(EMAIL_HTTP_500\)/);
  assert.match(run.stderr, /FINDING REFUND_RECONCILIATION_ALERT_NOT_SENT \[critical\]/);
  assert.equal(stub.requests.filter((request) => request.path === '/resend/emails').length, 1);
});

test('reconcile-refunds throttles a repeated support alert for the same finding', async (t) => {
  const stub = await startStub({
    disputes: [{ dispute_id: 'PP-D-LIVE' }],
    disputeDetails: {
      'PP-D-LIVE': {
        dispute_id: 'PP-D-LIVE',
        create_time: '2026-12-20T09:00:00.000Z',
        disputed_transactions: [{ seller_transaction_id: 'CAP-NO-ROW' }]
      }
    }
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED', timestamp: '2026-12-20T09:00:00.000Z' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = await runCli(['--queue', file], cliEnv(stub.baseUrl));
  assert.equal(first.status, 2, first.stderr);
  assert.match(first.stdout, /support alert: sent/);
  assert.equal(stub.requests.filter((request) => request.path === '/resend/emails').length, 1);

  const second = await runCli(['--queue', file], cliEnv(stub.baseUrl));
  assert.equal(second.status, 2, second.stderr);
  assert.match(second.stdout, /LIVE ACCESS: 1/);
  assert.match(second.stdout, /support alert: throttled/);
  assert.equal(stub.requests.filter((request) => request.path === '/resend/emails').length, 1);
});

test('reconcile-refunds auto-revokes a confirmed refund and confirms the queue row is REFUNDED', async (t) => {
  const stub = await startStub({
    refunds: [refundDetail({ id: 'REF-AUTO', captureId: 'CAP-AUTO' })]
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-AUTO', capture_id: 'CAP-AUTO', status: 'DELIVERED', amount: 19, currency: 'USD' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /auto-revoked: 1 confirmed refund or dispute finding\(s\); queue row confirmed REFUNDED and access blocked/);
  assert.match(run.stdout, /no refunded order with live access\./);
  assert.equal(stub.requests.some((request) => request.path === '/resend/emails'), false);
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const latest = entries.at(-1);
  assert.equal(latest.order_id, 'ORD-AUTO');
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.reason, 'paypal_refund');
});

test('reconcile-refunds auto-revokes a matched dispute and confirms the queue row is REFUNDED', async (t) => {
  const stub = await startStub({
    disputes: [{ dispute_id: 'PP-D-AUTO' }],
    disputeDetails: {
      'PP-D-AUTO': {
        dispute_id: 'PP-D-AUTO',
        status: 'OPEN',
        create_time: '2026-12-20T09:00:00.000Z',
        disputed_transactions: [{ seller_transaction_id: 'CAP-D-AUTO' }]
      }
    }
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-D-AUTO', capture_id: 'CAP-D-AUTO', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /auto-revoked: 1 confirmed refund or dispute finding\(s\); queue row confirmed REFUNDED and access blocked/);
  assert.match(run.stdout, /no refunded order with live access\./);
  assert.equal(stub.requests.some((request) => request.path === '/resend/emails'), false);
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const latest = entries.at(-1);
  assert.equal(latest.order_id, 'ORD-D-AUTO');
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.reason, 'paypal_dispute');
  assert.equal(latest.dispute_id, 'PP-D-AUTO');
  assert.equal(latest.refund_id, null);
});

test('reconcile-refunds alerts support when the scheduled run was missed', async (t) => {
  const stub = await startStub({});
  t.after(() => stub.close());
  const { dir, file } = tempQueue([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = `${file}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({
    __last_success_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl, {
    REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000'
  }));

  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /RUN GAP: missed scheduled run/);
  assert.match(run.stdout, /schedule alert: sent/);
  const emails = stub.requests.filter((request) => request.path === '/resend/emails');
  assert.equal(emails.length, 1);
  assert.match(emails[0].body.subject, /missed scheduled runs/);
  assert.match(emails[0].body.text, /last success/);
});

test('reconcile-refunds --revoke supports dry-run and confirms the queue row is REFUNDED', async (t) => {
  const { dir, file } = tempQueue([
    { order_id: 'ORD-MANUAL', capture_id: 'CAP-MANUAL', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = cliEnv('http://127.0.0.1:1');
  const readQueue = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  const dry = await runCli(['--queue', file, '--revoke', 'order:ORD-MANUAL', '--dry-run'], env);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run: would set ORD-MANUAL \(capture CAP-MANUAL\) from DELIVERED to REFUNDED\./);
  assert.equal(readQueue().at(-1).status, 'DELIVERED');

  const run = await runCli(['--queue', file, '--revoke', 'order:ORD-MANUAL'], env);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Revoked order:ORD-MANUAL: queue row ORD-MANUAL confirmed REFUNDED and access blocked \(changed\)\./);
  const latest = readQueue().at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.reason, 'paypal_refund');
});

test('reconcile-refunds --resolve marks a finding resolved in the local state file', async (t) => {
  const { dir, file } = tempQueue([
    { order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = `${file}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({
    'order:ORD-LIVE': {
      last_event_at: '2026-12-20T09:00:00.000Z',
      updated_at: new Date().toISOString(),
      resolved_at: null
    }
  }, null, 2));

  const run = await runCli(['--queue', file, '--resolve', 'order:ORD-LIVE'], cliEnv('http://127.0.0.1:1'));

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Marked order:ORD-LIVE resolved/);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.ok(state['order:ORD-LIVE'].resolved_at);
});

test('reconcile-refunds exits 1 when the queue file is missing instead of reporting a clean scan', async () => {
  const missing = path.join(os.tmpdir(), `missing-queue-${Date.now()}.log`);
  const run = await runCli(['--queue', missing], cliEnv('http://127.0.0.1:1'));

  assert.equal(run.status, 1);
  assert.match(run.stderr, /Fulfillment queue file not found/);
  assert.doesNotMatch(run.stdout, /no refunded order with live access/);
});

test('reconcile-refunds exits 1, prints the PayPal source error, and emails the scan-failure alert', async (t) => {
  const stub = await startStub({
    refundError: { status: 400, name: 'INVALID_REQUEST' }
  });
  t.after(() => stub.close());
  const { dir, file } = tempQueue([
    { order_id: 'ORD-ANY', capture_id: 'CAP-ANY', status: 'DELIVERED' }
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = await runCli(['--queue', file], cliEnv(stub.baseUrl));

  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /scanned 0 refund\(s\) and 0 dispute transaction\(s\)/);
  assert.match(run.stdout, /no refunded order with live access\./);
  assert.match(run.stdout, /ERROR refunds: PayPal request failed \(400\) GET \/v1\/reporting\/transactions/);
  assert.match(run.stdout, /INVALID_REQUEST/);
  const emails = stub.requests.filter((request) => request.path === '/resend/emails');
  assert.equal(emails.length, 1);
  assert.match(emails[0].body.subject, /ACTION REQUIRED: refund reconciliation scan failed \(refunds\)/);
  assert.match(emails[0].body.text, /refunds: PayPal request failed \(400\)/);
});
