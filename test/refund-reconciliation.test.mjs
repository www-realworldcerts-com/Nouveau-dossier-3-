import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkRefundReconciliationWatchdog,
  extractPayPalDisputes,
  extractPayPalRefundTransactions,
  findRefundedOrdersWithLiveAccess,
  loadFulfillmentQueueEntries,
  loadPayPalRefundAndDisputeReferences,
  markRefundFindingResolved,
  reconcileRefundedAccess,
  revokeRefundFinding
} from '../src/financial/refund-reconciliation.mjs';

const tempDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refund-reconcile-'));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function callAccess(handler, token) {
  const req = {
    method: 'GET',
    url: '/access/' + encodeURIComponent(token),
    headers: { host: 'localhost', 'user-agent': 'test', accept: '*/*' },
    socket: { remoteAddress: '127.0.0.1' },
    readableEnded: true,
    rawBody: ''
  };
  const res = {
    statusCode: 200,
    body: '',
    setHeader() {},
    writeHead(status) { this.statusCode = status; return this; },
    end(body) { this.body = String(body ?? ''); }
  };
  await handler(req, res);
  return res;
}

function transactionsResponse() {
  return {
    transaction_details: [
      {
        transaction_info: {
          transaction_id: 'REFUND-1',
          transaction_status: 'S',
          transaction_event_code: 'T1107',
          paypal_reference_id: 'CAP-1',
          paypal_reference_id_type: 'TXN',
          transaction_initiation_date: '2026-12-20T09:00:00Z',
          transaction_amount: { value: '-19.00', currency_code: 'USD' }
        }
      },
      {
        transaction_info: {
          transaction_id: 'PAYMENT-1',
          transaction_status: 'S',
          transaction_event_code: 'T0006',
          paypal_reference_id: 'ORD-1',
          paypal_reference_id_type: 'ODR',
          transaction_amount: { value: '19.00', currency_code: 'USD' }
        }
      },
      {
        transaction_info: {
          transaction_id: 'REFUND-FAILED',
          transaction_status: 'D',
          transaction_event_code: 'T1107',
          paypal_reference_id: 'CAP-2',
          paypal_reference_id_type: 'TXN',
          transaction_amount: { value: '-19.00', currency_code: 'USD' }
        }
      }
    ]
  };
}

test('refund extraction keeps successful refund rows and their capture reference', () => {
  const refunds = extractPayPalRefundTransactions(transactionsResponse());
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].kind, 'refund');
  assert.equal(refunds[0].refund_id, 'REFUND-1');
  assert.equal(refunds[0].reference_id, 'CAP-1');
  assert.equal(refunds[0].created_at, '2026-12-20T09:00:00Z');
  assert.equal(refunds[0].refund_amount, '-19.00');
  assert.equal(refunds[0].refund_currency, 'USD');
});

test('refund extraction labels reversals and chargebacks by their event code', () => {
  const refunds = extractPayPalRefundTransactions({
    transaction_details: [
      {
        transaction_info: {
          transaction_id: 'REV-1',
          transaction_status: 'S',
          transaction_event_code: 'T1106',
          paypal_reference_id: 'CAP-REV',
          transaction_initiation_date: '2026-12-20T09:00:00Z',
          transaction_amount: { value: '-7.50', currency_code: 'USD' }
        }
      },
      {
        transaction_info: {
          transaction_id: 'CB-1',
          transaction_status: 'S',
          transaction_event_code: 'T1201',
          paypal_reference_id: 'CAP-CB',
          transaction_initiation_date: '2026-12-20T09:00:00Z',
          transaction_amount: { value: '-7.50', currency_code: 'USD' }
        }
      }
    ]
  });
  assert.equal(refunds.length, 2);
  assert.equal(refunds[0].kind, 'reversal');
  assert.equal(refunds[1].kind, 'chargeback');
});

test('dispute extraction covers every transaction a dispute names and marks only open disputes', () => {
  const disputes = extractPayPalDisputes([
    {
      dispute_id: 'PP-D-1',
      status: 'OPEN',
      disputed_transactions: [
        { seller_transaction_id: 'CAP-1' },
        { seller_transaction_id: 'CAP-2' }
      ]
    },
    {
      dispute_id: 'PP-D-2',
      status: 'WAITING_FOR_SELLER_RESPONSE',
      disputed_transactions: [{ seller_transaction_id: 'CAP-3' }]
    },
    {
      dispute_id: 'PP-D-3',
      status: 'RESOLVED',
      dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' },
      disputed_transactions: [{ seller_transaction_id: 'CAP-4' }]
    },
    {
      dispute_id: 'PP-D-4',
      status: 'OTHER',
      disputed_transactions: [{ seller_transaction_id: 'CAP-5' }]
    }
  ]);
  assert.equal(disputes.length, 5);
  assert.deepEqual(disputes.map((row) => row.reference_id), ['CAP-1', 'CAP-2', 'CAP-3', 'CAP-4', 'CAP-5']);
  assert.ok(disputes.every((row) => row.kind === 'dispute'));
  assert.deepEqual(disputes.map((row) => row.dispute_open), [true, true, true, false, false]);
  assert.deepEqual(disputes.map((row) => row.dispute_status), ['OPEN', 'OPEN', 'WAITING_FOR_SELLER_RESPONSE', 'RESOLVED', 'OTHER']);
  assert.deepEqual(disputes.map((row) => row.dispute_outcome), [null, null, null, 'RESOLVED_SELLER_FAVOUR', null]);
});

function mockLockQuery(sql) {
  if (sql.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }] };
  if (sql.startsWith('SELECT pg_advisory_lock')) return { rows: [{ pg_advisory_lock: true }] };
  if (sql.startsWith('SELECT pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
  return null;
}

function fakePaypal({ refunds = [], disputes = [] } = {}) {
  return {
    searchTransactions: async () => ({
      transaction_details: refunds.map((refund) => ({
        transaction_info: {
          transaction_id: refund.refund_id,
          transaction_status: 'S',
          transaction_event_code: refund.code || 'T1107',
          paypal_reference_id: refund.reference_id,
          transaction_initiation_date: refund.created_at || '2026-12-20T09:00:00.000Z',
          ...(refund.amount || refund.currency
            ? { transaction_amount: { value: refund.amount, currency_code: refund.currency } }
            : {})
        }
      }))
    }),
    listDisputes: async () => ({
      items: disputes.map((dispute) => ({ dispute_id: dispute.dispute_id }))
    }),
    getDispute: async (id) => {
      const dispute = disputes.find((item) => item.dispute_id === id);
      return {
        dispute_id: id,
        create_time: dispute?.created_at || '2026-12-20T09:00:00.000Z',
        status: dispute?.status || 'OPEN',
        ...(dispute?.dispute_outcome ? { dispute_outcome: dispute.dispute_outcome } : {}),
        disputed_transactions: disputes
          .filter((item) => item.dispute_id === id)
          .map((item) => ({ seller_transaction_id: item.reference_id }))
      };
    }
  };
}

test('refunded orders are matched by capture and order id, and only live rows are flagged', () => {
  const entries = [
    { order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED' },
    { order_id: 'ORD-REVOKED', capture_id: 'CAP-REVOKED', status: 'REFUNDED', access_revoked: true },
    { order_id: 'ORD-ORDER-REF', capture_id: 'CAP-ORDER-REF', status: 'PENDING_EMAIL' }
  ];
  const result = findRefundedOrdersWithLiveAccess({
    references: [
      { kind: 'refund', refund_id: 'REF-1', reference_id: 'CAP-LIVE', refund_amount: '-7.50', refund_currency: 'USD' },
      { kind: 'refund', refund_id: 'REF-1B', reference_id: 'CAP-LIVE', refund_amount: '-4.25', refund_currency: 'USD' },
      { kind: 'refund', refund_id: 'REF-2', reference_id: 'CAP-REVOKED', refund_amount: '-19.00', refund_currency: 'USD' },
      { kind: 'dispute', dispute_id: 'PP-D-1', reference_id: 'ORD-ORDER-REF' },
      { kind: 'refund', refund_id: 'REF-UNKNOWN', reference_id: 'CAP-NOPE', refund_amount: '-5.00', refund_currency: 'USD' },
      { kind: 'refund', refund_id: 'REF-UNKNOWN-2', reference_id: 'CAP-NOPE', refund_amount: '-2.50', refund_currency: 'USD' }
    ],
    entries
  });
  const matched = result.live_access.filter((row) => row.order_id);
  assert.deepEqual(matched.map((row) => row.order_id).sort(), ['ORD-LIVE', 'ORD-ORDER-REF']);
  const missing = result.live_access.filter((row) => !row.order_id);
  assert.equal(missing.length, 1, 'a refund with no queue row is flagged once');
  assert.equal(missing[0].reference_id, 'CAP-NOPE');
  assert.equal(missing[0].status, 'NO_QUEUE_ROW');
  const live = matched.find((row) => row.order_id === 'ORD-LIVE');
  assert.equal(live.refund_amount, '-11.75');
  assert.equal(live.refund_currency, 'USD');
  assert.equal(missing[0].refund_amount, '-7.50');
  assert.equal(missing[0].refund_currency, 'USD');
  assert.equal(result.already_revoked_count, 1);
});

test('reconciliation emails support when a refunded order still has live access', async () => {
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-LIVE',
        reference_id: 'CAP-LIVE',
        amount: '-19.00',
        currency: 'USD'
      }]
    }),
    entries: [{ order_id: 'ORD-LIVE', capture_id: 'CAP-LIVE', status: 'DELIVERED' }],
    env: { RESEND_API_KEY: 're_test', FULFILLMENT_FROM_EMAIL: 'billing@realworldcerts.com', FULFILLMENT_SUPPORT_EMAIL: 'support@realworldcerts.com' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.resend.com/emails');
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(report.live_access_count, 1);
  assert.equal(report.alert.ok, true);
  assert.equal(report.alert.to, 'support@realworldcerts.com');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['support@realworldcerts.com']);
  assert.match(sent[0].subject, /ACTION REQUIRED/);
  assert.match(sent[0].subject, /live access/);
  assert.match(sent[0].text, /ORD-LIVE/);
  assert.match(sent[0].text, /CAP-LIVE/);
  assert.equal(report.live_access[0].refund_amount, '-19.00');
  assert.equal(report.live_access[0].refund_currency, 'USD');
  assert.match(sent[0].text, /REF-LIVE/);
  assert.match(sent[0].text, /refund REF-LIVE; total refund amount -19\.00 USD/);
  assert.match(sent[0].text, /status REFUNDED/);
  assert.match(sent[0].text, /access_revoked true/);
  assert.match(sent[0].text, /confirm \/access returns 410/);
});

test('reconciliation alerts support for a disputed order whose access is still live', async () => {
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-LIVE', reference_id: 'CAP-DISPUTE' }]
    }),
    entries: [{ order_id: 'ORD-DISPUTE', capture_id: 'CAP-DISPUTE', status: 'PENDING_EMAIL' }],
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-2' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].dispute_status, 'OPEN');
  assert.equal(report.live_access[0].dispute_outcome, null);
  assert.match(sent[0].text, /PP-D-LIVE/);
  assert.match(sent[0].text, /dispute PP-D-LIVE \(status OPEN\)/);
});

test('a restored seller-won dispute is not reported as live access', () => {
  const result = findRefundedOrdersWithLiveAccess({
    references: [
      {
        kind: 'dispute',
        dispute_id: 'PP-D-WON',
        reference_id: 'CAP-WON',
        dispute_status: 'RESOLVED',
        dispute_outcome: 'RESOLVED_SELLER_FAVOUR',
        dispute_open: false
      },
      {
        kind: 'dispute',
        dispute_id: 'PP-D-OTHER',
        reference_id: 'CAP-OTHER',
        dispute_status: 'RESOLVED',
        dispute_outcome: 'RESOLVED_SELLER_FAVOUR',
        dispute_open: false
      }
    ],
    entries: [
      {
        order_id: 'ORD-WON',
        capture_id: 'CAP-WON',
        status: 'DELIVERED',
        access_revoked: false,
        access_restored: true,
        dispute_id: 'PP-D-WON'
      },
      { order_id: 'ORD-OTHER', capture_id: 'CAP-OTHER', status: 'DELIVERED' }
    ]
  });
  assert.deepEqual(result.live_access.map((row) => row.order_id), ['ORD-OTHER']);
});

test('reconciliation skips a restored seller-won dispute and clears its saved finding', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-RESTORED',
    capture_id: 'CAP-RESTORED',
    status: 'DELIVERED',
    access_revoked: false,
    access_restored: true,
    restored_by: 'paypal_webhook',
    dispute_id: 'PP-D-RESTORED',
    dispute_outcome: 'RESOLVED_SELLER_FAVOUR'
  }) + '\n');
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
    'order:ORD-RESTORED': {
      last_event_at: '2026-12-20T09:00:00.000Z',
      updated_at: '2026-12-20T09:05:00.000Z',
      resolved_at: null,
      order_id: 'ORD-RESTORED',
      capture_id: 'CAP-RESTORED',
      status: 'DELIVERED',
      kind: 'dispute',
      dispute_id: 'PP-D-RESTORED',
      dispute_status: 'RESOLVED',
      dispute_outcome: 'RESOLVED_SELLER_FAVOUR'
    }
  }));
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-RESTORED',
        reference_id: 'CAP-RESTORED',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-unexpected' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(report.live_access_count, 0);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.ok(state['order:ORD-RESTORED'].resolved_at, 'the old finding is marked resolved');
});

test('reconciliation alerts support for a stuck PROCESSING claim in the local file claim store', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const claimsDir = `${queueFile}.webhook-events.claims`;
  fs.mkdirSync(claimsDir, { recursive: true });
  fs.writeFileSync(path.join(claimsDir, 'stuck.claim'), JSON.stringify({
    event_id: 'refund:REF-STUCK-FILE-1',
    owner: 'owner-stuck',
    claimed_at: '2026-12-22T09:30:00.000Z'
  }));
  fs.writeFileSync(path.join(claimsDir, 'fresh.claim'), JSON.stringify({
    event_id: 'refund:REF-FRESH-FILE-1',
    owner: 'owner-fresh',
    claimed_at: '2026-12-22T09:55:00.000Z'
  }));
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    now: new Date('2026-12-22T10:00:00.000Z'),
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(report.stuck_webhook_event_count, 1);
  assert.equal(report.stuck_webhook_events[0].event_id, 'refund:REF-STUCK-FILE-1');
  assert.equal(report.stuck_webhook_alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /stuck in PROCESSING/);
  assert.match(sent[0].text, /REF-STUCK-FILE-1/);
  assert.doesNotMatch(sent[0].text, /REF-FRESH-FILE-1/);
});

test('reconciliation reclaims an expired file PROCESSING claim', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const claimsDir = `${queueFile}.webhook-events.claims`;
  fs.mkdirSync(claimsDir, { recursive: true });
  const claimFile = path.join(claimsDir, 'expired.claim');
  fs.writeFileSync(claimFile, JSON.stringify({
    event_id: 'refund:REF-RECLAIM-FILE-1',
    owner: 'owner-expired',
    claimed_at: '2026-12-22T09:00:00.000Z'
  }));
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env: {
      PAYPAL_WEBHOOK_STUCK_PROCESSING_MS: '60000',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    now: new Date('2026-12-22T10:00:00.000Z'),
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  });
  assert.equal(report.reclaimed_webhook_event_count, 1);
  assert.equal(report.reclaimed_webhook_events[0].event_id, 'refund:REF-RECLAIM-FILE-1');
  assert.equal(fs.existsSync(claimFile), false);
});

test('reconciliation throttles a repeated stuck PROCESSING webhook alert', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const claimsDir = `${queueFile}.webhook-events.claims`;
  fs.mkdirSync(claimsDir, { recursive: true });
  fs.writeFileSync(path.join(claimsDir, 'stuck.claim'), JSON.stringify({
    event_id: 'refund:REF-STUCK-FILE-2',
    owner: 'owner-stuck',
    claimed_at: '2026-12-22T09:30:00.000Z'
  }));
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const first = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000),
      REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '900000'
    },
    now: new Date('2026-12-22T10:00:00.000Z'),
    fetchImpl
  });
  // The first run reclaims the expired claim; recreate it so the second run
  // still sees a stuck claim and exercises alert throttling.
  fs.writeFileSync(path.join(claimsDir, 'stuck.claim'), JSON.stringify({
    event_id: 'refund:REF-STUCK-FILE-2',
    owner: 'owner-stuck',
    claimed_at: '2026-12-22T09:30:00.000Z'
  }));
  const second = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000),
      REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '900000'
    },
    now: new Date('2026-12-22T10:05:00.000Z'),
    fetchImpl
  });
  assert.equal(first.stuck_webhook_alert.ok, true);
  assert.equal(second.stuck_webhook_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1);
});

test('reconciliation skips a seller-won dispute resolved before revocation and clears its saved finding', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-EARLY-WON',
    capture_id: 'CAP-EARLY-WON',
    status: 'DELIVERED',
    access_revoked: false
  }) + '\n');
  fs.writeFileSync(`${queueFile}.webhook-events.json`, JSON.stringify({
    'dispute_resolved:PP-D-EARLY-WON': {
      outcome: 'NOT_REVOKED',
      recorded_at: '2026-12-20T09:00:00.000Z'
    }
  }));
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
    'order:ORD-EARLY-WON': {
      last_event_at: '2026-12-20T09:00:00.000Z',
      updated_at: '2026-12-20T09:05:00.000Z',
      resolved_at: null,
      order_id: 'ORD-EARLY-WON',
      capture_id: 'CAP-EARLY-WON',
      status: 'DELIVERED',
      kind: 'dispute',
      dispute_id: 'PP-D-EARLY-WON',
      dispute_status: 'RESOLVED',
      dispute_outcome: 'RESOLVED_SELLER_FAVOUR'
    }
  }));
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-EARLY-WON',
        reference_id: 'CAP-EARLY-WON',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-unexpected' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(report.live_access_count, 0);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.ok(state['order:ORD-EARLY-WON'].resolved_at, 'the old finding is marked resolved');
});

test('reconciliation alerts support when a refund matches no fulfillment_queue row', async () => {
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{ kind: 'refund', refund_id: 'REF-ORPHAN', reference_id: 'CAP-ORPHAN' }]
    }),
    entries: [{ order_id: 'ORD-OTHER', capture_id: 'CAP-OTHER', status: 'DELIVERED' }],
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-orphan' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].order_id, null);
  assert.equal(report.live_access[0].status, 'NO_QUEUE_ROW');
  assert.equal(report.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /No fulfillment_queue row matches refund REF-ORPHAN/);
  assert.match(sent[0].text, /CAP-ORPHAN/);
});

test('refund amount and currency stay in saved findings and reminder alerts', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const firstAt = new Date('2026-12-22T10:05:00Z');
  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-PARTIAL',
        reference_id: 'CAP-NO-ROW',
        amount: '-5.00',
        currency: 'USD'
      }, {
        kind: 'refund',
        refund_id: 'REF-PARTIAL-2',
        reference_id: 'CAP-NO-ROW',
        amount: '-2.50',
        currency: 'USD'
      }]
    }),
    now: firstAt
  });
  assert.equal(first.live_access_count, 1);
  assert.equal(first.live_access[0].refund_amount, '-7.50');
  assert.equal(first.live_access[0].refund_currency, 'USD');
  assert.match(sent[0].text, /refund REF-PARTIAL \(1 of 2 refunds\); total refund amount -7\.50 USD/);
  assert.match(sent[0].text, /refund REF-PARTIAL: -5\.00 USD on 2026-12-20T09:00:00\.000Z/);
  assert.match(sent[0].text, /refund REF-PARTIAL-2: -2\.50 USD on 2026-12-20T09:00:00\.000Z/);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['reference:CAP-NO-ROW'].refund_amount, '-7.50');
  assert.equal(state['reference:CAP-NO-ROW'].refund_currency, 'USD');
  assert.equal(state['reference:CAP-NO-ROW'].refund_items.length, 2);

  const reminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({}),
    now: new Date(firstAt.getTime() + 24 * 60 * 60 * 1000)
  });
  assert.equal(reminder.alert.reminder, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /refund REF-PARTIAL \(1 of 2 refunds\); total refund amount -7\.50 USD/);
});

test('the alert lists each refund on its own line, including one with a missing amount', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-LINE-1',
        reference_id: 'CAP-LINES',
        amount: '-7.50',
        currency: 'USD',
        created_at: '2026-12-20T09:00:00.000Z'
      }, {
        kind: 'refund',
        refund_id: 'REF-LINE-MISSING',
        reference_id: 'CAP-LINES',
        created_at: '2026-12-20T09:05:00.000Z'
      }]
    }),
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].refund_items.length, 2, 'the missing-amount refund is counted');
  assert.equal(report.live_access[0].refund_amount, null, 'a missing amount leaves the total unknown');
  assert.match(sent[0].text, /refund REF-LINE-1 \(1 of 2 refunds\)/);
  assert.match(sent[0].text, /  - refund REF-LINE-1: -7\.50 USD on 2026-12-20T09:00:00\.000Z\n  - refund REF-LINE-MISSING: amount unknown on 2026-12-20T09:05:00\.000Z/);
  assert.doesNotMatch(sent[0].text, /NaN/);
});

test('a saved refund total carries forward across scan windows without double counting', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const oldRefund = {
    kind: 'refund',
    refund_id: 'REF-OLD',
    reference_id: 'CAP-WINDOW',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-09-25T10:00:00.000Z'
  };
  const newRefund = {
    kind: 'refund',
    refund_id: 'REF-NEW',
    reference_id: 'CAP-WINDOW',
    amount: '-6.50',
    currency: 'USD',
    created_at: '2026-12-02T10:00:00.000Z'
  };

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [oldRefund] }),
    now: new Date('2026-10-01T10:05:00.000Z')
  });
  assert.equal(first.live_access[0].refund_amount, '-19.00');
  assert.match(sent[0].text, /total refund amount -19\.00 USD/);

  const second = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [newRefund] }),
    now: new Date('2026-12-05T10:05:00.000Z')
  });
  assert.equal(second.live_access[0].refund_amount, '-25.50');
  assert.equal(second.live_access[0].refund_currency, 'USD');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /refund REF-NEW \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  let state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['reference:CAP-WINDOW'].refund_amount, '-25.50');
  assert.equal(state['reference:CAP-WINDOW'].refund_items.length, 2);

  const third = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [oldRefund, newRefund] }),
    now: new Date('2026-12-06T11:05:00.000Z')
  });
  assert.equal(third.live_access[0].refund_amount, '-25.50', 'an overlapping window does not count a refund twice');
  assert.equal(sent.length, 3);
  assert.match(sent[2].text, /refund REF-OLD \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['reference:CAP-WINDOW'].refund_amount, '-25.50');
  assert.equal(state['reference:CAP-WINDOW'].refund_items.length, 2);
});

test('a new refund on a saved finding advances the event time and re-alerts inside the cooldown', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-REALERT',
    capture_id: 'CAP-REALERT',
    status: 'DELIVERED',
    amount: 30,
    currency: 'USD',
    timestamp: '2026-12-20T09:00:00.000Z'
  }) + '\n');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const firstRefund = {
    kind: 'refund',
    refund_id: 'REF-ONE',
    reference_id: 'CAP-REALERT',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-12-20T09:05:00.000Z'
  };
  const secondRefund = {
    kind: 'refund',
    refund_id: 'REF-TWO',
    reference_id: 'CAP-REALERT',
    amount: '-6.50',
    currency: 'USD',
    created_at: '2026-12-20T10:05:00.000Z'
  };

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [firstRefund] }),
    now: new Date('2026-12-20T09:10:00.000Z')
  });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  const second = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [secondRefund] }),
    now: new Date('2026-12-20T10:10:00.000Z')
  });
  assert.equal(second.alert.ok, true);
  assert.equal(second.alert.skipped, undefined, 'a new refund alerts inside the 24-hour cooldown');
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /refund REF-TWO \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-REALERT'].last_event_at, '2026-12-20T10:05:00.000Z');
  assert.equal(state['order:ORD-REALERT'].refund_amount, '-25.50');
  assert.equal(state['order:ORD-REALERT'].refund_items.length, 2);

  const third = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [secondRefund] }),
    now: new Date('2026-12-20T10:25:00.000Z')
  });
  assert.equal(third.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 2, 'an already alerted refund does not alert again');
});

test('a failed alert for a new refund keeps the old saved details so the next run retries', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-RETRY',
    capture_id: 'CAP-RETRY',
    status: 'DELIVERED',
    amount: 30,
    currency: 'USD',
    timestamp: '2026-12-20T09:00:00.000Z'
  }) + '\n');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      const status = sent.length === 2 ? 500 : 200;
      return new Response(JSON.stringify(status === 200 ? { id: `email-${sent.length}` } : { message: 'alert down' }), {
        status,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const firstRefund = {
    kind: 'refund',
    refund_id: 'REF-RETRY-1',
    reference_id: 'CAP-RETRY',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-12-20T09:05:00.000Z'
  };
  const secondRefund = {
    kind: 'refund',
    refund_id: 'REF-RETRY-2',
    reference_id: 'CAP-RETRY',
    amount: '-6.50',
    currency: 'USD',
    created_at: '2026-12-20T10:05:00.000Z'
  };

  await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [firstRefund] }),
    now: new Date('2026-12-20T09:10:00.000Z')
  });

  const failed = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [secondRefund] }),
    now: new Date('2026-12-20T10:10:00.000Z')
  });
  assert.equal(failed.alert.ok, false);
  let state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-RETRY'].last_event_at, '2026-12-20T09:00:00.000Z');
  assert.equal(state['order:ORD-RETRY'].refund_amount, '-19.00');
  assert.equal(state['order:ORD-RETRY'].refund_items.length, 1);

  const retried = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [secondRefund] }),
    now: new Date('2026-12-20T10:11:00.000Z')
  });
  assert.equal(retried.alert.ok, true);
  assert.equal(sent.length, 3);
  assert.match(sent[2].text, /refund REF-RETRY-2 \(1 of 2 refunds\); total refund amount -25\.50 USD/);
  state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-RETRY'].refund_amount, '-25.50');
  assert.equal(state['order:ORD-RETRY'].refund_items.length, 2);
});

test('refund alert emails send a stable idempotency key so retries do not duplicate', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const requests = [];
  const base = {
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      requests.push({ body: JSON.parse(init.body), headers: init.headers });
      const status = requests.length === 1 ? 500 : 200;
      return new Response(JSON.stringify(status === 200 ? { id: `email-${requests.length}` } : { message: 'alert down' }), {
        status,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const refund = {
    kind: 'refund',
    refund_id: 'REF-IDEM',
    reference_id: 'CAP-IDEM',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-12-20T09:00:00.000Z'
  };

  const failed = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: new Date('2026-12-20T09:05:00.000Z')
  });
  assert.equal(failed.alert.ok, false);

  const retried = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: new Date('2026-12-20T09:10:00.000Z')
  });
  assert.equal(retried.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers['Idempotency-Key'].length, 64);
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key'], 'a retry reuses the idempotency key');

  const reminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: new Date('2026-12-21T09:10:00.000Z')
  });
  assert.equal(reminder.alert.reminder, true);
  assert.equal(requests.length, 3);
  assert.notEqual(requests[2].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key'], 'a reminder gets its own idempotency key');
});

test('a reminder with a short cooldown gets a new key while a retry reuses its key', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const requests = [];
  let failNext = false;
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000),
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      requests.push({ headers: init.headers });
      if (failNext) {
        failNext = false;
        return new Response(JSON.stringify({ message: 'alert down' }), {
          status: 500,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const refund = {
    kind: 'refund',
    refund_id: 'REF-SHORT',
    reference_id: 'CAP-SHORT',
    amount: '-19.00',
    currency: 'USD',
    created_at: '2026-12-20T09:00:00.000Z'
  };
  const hour = 60 * 60 * 1000;
  const startMs = Date.parse('2026-12-20T09:05:00.000Z');
  const at = (offsetMs) => new Date(startMs + offsetMs);

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: at(0)
  });
  assert.equal(first.alert.ok, true);
  assert.equal(requests.length, 1);

  const firstReminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: at(hour)
  });
  assert.equal(firstReminder.alert.reminder, true);
  assert.equal(requests.length, 2);
  assert.notEqual(requests[1].headers['Idempotency-Key'], requests[0].headers['Idempotency-Key'], 'the first reminder gets a new key');

  const secondReminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: at(2 * hour)
  });
  assert.equal(secondReminder.alert.reminder, true);
  assert.equal(requests.length, 3);
  assert.notEqual(requests[2].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key'], 'a later reminder inside the Resend window gets a new key');

  failNext = true;
  const failedReminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: at(3 * hour)
  });
  assert.equal(failedReminder.alert.ok, false);
  assert.equal(requests.length, 4);

  const retriedReminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [refund] }),
    now: at(3 * hour + 60 * 1000)
  });
  assert.equal(retriedReminder.alert.ok, true);
  assert.equal(retriedReminder.alert.reminder, true);
  assert.equal(requests.length, 5);
  assert.equal(requests[4].headers['Idempotency-Key'], requests[3].headers['Idempotency-Key'], 'a retry of the same reminder reuses its key');
});

test('short-cooldown watchdog and scan-failure alerts get a new key per cycle while retries reuse the key', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const requests = [];
  let failNext = false;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(60 * 60 * 1000),
    REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000)
  };
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];
  const watchdog = (now) => checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });

  const firstWatchdog = await watchdog('2026-12-22T10:00:00Z');
  assert.equal(firstWatchdog.alert.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(keyAt(0).length, 64);

  const secondWatchdog = await watchdog('2026-12-22T11:00:00Z');
  assert.equal(secondWatchdog.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.equal(requests[1].body.text, requests[0].body.text);
  assert.notEqual(keyAt(1), keyAt(0), 'a new watchdog alert cycle gets a new key');

  failNext = true;
  const failedWatchdog = await watchdog('2026-12-22T12:00:00Z');
  assert.equal(failedWatchdog.alert.ok, false);
  assert.equal(requests.length, 3);

  const retriedWatchdog = await watchdog('2026-12-22T12:05:00Z');
  assert.equal(retriedWatchdog.alert.ok, true);
  assert.equal(requests.length, 4);
  assert.equal(keyAt(3), keyAt(2), 'a retry of the failed watchdog alert reuses its key');

  const refundsDown = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };
  const scan = (now) => reconcileRefundedAccess({
    paypal: refundsDown,
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });

  const firstScan = await scan('2026-12-22T10:05:00Z');
  assert.equal(firstScan.scan_error_alert.ok, true);
  assert.equal(requests.length, 5);
  assert.equal(keyAt(4).length, 64);

  const secondScan = await scan('2026-12-22T11:05:00Z');
  assert.equal(secondScan.scan_error_alert.ok, true);
  assert.equal(requests.length, 6);
  assert.equal(requests[5].body.subject, requests[4].body.subject);
  assert.equal(requests[5].body.text, requests[4].body.text);
  assert.notEqual(keyAt(5), keyAt(4), 'a new scan-failure alert cycle gets a new key');

  failNext = true;
  const failedScan = await scan('2026-12-22T12:05:00Z');
  assert.equal(failedScan.scan_error_alert.ok, false);
  assert.equal(requests.length, 7);

  const retriedScan = await scan('2026-12-22T12:10:00Z');
  assert.equal(retriedScan.scan_error_alert.ok, true);
  assert.equal(requests.length, 8);
  assert.equal(keyAt(7), keyAt(6), 'a retry of the failed scan-failure alert reuses its key');
});

test('a scan-failure alert after a clean scan gets a new key and a retry reuses its key', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  const requests = [];
  let failNext = false;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000),
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
  };
  const refundsDown = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };
  const run = (paypal, now) => reconcileRefundedAccess({
    paypal,
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];

  const first = await run(refundsDown, '2026-12-22T10:05:00Z');
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(requests.length, 1);

  const clean = await run(fakePaypal({}), '2026-12-22T10:15:00Z');
  assert.equal(clean.errors.length, 0);
  assert.equal(requests.length, 1, 'a clean scan sends no alert');
  const afterClean = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterClean['__scan_failure_alert_at:refunds'], undefined, 'a clean scan clears the alert time');
  assert.equal(afterClean['__scan_failure_anchor_at:refunds'], '2026-12-22T10:05:00.000Z', 'a clean scan keeps the alert anchor');

  const repeated = await run(refundsDown, '2026-12-22T10:25:00Z');
  assert.equal(repeated.scan_error_alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.equal(requests[1].body.text, requests[0].body.text);
  assert.notEqual(keyAt(1), keyAt(0), 'a repeat failure after a clean scan gets a new key');

  failNext = true;
  const failed = await run(refundsDown, '2026-12-22T11:25:00Z');
  assert.equal(failed.scan_error_alert.ok, false);
  assert.equal(requests.length, 3);

  const retried = await run(refundsDown, '2026-12-22T11:30:00Z');
  assert.equal(retried.scan_error_alert.ok, true);
  assert.equal(requests.length, 4);
  assert.equal(keyAt(3), keyAt(2), 'a retry of the failed scan-failure alert reuses its key');
});

test('a clean scan keeps an old scan-failure alert time as anchor so a later identical alert gets a new key', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = { RESEND_API_KEY: 're_test' };
  const refundsDown = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };

  const freshQueue = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(freshQueue, '');
  const first = await reconcileRefundedAccess({
    paypal: refundsDown,
    queueFile: freshQueue,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:25:00Z')
  });
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(requests.length, 1);
  const oldKey = requests[0].headers['Idempotency-Key'];

  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
    __last_success_at: '2026-12-22T10:00:00.000Z',
    '__scan_failure_alert_at:refunds': '2026-12-22T10:05:00.000Z'
  }));
  const clean = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:15:00Z')
  });
  assert.equal(clean.errors.length, 0);
  assert.equal(requests.length, 1);
  const afterClean = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(afterClean['__scan_failure_alert_at:refunds'], undefined, 'the clean scan clears the alert time');
  assert.equal(afterClean['__scan_failure_anchor_at:refunds'], '2026-12-22T10:05:00.000Z', 'the clean scan keeps the old alert time as anchor');

  const repeated = await reconcileRefundedAccess({
    paypal: refundsDown,
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:25:00Z')
  });
  assert.equal(repeated.scan_error_alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.equal(requests[1].body.text, requests[0].body.text);
  assert.notEqual(requests[1].headers['Idempotency-Key'], oldKey, 'a later identical alert inside 24 hours gets a new key');
});

test('a watchdog alert after its alert time is cleared gets a new key while the text is unchanged', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  const requests = [];
  let failNext = false;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(60 * 60 * 1000),
    REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000)
  };
  const watchdog = (now) => checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];

  const first = await watchdog('2026-12-22T10:00:00Z');
  assert.equal(first.alert.ok, true);
  assert.equal(requests.length, 1);
  let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.__watchdog_anchor_at, '2026-12-22T10:00:00.000Z');

  const second = await watchdog('2026-12-22T11:00:00Z');
  assert.equal(second.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.equal(requests[1].body.text, requests[0].body.text);
  assert.notEqual(keyAt(1), keyAt(0), 'a new watchdog cooldown cycle gets a new key with the same text');

  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  delete state.__watchdog_alert_at;
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const afterClear = await watchdog('2026-12-22T12:00:00Z');
  assert.equal(afterClear.alert.ok, true);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.subject, requests[1].body.subject);
  assert.equal(requests[2].body.text, requests[1].body.text);
  assert.notEqual(keyAt(2), keyAt(0), 'a cleared alert time does not reuse the first key');
  assert.notEqual(keyAt(2), keyAt(1), 'a watchdog alert after the alert time is cleared gets a new key');

  failNext = true;
  const failed = await watchdog('2026-12-22T13:00:00Z');
  assert.equal(failed.alert.ok, false);
  assert.equal(requests.length, 4);

  const retried = await watchdog('2026-12-22T13:05:00Z');
  assert.equal(retried.alert.ok, true);
  assert.equal(requests.length, 5);
  assert.equal(keyAt(4), keyAt(3), 'a retry of the failed watchdog alert reuses its key');
});

test('a watchdog alert retry reuses its key when the rounded gap changes between the failed send and the retry', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({
    __last_success_at: '2026-12-22T10:00:00.000Z'
  }));
  const requests = [];
  let failNext = true;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(60 * 60 * 1000),
    REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000)
  };
  const watchdog = (now) => checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];

  const failed = await watchdog('2026-12-22T12:05:00Z');
  assert.equal(failed.alert.ok, false);
  assert.equal(requests.length, 1);
  assert.match(requests[0].body.text, /last successful scan was 2 hours ago/);

  const retried = await watchdog('2026-12-22T12:35:00Z');
  assert.equal(retried.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.match(requests[1].body.text, /last successful scan was 3 hours ago/);
  assert.notEqual(requests[1].body.text, requests[0].body.text, 'the rounded gap changed between the failed send and the retry');
  assert.equal(keyAt(1), keyAt(0), 'a retry with changed gap text reuses its key');

  const nextCycle = await watchdog('2026-12-22T13:36:00Z');
  assert.equal(nextCycle.alert.ok, true);
  assert.equal(requests.length, 3);
  assert.notEqual(keyAt(2), keyAt(1), 'a new watchdog cooldown cycle gets a new key');
});

test('a live-access finding with an invalid event time throttles, reminds, and reuses retry keys', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, [
    { order_id: 'ORD-NO-TIME', capture_id: 'CAP-NO-TIME', status: 'DELIVERED', amount: 19, currency: 'USD' },
    { order_id: 'ORD-HAS-TIME', capture_id: 'CAP-HAS-TIME', status: 'DELIVERED', amount: 19, currency: 'USD', timestamp: '2026-12-20T09:00:00.000Z' }
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const stateFile = `${queueFile}.alerts.json`;
  const requests = [];
  let failNext = false;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const paypal = {
    searchTransactions: async () => ({
      transaction_details: [
        {
          transaction_info: {
            transaction_id: 'REF-NO-TIME',
            transaction_status: 'S',
            transaction_event_code: 'T1107',
            paypal_reference_id: 'CAP-NO-TIME',
            transaction_initiation_date: 'not-a-date',
            transaction_amount: { value: '-5.00', currency_code: 'USD' }
          }
        },
        {
          transaction_info: {
            transaction_id: 'REF-HAS-TIME',
            transaction_status: 'S',
            transaction_event_code: 'T1107',
            paypal_reference_id: 'CAP-HAS-TIME',
            transaction_initiation_date: '2026-12-20T09:00:00Z',
            transaction_amount: { value: '-5.00', currency_code: 'USD' }
          }
        }
      ]
    }),
    listDisputes: async () => ({ items: [] })
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000),
    REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(60 * 60 * 1000)
  };
  const run = (now) => reconcileRefundedAccess({
    paypal,
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];

  const first = await run('2026-12-22T10:05:00Z');
  assert.equal(first.live_access_count, 2);
  assert.equal(first.alert.ok, true);
  assert.equal(requests.length, 1);
  let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state['order:ORD-NO-TIME'].last_event_at, '2026-12-22T10:05:00.000Z', 'the first alert time becomes the fallback event time');
  assert.equal(state['order:ORD-HAS-TIME'].last_event_at, '2026-12-20T09:00:00.000Z');

  const throttled = await run('2026-12-22T10:20:00Z');
  assert.equal(throttled.alert.skipped, 'THROTTLED');
  assert.equal(requests.length, 1, 'the finding without an event time does not send a duplicate inside the cooldown');

  const reminder = await run('2026-12-22T11:05:00Z');
  assert.equal(reminder.alert.reminder, true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].body.subject, /ACTION REQUIRED \(REMINDER\)/);
  assert.notEqual(keyAt(1), keyAt(0), 'the reminder gets a new key');

  failNext = true;
  const failed = await run('2026-12-22T12:05:00Z');
  assert.equal(failed.alert.ok, false);
  assert.equal(requests.length, 3);

  const retried = await run('2026-12-22T12:10:00Z');
  assert.equal(retried.alert.ok, true);
  assert.equal(retried.alert.reminder, true);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].body.subject, requests[2].body.subject);
  assert.equal(requests[3].body.text, requests[2].body.text);
  assert.equal(keyAt(3), keyAt(2), 'a retry of the failed reminder reuses its key');
});

test('a queue row that becomes REFUNDED auto-resolves the stored finding', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-AUTO',
    capture_id: 'CAP-AUTO',
    status: 'DELIVERED',
    amount: 30,
    currency: 'USD',
    timestamp: '2026-12-20T09:00:00.000Z'
  }) + '\n');
  const sent = [];
  const base = {
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const partialRefund = {
    kind: 'refund',
    refund_id: 'REF-AUTO',
    reference_id: 'CAP-AUTO',
    amount: '-5.00',
    currency: 'USD',
    created_at: '2026-12-20T09:05:00.000Z'
  };

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [partialRefund] }),
    now: new Date('2026-12-20T09:10:00.000Z')
  });
  assert.equal(first.live_access_count, 1);
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);
  let state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-AUTO'].resolved_at, null);

  fs.appendFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-AUTO',
    capture_id: 'CAP-AUTO',
    status: 'REFUNDED',
    access_revoked: true,
    timestamp: '2026-12-20T09:20:00.000Z'
  }) + '\n');
  const resolved = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({ refunds: [partialRefund] }),
    now: new Date('2026-12-20T09:25:00.000Z')
  });
  assert.equal(resolved.live_access_count, 0);
  assert.equal(resolved.alert, null);
  assert.equal(sent.length, 1, 'no alert is sent for an auto-resolved finding');
  state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.ok(state['order:ORD-AUTO'].resolved_at, 'the finding is marked resolved, not left open');
});

test('a persistent live-access finding alerts once per event timestamp window', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const dispute = {
    kind: 'dispute',
    dispute_id: 'PP-D-PERSIST',
    reference_id: 'CAP-PERSIST',
    created_at: '2026-12-22T10:00:00.000Z'
  };
  const sent = [];
  const base = {
    paypal: fakePaypal({ disputes: [dispute] }),
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const firstAt = new Date('2026-12-22T10:05:00Z');

  const first = await reconcileRefundedAccess({ ...base, now: firstAt });
  assert.equal(first.alert.ok, true);
  assert.equal(first.alert.skipped, undefined);
  assert.equal(sent.length, 1);

  const second = await reconcileRefundedAccess({
    ...base,
    now: new Date(firstAt.getTime() + 15 * 60 * 1000)
  });
  assert.equal(second.live_access_count, 1);
  assert.equal(second.alert.ok, true);
  assert.equal(second.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1, 'the same event timestamp does not email again');

  dispute.created_at = '2026-12-23T10:01:00.000Z';
  const third = await reconcileRefundedAccess({
    ...base,
    now: new Date('2026-12-23T10:05:00Z')
  });
  assert.equal(third.alert.skipped, undefined);
  assert.equal(sent.length, 2, 'a newer event timestamp past the cooldown alerts again');
});

test('an unresolved live-access finding reminds after the cooldown until marked resolved', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const base = {
    paypal: fakePaypal({
      disputes: [{
        kind: 'dispute',
        dispute_id: 'PP-D-REMIND',
        reference_id: 'CAP-REMIND-UNMATCHED',
        created_at: '2026-12-22T10:00:00.000Z'
      }]
    }),
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const firstAt = new Date('2026-12-22T10:05:00Z');
  const first = await reconcileRefundedAccess({ ...base, now: firstAt });
  assert.equal(first.alert.ok, true);
  assert.equal(first.alert.reminder, undefined);
  assert.equal(sent.length, 1);

  const early = await reconcileRefundedAccess({ ...base, now: new Date(firstAt.getTime() + 15 * 60 * 1000) });
  assert.equal(early.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1);

  const remindAt = new Date(firstAt.getTime() + 24 * 60 * 60 * 1000);
  const reminder = await reconcileRefundedAccess({ ...base, now: remindAt });
  assert.equal(reminder.live_access_count, 1);
  assert.equal(reminder.alert.ok, true);
  assert.equal(reminder.alert.reminder, true);
  assert.equal(reminder.alert.skipped, undefined);
  assert.equal(sent.length, 2);
  assert.match(sent[1].subject, /ACTION REQUIRED \(REMINDER\)/);
  assert.match(sent[1].text, /Reminder:/);
  assert.match(sent[1].text, /reference:CAP-REMIND-UNMATCHED/);

  const resolved = await markRefundFindingResolved({
    fingerprint: 'reference:CAP-REMIND-UNMATCHED',
    queueFile,
    at: new Date(remindAt.getTime() + 60 * 1000)
  });
  assert.equal(resolved.fingerprint, 'reference:CAP-REMIND-UNMATCHED');
  const afterResolve = await reconcileRefundedAccess({
    ...base,
    now: new Date(remindAt.getTime() + 24 * 60 * 60 * 1000)
  });
  assert.equal(afterResolve.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 2, 'a resolved finding does not remind again');
});

test('alerts support when a scheduled run is missed or the scan gap exceeds the scan window', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const base = {
    paypal: fakePaypal({}),
    queueFile,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000' },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const t0 = new Date('2026-12-01T00:00:00Z');
  const first = await reconcileRefundedAccess({ ...base, now: t0 });
  assert.equal(first.run_health.last_success_at, null);
  assert.equal(first.run_health.missed_run, false);
  assert.equal(sent.length, 0);

  const onTime = await reconcileRefundedAccess({ ...base, now: new Date(t0.getTime() + 15 * 60 * 1000) });
  assert.equal(onTime.run_health.missed_run, false);
  assert.equal(onTime.run_health.alert, null);
  assert.equal(sent.length, 0);

  const missed = await reconcileRefundedAccess({ ...base, now: new Date(t0.getTime() + 2 * 60 * 60 * 1000) });
  assert.equal(missed.run_health.missed_run, true);
  assert.equal(missed.run_health.gap_exceeds_lookback, false);
  assert.equal(missed.run_health.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /missed scheduled runs/);
  assert.match(sent[0].text, /last success/);

  const recovered = await reconcileRefundedAccess({ ...base, now: new Date(t0.getTime() + 2 * 60 * 60 * 1000 + 15 * 60 * 1000) });
  assert.equal(recovered.run_health.missed_run, false);
  assert.equal(sent.length, 1);

  const gapAt = new Date(t0.getTime() + 2 * 60 * 60 * 1000 + 15 * 60 * 1000 + 31 * 86400000);
  const caughtUp = await reconcileRefundedAccess({ ...base, now: gapAt });
  assert.equal(caughtUp.run_health.missed_run, true);
  assert.equal(caughtUp.run_health.gap_exceeds_lookback, false, 'catch-up scans a 31-day gap');
  assert.equal(caughtUp.run_health.alert.ok, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].subject, /missed scheduled runs/);
  assert.doesNotMatch(sent[1].text, /not scanned/);

  const tooLong = await reconcileRefundedAccess({ ...base, now: new Date(gapAt.getTime() + 91 * 86400000) });
  assert.equal(tooLong.run_health.missed_run, true);
  assert.equal(tooLong.run_health.gap_exceeds_lookback, true);
  assert.equal(tooLong.run_health.scan_window_days, 90);
  assert.equal(tooLong.run_health.alert.ok, true);
  assert.equal(sent.length, 3);
  assert.match(sent[2].subject, /scan window/);
  assert.match(sent[2].text, /90-day scan window, so some refunds or disputes were not scanned/);
});

test('a run-health gap alert retry reuses its key when the gap text changes, and a new cycle gets a new key', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({
    __last_success_at: '2026-12-22T10:00:00.000Z'
  }));
  const requests = [];
  let failNext = true;
  const fetchImpl = async (url, init) => {
    requests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ message: 'alert down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ id: `email-${requests.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = {
    RESEND_API_KEY: 're_test',
    REFUND_RECONCILIATION_MISSED_RUN_MS: String(60 * 60 * 1000)
  };
  const run = (now) => reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env,
    fetchImpl,
    now: new Date(now)
  });
  const keyAt = (index) => requests[index].headers['Idempotency-Key'];

  const failed = await run('2026-12-22T12:05:00Z');
  assert.equal(failed.run_health.alert.ok, false);
  assert.equal(requests.length, 1);
  let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.__last_success_at, '2026-12-22T10:00:00.000Z', 'a failed gap alert does not update the run state');
  assert.equal(state.__run_health_anchor_at, undefined, 'a failed gap alert stores no anchor');

  const retried = await run('2026-12-22T12:35:00Z');
  assert.equal(retried.run_health.alert.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.subject, requests[0].body.subject);
  assert.notEqual(requests[1].body.text, requests[0].body.text, 'the rounded gap changed between tries');
  assert.equal(keyAt(1), keyAt(0), 'a retry with changed gap text reuses its key');

  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.__run_health_anchor_at, '2026-12-22T12:35:00.000Z');
  assert.equal(state.__last_success_at, '2026-12-22T12:35:00.000Z');

  const clean = await run('2026-12-22T12:45:00Z');
  assert.equal(clean.run_health.alert, null);
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.__run_health_anchor_at, '2026-12-22T12:35:00.000Z', 'a clean scan keeps the run-health anchor');

  const nextCycle = await run('2026-12-22T14:00:00Z');
  assert.equal(nextCycle.run_health.alert.ok, true);
  assert.equal(requests.length, 3);
  assert.notEqual(keyAt(2), keyAt(0), 'a new gap cycle gets a new key');
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.__run_health_anchor_at, '2026-12-22T14:00:00.000Z');
});

test('the catch-up scan starts one day before the last success and is capped at 90 days', async () => {
  const runWithGap = async (gapDays) => {
    const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
    fs.writeFileSync(queueFile, '');
    const now = new Date('2026-12-23T00:00:00Z');
    const lastSuccessAt = new Date(now.getTime() - gapDays * 86400000);
    fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
      __last_success_at: lastSuccessAt.toISOString()
    }));
    const calls = [];
    const paypal = fakePaypal({});
    paypal.searchTransactions = async (args) => {
      calls.push(args);
      return { transaction_details: [] };
    };
    const report = await reconcileRefundedAccess({ paypal, queueFile, now, alertSupport: false });
    return { report, calls, now };
  };

  const beyondLookback = await runWithGap(45);
  assert.equal(
    beyondLookback.report.window.from,
    new Date(beyondLookback.now.getTime() - 46 * 86400000).toISOString(),
    'the scan starts one day before the last success, not 30 days back'
  );
  assert.equal(beyondLookback.calls[0].startDate, beyondLookback.report.window.from);

  const capped = await runWithGap(200);
  assert.equal(
    capped.report.window.from,
    new Date(capped.now.getTime() - 90 * 86400000).toISOString(),
    'a 200-day gap is scanned 90 days back'
  );
});

test('PayPal refund search is split into 31-day chunks and merged without duplicates', async () => {
  const from = new Date('2026-09-01T00:00:00Z');
  const to = new Date('2026-12-01T00:00:00Z');
  const calls = [];
  const refund = (refundId, referenceId) => ({
    transaction_info: {
      transaction_id: refundId,
      transaction_status: 'S',
      transaction_event_code: 'T1107',
      paypal_reference_id: referenceId,
      transaction_initiation_date: '2026-10-01T00:00:00Z'
    }
  });
  const paypal = {
    searchTransactions: async ({ startDate, endDate }) => {
      calls.push({ startDate, endDate });
      const details = [refund('REFUND-A', 'CAP-A')];
      if (calls.length === 2) details.push(refund('REFUND-B', 'CAP-B'), refund('REFUND-A', 'CAP-A'));
      return { transaction_details: details };
    },
    listDisputes: async () => ({ items: [] }),
    getDispute: async () => ({})
  };
  const loaded = await loadPayPalRefundAndDisputeReferences({ paypal, from, to });
  assert.equal(loaded.errors.length, 0);
  assert.equal(calls.length, 3, '91 days are split into 31-day chunks');
  for (const call of calls) {
    const spanMs = Date.parse(call.endDate) - Date.parse(call.startDate);
    assert.ok(spanMs <= 31 * 86400000, `chunk is at most 31 days: ${call.startDate} to ${call.endDate}`);
  }
  assert.equal(calls[0].startDate, from.toISOString());
  assert.equal(calls.at(-1).endDate, to.toISOString());
  assert.deepEqual(loaded.refunds.map((row) => row.refund_id), ['REFUND-A', 'REFUND-B']);
});

test('the alert throttle ignores a skewed workflow runner clock', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const base = {
    paypal: fakePaypal({
      disputes: [{
        kind: 'dispute',
        dispute_id: 'PP-D-SKEW',
        reference_id: 'CAP-SKEW-UNMATCHED',
        created_at: '2026-12-22T10:00:00.000Z'
      }]
    }),
    queueFile,
    lookbackDays: 36500,
    env: { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: String(10 * 365 * 86400000), REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000) },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };

  const first = await reconcileRefundedAccess({ ...base, now: new Date('2026-12-22T10:05:00Z') });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  const ahead = await reconcileRefundedAccess({ ...base, now: new Date('2030-01-01T00:00:00Z') });
  assert.equal(ahead.alert.skipped, 'THROTTLED', 'a forward-jumped runner clock does not resend the alert');
  const behind = await reconcileRefundedAccess({ ...base, now: new Date('2020-01-01T00:00:00Z') });
  assert.equal(behind.alert.skipped, 'THROTTLED', 'a backward-jumped runner clock does not change the throttle');
  assert.equal(sent.length, 1);
});

test('confirmed refunds are revoked automatically and the queue row is read back as REFUNDED', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-AUTO',
    capture_id: 'CAP-AUTO',
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD',
    timestamp: '2026-12-22T10:00:00.000Z'
  }) + '\n');
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-AUTO',
        reference_id: 'CAP-AUTO',
        amount: '-19.00',
        currency: 'USD'
      }]
    }),
    queueFile,
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(report.live_access_count, 0);
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.auto_revoked[0].access_blocked, true);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0, 'a confirmed refund needs no manual alert after revocation');
  const entries = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const latest = entries.at(-1);
  assert.equal(latest.order_id, 'ORD-AUTO');
  assert.equal(latest.capture_id, 'CAP-AUTO');
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.refund_id, 'REF-AUTO');
});

test('a partial refund is not auto-revoked and a full refund is', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const readLatest = (queueFile) => fs.readFileSync(queueFile, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line)).at(-1);

  const partialFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(partialFile, JSON.stringify({
    order_id: 'ORD-PARTIAL',
    capture_id: 'CAP-PARTIAL',
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD',
    timestamp: '2026-12-22T10:00:00.000Z'
  }) + '\n');
  const partial = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-PARTIAL',
        reference_id: 'CAP-PARTIAL',
        amount: '-7.50',
        currency: 'USD'
      }]
    }),
    queueFile: partialFile,
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl
  });
  assert.equal(partial.auto_revoked_count, 0);
  assert.equal(partial.live_access_count, 1);
  assert.equal(partial.live_access[0].refund_amount, '-7.50');
  assert.equal(partial.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /total refund amount -7\.50 USD/);
  assert.equal(readLatest(partialFile).status, 'DELIVERED');

  const fullFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(fullFile, JSON.stringify({
    order_id: 'ORD-FULL',
    capture_id: 'CAP-FULL',
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD',
    timestamp: '2026-12-22T10:00:00.000Z'
  }) + '\n');
  const full = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-FULL',
        reference_id: 'CAP-FULL',
        amount: '-19.00',
        currency: 'USD'
      }]
    }),
    queueFile: fullFile,
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl
  });
  assert.equal(full.auto_revoked_count, 1);
  assert.equal(full.live_access_count, 0);
  assert.equal(readLatest(fullFile).status, 'REFUNDED');
});

test('a refund that cannot be compared with the order price stays a support alert and is not auto-revoked', async () => {
  const cases = [
    {
      name: 'a refund in a different currency',
      entry: { amount: 19, currency: 'USD' },
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-EUR',
        reference_id: 'CAP-CASE',
        amount: '-19.00',
        currency: 'EUR'
      }]
    },
    {
      name: 'refunds in mixed currencies',
      entry: { amount: 19, currency: 'USD' },
      refunds: [
        { kind: 'refund', refund_id: 'REF-MIX-1', reference_id: 'CAP-CASE', amount: '-10.00', currency: 'USD' },
        { kind: 'refund', refund_id: 'REF-MIX-2', reference_id: 'CAP-CASE', amount: '-9.00', currency: 'EUR' }
      ]
    },
    {
      name: 'a queue row with no amount',
      entry: {},
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-NO-AMOUNT',
        reference_id: 'CAP-CASE',
        amount: '-19.00',
        currency: 'USD'
      }]
    }
  ];
  for (const item of cases) {
    const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
    fs.writeFileSync(queueFile, JSON.stringify({
      order_id: 'ORD-CASE',
      capture_id: 'CAP-CASE',
      status: 'DELIVERED',
      timestamp: '2026-12-22T10:00:00.000Z',
      ...item.entry
    }) + '\n');
    const sent = [];
    const report = await reconcileRefundedAccess({
      paypal: fakePaypal({ refunds: item.refunds }),
      queueFile,
      env: { RESEND_API_KEY: 're_test' },
      fetchImpl: async (url, init) => {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    assert.equal(report.auto_revoked_count, 0, item.name);
    assert.equal(report.live_access_count, 1, item.name);
    assert.equal(report.alert.ok, true, item.name);
    assert.equal(sent.length, 1, item.name);
    const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
    assert.equal(latest.status, 'DELIVERED', item.name);
  }
});

test('a reversal or chargeback is auto-revoked even when its amount is less than the order price', async () => {
  for (const [code, kind] of [['T1106', 'reversal'], ['T1201', 'chargeback']]) {
    const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
    fs.writeFileSync(queueFile, JSON.stringify({
      order_id: 'ORD-REV',
      capture_id: 'CAP-REV',
      status: 'DELIVERED',
      amount: 19,
      currency: 'USD',
      timestamp: '2026-12-22T10:00:00.000Z'
    }) + '\n');
    const report = await reconcileRefundedAccess({
      paypal: fakePaypal({
        refunds: [{
          refund_id: `${kind.toUpperCase()}-1`,
          reference_id: 'CAP-REV',
          amount: '-7.50',
          currency: 'USD',
          code
        }]
      }),
      queueFile,
      env: { RESEND_API_KEY: 're_test' },
      fetchImpl: async () => {
        throw new Error('a confirmed reversal or chargeback should be auto-revoked without an alert');
      }
    });
    assert.equal(report.auto_revoked_count, 1, kind);
    assert.equal(report.auto_revoked[0].kind, kind, kind);
    assert.equal(report.live_access_count, 0, kind);
    const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
    assert.equal(latest.status, 'REFUNDED', kind);
  }
});

test('two partial refunds in different windows auto-revoke only when their total reaches the order price', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-WINDOW-PRICE',
    capture_id: 'CAP-WINDOW-PRICE',
    status: 'DELIVERED',
    amount: 25.50,
    currency: 'USD',
    timestamp: '2026-09-25T10:00:00.000Z'
  }) + '\n');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-PART-1',
        reference_id: 'CAP-WINDOW-PRICE',
        amount: '-19.00',
        currency: 'USD',
        created_at: '2026-09-25T10:00:00.000Z'
      }]
    }),
    now: new Date('2026-10-01T10:05:00.000Z')
  });
  assert.equal(first.auto_revoked_count, 0, '19.00 is less than the 25.50 order price');
  assert.equal(first.live_access_count, 1);
  assert.equal(first.live_access[0].refund_amount, '-19.00');
  assert.equal(sent.length, 1);

  const second = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-PART-2',
        reference_id: 'CAP-WINDOW-PRICE',
        amount: '-6.50',
        currency: 'USD',
        created_at: '2026-12-02T10:00:00.000Z'
      }]
    }),
    now: new Date('2026-12-05T10:05:00.000Z')
  });
  assert.equal(second.auto_revoked_count, 1, 'the saved and current refunds total the order price');
  assert.equal(second.live_access_count, 0);
  const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.refund_id, 'REF-PART-2');
});

test('a partial refund and an open dispute on one order use the dispute as the finding kind and auto-revoke', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-REFUND-DISPUTE',
    capture_id: 'CAP-REFUND-DISPUTE',
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD',
    timestamp: '2026-12-20T09:00:00.000Z'
  }) + '\n');
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-DISPUTE',
        reference_id: 'CAP-REFUND-DISPUTE',
        amount: '-7.50',
        currency: 'USD'
      }],
      disputes: [{
        dispute_id: 'PP-D-REFUND',
        reference_id: 'CAP-REFUND-DISPUTE',
        status: 'UNDER_REVIEW'
      }]
    }),
    queueFile,
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl: async () => {
      throw new Error('a confirmed open dispute should be auto-revoked without an alert');
    }
  });
  assert.equal(report.live_access_count, 0);
  assert.equal(report.auto_revoked_count, 1, 'the partial-refund rule must not block the open dispute');
  assert.equal(report.auto_revoked[0].kind, 'dispute');
  assert.equal(report.auto_revoked[0].dispute_id, 'PP-D-REFUND');
  const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.reason, 'paypal_dispute');
  assert.equal(latest.dispute_id, 'PP-D-REFUND');
});

test('the real /access route returns 410 after refund revocation and 503 when the lookup cannot run', async () => {
  const orderId = 'ORD-ROUTE-REVOKED';
  const captureId = 'CAP-ROUTE-REVOKED';
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: orderId,
    capture_id: captureId,
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD'
  }) + '\n');
  const envNames = ['FULFILLMENT_ACCESS_SECRET', 'FULFILLMENT_QUEUE_FILE', 'VERCEL', 'DATABASE_URL'];
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.FULFILLMENT_ACCESS_SECRET = 'route-revoked-test-secret';
  process.env.FULFILLMENT_QUEUE_FILE = queueFile;
  delete process.env.VERCEL;
  delete process.env.DATABASE_URL;

  try {
    const { createAccessToken } = await import('../src/financial/fulfillment-service.mjs');
    const { default: handler } = await import('../api/index.mjs');
    const token = createAccessToken(
      { orderId, productId: 'solidworks-certification-preptest' },
      process.env.FULFILLMENT_ACCESS_SECRET
    );

    assert.equal((await callAccess(handler, token)).statusCode, 200);

    const report = await reconcileRefundedAccess({
      paypal: fakePaypal({
        refunds: [{
          kind: 'refund',
          refund_id: 'REF-ROUTE-REVOKED',
          reference_id: captureId,
          amount: '-19.00',
          currency: 'USD'
        }]
      }),
      queueFile
    });
    assert.equal(report.auto_revoked_count, 1);

    const after = await callAccess(handler, token);
    assert.equal(after.statusCode, 410);
    assert.match(after.body, /Access link revoked/);

    process.env.VERCEL = '1';
    const unavailable = await callAccess(handler, token);
    assert.equal(unavailable.statusCode, 503, 'a missing Postgres client does not show the access page');
    assert.match(unavailable.body, /Access check unavailable/);
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test('reconciliation stays quiet when every refunded order is already revoked', async () => {
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{ kind: 'refund', refund_id: 'REF-REVOKED', reference_id: 'CAP-REVOKED' }]
    }),
    entries: [{ order_id: 'ORD-REVOKED', capture_id: 'CAP-REVOKED', status: 'REFUNDED', access_revoked: true }],
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(report.live_access_count, 0);
  assert.equal(report.already_revoked_count, 1);
  assert.equal(report.alert, null);
  assert.equal(sent.length, 0);
});

test('reconciliation reads the local queue file when no DATABASE_URL selects Postgres', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, [
    JSON.stringify({ order_id: 'ORD-FILE', capture_id: 'CAP-FILE', status: 'DELIVERED' }),
    JSON.stringify({ order_id: 'ORD-OTHER', capture_id: 'CAP-OTHER', status: 'REFUNDED' })
  ].join('\n') + '\n');

  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-FILE', reference_id: 'CAP-FILE' }]
    }),
    env: {},
    queueFile,
    alertSupport: false
  });
  assert.equal(report.queue, `file:${queueFile}`);
  assert.equal(report.live_access_count, 0);
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.auto_revoked[0].order_id, 'ORD-FILE');
  assert.equal(report.auto_revoked[0].dispute_id, 'PP-D-FILE');
  assert.equal(report.auto_revoked[0].access_blocked, true);
  const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.reason, 'paypal_dispute');
  assert.equal(latest.dispute_id, 'PP-D-FILE');
  assert.equal(latest.refund_id, null);
});

test('a closed or seller-won dispute is not auto-revoked and stays a support alert with its status and outcome', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-CLOSED',
    capture_id: 'CAP-CLOSED',
    status: 'DELIVERED'
  }) + '\n');
  const sent = [];
  const base = {
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const firstAt = new Date('2026-12-22T10:05:00Z');
  const report = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({
      disputes: [{
        kind: 'dispute',
        dispute_id: 'PP-D-CLOSED',
        reference_id: 'CAP-CLOSED',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    now: firstAt
  });
  assert.equal(report.auto_revoked_count, 0);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].order_id, 'ORD-CLOSED');
  assert.equal(report.live_access[0].dispute_status, 'RESOLVED');
  assert.equal(report.live_access[0].dispute_outcome, 'RESOLVED_SELLER_FAVOUR');
  assert.equal(report.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /dispute PP-D-CLOSED \(status RESOLVED, outcome RESOLVED_SELLER_FAVOUR\)/);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-CLOSED'].dispute_status, 'RESOLVED');
  assert.equal(state['order:ORD-CLOSED'].dispute_outcome, 'RESOLVED_SELLER_FAVOUR');
  const latest = fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(latest.status, 'DELIVERED');

  const reminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({}),
    now: new Date(firstAt.getTime() + 24 * 60 * 60 * 1000)
  });
  assert.equal(reminder.alert.reminder, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /dispute PP-D-CLOSED \(status RESOLVED, outcome RESOLVED_SELLER_FAVOUR\)/);
});

test('manual revoke supports dry-run and confirms the queue row is REFUNDED', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, [
    JSON.stringify({ order_id: 'ORD-MANUAL', capture_id: 'CAP-MANUAL', status: 'DELIVERED' }),
    JSON.stringify({ order_id: 'ORD-REF', capture_id: 'CAP-REF', status: 'PENDING_EMAIL' })
  ].join('\n') + '\n');
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
    'order:ORD-MANUAL': {
      last_event_at: '2026-12-20T09:00:00.000Z',
      updated_at: '2026-12-20T09:00:00.000Z',
      resolved_at: null,
      order_id: 'ORD-MANUAL',
      capture_id: 'CAP-MANUAL',
      status: 'DELIVERED',
      kind: 'dispute',
      dispute_id: 'PP-D-MANUAL'
    }
  }, null, 2));
  const readQueue = () => fs.readFileSync(queueFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  const dry = await revokeRefundFinding({ fingerprint: 'order:ORD-MANUAL', queueFile, dryRun: true });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.would_write, true);
  assert.equal(dry.current_status, 'DELIVERED');
  assert.equal(readQueue().filter((entry) => entry.order_id === 'ORD-MANUAL').at(-1).status, 'DELIVERED');

  const revoked = await revokeRefundFinding({ fingerprint: 'order:ORD-MANUAL', queueFile });
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.access_blocked, true);
  const latest = readQueue().filter((entry) => entry.order_id === 'ORD-MANUAL').at(-1);
  assert.equal(latest.status, 'REFUNDED');
  assert.equal(latest.access_revoked, true);
  assert.equal(latest.revoked_by, 'refund_reconciliation');
  assert.equal(latest.reason, 'paypal_dispute');
  assert.equal(latest.dispute_id, 'PP-D-MANUAL');
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.ok(state['order:ORD-MANUAL'].resolved_at);

  const byReference = await revokeRefundFinding({ fingerprint: 'reference:CAP-REF', queueFile });
  assert.equal(byReference.revoked, true);
  assert.equal(byReference.order_id, 'ORD-REF');
  const refLatest = readQueue().filter((entry) => entry.order_id === 'ORD-REF').at(-1);
  assert.equal(refLatest.status, 'REFUNDED');
});

test('reconciliation revokes a confirmed refund in Postgres and confirms the row is REFUNDED', async () => {
  let row = {
    order_id: 'ORD-PG',
    capture_id: 'CAP-PG',
    status: 'DELIVERED',
    amount: 19,
    currency: 'USD',
    payload: { order_id: 'ORD-PG', status: 'DELIVERED', amount: 19, currency: 'USD' }
  };
  const client = {
    async query(text, params = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      if (sql === 'SELECT * FROM fulfillment_queue ORDER BY created_at ASC') return { rows: [row] };
      if (sql === 'SELECT * FROM fulfillment_queue WHERE order_id = $1') {
        return { rows: params[0] === row.order_id ? [row] : [] };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue')) {
        row = {
          order_id: params[0],
          capture_id: params[1],
          status: params[2],
          payload: JSON.parse(params[3])
        };
        return { rows: [] };
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) return { rows: [] };
      if (sql.startsWith('ALTER TABLE refund_reconciliation_state ADD COLUMN')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT last_alert_at FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE')) return { rows: [] };
      if (sql.startsWith('SELECT fingerprint, last_event_at')) return { rows: [] };
      if (sql.startsWith('SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      refunds: [{
        kind: 'refund',
        refund_id: 'REF-PG',
        reference_id: 'CAP-PG',
        amount: '-19.00',
        currency: 'USD'
      }]
    }),
    env: { VERCEL: '1', DATABASE_URL: 'postgres://test' },
    client,
    alertSupport: false
  });
  assert.equal(report.queue, 'postgres:fulfillment_queue');
  assert.equal(report.live_access_count, 0);
  assert.equal(report.auto_revoked_count, 1);
  assert.equal(report.auto_revoke_failed_count, 0);
  assert.equal(report.auto_revoked[0].access_blocked, true);
  assert.equal(row.status, 'REFUNDED');
  assert.equal(row.payload.access_revoked, true);
});

test('a disputed order with an unconfirmed queue write stays a live-access finding', async () => {
  const row = {
    order_id: 'ORD-PG-DENY',
    capture_id: 'CAP-PG-DENY',
    status: 'DELIVERED',
    payload: { order_id: 'ORD-PG-DENY', status: 'DELIVERED' }
  };
  const client = {
    async query(text) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      if (sql.startsWith('SELECT * FROM fulfillment_queue')) return { rows: [row] };
      if (sql.startsWith('INSERT INTO fulfillment_queue')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) return { rows: [] };
      if (sql.startsWith('ALTER TABLE refund_reconciliation_state ADD COLUMN')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT last_alert_at FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE')) return { rows: [] };
      if (sql.startsWith('SELECT fingerprint, last_event_at')) return { rows: [] };
      if (sql.startsWith('SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-PG-DENY', reference_id: 'CAP-PG-DENY' }]
    }),
    env: { VERCEL: '1', DATABASE_URL: 'postgres://test' },
    client,
    alertSupport: false
  });
  assert.equal(report.live_access_count, 1);
  assert.equal(report.live_access[0].order_id, 'ORD-PG-DENY');
  assert.equal(report.live_access[0].kind, 'dispute');
  assert.equal(report.auto_revoked_count, 0);
  assert.equal(report.auto_revoke_failed_count, 1);
  assert.equal(report.auto_revoke_failures[0].dispute_id, 'PP-D-PG-DENY');
  assert.match(report.auto_revoke_failures[0].error, /expected REFUNDED/);
});

test('reconciliation creates a missing alert state table and throttles on the next run', async () => {
  const queries = [];
  let created = false;
  const state = new Map();
  const client = {
    async query(text, params = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      queries.push(sql);
      if (sql.startsWith('SELECT * FROM fulfillment_queue')) {
        return {
          rows: [{
            order_id: 'ORD-PG-LIVE',
            capture_id: 'CAP-PG-LIVE',
            status: 'DELIVERED',
            created_at: '2026-12-22T10:00:00Z',
            payload: { order_id: 'ORD-PG-LIVE', status: 'DELIVERED', timestamp: '2026-12-22T10:00:00Z' }
          }]
        };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) {
        created = true;
        return { rows: [] };
      }
      if (sql.startsWith('ALTER TABLE refund_reconciliation_state ADD COLUMN')) {
        return { rows: [] };
      }
      if (sql.startsWith('SELECT fingerprint, last_event_at, updated_at, resolved_at, resolved_reason, order_id, reference_id, capture_id, status, kind, refund_id, dispute_id, dispute_status, dispute_outcome, refund_amount, refund_currency, refund_items, now() AS state_now FROM refund_reconciliation_state')) {
        if (!created) {
          const error = new Error('relation "refund_reconciliation_state" does not exist');
          error.code = '42P01';
          throw error;
        }
        return {
          rows: [...state.entries()].map(([fingerprint, row]) => ({
            fingerprint,
            ...row,
            state_now: '2026-12-22T10:15:00.000Z'
          }))
        };
      }
      if (sql.startsWith('INSERT INTO refund_reconciliation_state')) {
        if (!created) {
          const error = new Error('relation "refund_reconciliation_state" does not exist');
          error.code = '42P01';
          throw error;
        }
        state.set(params[0], {
          last_event_at: params[1],
          updated_at: '2026-12-22T10:00:00.000Z',
          resolved_at: null
        });
        return { rows: [] };
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT last_alert_at FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE')) return { rows: [] };
      if (sql.startsWith('SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('INSERT INTO refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('DELETE FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const sent = [];
  const base = {
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-PG-LIVE', reference_id: 'CAP-PG-LIVE' }]
    }),
    env: { VERCEL: '1', DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test' },
    client,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const firstAt = new Date('2026-12-22T10:00:00Z');

  const first = await reconcileRefundedAccess({ ...base, now: firstAt });
  assert.equal(first.live_access_count, 1);
  assert.equal(first.alert.ok, true);
  assert.equal(created, true, 'a missing state table is created instead of failing the job');
  assert.equal(sent.length, 1);
  assert.equal(state.size, 1);

  const second = await reconcileRefundedAccess({
    ...base,
    now: new Date(firstAt.getTime() + 15 * 60 * 1000)
  });
  assert.equal(second.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1);
});

test('Postgres alert throttling requires the refund_reconciliation_state migration schema', async () => {
  const normalize = (sql) => String(sql).replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
  const migration = fs.readFileSync(
    new URL('../db/migrations/002_refund_reconciliation_state.up.sql', import.meta.url),
    'utf8'
  );
  const migrationTable = migration.match(/CREATE TABLE IF NOT EXISTS refund_reconciliation_state\s*\([\s\S]*?\)\s*;/)?.[0];
  assert.ok(migrationTable, 'migration must define refund_reconciliation_state');

  let createQuery = null;
  const client = {
    async query(text) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      if (sql.startsWith('SELECT * FROM fulfillment_queue')) {
        return {
          rows: [{
            order_id: 'ORD-PG-MIGRATION',
            capture_id: 'CAP-PG-MIGRATION',
            status: 'DELIVERED'
          }]
        };
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) {
        createQuery = sql;
        throw new Error('permission denied for schema public');
      }
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  await assert.rejects(
    () => reconcileRefundedAccess({
      paypal: fakePaypal({
        disputes: [{ kind: 'dispute', dispute_id: 'PP-D-PG-MIGRATION', reference_id: 'CAP-PG-NO-ROW' }]
      }),
      env: { VERCEL: '1', DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test' },
      client,
      fetchImpl: async () => {
        throw new Error('alert must not be sent before throttle state is stored');
      }
    }),
    /refund_reconciliation_state.*npm run db:migrate/
  );
  assert.equal(normalize(createQuery), normalize(migrationTable), 'the fallback table DDL must match the migration');
});

test('Postgres reminders use database time and stop when a finding is resolved', async () => {
  let dbNowMs = Date.parse('2026-12-22T10:05:00.000Z');
  const state = new Map();
  const client = {
    async query(text, params = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      if (sql.startsWith('SELECT * FROM fulfillment_queue')) {
        return {
          rows: [{
            order_id: 'ORD-PG-REMIND',
            capture_id: 'CAP-PG-REMIND',
            status: 'DELIVERED',
            payload: { order_id: 'ORD-PG-REMIND', status: 'DELIVERED', timestamp: '2026-12-22T10:00:00.000Z' }
          }]
        };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) return { rows: [] };
      if (sql.startsWith('ALTER TABLE refund_reconciliation_state ADD COLUMN')) return { rows: [] };
      if (sql.startsWith('SELECT fingerprint, last_event_at, updated_at, resolved_at, resolved_reason, order_id, reference_id, capture_id, status, kind, refund_id, dispute_id, dispute_status, dispute_outcome, refund_amount, refund_currency, refund_items, now() AS state_now FROM refund_reconciliation_state')) {
        return {
          rows: [...state.entries()].map(([fingerprint, row]) => ({
            fingerprint,
            ...row,
            state_now: new Date(dbNowMs).toISOString()
          }))
        };
      }
      if (sql.startsWith('INSERT INTO refund_reconciliation_state')) {
        state.set(params[0], {
          last_event_at: params[1],
          updated_at: new Date(dbNowMs).toISOString(),
          resolved_at: null
        });
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE refund_reconciliation_state SET resolved_at = now()')) {
        const row = state.get(params[0]);
        if (!row) return { rows: [] };
        row.resolved_at = new Date(dbNowMs).toISOString();
        return { rows: [{ fingerprint: params[0], resolved_at: row.resolved_at }] };
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT last_alert_at FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE')) return { rows: [] };
      if (sql.startsWith('SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('INSERT INTO refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('DELETE FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const sent = [];
  const env = { VERCEL: '1', DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test' };
  const base = {
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-PG-REMIND', reference_id: 'CAP-PG-REMIND' }]
    }),
    env,
    client,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const runnerNow = new Date('2026-12-22T10:05:00Z');

  const first = await reconcileRefundedAccess({ ...base, now: runnerNow });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);
  const second = await reconcileRefundedAccess({ ...base, now: new Date(runnerNow.getTime() + 15 * 60 * 1000) });
  assert.equal(second.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1);

  dbNowMs += 24 * 60 * 60 * 1000;
  const reminder = await reconcileRefundedAccess({ ...base, now: new Date(runnerNow.getTime() + 30 * 60 * 1000) });
  assert.equal(reminder.alert.reminder, true, 'the database clock advances the reminder, not the runner clock');
  assert.equal(sent.length, 2);

  const resolved = await markRefundFindingResolved({ fingerprint: 'order:ORD-PG-REMIND', env, client });
  assert.ok(resolved.resolved_at);
  dbNowMs += 24 * 60 * 60 * 1000;
  const afterResolve = await reconcileRefundedAccess({ ...base, now: new Date(runnerNow.getTime() + 45 * 60 * 1000) });
  assert.equal(afterResolve.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 2, 'a resolved finding does not remind again');
});

test('an unresolved Postgres finding reminds after it leaves the PayPal lookback window until resolved', async () => {
  let dbNowMs = Date.parse('2026-12-22T10:05:00.000Z');
  let queueStatus = 'DELIVERED';
  const state = new Map();
  const client = {
    async query(text, params = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      const lockResult = mockLockQuery(sql);
      if (lockResult) return lockResult;
      if (sql.startsWith('SELECT * FROM fulfillment_queue')) {
        return {
          rows: [{
            order_id: 'ORD-PERSIST',
            capture_id: 'CAP-PERSIST',
            status: queueStatus,
            payload: {
              order_id: 'ORD-PERSIST',
              capture_id: 'CAP-PERSIST',
              status: queueStatus,
              timestamp: '2026-12-20T09:00:00.000Z'
            }
          }]
        };
      }
      if (sql.startsWith('INSERT INTO fulfillment_queue')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_state')) return { rows: [] };
      if (sql.startsWith('ALTER TABLE refund_reconciliation_state ADD COLUMN')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT last_alert_at FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE')) return { rows: [] };
      if (sql.startsWith('SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('INSERT INTO refund_reconciliation_runs')) return { rows: [] };
      if (sql.startsWith('DELETE FROM refund_reconciliation_watchdog')) return { rows: [] };
      if (sql.startsWith('SELECT fingerprint, last_event_at, updated_at, resolved_at, resolved_reason, order_id')) {
        return {
          rows: [...state.entries()].map(([fingerprint, row]) => ({
            fingerprint,
            ...row,
            state_now: new Date(dbNowMs).toISOString()
          }))
        };
      }
      if (sql.startsWith('INSERT INTO refund_reconciliation_state')) {
        state.set(params[0], {
          last_event_at: params[1],
          updated_at: new Date(dbNowMs).toISOString(),
          resolved_at: null,
          order_id: params[2],
          reference_id: params[3],
          capture_id: params[4],
          status: params[5],
          kind: params[6],
          refund_id: params[7],
          dispute_id: params[8]
        });
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE refund_reconciliation_state SET resolved_at = now()')) {
        const row = state.get(params[0]);
        if (!row) return { rows: [] };
        row.resolved_at = new Date(dbNowMs).toISOString();
        return { rows: [{ fingerprint: params[0], resolved_at: row.resolved_at }] };
      }
      if (sql.startsWith('SELECT event_id, recorded_at, now() AS state_now FROM paypal_webhook_events')) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const sent = [];
  const env = { VERCEL: '1', DATABASE_URL: 'postgres://test', RESEND_API_KEY: 're_test' };
  const base = {
    env,
    client,
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const firstAt = new Date('2026-12-22T10:05:00Z');

  const first = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({
      disputes: [{ kind: 'dispute', dispute_id: 'PP-D-PERSIST', reference_id: 'CAP-PERSIST' }]
    }),
    now: firstAt
  });
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(state.get('order:ORD-PERSIST').status, 'DELIVERED');
  assert.equal(state.get('order:ORD-PERSIST').kind, 'dispute');

  dbNowMs += 24 * 60 * 60 * 1000;
  const reminder = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({}),
    now: new Date(firstAt.getTime() + 24 * 60 * 60 * 1000)
  });
  assert.equal(reminder.scanned_disputes, 0);
  assert.equal(reminder.live_access_count, 1);
  assert.equal(reminder.live_access[0].order_id, 'ORD-PERSIST');
  assert.equal(reminder.live_access[0].status, 'DELIVERED');
  assert.equal(reminder.alert.reminder, true);
  assert.equal(sent.length, 2, 'the stored finding reminds after the PayPal lookback window passes');
  assert.match(sent[1].text, /ORD-PERSIST/);
  assert.match(sent[1].text, /order:ORD-PERSIST/);

  await markRefundFindingResolved({ fingerprint: 'order:ORD-PERSIST', env, client });
  dbNowMs += 24 * 60 * 60 * 1000;
  const afterResolve = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({}),
    now: new Date(firstAt.getTime() + 48 * 60 * 60 * 1000)
  });
  assert.equal(afterResolve.live_access_count, 0);
  assert.equal(afterResolve.alert, null);
  assert.equal(sent.length, 2, 'a resolved finding does not remind after it leaves the window');

  queueStatus = 'REFUNDED';
  const fixed = await reconcileRefundedAccess({
    ...base,
    paypal: fakePaypal({}),
    now: new Date(firstAt.getTime() + 72 * 60 * 60 * 1000)
  });
  assert.equal(fixed.live_access_count, 0);
  assert.equal(state.size, 1, 'a REFUNDED queue row keeps the resolved finding');
  assert.ok(state.get('order:ORD-PERSIST').resolved_at);
});

test('the independent watchdog alerts support when the reconciliation schedule is stale', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000', REFUND_RECONCILIATION_ALERT_COOLDOWN_MS: '0' };

  const missing = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:00:00Z')
  });
  assert.equal(missing.stale, true);
  assert.equal(missing.last_success_at, null);
  assert.equal(missing.alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /ACTION REQUIRED: scheduled refund reconciliation is not running/);
  assert.match(sent[0].text, /No successful scan is recorded/);

  fs.writeFileSync(stateFile, JSON.stringify({ __last_success_at: '2026-12-22T09:00:00.000Z' }));
  const stale = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:30:00Z')
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.alert.ok, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /last successful scan was 2 hours ago/);
  assert.match(sent[1].text, /longer than the 1 hour limit/);

  const fresh = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T09:15:00Z')
  });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.alert, null);
  assert.equal(sent.length, 2, 'a fresh scan sends no alert');
});

test('the watchdog throttles repeat alerts and a recovering scan does not email twice', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({ __last_success_at: '2026-12-22T09:00:00.000Z' }));
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000' };

  const first = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:30:00Z')
  });
  assert.equal(first.stale, true);
  assert.equal(first.alert.ok, true);
  assert.equal(sent.length, 1);

  const repeat = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T11:00:00Z')
  });
  assert.equal(repeat.stale, true);
  assert.equal(repeat.alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1, 'no second watchdog email within the cooldown');

  const recovered = await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T11:05:00Z')
  });
  assert.equal(recovered.run_health.missed_run, true);
  assert.equal(recovered.run_health.alert.skipped, 'ALREADY_ALERTED');
  assert.equal(sent.length, 1, 'the gap alert does not email a second time for the same outage');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).__watchdog_alert_at, undefined);

  const nextOutage = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T12:40:00Z')
  });
  assert.equal(nextOutage.stale, true);
  assert.equal(nextOutage.alert.ok, true);
  assert.equal(sent.length, 2, 'a new outage alerts again after the successful scan cleared the state');
});

test('PayPal loaders fetch refund transactions and dispute details', async () => {
  const calls = [];
  const loaded = await loadPayPalRefundAndDisputeReferences({
    paypal: {
      searchTransactions: async (args) => {
        calls.push(['searchTransactions', args]);
        return transactionsResponse();
      },
      listDisputes: async (args) => {
        calls.push(['listDisputes', args]);
        return { items: [{ dispute_id: 'PP-D-1' }] };
      },
      getDispute: async (id) => {
        calls.push(['getDispute', id]);
        return { dispute_id: id, disputed_transactions: [{ seller_transaction_id: 'CAP-D-1' }] };
      }
    },
    from: new Date('2026-11-01T00:00:00Z'),
    to: new Date('2026-12-01T00:00:00Z')
  });
  assert.equal(loaded.refunds.length, 1);
  assert.equal(loaded.disputes.length, 1);
  assert.equal(loaded.disputes[0].reference_id, 'CAP-D-1');
  assert.equal(loaded.errors.length, 0);
  assert.equal(calls[0][0], 'searchTransactions');
  assert.equal(calls[1][0], 'listDisputes');
  assert.equal(calls[2][0], 'getDispute');
});

test('an unreadable fulfillment queue is an error, not an empty queue', async () => {
  await assert.rejects(
    () => loadFulfillmentQueueEntries({
      env: {},
      queueFile: path.join(tempDir(), 'missing.log')
    }),
    /Fulfillment queue file not found/
  );
  await assert.rejects(
    () => loadFulfillmentQueueEntries({ env: { VERCEL: '1' } }),
    /set DATABASE_URL/
  );
});

test('a failed PayPal source is reported as an error, not a clean result', async () => {
  const loaded = await loadPayPalRefundAndDisputeReferences({
    paypal: {
      searchTransactions: async () => { throw new Error('reporting down'); },
      listDisputes: async () => ({ items: [] })
    },
    from: new Date('2026-11-01T00:00:00Z'),
    to: new Date('2026-12-01T00:00:00Z')
  });
  assert.equal(loaded.errors.length, 1);
  assert.equal(loaded.errors[0].source, 'refunds');
  assert.match(loaded.errors[0].error, /reporting down/);
});

test('PayPal scan calls PayPal once and does not retry a code TypeError', async () => {
  let refundCalls = 0;
  let detailCalls = 0;
  const failed = await loadPayPalRefundAndDisputeReferences({
    paypal: {
      searchTransactions: async () => {
        refundCalls += 1;
        throw Object.assign(new Error('PayPal 503'), { status: 503 });
      },
      listDisputes: async () => ({ items: [{ dispute_id: 'PP-D-BAD' }] }),
      getDispute: async () => {
        detailCalls += 1;
        throw new TypeError('cannot read properties of undefined');
      }
    },
    from: new Date('2026-11-01T00:00:00Z'),
    to: new Date('2026-12-01T00:00:00Z')
  });
  assert.equal(refundCalls, 1, 'the scan does not retry again after paypalRequest');
  assert.equal(detailCalls, 1, 'an ordinary TypeError is not retried');
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.errors[0].source, 'refunds');
});

test('a failed dispute detail keeps the scan successful and alerts support once per disputes cooldown', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const stateFile = `${queueFile}.alerts.json`;
  fs.writeFileSync(stateFile, JSON.stringify({ __last_success_at: '2026-12-22T10:00:00.000Z' }));
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const skippedDetailPaypal = {
    searchTransactions: async () => ({ transaction_details: [] }),
    listDisputes: async () => ({ items: [{ dispute_id: 'PP-D-BAD' }] }),
    getDispute: async () => { throw Object.assign(new Error('not found'), { status: 404 }); }
  };
  const run = (paypal, now) => reconcileRefundedAccess({
    paypal,
    queueFile,
    env: { RESEND_API_KEY: 're_test' },
    fetchImpl,
    now: new Date(now)
  });

  const first = await run(skippedDetailPaypal, '2026-12-22T10:05:00Z');
  assert.equal(first.errors.length, 0);
  assert.equal(first.skipped_disputes.length, 1);
  assert.equal(first.skipped_disputes[0].dispute_id, 'PP-D-BAD');
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /ACTION REQUIRED: refund reconciliation scan failed \(disputes\)/);
  assert.match(sent[0].text, /PP-D-BAD/);
  assert.match(sent[0].text, /not found/);
  const firstState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(firstState.__last_success_at, '2026-12-22T10:05:00.000Z');
  assert.equal(firstState['__scan_failure_alert_at:disputes'], '2026-12-22T10:05:00.000Z');

  const repeat = await run(skippedDetailPaypal, '2026-12-22T10:15:00Z');
  assert.equal(repeat.skipped_disputes.length, 1);
  assert.equal(repeat.scan_error_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1, 'no second alert for a skipped dispute detail within the cooldown');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).__last_success_at, '2026-12-22T10:15:00.000Z');

  const clean = await run(fakePaypal({}), '2026-12-22T10:25:00Z');
  assert.equal(clean.scan_error_alert, null);
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).__last_success_at, '2026-12-22T10:25:00.000Z');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(Object.keys(state).some((key) => key.startsWith('__scan_failure_alert_at:')), false);
});

test('a failed PayPal scan source alerts support once per source cooldown', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = { RESEND_API_KEY: 're_test' };
  const refundsOnly = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };
  const bothFail = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => { throw new Error('disputes down'); }
  };
  const run = (paypal, now) => reconcileRefundedAccess({ paypal, queueFile, env, fetchImpl, now: new Date(now) });

  const first = await run(refundsOnly, '2026-12-22T10:05:00Z');
  assert.equal(first.errors[0].source, 'refunds');
  assert.equal(first.scan_error_alert.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /ACTION REQUIRED: refund reconciliation scan failed \(refunds\)/);
  assert.match(sent[0].text, /reporting down/);

  const repeat = await run(refundsOnly, '2026-12-22T10:15:00Z');
  assert.equal(repeat.scan_error_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 1, 'no second scan-failure email within the cooldown');

  const next = await run(bothFail, '2026-12-22T10:25:00Z');
  assert.equal(next.scan_error_alert.ok, true);
  assert.equal(sent.length, 2, 'the disputes failure is not suppressed by the refunds alert cooldown');
  assert.match(sent[1].subject, /ACTION REQUIRED: refund reconciliation scan failed \(disputes\)/);
  assert.match(sent[1].text, /disputes down/);
  assert.doesNotMatch(sent[1].text, /reporting down/);

  const throttled = await run(bothFail, '2026-12-22T10:35:00Z');
  assert.equal(throttled.scan_error_alert.skipped, 'THROTTLED');
  assert.equal(sent.length, 2, 'no email while both sources are in cooldown');

  const nextDay = await run(refundsOnly, '2026-12-23T10:05:00Z');
  assert.equal(nextDay.scan_error_alert.ok, true);
  assert.equal(sent.length, 3, 'a new scan failure emails again after the cooldown');
  assert.match(sent[2].subject, /ACTION REQUIRED: refund reconciliation scan failed \(refunds\)/);
});

test('a recovered scan clears the scan-failure alert without touching the watchdog alert', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, '');
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({ __last_success_at: '2026-12-22T10:00:00.000Z' }));
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  const env = { RESEND_API_KEY: 're_test', REFUND_RECONCILIATION_MISSED_RUN_MS: '3600000' };
  const failedPaypal = {
    searchTransactions: async () => { throw new Error('reporting down'); },
    listDisputes: async () => ({ items: [] })
  };

  const failed = await reconcileRefundedAccess({
    paypal: failedPaypal,
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T10:05:00Z')
  });
  assert.equal(failed.scan_error_alert.ok, true);
  assert.equal(sent.length, 1);

  const stale = await checkRefundReconciliationWatchdog({
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T11:05:01Z')
  });
  assert.equal(stale.alert.ok, true);
  assert.equal(sent.length, 2, 'the watchdog still emails after a scan failure');

  await reconcileRefundedAccess({
    paypal: fakePaypal({}),
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T11:10:00Z')
  });
  assert.equal(sent.length, 2);

  const newFailure = await reconcileRefundedAccess({
    paypal: failedPaypal,
    queueFile,
    env,
    fetchImpl,
    now: new Date('2026-12-22T11:15:00Z')
  });
  assert.equal(newFailure.scan_error_alert.ok, true);
  assert.equal(sent.length, 3, 'a new failure after recovery emails within the old cooldown');
});

test('reconciliation reopens a seller-won finding when its saved outcome no longer settles it', async () => {
  const queueFile = path.join(tempDir(), 'fulfillment_queue.log');
  fs.writeFileSync(queueFile, JSON.stringify({
    order_id: 'ORD-CHANGED-WON',
    capture_id: 'CAP-CHANGED-WON',
    status: 'DELIVERED',
    access_revoked: false
  }) + '\n');
  fs.writeFileSync(`${queueFile}.webhook-events.json`, JSON.stringify({
    'dispute_resolved:PP-D-CHANGED-WON': {
      outcome: 'REFUND_REVOCATION_KEPT',
      recorded_at: '2026-12-20T09:00:00.000Z'
    }
  }));
  fs.writeFileSync(`${queueFile}.alerts.json`, JSON.stringify({
    'order:ORD-CHANGED-WON': {
      last_event_at: '2026-12-20T09:00:00.000Z',
      updated_at: '2026-12-20T09:05:00.000Z',
      resolved_at: '2026-12-20T09:05:00.000Z',
      resolved_reason: 'settled_before_revocation',
      order_id: 'ORD-CHANGED-WON',
      capture_id: 'CAP-CHANGED-WON',
      status: 'DELIVERED',
      kind: 'dispute',
      dispute_id: 'PP-D-CHANGED-WON',
      dispute_status: 'RESOLVED',
      dispute_outcome: 'RESOLVED_SELLER_FAVOUR'
    }
  }));
  const sent = [];
  const report = await reconcileRefundedAccess({
    paypal: fakePaypal({
      disputes: [{
        dispute_id: 'PP-D-CHANGED-WON',
        reference_id: 'CAP-CHANGED-WON',
        status: 'RESOLVED',
        dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' }
      }]
    }),
    queueFile,
    env: {
      RESEND_API_KEY: 're_test',
      REFUND_RECONCILIATION_MISSED_RUN_MS: String(10 * 365 * 86400000)
    },
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'email-changed' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  assert.equal(report.live_access_count, 1);
  const state = JSON.parse(fs.readFileSync(`${queueFile}.alerts.json`, 'utf8'));
  assert.equal(state['order:ORD-CHANGED-WON'].resolved_at, null);
});
