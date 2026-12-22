import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient } from '../data/postgres-store.mjs';
import {
  createPostgresFulfillmentQueue,
  fulfillmentQueueFile,
  usesPostgresFulfillmentQueue
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';
import { readFulfillmentQueue } from '../real/fulfillment/paypal-reconciliation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';

/**
 * Compare PayPal refunds and disputes with the fulfillment queue. A refunded
 * order whose row is not REFUNDED still answers `/access/<token>`, so the
 * scheduled job raises it to support for manual revocation.
 */

// PayPal reporting transaction event codes: refund, reversal, chargeback.
const REFUND_EVENT_CODES = new Set(['T1107', 'T1106', 'T1201']);

/** Refund, reversal and chargeback rows from a PayPal transaction search. */
export function extractPayPalRefundTransactions(response) {
  const rows = [];
  const details = Array.isArray(response?.transaction_details) ? response.transaction_details : [];
  for (const detail of details) {
    const info = detail?.transaction_info;
    if (!info) continue;
    const code = String(info.transaction_event_code || '').trim().toUpperCase();
    if (!REFUND_EVENT_CODES.has(code)) continue;
    const status = String(info.transaction_status || '').trim().toUpperCase();
    if (status && status !== 'S') continue;
    const referenceId = String(info.paypal_reference_id || '').trim();
    if (!referenceId) continue;
    rows.push({
      kind: 'refund',
      refund_id: info.transaction_id ? String(info.transaction_id) : null,
      reference_id: referenceId,
      created_at: info.transaction_initiation_date || null
    });
  }
  return rows;
}

function disputeCaptureIds(dispute) {
  const listed = Array.isArray(dispute?.disputed_transactions) ? dispute.disputed_transactions : [];
  return [...new Set(listed
    .map((item) => String(item?.seller_transaction_id ?? '').trim())
    .filter(Boolean))];
}

/** One reference per transaction a dispute detail names. */
export function extractPayPalDisputes(disputes) {
  const rows = [];
  for (const dispute of Array.isArray(disputes) ? disputes : []) {
    if (!dispute) continue;
    for (const captureId of disputeCaptureIds(dispute)) {
      rows.push({
        kind: 'dispute',
        dispute_id: dispute.dispute_id ? String(dispute.dispute_id) : null,
        reference_id: captureId,
        created_at: dispute.create_time || null
      });
    }
  }
  return rows;
}

export async function loadPayPalRefundAndDisputeReferences({ paypal, from, to } = {}) {
  if (!paypal) throw new Error('PayPal API functions are required to load refunds and disputes');
  const errors = [];
  let refunds = [];
  let disputes = [];

  try {
    const response = await paypal.searchTransactions({
      startDate: from.toISOString(),
      endDate: to.toISOString()
    });
    refunds = extractPayPalRefundTransactions(response);
  } catch (error) {
    errors.push({ source: 'refunds', error: error?.message ?? String(error) });
  }

  try {
    const response = await paypal.listDisputes({ startTime: from.toISOString() });
    // The list endpoint returns summaries without transaction ids, so each
    // dispute is read in full.
    const items = Array.isArray(response?.items) ? response.items : [];
    const detailed = [];
    for (const dispute of items) {
      if (!dispute?.dispute_id) continue;
      try {
        detailed.push(await paypal.getDispute(dispute.dispute_id));
      } catch (error) {
        errors.push({
          source: 'dispute',
          dispute_id: dispute.dispute_id,
          error: error?.message ?? String(error)
        });
      }
    }
    disputes = extractPayPalDisputes(detailed);
  } catch (error) {
    errors.push({ source: 'disputes', error: error?.message ?? String(error) });
  }

  return { refunds, disputes, errors };
}

function latestFileEntries(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`Fulfillment queue file not found: ${file}. Set DATABASE_URL to read Postgres, or FULFILLMENT_QUEUE_FILE / --queue to read a local queue file.`);
  }
  const latest = new Map();
  for (const entry of readFulfillmentQueue(file)) {
    const orderId = String(entry?.order_id ?? entry?.id ?? '').trim();
    if (orderId) latest.set(orderId, entry);
  }
  return [...latest.values()];
}

function fileAlertStateStore(file) {
  return {
    async load() {
      if (!fs.existsSync(file)) return {};
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
      } catch {
        return {};
      }
    },
    async save(updates) {
      const state = await this.load();
      Object.assign(state, updates);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
    }
  };
}

const CREATE_ALERT_STATE_TABLE = `CREATE TABLE IF NOT EXISTS refund_reconciliation_state (
  fingerprint   text PRIMARY KEY,
  last_event_at timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
)`;

function postgresAlertStateStore(pg) {
  let ready = null;
  const ensureTable = () => {
    if (!ready) {
      ready = pg.query(CREATE_ALERT_STATE_TABLE).catch((error) => {
        ready = null;
        throw new Error(`could not create refund_reconciliation_state table (${error?.message ?? error}). Run npm run db:migrate with a database owner.`);
      });
    }
    return ready;
  };
  return {
    async load() {
      await ensureTable();
      const result = await pg.query('SELECT fingerprint, last_event_at FROM refund_reconciliation_state');
      const state = {};
      for (const row of result?.rows ?? []) {
        state[row.fingerprint] = new Date(row.last_event_at).toISOString();
      }
      return state;
    },
    async save(updates) {
      await ensureTable();
      for (const [fingerprint, eventAt] of Object.entries(updates)) {
        await pg.query(
          `INSERT INTO refund_reconciliation_state (fingerprint, last_event_at)
           VALUES ($1, $2::timestamptz)
           ON CONFLICT (fingerprint) DO UPDATE SET
             last_event_at = EXCLUDED.last_event_at,
             updated_at = now()`,
          [fingerprint, eventAt]
        );
      }
    }
  };
}

export async function loadFulfillmentQueueEntries({ env = process.env, queueFile = null, client = null } = {}) {
  if (queueFile) {
    return {
      entries: latestFileEntries(queueFile),
      source: `file:${queueFile}`,
      alertStateStore: fileAlertStateStore(`${queueFile}.alerts.json`)
    };
  }
  if (usesPostgresFulfillmentQueue(env)) {
    const pg = client || await getPostgresClient(env);
    if (!pg) throw new Error('Postgres fulfillment queue is not available: set DATABASE_URL.');
    const queue = createPostgresFulfillmentQueue({ client: pg });
    return {
      entries: await queue.all(),
      source: 'postgres:fulfillment_queue',
      alertStateStore: postgresAlertStateStore(pg)
    };
  }
  const file = fulfillmentQueueFile(env);
  return {
    entries: latestFileEntries(file),
    source: `file:${file}`,
    alertStateStore: fileAlertStateStore(`${file}.alerts.json`)
  };
}

/**
 * Match refund/dispute references to queue rows and return the ones that may
 * still allow `/access/<token>`. One row is reported once even when it has
 * several refunds. A reference with no queue row is also reported: the access
 * route answers unless a row says REFUNDED.
 */
export function findRefundedOrdersWithLiveAccess({ references = [], entries = [] } = {}) {
  const byOrder = new Map();
  const byCapture = new Map();
  for (const entry of entries) {
    const orderId = String(entry?.order_id ?? entry?.id ?? '').trim();
    if (orderId) byOrder.set(orderId, entry);
    const captureId = String(entry?.capture_id ?? '').trim();
    if (captureId) byCapture.set(captureId, entry);
  }

  const liveAccess = [];
  const revokedOrders = new Set();
  const reported = new Set();

  for (const reference of references) {
    if (!reference) continue;
    const refId = String(reference.reference_id ?? '').trim();
    if (!refId) continue;
    const entry = byOrder.get(refId) || byCapture.get(refId);
    if (!entry) {
      const key = `ref:${refId}`;
      if (reported.has(key)) continue;
      reported.add(key);
      liveAccess.push({
        order_id: null,
        reference_id: refId,
        capture_id: null,
        status: 'NO_QUEUE_ROW',
        kind: reference.kind || 'refund',
        refund_id: reference.refund_id || null,
        dispute_id: reference.dispute_id || null,
        event_at: reference.created_at || null
      });
      continue;
    }
    const orderId = String(entry.order_id ?? entry.id ?? '').trim();
    const status = String(entry.status ?? '').trim().toUpperCase() || null;
    if (status === 'REFUNDED') {
      revokedOrders.add(orderId);
      continue;
    }
    const key = `order:${orderId}`;
    if (reported.has(key)) continue;
    reported.add(key);
    liveAccess.push({
      order_id: orderId,
      capture_id: entry.capture_id || null,
      status,
      kind: reference.kind || 'refund',
      refund_id: reference.refund_id || null,
      dispute_id: reference.dispute_id || null,
      event_at: entry.timestamp || reference.created_at || null
    });
  }

  return {
    live_access: liveAccess,
    already_revoked_count: revokedOrders.size
  };
}

const DEFAULT_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function supportAddress(env) {
  return env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL;
}

function alertFingerprint(order) {
  return order.order_id ? `order:${order.order_id}` : `reference:${order.reference_id}`;
}

function alertCooldownMs(env) {
  const ms = Number(env.REFUND_RECONCILIATION_ALERT_COOLDOWN_MS);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ALERT_COOLDOWN_MS;
}

async function sendLiveAccessAlert(orders, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const count = orders.length;
  const subject = `ACTION REQUIRED: ${count} refunded or disputed order${count === 1 ? '' : 's'} still ${count === 1 ? 'has' : 'have'} live access`;
  const lines = orders.map((order) => {
    const detail = order.kind === 'dispute'
      ? `dispute ${order.dispute_id || '(unknown)'}`
      : `refund ${order.refund_id || '(unknown)'}`;
    if (!order.order_id) {
      return `No fulfillment_queue row matches ${detail} (reference ${order.reference_id || '(unknown)'}). Access may still be live.`;
    }
    return `Order ${order.order_id}${order.capture_id ? ` (capture ${order.capture_id})` : ''} is ${order.status || 'unknown'} after ${detail}.`;
  });
  const text = [
    `The scheduled PayPal reconciliation found ${count} refunded or disputed order${count === 1 ? '' : 's'} whose fulfillment_queue row is not REFUNDED. The buyer's /access/<token> link may still work.`,
    ...lines,
    'For each order, set status REFUNDED and access_revoked true in the fulfillment queue (Postgres fulfillment_queue on Vercel or the local queue file in development; add the row if it is missing), then confirm /access returns 410.'
  ].join('\n\n');
  const to = supportAddress(env);
  const result = await sendResendEmail(
    { to, subject, text },
    {
      fetchImpl,
      apiKey: env.RESEND_API_KEY || '',
      from: env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com'
    }
  );
  return { to, ...result };
}

function eventTimeMs(order) {
  return Date.parse(order.event_at || '');
}

async function maybeSendLiveAccessAlert(orders, { env, fetchImpl, store }) {
  const to = supportAddress(env);
  if (store) {
    const state = await store.load();
    const cooldownMs = alertCooldownMs(env);
    const due = orders.some((order) => {
      const eventMs = eventTimeMs(order);
      const lastMs = Date.parse(state[alertFingerprint(order)] || '');
      if (!Number.isFinite(eventMs) || !Number.isFinite(lastMs)) return true;
      return eventMs - lastMs >= cooldownMs;
    });
    if (!due) return { to, ok: true, skipped: 'THROTTLED' };
  }
  const result = await sendLiveAccessAlert(orders, { env, fetchImpl });
  if (result.ok === true && store) {
    const updates = {};
    for (const order of orders) {
      const eventMs = eventTimeMs(order);
      if (Number.isFinite(eventMs)) updates[alertFingerprint(order)] = new Date(eventMs).toISOString();
    }
    if (Object.keys(updates).length) await store.save(updates);
  }
  return result;
}

/**
 * Read PayPal refunds and disputes, compare them with the latest fulfillment
 * queue row per order, and email support for every refunded order that can
 * still open its access link.
 */
export async function reconcileRefundedAccess({
  paypal = null,
  entries = null,
  env = process.env,
  queueFile = null,
  client = null,
  now = new Date(),
  lookbackDays = 30,
  alertSupport = true,
  fetchImpl = globalThis.fetch
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const from = new Date(at.getTime() - Number(lookbackDays) * 86400000);

  let queueEntries = entries;
  let queueSource = 'injected';
  let alertStateStore = null;
  if (!Array.isArray(queueEntries)) {
    const loadedQueue = await loadFulfillmentQueueEntries({ env, queueFile, client });
    queueEntries = loadedQueue.entries;
    queueSource = loadedQueue.source;
    alertStateStore = loadedQueue.alertStateStore;
  }

  const loaded = await loadPayPalRefundAndDisputeReferences({ paypal, from, to: at });

  const found = findRefundedOrdersWithLiveAccess({
    references: [...loaded.refunds, ...loaded.disputes],
    entries: queueEntries
  });
  const alert = alertSupport && found.live_access.length
    ? await maybeSendLiveAccessAlert(found.live_access, {
      env,
      fetchImpl,
      store: alertStateStore
    })
    : null;

  return {
    at: at.toISOString(),
    window: { from: from.toISOString(), to: at.toISOString() },
    queue: queueSource,
    scanned_refunds: loaded.refunds.length,
    scanned_disputes: loaded.disputes.length,
    live_access_count: found.live_access.length,
    live_access: found.live_access,
    already_revoked_count: found.already_revoked_count,
    alert,
    errors: loaded.errors
  };
}

export default reconcileRefundedAccess;
