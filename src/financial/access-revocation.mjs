import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { revocationFailureAlert } from './refund-service.mjs';
import {
  createPostgresFulfillmentQueue,
  fulfillmentQueueFile,
  usesPostgresFulfillmentQueue
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';
import { mapPayPalWebhookToRevenueReversals } from '../paypal-event-mapper.mjs';

/**
 * A refunded order loses its online access. The fulfillment queue already keeps
 * one durable row per order, and `refundPaidOrder` writes it with status
 * REFUNDED, so that row is the revocation record. The read follows the same
 * store the fulfillment path writes: Postgres when DATABASE_URL is set, or the
 * queue file when FULFILLMENT_QUEUE_FILE selects it. Vercel always uses
 * Postgres so a revocation cannot vanish with the function instance.
 */

const REVOCATION_EVENT_TYPES = new Set([
  'PAYMENT.CAPTURE.REFUNDED',
  'PAYMENT.CAPTURE.REVERSED',
  'CUSTOMER.DISPUTE.CREATED'
]);

export function isRevokedRecord(entry) {
  return String(entry?.status || '').trim().toUpperCase() === 'REFUNDED';
}

function selectedStore(env, explicitFile) {
  if (explicitFile) return { useFile: true, file: path.resolve(explicitFile) };
  return { useFile: !usesPostgresFulfillmentQueue(env), file: fulfillmentQueueFile(env) };
}

function latestFileEntry(orderId, file) {
  let latest = null;
  for (const entry of fileEntries(file)) {
    if (entryOrderId(entry) === orderId) latest = entry;
  }
  return latest;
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
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  if (!REVOCATION_EVENT_TYPES.has(type)) {
    return { applied: false, reason: 'NOT_A_REFUND_EVENT', orderIds: [] };
  }
  const captureIds = [...new Set(mapPayPalWebhookToRevenueReversals(evt).map((reversal) => reversal.original_capture_id))];
  const directOrderId = evt?.resource?.supplementary_data?.related_ids?.order_id
    ? String(evt.resource.supplementary_data.related_ids.order_id)
    : null;
  if (!captureIds.length && !directOrderId) {
    return { applied: false, reason: 'NO_CAPTURE', orderIds: [], event_type: type };
  }

  const { useFile, file } = selectedStore(env, queueFile);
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
  const failed = [];
  for (const orderId of orderIds) {
    let done = false;
    for (let attempt = 1; attempt <= 2 && !done; attempt += 1) {
      try {
        const existing = useFile ? latestFileEntry(orderId, file) : await pgQueue.latest(orderId);
        const record = {
          ...(existing ?? {}),
          order_id: orderId,
          capture_id: existing?.capture_id ?? captureIds[0] ?? null,
          ...revocation
        };
        if (useFile) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.appendFileSync(file, `${JSON.stringify({ ...record, timestamp: revokedAt })}\n`);
        } else {
          await pgQueue.append(record);
        }
        done = true;
      } catch {
        // One retry keeps a refund from leaving a working access link.
      }
    }
    if (done) revoked.push(orderId);
    else failed.push(orderId);
  }

  if (!revoked.length) {
    return {
      applied: false,
      reason: 'QUEUE_WRITE_FAILED',
      orderIds: [],
      unrevoked_order_ids: failed,
      capture_ids: captureIds,
      revoked_at: revokedAt,
      event_type: type
    };
  }
  return {
    applied: true,
    reason: failed.length ? 'PARTIAL' : 'REVOKED',
    orderIds: revoked,
    unrevoked_order_ids: failed,
    capture_ids: captureIds,
    revoked_at: revokedAt,
    event_type: type
  };
}

/**
 * Email support with manual revocation steps when a verified PayPal webhook
 * could not write the revocation record. The buyer's `/access/<token>` link
 * stays live until an operator revokes the order by hand.
 */
export async function alertRevocationFailure(evt, revocation, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  emailApiKey = null,
  emailFrom = null,
  supportEmail = null
} = {}) {
  const eventType = revocation?.event_type || String(evt?.event_type ?? '').trim().toUpperCase() || null;
  const failedOrderIds = Array.isArray(revocation?.unrevoked_order_ids)
    ? revocation.unrevoked_order_ids
    : [];
  const message = revocationFailureAlert({
    orderIds: failedOrderIds,
    captureIds: revocation?.capture_ids ?? [],
    reason: revocation?.reason ?? null,
    error: revocation?.error ?? null,
    eventType,
    eventId: evt?.id ? String(evt.id) : null
  });
  const to = supportEmail || env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL;
  const result = await sendResendEmail(
    { to, ...message },
    {
      fetchImpl,
      apiKey: emailApiKey ?? (env.RESEND_API_KEY || ''),
      from: emailFrom || env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com'
    }
  );
  return { to, ...result };
}

/**
 * True when the latest queue row for the order is REFUNDED. Throws when
 * Postgres is selected but no client is available, so callers fail closed
 * instead of showing access.
 */
export async function isOrderRevoked(orderId, { env = process.env, client = null, queueFile = null } = {}) {
  const id = String(orderId ?? '').trim();
  if (!id) return false;

  const { useFile, file } = selectedStore(env, queueFile);
  if (!useFile) {
    const pg = client || await getPostgresClient(env);
    if (!pg) throw new Error('Revocation lookup is not available: set DATABASE_URL.');
    const queue = createPostgresFulfillmentQueue({ client: pg });
    return isRevokedRecord(await queue.latest(id));
  }
  return isRevokedRecord(latestFileEntry(id, file));
}
