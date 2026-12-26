import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { refundAlertIdempotencyKey, revocationFailureAlert } from './refund-service.mjs';
import {
  appendFulfillmentQueueEntry,
  createPostgresFulfillmentQueue,
  fulfillmentQueueFile,
  isFileQueueOrderRefunded,
  isRefundedStatus,
  usesPostgresFulfillmentQueue
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';
import { readFulfillmentQueue } from '../real/fulfillment/paypal-reconciliation.mjs';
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
  return isRefundedStatus(entry?.status);
}

function selectedStore(env, explicitFile) {
  if (explicitFile) return { useFile: true, file: path.resolve(explicitFile) };
  return { useFile: !usesPostgresFulfillmentQueue(env), file: fulfillmentQueueFile(env) };
}

function latestFileEntry(orderId, file) {
  let latest = null;
  for (const entry of readFulfillmentQueue(file)) {
    if (entryOrderId(entry) === orderId) latest = entry;
  }
  return latest;
}

function entryOrderId(entry) {
  return String(entry?.order_id ?? entry?.id ?? '').trim();
}

function orderIdForCaptureInFile(captureId, file) {
  let found = null;
  for (const entry of readFulfillmentQueue(file)) {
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

function fileWebhookEventStore(queueFile) {
  const eventsFile = `${queueFile}.webhook-events.json`;
  const read = () => {
    if (!fs.existsSync(eventsFile)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  return {
    async load(eventId) {
      const saved = read()[eventId];
      return saved && typeof saved === 'object' ? saved : null;
    },
    async save(eventId, outcome) {
      const events = read();
      events[eventId] = { outcome: String(outcome ?? 'UNKNOWN'), recorded_at: new Date().toISOString() };
      fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
      fs.writeFileSync(eventsFile, `${JSON.stringify(events, null, 2)}\n`);
    }
  };
}

function postgresWebhookEventStore(pg) {
  return {
    async load(eventId) {
      const result = await pg.query(
        'SELECT outcome FROM paypal_webhook_events WHERE event_id = $1',
        [eventId]
      );
      const row = result?.rows?.[0];
      return row ? { outcome: row.outcome ?? null } : null;
    },
    async save(eventId, outcome) {
      await pg.query(
        `INSERT INTO paypal_webhook_events (event_id, outcome)
         VALUES ($1, $2)
         ON CONFLICT (event_id) DO UPDATE SET
           outcome = EXCLUDED.outcome,
           recorded_at = now()`,
        [eventId, String(outcome ?? 'UNKNOWN')]
      );
    }
  };
}

async function openWebhookEventStore({ env = process.env, client = null, queueFile = null } = {}) {
  const { useFile, file } = selectedStore(env, queueFile);
  if (useFile) return fileWebhookEventStore(file);
  try {
    const pg = client || await getPostgresClient(env);
    if (pg) return postgresWebhookEventStore(pg);
  } catch {
    // A saved-event check must not stop a refund or dispute revocation.
  }
  return null;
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
          appendFulfillmentQueueEntry(file, { ...record, timestamp: revokedAt });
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
 * Handle a verified PayPal refund or dispute webhook once per saved event ID.
 * A repeat event returns `deduped: true` without a second revocation, email
 * or support alert. The event ID is saved only after the revocation succeeds,
 * or after the support alert succeeds, so a failed alert can retry.
 */
export async function processPayPalRevocationEvent(evt, {
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date(),
  fetchImpl = globalThis.fetch
} = {}) {
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  if (!REVOCATION_EVENT_TYPES.has(type)) {
    return { applied: false, reason: 'NOT_A_REFUND_EVENT', orderIds: [] };
  }
  const eventId = evt?.id ? String(evt.id).trim() : null;
  const eventStore = eventId ? await openWebhookEventStore({ env, client, queueFile }) : null;
  if (eventStore) {
    try {
      const saved = await eventStore.load(eventId);
      if (saved) {
        return {
          applied: false,
          deduped: true,
          reason: 'ALREADY_PROCESSED',
          orderIds: [],
          event_type: type,
          saved_outcome: saved.outcome ?? null
        };
      }
    } catch (error) {
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_EVENT_STORE_READ_FAILED [warning] Could not read saved event ${eventId}: ` +
        `${error?.message ?? error}. The webhook continues without event dedupe.\n`
      );
    }
  }

  let revocation;
  try {
    revocation = await revokeAccessForPayPalEvent(evt, { env, client, queueFile, now });
  } catch (err) {
    revocation = {
      applied: false,
      reason: 'REVOCATION_FAILED',
      error: String(err?.message ?? err).slice(0, 300),
      orderIds: []
    };
  }

  if (!['NOT_A_REFUND_EVENT', 'REVOKED'].includes(revocation.reason)) {
    process.stderr.write(
      `FINDING ACCESS_NOT_REVOKED [critical] A verified ${evt?.event_type ?? 'refund'} ` +
      `could not revoke access (${revocation.reason})` +
      `${revocation.capture_ids?.length ? ` for capture ${revocation.capture_ids.join(', ')}` : ''}. ` +
      'Revoke the order by hand and check the fulfillment queue.\n'
    );
    try {
      revocation.alert = await alertRevocationFailure(evt, revocation, { env, fetchImpl });
    } catch (err) {
      revocation.alert = {
        ok: false,
        reason: 'ALERT_FAILED',
        error: String(err?.message ?? err).slice(0, 300)
      };
    }
    if (revocation.alert.ok !== true) {
      process.stderr.write(
        `FINDING ACCESS_REVOCATION_ALERT_NOT_SENT [critical] Support was not emailed about the failed revocation ` +
        `(${revocation.reason}): ${revocation.alert.reason ?? 'unknown'}.\n`
      );
    }
  }

  const completed = revocation.reason === 'REVOKED'
    || (revocation.alert && revocation.alert.ok === true);
  if (eventId && eventStore && completed) {
    try {
      await eventStore.save(eventId, revocation.reason);
    } catch (error) {
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning] Could not save event ${eventId}: ` +
        `${error?.message ?? error}. A repeat webhook can act again.\n`
      );
    }
  }
  return revocation;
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
    {
      to,
      ...message,
      idempotencyKey: refundAlertIdempotencyKey({ to, ...message })
    },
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
  return isFileQueueOrderRefunded(file, id);
}
