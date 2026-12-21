import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient, postgresUrlFromEnv } from '../data/postgres-store.mjs';
import { createPostgresFulfillmentQueue } from '../real/fulfillment/PostgresFulfillmentQueue.mjs';

/**
 * A refunded order loses its online access. The fulfillment queue already keeps
 * one durable row per order, and `refundPaidOrder` writes it with status
 * REFUNDED, so that row is the revocation record. The read follows the same
 * store the fulfillment path writes: Postgres when DATABASE_URL is set, or the
 * queue file when FULFILLMENT_QUEUE_FILE selects it.
 */

const REVOKED_STATUSES = new Set(['REFUNDED']);

function revokedStatus(status) {
  return REVOKED_STATUSES.has(String(status || '').trim().toUpperCase());
}

function isRevokedRecord(entry) {
  return entry?.access_revoked === true || revokedStatus(entry?.status);
}

function queueFileFrom(env, explicitFile) {
  const configured = explicitFile ?? env?.FULFILLMENT_QUEUE_FILE;
  const value = String(configured || '').trim();
  return value ? path.resolve(value) : path.resolve(process.cwd(), 'logs', 'fulfillment_queue.log');
}

function entryOrderId(entry) {
  return String(entry?.order_id ?? entry?.id ?? '').trim();
}

function fileEntries(file) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Skip a damaged line; the remaining rows are still readable.
    }
  }
  return entries;
}

function queueFileStatus(orderId, file) {
  let revoked = false;
  for (const entry of fileEntries(file)) {
    if (entryOrderId(entry) === orderId) revoked = isRevokedRecord(entry);
  }
  return revoked;
}

function orderIdForCaptureInFile(captureId, file) {
  let found = null;
  for (const entry of fileEntries(file)) {
    if (String(entry?.capture_id ?? '') === captureId) found = entryOrderId(entry) || found;
  }
  return found;
}

async function orderIdForCaptureInPostgres(pg, captureId) {
  const result = await pg.query(
    'SELECT order_id FROM fulfillment_queue WHERE capture_id = $1 ORDER BY updated_at DESC LIMIT 1',
    [captureId]
  );
  return result?.rows?.[0]?.order_id ? String(result.rows[0].order_id) : null;
}

function captureFromLinks(links) {
  const up = Array.isArray(links) ? links.find((link) => link?.rel === 'up') : null;
  return String(up?.href ?? '').split('/').filter(Boolean).pop() || null;
}

/** What a verified PayPal event takes access away from, or null for other events. */
function revocationSubject(evt) {
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  const resource = evt?.resource ?? {};
  const captureIds = [];
  if (type === 'PAYMENT.CAPTURE.REFUNDED') {
    const captureId = captureFromLinks(resource?.links);
    if (captureId) captureIds.push(captureId);
  } else if (type === 'PAYMENT.CAPTURE.REVERSED') {
    if (resource?.id) captureIds.push(String(resource.id));
  } else if (type === 'CUSTOMER.DISPUTE.CREATED') {
    const transactions = Array.isArray(resource?.disputed_transactions) ? resource.disputed_transactions : [];
    for (const transaction of transactions) {
      if (transaction?.seller_transaction_id) captureIds.push(String(transaction.seller_transaction_id));
    }
    if (!captureIds.length && resource?.seller_transaction_id) {
      captureIds.push(String(resource.seller_transaction_id));
    }
  } else {
    return null;
  }
  const directOrderId = resource?.supplementary_data?.related_ids?.order_id
    ? String(resource.supplementary_data.related_ids.order_id)
    : null;
  return { type, captureIds, directOrderId };
}

/**
 * Revoke access for a verified PayPal refund, capture reversal or dispute.
 *
 * A refund made in the PayPal dashboard never runs the admin script, so this
 * is the path that stops that buyer's `/access/<token>` link. The capture id in
 * the event is matched to the order's fulfillment queue row, which is then
 * overwritten with the REFUNDED revocation record.
 */
export async function revokeAccessForPayPalEvent(evt, {
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date()
} = {}) {
  const subject = revocationSubject(evt);
  if (!subject) return { applied: false, reason: 'NOT_A_REFUND_EVENT', orderIds: [] };
  const { type, captureIds, directOrderId } = subject;
  if (!captureIds.length && !directOrderId) {
    return { applied: false, reason: 'NO_CAPTURE', orderIds: [], event_type: type };
  }

  const configuredFile = String(queueFile ?? env?.FULFILLMENT_QUEUE_FILE ?? '').trim();
  const useFile = Boolean(configuredFile) || !postgresUrlFromEnv(env);
  const file = queueFileFrom(env, queueFile);
  let pgClient = null;
  let pgQueue = null;
  if (!useFile) {
    try {
      pgClient = client || await getPostgresClient(env);
      if (pgClient) pgQueue = createPostgresFulfillmentQueue({ client: pgClient });
    } catch {
      pgQueue = null;
    }
    if (!pgQueue) return { applied: false, reason: 'QUEUE_UNAVAILABLE', orderIds: [], event_type: type };
  }

  const orderIds = new Set();
  if (directOrderId) orderIds.add(directOrderId);
  for (const captureId of captureIds) {
    try {
      const found = useFile
        ? orderIdForCaptureInFile(captureId, file)
        : await orderIdForCaptureInPostgres(pgClient, captureId);
      if (found) orderIds.add(found);
    } catch {
      // Try the other captures; if none matches, the caller reports why.
    }
  }
  if (!orderIds.size) {
    return { applied: false, reason: 'ORDER_NOT_FOUND', orderIds: [], capture_ids: captureIds, event_type: type };
  }

  const revokedAt = new Date(now).toISOString();
  const revocation = {
    status: 'REFUNDED',
    access_revoked: true,
    revoked_at: revokedAt,
    revoked_by: 'paypal_webhook',
    reason: type,
    event_id: evt?.id ? String(evt.id) : null,
    refund_id: type === 'PAYMENT.CAPTURE.REFUNDED' && evt?.resource?.id ? String(evt.resource.id) : null
  };

  const revoked = [];
  let writeFailed = false;
  for (const orderId of orderIds) {
    let done = false;
    for (let attempt = 1; attempt <= 2 && !done; attempt += 1) {
      try {
        if (useFile) {
          let existing = null;
          for (const entry of fileEntries(file)) {
            if (entryOrderId(entry) === orderId) existing = entry;
          }
          const merged = {
            ...(existing ?? {}),
            order_id: orderId,
            capture_id: existing?.capture_id ?? captureIds[0] ?? null,
            ...revocation,
            timestamp: revokedAt
          };
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.appendFileSync(file, `${JSON.stringify(merged)}\n`);
        } else {
          const existing = await pgQueue.latest(orderId);
          await pgQueue.append({
            ...(existing ?? {}),
            order_id: orderId,
            capture_id: existing?.capture_id ?? captureIds[0] ?? null,
            ...revocation
          });
        }
        done = true;
      } catch {
        // One retry keeps a refund from leaving a working access link.
      }
    }
    if (done) revoked.push(orderId);
    else writeFailed = true;
  }

  if (!revoked.length) {
    return { applied: false, reason: 'QUEUE_WRITE_FAILED', orderIds: [], revoked_at: revokedAt, event_type: type };
  }
  return {
    applied: true,
    reason: writeFailed ? 'PARTIAL' : 'REVOKED',
    orderIds: revoked,
    capture_ids: captureIds,
    revoked_at: revokedAt,
    event_type: type
  };
}

export async function isOrderRevoked(orderId, { env = process.env, client = null, queueFile = null } = {}) {
  const id = String(orderId ?? '').trim();
  if (!id) return false;

  const configuredFile = String(queueFile ?? env?.FULFILLMENT_QUEUE_FILE ?? '').trim();
  if (!configuredFile && postgresUrlFromEnv(env)) {
    try {
      const pg = client || await getPostgresClient(env);
      if (pg) {
        const result = await pg.query(
          'SELECT status, payload FROM fulfillment_queue WHERE order_id = $1 LIMIT 1',
          [id]
        );
        const row = result?.rows?.[0];
        if (!row) return false;
        const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
        return isRevokedRecord({ ...payload, status: row.status });
      }
    } catch {
      // Fall through to the file queue so a read error does not hide a local record.
    }
  }
  return queueFileStatus(id, queueFileFrom(env, queueFile));
}
