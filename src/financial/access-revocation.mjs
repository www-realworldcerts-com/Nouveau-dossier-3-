import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient, withPostgresTransaction } from '../data/postgres-store.mjs';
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

function refundInfoOf(evt, type) {
  if (type !== 'PAYMENT.CAPTURE.REFUNDED') return null;
  const amountRaw = evt?.resource?.amount;
  const totalRaw = evt?.resource?.seller_payable_breakdown?.total_refunded_amount;
  const amount = Number(amountRaw?.value);
  const total = Number(totalRaw?.value);
  const currency = String(amountRaw?.currency_code ?? totalRaw?.currency_code ?? '').trim().toUpperCase();
  const hasAmount = Number.isFinite(amount) && amount > 0;
  const totalCurrency = String(totalRaw?.currency_code ?? currency).trim().toUpperCase();
  const hasTotal = Number.isFinite(total) && total > 0 && totalCurrency === currency;
  if ((!hasAmount && !hasTotal) || !currency) return null;
  return {
    amount: hasAmount ? amount : null,
    currency,
    total: hasTotal ? total : null,
    refundId: String(evt?.resource?.id ?? '').trim()
  };
}

function refundProgress(entry, refund) {
  if (!refund) return null;
  const orderAmount = Number(entry?.amount);
  const orderCurrency = String(entry?.currency ?? '').trim().toUpperCase();
  if (!Number.isFinite(orderAmount) || orderAmount <= 0) return null;
  if (orderCurrency && orderCurrency !== refund.currency) return null;
  const priorIds = Array.isArray(entry?.refund_ids)
    ? entry.refund_ids.map((id) => String(id)).filter(Boolean)
    : [];
  const alreadyCounted = Boolean(refund.refundId) && priorIds.includes(refund.refundId);
  const priorAmount = Number(entry?.refunded_amount);
  const base = Number.isFinite(priorAmount) && priorAmount > 0 ? priorAmount : 0;
  const total = refund.total != null
    ? refund.total
    : alreadyCounted
      ? base
      : base + (refund.amount ?? 0);
  const refundIds = alreadyCounted || !refund.refundId ? priorIds : [...priorIds, refund.refundId];
  return {
    total,
    refundIds,
    partial: total < orderAmount - 1e-9
  };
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

export function payPalWebhookEventKey(evt, { captureIds = [], orderIds = new Set(), directOrderId = null } = {}) {
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  if (type === 'PAYMENT.CAPTURE.REFUNDED') {
    const refundId = String(evt?.resource?.id ?? '').trim();
    if (refundId) return `refund:${refundId}`;
  }
  if (type === 'CUSTOMER.DISPUTE.CREATED') {
    const disputeId = String(evt?.resource?.dispute_id ?? '').trim();
    if (disputeId) return `dispute:${disputeId}`;
  }
  if (type === 'PAYMENT.CAPTURE.REVERSED') {
    const captureId = String(evt?.resource?.id ?? '').trim();
    if (captureId) return `capture:${captureId}`;
  }
  const direct = String(directOrderId ?? evt?.resource?.supplementary_data?.related_ids?.order_id ?? '').trim();
  if (direct) return `order:${direct}`;
  const orderIdList = [...orderIds].map((value) => String(value ?? '').trim()).filter(Boolean).sort();
  if (orderIdList.length) return `order${orderIdList.length === 1 ? '' : 's'}:${orderIdList.join(',')}`;
  const captureList = [...new Set((captureIds || []).map((value) => String(value ?? '').trim()).filter(Boolean))].sort();
  if (captureList.length) return `capture${captureList.length === 1 ? '' : 's'}:${captureList.join(',')}`;
  const eventId = String(evt?.id ?? '').trim();
  return eventId ? `event:${eventId}` : null;
}

function fileWebhookEventStore(queueFile) {
  const eventsFile = `${queueFile}.webhook-events.json`;
  const claimsDir = `${queueFile}.webhook-events.claims`;
  const read = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const claimFileFor = (eventId) => path.join(
    claimsDir,
    `${crypto.createHash('sha256').update(eventId).digest('hex')}.claim`
  );
  const readClaim = (claimFile) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };
  return {
    async claim(eventId) {
      const saved = read()[eventId];
      if (saved && typeof saved === 'object') return { claimed: false, saved };
      fs.mkdirSync(claimsDir, { recursive: true });
      const owner = crypto.randomUUID();
      const claimFile = claimFileFor(eventId);
      try {
        fs.writeFileSync(
          claimFile,
          JSON.stringify({ event_id: eventId, owner }),
          { flag: 'wx' }
        );
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        return { claimed: false, saved: { outcome: 'PROCESSING' } };
      }
      const savedAfterClaim = read()[eventId];
      if (savedAfterClaim && typeof savedAfterClaim === 'object') {
        if (readClaim(claimFile)?.owner === owner) {
          try {
            fs.unlinkSync(claimFile);
          } catch {
            // A leftover claim file is harmless because the saved outcome wins.
          }
        }
        return { claimed: false, saved: savedAfterClaim };
      }
      return { claimed: true, owner };
    },
    async complete(eventId, owner, outcome, aliases = []) {
      const claimFile = claimFileFor(eventId);
      if (readClaim(claimFile)?.owner !== owner) return false;
      const events = read();
      const savedOutcome = { outcome: String(outcome ?? 'UNKNOWN'), recorded_at: new Date().toISOString() };
      events[eventId] = savedOutcome;
      for (const alias of aliases || []) {
        const key = String(alias ?? '').trim();
        if (key && key !== eventId) events[key] = { ...savedOutcome };
      }
      fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
      fs.writeFileSync(eventsFile, `${JSON.stringify(events, null, 2)}\n`);
      if (readClaim(claimFile)?.owner === owner) {
        try {
          fs.unlinkSync(claimFile);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      return true;
    },
    async release(eventId, owner) {
      const claimFile = claimFileFor(eventId);
      if (readClaim(claimFile)?.owner !== owner) return false;
      try {
        fs.unlinkSync(claimFile);
      } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
      return true;
    }
  };
}

function postgresWebhookEventStore(pg) {
  async function loadSaved(eventId) {
    const result = await pg.query(
      'SELECT outcome FROM paypal_webhook_events WHERE event_id = $1',
      [eventId]
    );
    const row = result?.rows?.[0];
    return row ? { outcome: row.outcome ?? null } : null;
  }
  return {
    async claim(eventId) {
      const owner = crypto.randomUUID();
      const result = await pg.query(
        `INSERT INTO paypal_webhook_events (event_id, outcome)
         VALUES ($1, 'PROCESSING')
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId]
      );
      if (result?.rows?.length) return { claimed: true, owner };
      let saved = null;
      try {
        saved = await loadSaved(eventId);
      } catch {
        // The event exists, so a failed outcome read must not let this request act.
      }
      return { claimed: false, saved };
    },
    async complete(eventId, owner, outcome, aliases = []) {
      const savedOutcome = String(outcome ?? 'UNKNOWN');
      const result = await pg.query(
        `UPDATE paypal_webhook_events
            SET outcome = $2, recorded_at = now()
          WHERE event_id = $1 AND outcome = 'PROCESSING'
          RETURNING event_id`,
        [eventId, savedOutcome]
      );
      if ((result?.rowCount ?? result?.rows?.length ?? 0) === 0) return false;
      const keys = [...new Set((aliases || []).map((alias) => String(alias ?? '').trim()).filter((key) => key && key !== eventId))];
      for (const key of keys) {
        await pg.query(
          `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
           VALUES ($1, $2, now())
           ON CONFLICT (event_id) DO UPDATE
              SET outcome = EXCLUDED.outcome,
                  recorded_at = EXCLUDED.recorded_at`,
          [key, savedOutcome]
        );
      }
      return true;
    },
    async release(eventId, owner) {
      const result = await pg.query(
        `DELETE FROM paypal_webhook_events
          WHERE event_id = $1 AND outcome = 'PROCESSING'
          RETURNING event_id`,
        [eventId]
      );
      return (result?.rowCount ?? result?.rows?.length ?? 0) > 0;
    }
  };
}

async function openWebhookEventStore({ env = process.env, client = null, queueFile = null } = {}) {
  try {
    const pg = client || await getPostgresClient(env);
    if (pg) return postgresWebhookEventStore(pg);
  } catch {
    // A saved-event check must not stop a refund or dispute revocation.
  }
  if (queueFile) return fileWebhookEventStore(queueFile);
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
  now = new Date(),
  atomic = false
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
  const partial = [];
  const refund = refundInfoOf(evt, type);
  for (const orderId of orderIds) {
    let done = false;
    let isPartial = false;
    for (let attempt = 1; attempt <= 2 && !done && !isPartial; attempt += 1) {
      try {
        const existing = useFile ? latestFileEntry(orderId, file) : await pgQueue.latest(orderId);
        const progress = refundProgress(existing, refund);
        if (progress?.partial) {
          const partialRecord = {
            ...(existing ?? {}),
            order_id: orderId,
            capture_id: existing?.capture_id ?? captureIds[0] ?? null,
            refunded_amount: progress.total,
            refund_ids: progress.refundIds
          };
          if (useFile) {
            appendFulfillmentQueueEntry(file, { ...partialRecord, timestamp: revokedAt });
          } else {
            await pgQueue.append(partialRecord);
          }
          isPartial = true;
          break;
        }
        const record = {
          ...(existing ?? {}),
          order_id: orderId,
          capture_id: existing?.capture_id ?? captureIds[0] ?? null,
          ...(progress ? { refunded_amount: progress.total, refund_ids: progress.refundIds } : {}),
          ...revocation
        };
        if (useFile) {
          appendFulfillmentQueueEntry(file, { ...record, timestamp: revokedAt });
        } else {
          await pgQueue.append(record);
        }
        done = true;
      } catch (error) {
        if (atomic) throw error;
        // One retry keeps a refund from leaving a working access link.
      }
    }
    if (isPartial) partial.push(orderId);
    else if (done) revoked.push(orderId);
    else failed.push(orderId);
  }

  if (!revoked.length) {
    return {
      applied: false,
      reason: partial.length && !failed.length ? 'PARTIAL_REFUND' : 'QUEUE_WRITE_FAILED',
      orderIds: [],
      partial_order_ids: partial,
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
    partial_order_ids: partial,
    unrevoked_order_ids: failed,
    capture_ids: captureIds,
    revoked_at: revokedAt,
    event_type: type
  };
}

/**
 * Handle a verified PayPal refund or dispute webhook once per claimed event ID.
 * The claim is atomic, so a repeat or concurrent event returns `deduped: true`
 * without a second revocation, email or support alert. The claim is completed
 * after the revocation or support alert succeeds, and released after a failed
 * alert so a retry can act.
 */
async function processPayPalRevocationEventImpl(evt, {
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
  const eventId = String(evt?.id ?? '').trim() || null;
  const captureIds = [...new Set(mapPayPalWebhookToRevenueReversals(evt).map((reversal) => reversal.original_capture_id))];
  const directOrderId = evt?.resource?.supplementary_data?.related_ids?.order_id
    ? String(evt.resource.supplementary_data.related_ids.order_id).trim()
    : null;
  const { useFile, file } = selectedStore(env, queueFile);
  let pgClient = null;
  if (!useFile) {
    try {
      pgClient = client || await getPostgresClient(env);
    } catch {
      pgClient = null;
    }
  }
  const refundId = type === 'PAYMENT.CAPTURE.REFUNDED'
    ? String(evt?.resource?.id ?? '').trim()
    : '';
  const disputeId = type === 'CUSTOMER.DISPUTE.CREATED'
    ? String(evt?.resource?.dispute_id ?? '').trim()
    : '';
  const reversalCaptureId = type === 'PAYMENT.CAPTURE.REVERSED'
    ? String(evt?.resource?.id ?? '').trim()
    : '';
  const hasSpecificKey = Boolean(refundId || disputeId || reversalCaptureId || directOrderId);
  const orderIds = new Set();
  if (directOrderId) orderIds.add(directOrderId);
  if (!hasSpecificKey) {
    for (const captureId of captureIds) {
      try {
        const found = useFile
          ? orderIdForCaptureInFile(captureId, file)
          : (pgClient ? await orderIdForCaptureInPostgres(pgClient, captureId) : null);
        if (found) orderIds.add(found);
      } catch {
        // A failed lookup only removes that dedupe alias; the event still runs.
      }
    }
  }
  const dedupeKey = payPalWebhookEventKey(evt, { captureIds, orderIds, directOrderId });
  const eventStore = dedupeKey ? await openWebhookEventStore({ env, client, queueFile }) : null;
  let eventClaim = null;
  if (eventStore && dedupeKey) {
    try {
      eventClaim = await eventStore.claim(dedupeKey);
      if (!eventClaim.claimed) {
        return {
          applied: false,
          deduped: true,
          reason: 'ALREADY_PROCESSED',
          orderIds: [],
          event_type: type,
          saved_outcome: eventClaim.saved?.outcome ?? null
        };
      }
    } catch (error) {
      eventClaim = null;
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_FAILED [warning] Could not claim event ${dedupeKey}: ` +
        `${error?.message ?? error}. The webhook continues without event dedupe.\n`
      );
    }
  }

  let revocation;
  let savedInTransaction = false;
  const usePostgresTransaction = !useFile && Boolean(pgClient) && eventClaim?.claimed === true;
  if (usePostgresTransaction) {
    try {
      await withPostgresTransaction(pgClient, async (connection) => {
        const txRevocation = await revokeAccessForPayPalEvent(evt, {
          env,
          client: connection,
          queueFile,
          now,
          atomic: true
        });
        if (txRevocation.reason === 'REVOKED') {
          const saved = await postgresWebhookEventStore(connection).complete(
            dedupeKey,
            eventClaim.owner,
            txRevocation.reason,
            [eventId]
          );
          if (!saved) throw new Error('The event claim was not in PROCESSING state.');
          savedInTransaction = true;
        }
        revocation = txRevocation;
      });
    } catch (err) {
      savedInTransaction = false;
      revocation = {
        applied: false,
        reason: 'QUEUE_WRITE_FAILED',
        error: String(err?.message ?? err).slice(0, 300),
        orderIds: []
      };
    }
  }
  if (!revocation) {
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
  }

  const partialRefund = revocation.reason === 'PARTIAL_REFUND';
  if (revocation.reason !== 'REVOKED' && !partialRefund) {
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

  const completed = revocation.reason === 'REVOKED' || partialRefund || revocation.alert?.ok === true;
  if (eventClaim?.claimed && !savedInTransaction) {
    const owner = eventClaim.owner;
    if (completed) {
      try {
        await eventStore.complete(dedupeKey, owner, revocation.reason, [eventId]);
      } catch (error) {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning] Could not save event ${eventId}: ` +
          `${error?.message ?? error}. The claim is released so a repeat webhook can act again.\n`
        );
        try {
          await eventStore.release(dedupeKey, owner);
        } catch (releaseError) {
          process.stderr.write(
            `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_NOT_RELEASED [critical] Could not release event ${eventId}: ` +
            `${releaseError?.message ?? releaseError}. A repeat webhook will skip this event.\n`
          );
        }
      }
    } else {
      try {
        await eventStore.release(dedupeKey, owner);
      } catch (error) {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_EVENT_CLAIM_NOT_RELEASED [critical] Could not release event ${eventId}: ` +
          `${error?.message ?? error}. A repeat webhook will skip this event.\n`
        );
      }
    }
  }
  return revocation;
}

export async function processPayPalRevocationEvent(evt, options = {}) {
  return processPayPalRevocationEventImpl(evt, options);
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
  const eventId = evt?.id ? String(evt.id).trim() : '';
  const idempotencyKey = eventId
    ? crypto.createHash('sha256').update(JSON.stringify([to, eventId])).digest('hex')
    : refundAlertIdempotencyKey({ to, ...message });
  const result = await sendResendEmail(
    {
      to,
      ...message,
      idempotencyKey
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
