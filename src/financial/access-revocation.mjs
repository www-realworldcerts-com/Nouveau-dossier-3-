import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient, withPostgresTransaction } from '../data/postgres-store.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import { refundAlertIdempotencyKey, restorationFailureAlert, revocationFailureAlert } from './refund-service.mjs';
import {
  appendFulfillmentQueueEntry,
  createPostgresFulfillmentQueue,
  fulfillmentQueueFile,
  isFileQueueOrderRefunded,
  isRefundedStatus,
  usesPostgresFulfillmentQueue,
  withLocalOrderLock
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';
import { readFulfillmentQueue } from '../real/fulfillment/paypal-reconciliation.mjs';
import { mapPayPalWebhookToRevenueReversals } from '../paypal-event-mapper.mjs';
import { postgresWebhookEventStore } from './paypal-webhook-claim-store.mjs';
import { postgresWebhookDeadLetterStore, recordDeadLetterReplay } from './paypal-webhook-dead-letter.mjs';
import { postgresWebhookMetricsStore } from './paypal-webhook-metrics.mjs';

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
const DISPUTE_RESOLVED_EVENT_TYPE = 'CUSTOMER.DISPUTE.RESOLVED';
const SELLER_FAVOUR_OUTCOMES = new Set([
  'RESOLVED_SELLER_FAVOUR',
  'RESOLVED_SELLER_FAVOURS'
]);
const BUYER_FAVOUR_OUTCOMES = new Set([
  'RESOLVED_BUYER_FAVOUR',
  'RESOLVED_BUYER_FAVOURS'
]);
const DISPUTE_REVOCATION_REASONS = new Set([
  'CUSTOMER.DISPUTE.CREATED',
  'paypal_dispute'
]);
const RESTORE_HANDLED_REASONS = new Set([
  'RESTORED',
  'NOT_REVOKED',
  'REFUND_REVOCATION_KEPT',
  'DISPUTE_BUYER_FAVOUR',
  'BUYER_FAVOUR_WON',
  'OTHER_DISPUTE_OPEN',
  'ORDER_NOT_FOUND',
  'NO_CAPTURE'
]);

// Sentinel that rolls back the claim transaction.
const ROLLBACK_SENTINEL = Symbol('ROLLBACK');

/** True when the outcome is final and needs no support alert. */
function isHandledOutcome(reason, isDisputeResolution) {
  if (isDisputeResolution) return RESTORE_HANDLED_REASONS.has(reason);
  return reason === 'REVOKED' || reason === 'PARTIAL_REFUND';
}

/** Number of disputes that still keep the order revoked. */
function openDisputeCountOf(entry) {
  if (Number.isFinite(entry?.open_dispute_count)) {
    return Math.max(0, Number(entry.open_dispute_count));
  }
  if (Array.isArray(entry?.open_dispute_ids)) {
    return entry.open_dispute_ids.filter(Boolean).length;
  }
  return entry?.dispute_id ? 1 : 0;
}

function disputeOutcomeCode(evt) {
  return String(evt?.resource?.dispute_outcome?.outcome_code ?? '').trim().toUpperCase();
}

export function isSellerFavourOutcome(outcome) {
  return SELLER_FAVOUR_OUTCOMES.has(String(outcome ?? '').trim().toUpperCase());
}

function isBuyerFavourOutcome(outcome) {
  return BUYER_FAVOUR_OUTCOMES.has(String(outcome ?? '').trim().toUpperCase());
}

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
  return readFulfillmentQueue(file)
    .filter((entry) => entryOrderId(entry) === orderId)
    .at(-1) ?? null;
}

function entryOrderId(entry) {
  return String(entry?.order_id ?? entry?.id ?? '').trim();
}

function orderIdForCaptureInFile(captureId, file) {
  return readFulfillmentQueue(file)
    .filter((entry) => String(entry?.capture_id ?? '') === captureId)
    .map((entry) => entryOrderId(entry))
    .filter(Boolean)
    .at(-1) ?? null;
}

async function orderIdForCaptureInPostgres(pg, captureId) {
  const result = await pg.query(
    'SELECT order_id FROM fulfillment_queue WHERE capture_id = $1 ORDER BY updated_at DESC LIMIT 1',
    [captureId]
  );
  return result?.rows?.[0]?.order_id ? String(result.rows[0].order_id) : null;
}

function directOrderIdOf(evt) {
  return String(evt?.resource?.supplementary_data?.related_ids?.order_id ?? '').trim() || null;
}

async function openQueueStore({ env, client, queueFile }) {
  const { useFile, file } = selectedStore(env, queueFile);
  if (useFile) return { useFile, file, pgClient: null, pgQueue: null };
  let pgClient = null;
  try {
    pgClient = client || await getPostgresClient(env);
  } catch {
    pgClient = null;
  }
  if (!pgClient) return null;
  return {
    useFile,
    file,
    pgClient,
    pgQueue: createPostgresFulfillmentQueue({ client: pgClient })
  };
}

async function latestQueueEntry(store, orderId) {
  return store.useFile
    ? latestFileEntry(orderId, store.file)
    : store.pgQueue.latest(orderId);
}

async function writeQueueEntry(store, entry, timestamp) {
  if (store.useFile) {
    appendFulfillmentQueueEntry(store.file, { ...entry, timestamp });
  } else {
    await store.pgQueue.append({ ...entry, timestamp });
  }
}

async function withStoreOrderLock(store, orderId, work) {
  if (store.useFile) return withLocalOrderLock(orderId, () => work(store));
  return store.pgQueue.withOrderLock(orderId, (pgQueue) => work({ ...store, pgQueue }));
}

async function resolveOrderIds({ captureIds, directOrderId, store }) {
  const orderIds = new Set();
  if (directOrderId) orderIds.add(directOrderId);
  for (const captureId of captureIds) {
    try {
      const found = store.useFile
        ? orderIdForCaptureInFile(captureId, store.file)
        : await orderIdForCaptureInPostgres(store.pgClient, captureId);
      if (found) orderIds.add(found);
    } catch {
      // Try the other captures; if none matches, the caller reports why.
    }
  }
  return orderIds;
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
  if (type === DISPUTE_RESOLVED_EVENT_TYPE) {
    const disputeId = String(evt?.resource?.dispute_id ?? '').trim();
    if (disputeId) return `dispute_resolved:${disputeId}`;
  }
  if (type === 'PAYMENT.CAPTURE.REVERSED') {
    const captureId = String(evt?.resource?.id ?? '').trim();
    if (captureId) return `capture:${captureId}`;
  }
  const direct = String(directOrderId ?? '').trim() || directOrderIdOf(evt);
  if (direct) return `order:${direct}`;
  const orderIdList = [...orderIds].map((value) => String(value ?? '').trim()).filter(Boolean).sort();
  if (orderIdList.length) return `order${orderIdList.length === 1 ? '' : 's'}:${orderIdList.join(',')}`;
  const captureList = [...new Set((captureIds || []).map((value) => String(value ?? '').trim()).filter(Boolean))].sort();
  if (captureList.length) return `capture${captureList.length === 1 ? '' : 's'}:${captureList.join(',')}`;
  const eventId = String(evt?.id ?? '').trim();
  return eventId ? `event:${eventId}` : null;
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
  const directOrderId = directOrderIdOf(evt);
  if (!captureIds.length && !directOrderId) {
    return { applied: false, reason: 'NO_CAPTURE', orderIds: [], event_type: type };
  }

  const store = await openQueueStore({ env, client, queueFile });
  if (!store) return { applied: false, reason: 'QUEUE_UNAVAILABLE', orderIds: [], event_type: type };

  const orderIds = await resolveOrderIds({ captureIds, directOrderId, store });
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
    refund_id: type === 'PAYMENT.CAPTURE.REFUNDED' && evt?.resource?.id ? String(evt.resource.id) : null,
    dispute_id: type === 'CUSTOMER.DISPUTE.CREATED' && evt?.resource?.dispute_id
      ? String(evt.resource.dispute_id).trim()
      : null
  };

  const revoked = [];
  const failed = [];
  const partial = [];
  const refund = refundInfoOf(evt, type);
  const isDisputeCreated = type === 'CUSTOMER.DISPUTE.CREATED';
  for (const orderId of orderIds) {
    let done = false;
    let isPartial = false;
    await withStoreOrderLock(store, orderId, async (lockedStore) => {
      for (let attempt = 1; attempt <= 2 && !done && !isPartial; attempt += 1) {
        try {
          const existing = await latestQueueEntry(lockedStore, orderId);
          const progress = refundProgress(existing, refund);
          if (progress?.partial) {
            await writeQueueEntry(lockedStore, {
              ...(existing ?? {}),
              order_id: orderId,
              capture_id: existing?.capture_id ?? captureIds[0] ?? null,
              refunded_amount: progress.total,
              refund_ids: progress.refundIds
            }, revokedAt);
            isPartial = true;
            break;
          }
          if (isDisputeCreated && isRevokedRecord(existing) &&
              !DISPUTE_REVOCATION_REASONS.has(String(existing.reason ?? '').trim())) {
            // A refund or reversal revocation is stronger than a dispute.
            done = true;
            break;
          }
          const previousStatus = existing && !isRefundedStatus(existing?.status)
            ? existing.status
            : existing?.previous_status ?? null;
          const record = {
            ...(existing ?? {}),
            order_id: orderId,
            capture_id: existing?.capture_id ?? captureIds[0] ?? null,
            ...(progress ? { refunded_amount: progress.total, refund_ids: progress.refundIds } : {}),
            ...(previousStatus ? { previous_status: previousStatus } : {}),
            ...revocation,
            ...(isDisputeCreated && revocation.dispute_id
              ? { open_dispute_count: openDisputeCountOf(existing) + 1 }
              : {})
          };
          delete record.access_restored;
          delete record.restored_at;
          delete record.restored_by;
          delete record.dispute_outcome;
          delete record.open_dispute_ids;
          if (!isDisputeCreated) delete record.open_dispute_count;
          await writeQueueEntry(lockedStore, record, revokedAt);
          done = true;
        } catch (error) {
          if (atomic) throw error;
          // One retry keeps a refund from leaving a working access link.
        }
      }
    });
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

function disputeCaptureIds(evt) {
  const resource = evt?.resource ?? {};
  const listed = Array.isArray(resource.disputed_transactions) ? resource.disputed_transactions : [];
  const ids = listed
    .map((transaction) => String(transaction?.seller_transaction_id ?? '').trim())
    .filter(Boolean);
  const single = String(resource.seller_transaction_id ?? '').trim();
  if (single) ids.push(single);
  return [...new Set(ids)];
}

/**
 * Restore access when a PayPal dispute closes in the seller's favour. Only an
 * order revoked by a dispute is restored: a refund or reversal revocation
 * stays in place. Access stays revoked while other disputes are open.
 */
export async function restoreAccessForPayPalDispute(evt, {
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date(),
  atomic = false
} = {}) {
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  if (type !== DISPUTE_RESOLVED_EVENT_TYPE) {
    return { applied: false, reason: 'NOT_A_DISPUTE_RESOLUTION', orderIds: [] };
  }
  const outcome = disputeOutcomeCode(evt);
  const buyerFavour = isBuyerFavourOutcome(outcome);
  if (!isSellerFavourOutcome(outcome) && !buyerFavour) {
    return {
      applied: false,
      reason: 'DISPUTE_NOT_SELLER_FAVOUR',
      orderIds: [],
      event_type: type,
      dispute_outcome: outcome || null
    };
  }
  const captureIds = disputeCaptureIds(evt);
  const directOrderId = directOrderIdOf(evt);
  if (!captureIds.length && !directOrderId) {
    return { applied: false, reason: 'NO_CAPTURE', orderIds: [], event_type: type, dispute_outcome: outcome };
  }
  const disputeId = String(evt?.resource?.dispute_id ?? '').trim() || null;

  const store = await openQueueStore({ env, client, queueFile });
  if (!store) return { applied: false, reason: 'QUEUE_UNAVAILABLE', orderIds: [], event_type: type };

  const orderIds = await resolveOrderIds({ captureIds, directOrderId, store });
  if (!orderIds.size) {
    return {
      applied: false,
      reason: 'ORDER_NOT_FOUND',
      orderIds: [],
      capture_ids: captureIds,
      event_type: type,
      dispute_outcome: outcome
    };
  }

  const restoredAt = new Date(now).toISOString();
  const restored = [];
  const skipped = [];
  const failed = [];
  let skipReason = null;

  for (const orderId of orderIds) {
    let done = false;
    let skip = null;
    await withStoreOrderLock(store, orderId, async (lockedStore) => {
      for (let attempt = 1; attempt <= 2 && !done && !skip; attempt += 1) {
        try {
          const existing = await latestQueueEntry(lockedStore, orderId);
          if (!isRevokedRecord(existing)) {
            skip = 'NOT_REVOKED';
            break;
          }
          if (!DISPUTE_REVOCATION_REASONS.has(String(existing.reason ?? '').trim())) {
            skip = 'REFUND_REVOCATION_KEPT';
            break;
          }
          const openCount = openDisputeCountOf(existing);
          if (buyerFavour) {
            // Remember the loss so no later seller-favour dispute can restore
            // access, even while another dispute is still open.
            await writeQueueEntry(lockedStore, {
              ...existing,
              order_id: orderId,
              buyer_favour_won: true,
              ...(openCount > 0 ? { open_dispute_count: openCount - 1 } : {}),
              access_revoked: true
            }, restoredAt);
            skip = 'DISPUTE_BUYER_FAVOUR';
            break;
          }
          if (existing.buyer_favour_won === true || openCount === 0) {
            // A buyer-favour dispute already won: access stays revoked.
            skip = 'BUYER_FAVOUR_WON';
            break;
          }
          if (openCount > 1) {
            await writeQueueEntry(lockedStore, { ...existing, order_id: orderId, open_dispute_count: openCount - 1 }, restoredAt);
            skip = 'OTHER_DISPUTE_OPEN';
            break;
          }
          const storedStatus = String(existing.previous_status ?? '').trim();
          const restoredRecord = {
            ...existing,
            order_id: orderId,
            capture_id: existing.capture_id ?? captureIds[0] ?? null,
            status: storedStatus && !isRefundedStatus(storedStatus) ? storedStatus : 'DELIVERED',
            access_revoked: false,
            access_restored: true,
            restored_at: restoredAt,
            restored_by: 'paypal_webhook',
            reason: type,
            event_id: evt?.id ? String(evt.id) : null,
            dispute_id: disputeId ?? existing.dispute_id ?? null,
            dispute_outcome: outcome
          };
          delete restoredRecord.previous_status;
          delete restoredRecord.revoked_at;
          delete restoredRecord.revoked_by;
          delete restoredRecord.refund_id;
          delete restoredRecord.open_dispute_ids;
          delete restoredRecord.open_dispute_count;
          await writeQueueEntry(lockedStore, restoredRecord, restoredAt);
          done = true;
        } catch (error) {
          if (atomic) throw error;
          // One retry keeps a won dispute from leaving access blocked.
        }
      }
    });
    if (skip) {
      skipped.push(orderId);
      skipReason ??= skip;
    } else if (done) restored.push(orderId);
    else failed.push(orderId);
  }

  return {
    applied: restored.length > 0,
    reason: !restored.length
      ? (failed.length ? 'QUEUE_WRITE_FAILED' : (skipReason || 'NOT_REVOKED'))
      : (failed.length ? 'PARTIAL' : 'RESTORED'),
    orderIds: restored,
    skipped_order_ids: skipped,
    failed_order_ids: failed,
    capture_ids: captureIds,
    ...(restored.length ? { restored_at: restoredAt } : {}),
    event_type: type,
    dispute_id: disputeId,
    dispute_outcome: outcome
  };
}

async function runRevocation(evt, options, isDisputeResolution) {
  return isDisputeResolution
    ? restoreAccessForPayPalDispute(evt, options)
    : revokeAccessForPayPalEvent(evt, options);
}

function failureResult(err, reason, {
  isDisputeResolution, disputeResolutionOrderIds, orderIds, captureIds, type
}) {
  return {
    applied: false,
    reason,
    error: String(err?.message ?? err).slice(0, 300),
    orderIds: [],
    failed_order_ids: isDisputeResolution ? disputeResolutionOrderIds : [...orderIds],
    capture_ids: captureIds,
    event_type: type
  };
}

async function runTransactionPath(evt, ctx) {
  const {
    env, pgClient, queueFile, now, dedupeKey, captureIds, orderIds,
    disputeResolutionOrderIds, isDisputeResolution, type, eventId
  } = ctx;
  let claimResult = null;
  let saveOutcomeResult = null;
  let outcome = { deduped: null, revocation: null, savedInTransaction: false };
  try {
    await withPostgresTransaction(pgClient, async (connection) => {
      const txEventStore = postgresWebhookEventStore(connection);
      const claim = await txEventStore.claim(dedupeKey);
      claimResult = claim.claimed ? 'claimed' : 'deduped';
      process.stderr.write(`PAYPAL_WEBHOOK_CLAIM [info] key=${dedupeKey} claimed=${claim.claimed}\n`);
      if (!claim.claimed) {
        // This request wrote nothing, so the transaction can commit as is.
        outcome = {
          deduped: {
            applied: false,
            deduped: true,
            reason: 'ALREADY_PROCESSED',
            orderIds: [],
            event_type: type,
            saved_outcome: claim.saved?.outcome ?? null
          },
          revocation: null,
          savedInTransaction: false
        };
        return;
      }
      const revocation = await runRevocation(
        evt,
        { env, client: connection, queueFile, now, atomic: true },
        isDisputeResolution
      );
      process.stderr.write(`PAYPAL_WEBHOOK_REVOKE [info] reason=${revocation.reason}\n`);
      if (!isHandledOutcome(revocation.reason, isDisputeResolution)) {
        outcome = { deduped: null, revocation, savedInTransaction: false };
        throw ROLLBACK_SENTINEL;
      }
      try {
        await txEventStore.saveOutcome(dedupeKey, revocation.reason, eventId);
        saveOutcomeResult = 'saved';
      } catch (error) {
        saveOutcomeResult = 'failed';
        throw error;
      }
      outcome = { deduped: null, revocation, savedInTransaction: true };
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) {
      // The transaction rolled back, so the claim row is gone.
      outcome = {
        deduped: null,
        revocation: failureResult(err, 'QUEUE_WRITE_FAILED', {
          isDisputeResolution, disputeResolutionOrderIds, orderIds, captureIds, type
        }),
        savedInTransaction: false
      };
    }
  }
  return { ...outcome, claimResult, saveOutcomeResult };
}

async function runUnclaimedPath(evt, ctx) {
  const {
    env, client, queueFile, now, captureIds, orderIds,
    disputeResolutionOrderIds, isDisputeResolution, type
  } = ctx;
  try {
    const revocation = await runRevocation(evt, { env, client, queueFile, now }, isDisputeResolution);
    process.stderr.write(`PAYPAL_WEBHOOK_REVOKE [info] reason=${revocation.reason}\n`);
    return revocation;
  } catch (err) {
    return failureResult(err, 'REVOCATION_FAILED', {
      isDisputeResolution, disputeResolutionOrderIds, orderIds, captureIds, type
    });
  }
}

async function runFailureAlert(evt, revocation, { isDisputeResolution, env, fetchImpl }) {
  try {
    return isDisputeResolution
      ? await alertRestorationFailure(evt, revocation, { env, fetchImpl })
      : await alertRevocationFailure(evt, revocation, { env, fetchImpl });
  } catch (err) {
    return {
      ok: false,
      reason: 'ALERT_FAILED',
      error: String(err?.message ?? err).slice(0, 300)
    };
  }
}

async function recordDeadLetter({ pgClient, dedupeKey, eventId, type, evt, revocation }) {
  try {
    await postgresWebhookDeadLetterStore(pgClient).record({
      deadLetterKey: dedupeKey,
      eventId,
      eventType: type,
      payload: evt,
      reason: revocation.reason,
      error: revocation.error ?? null,
      alert: revocation.alert
    });
    revocation.dead_letter_key = dedupeKey;
    process.stderr.write(
      `PAYPAL_WEBHOOK_DEAD_LETTERED [warning] key=${dedupeKey} reason=${revocation.reason}\n`
    );
  } catch (error) {
    process.stderr.write(
      `FINDING PAYPAL_WEBHOOK_DEAD_LETTER_WRITE_FAILED [critical] Could not save failed ` +
      `revocation ${eventId ?? dedupeKey} to the dead letter queue: ` +
      `${error?.message ?? error}. A PayPal webhook replay can still act.\n`
    );
  }
}

async function resolveDeadLetter({ pgClient, dedupeKey, outcome, reason }) {
  if (!pgClient || !dedupeKey) return;
  try {
    const resolved = await postgresWebhookDeadLetterStore(pgClient).resolve(dedupeKey, outcome, {
      owner: 'paypal-webhook-replay',
      reason
    });
    if (resolved) {
      process.stderr.write(
        `PAYPAL_WEBHOOK_DEAD_LETTER_RESOLVED [info] key=${dedupeKey} outcome=${outcome}\n`
      );
      try {
        await recordDeadLetterReplay(pgClient, dedupeKey, {
          by: 'paypal-webhook-replay',
          at: new Date(),
          result: outcome
        });
      } catch (auditError) {
        process.stderr.write(
          `PAYPAL_WEBHOOK_DEAD_LETTER_REPLAY_AUDIT_FAILED [warning] ${auditError?.message ?? auditError}\n`
        );
      }
    }
  } catch (error) {
    process.stderr.write(
      `PAYPAL_WEBHOOK_DEAD_LETTER_RESOLVE_FAILED [warning] Could not resolve dead letter ` +
      `${dedupeKey} after a settled replay: ${error?.message ?? error}\n`
    );
  }
}

/**
 * Handle a verified PayPal refund or dispute webhook once per claimed event ID.
 * The claim is atomic, so a repeat or concurrent event returns `deduped: true`
 * without a second revocation, email or support alert. The claim is completed
 * after the revocation or support alert succeeds, and released after a failed
 * alert so a retry can act.
 */
export async function processPayPalRevocationEvent(evt, {
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date(),
  fetchImpl = globalThis.fetch,
  resolveDeadLetterOnSuccess = true
} = {}) {
  const type = String(evt?.event_type ?? '').trim().toUpperCase();
  const isDisputeResolution = type === DISPUTE_RESOLVED_EVENT_TYPE;
  if (!REVOCATION_EVENT_TYPES.has(type) && !isDisputeResolution) {
    return { applied: false, reason: 'NOT_A_REFUND_EVENT', orderIds: [] };
  }
  const disputeOutcome = isDisputeResolution ? disputeOutcomeCode(evt) : '';
  if (isDisputeResolution && !isSellerFavourOutcome(disputeOutcome) && !isBuyerFavourOutcome(disputeOutcome)) {
    return {
      applied: false,
      reason: 'DISPUTE_NOT_SELLER_FAVOUR',
      orderIds: [],
      event_type: type,
      dispute_outcome: disputeOutcome || null
    };
  }
  const eventId = String(evt?.id ?? '').trim() || null;
  const captureIds = [...new Set(mapPayPalWebhookToRevenueReversals(evt).map((reversal) => reversal.original_capture_id))];
  const directOrderId = directOrderIdOf(evt);
  const store = await openQueueStore({ env, client, queueFile });
  const useFile = store?.useFile ?? false;
  const pgClient = store?.pgClient ?? null;
  const refundId = type === 'PAYMENT.CAPTURE.REFUNDED'
    ? String(evt?.resource?.id ?? '').trim()
    : '';
  const disputeId = type === 'CUSTOMER.DISPUTE.CREATED' || isDisputeResolution
    ? String(evt?.resource?.dispute_id ?? '').trim()
    : '';
  const reversalCaptureId = type === 'PAYMENT.CAPTURE.REVERSED'
    ? String(evt?.resource?.id ?? '').trim()
    : '';
  const hasSpecificKey = Boolean(refundId || disputeId || reversalCaptureId || directOrderId);
  const orderIds = new Set();
  if (directOrderId) orderIds.add(directOrderId);
  if (!hasSpecificKey && store) {
    for (const orderId of await resolveOrderIds({ captureIds, directOrderId: null, store })) {
      orderIds.add(orderId);
    }
  }
  const dedupeKey = payPalWebhookEventKey(evt, { captureIds, orderIds, directOrderId });
  const eventStore = dedupeKey && pgClient ? postgresWebhookEventStore(pgClient) : null;
  // Resolve dispute orders up front so a failed restore can name them in its
  // support alert even when the write fails inside a transaction.
  let disputeResolutionOrderIds = [];
  if (isDisputeResolution && store) {
    try {
      disputeResolutionOrderIds = [...await resolveOrderIds({
        captureIds: disputeCaptureIds(evt),
        directOrderId: directOrderIdOf(evt),
        store
      })];
    } catch {
      disputeResolutionOrderIds = [...orderIds];
    }
  }
  const usePostgresTransaction = !useFile && Boolean(pgClient) && Boolean(dedupeKey);

  let revocation;
  let savedInTransaction = false;
  const metricStore = pgClient ? postgresWebhookMetricsStore(pgClient) : null;
  const pendingMetrics = [];
  const addMetric = (metric, label) => {
    if (metricStore && metric && label) pendingMetrics.push([metric, label]);
  };
  const flushMetrics = async () => {
    if (!metricStore || !pendingMetrics.length) return;
    const batch = pendingMetrics.splice(0);
    try {
      await metricStore.incrementMany(batch);
    } catch (error) {
      process.stderr.write(
        `PAYPAL_WEBHOOK_METRIC_WRITE_FAILED [warning] ` +
        `metrics=${batch.map(([metric, label]) => `${metric}${label}`).join(',')} ` +
        `error=${String(error?.message ?? error).slice(0, 200)}\n`
      );
    }
  };

  if (usePostgresTransaction) {
    const txResult = await runTransactionPath(evt, {
      env, pgClient, queueFile, now, dedupeKey, captureIds, orderIds,
      disputeResolutionOrderIds, isDisputeResolution, type, eventId
    });
    addMetric('claim', txResult.claimResult);
    addMetric('save_outcome', txResult.saveOutcomeResult);
    if (txResult.deduped) {
      if (resolveDeadLetterOnSuccess) {
        await resolveDeadLetter({
          pgClient,
          dedupeKey,
          outcome: 'ALREADY_PROCESSED',
          reason: 'a PayPal replay found the event already processed'
        });
      }
      await flushMetrics();
      return txResult.deduped;
    }
    revocation = txResult.revocation;
    savedInTransaction = txResult.savedInTransaction;
  } else {
    revocation = await runUnclaimedPath(evt, {
      env, client, queueFile, now, captureIds, orderIds,
      disputeResolutionOrderIds, isDisputeResolution, type
    });
  }
  addMetric('revoke', revocation.reason);

  if (!isHandledOutcome(revocation.reason, isDisputeResolution)) {
    addMetric('revoke_failed', revocation.reason);
    const captureNote = revocation.capture_ids?.length
      ? ` for capture ${revocation.capture_ids.join(', ')}`
      : '';
    const alertPrefix = isDisputeResolution ? 'ACCESS_RESTORATION' : 'ACCESS_REVOCATION';
    const failureMessage = isDisputeResolution
      ? `FINDING ACCESS_NOT_RESTORED [critical] A seller-favour PayPal dispute ${evt?.id ? `(${evt.id}) ` : ''}` +
        `could not restore access (${revocation.reason})${captureNote}. ` +
        'Restore the order by hand and check the fulfillment queue.\n'
      : `FINDING ACCESS_NOT_REVOKED [critical] A verified ${evt?.event_type ?? 'refund'} ` +
        `could not revoke access (${revocation.reason})${captureNote}. ` +
        'Revoke the order by hand and check the fulfillment queue.\n';
    process.stderr.write(failureMessage);
    revocation.alert = await runFailureAlert(evt, revocation, { isDisputeResolution, env, fetchImpl });
    addMetric('alert', revocation.alert.ok === true ? 'sent' : 'failed');
    if (revocation.alert.ok !== true) {
      process.stderr.write(
        `FINDING ${alertPrefix}_ALERT_NOT_SENT [critical] Support was not emailed about the failed ` +
        `${isDisputeResolution ? 'restoration' : 'revocation'} (${revocation.reason}): ` +
        `${revocation.alert.reason ?? 'unknown'}.\n`
      );
      // Keep the event so a retry job can try the revocation or restoration
      // again even if PayPal never replays the webhook.
      if (dedupeKey && pgClient) {
        await recordDeadLetter({ pgClient, dedupeKey, eventId, type, evt, revocation });
      }
    }
  }

  // The revocation failed and its support alert succeeded: save the outcome
  // so a repeat webhook does not alert again.
  if (usePostgresTransaction && !savedInTransaction && revocation.alert?.ok === true) {
    try {
      await eventStore.saveOutcome(dedupeKey, revocation.reason, eventId);
      addMetric('save_outcome', 'saved');
      process.stderr.write(
        `PAYPAL_WEBHOOK_EVENT_SAVED [info] key=${dedupeKey} outcome=${revocation.reason}\n`
      );
    } catch (error) {
      addMetric('save_outcome', 'failed');
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_EVENT_STORE_WRITE_FAILED [warning] Could not save event ${eventId}: ` +
        `${error?.message ?? error}. A repeat webhook can act again.\n`
      );
    }
  }
  if (resolveDeadLetterOnSuccess && (isHandledOutcome(revocation.reason, isDisputeResolution) || revocation.alert?.ok === true)) {
    await resolveDeadLetter({
      pgClient,
      dedupeKey,
      outcome: revocation.reason,
      reason: `a PayPal replay settled the failed revocation: ${revocation.reason}`
    });
  }
  process.stderr.write(
    `PAYPAL_WEBHOOK_RESULT [info] type=${type} reason=${revocation.reason} alert_ok=${revocation.alert?.ok === true} saved_in_transaction=${savedInTransaction}\n`
  );
  await flushMetrics();
  return revocation;
}

/**
 * Shared email transport for a failed revocation or restoration alert.
 */
async function sendFailureAlertEmail(evt, message, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  emailApiKey = null,
  emailFrom = null,
  supportEmail = null
} = {}) {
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
  return sendFailureAlertEmail(evt, message, { env, fetchImpl, emailApiKey, emailFrom, supportEmail });
}

/**
 * Email support with manual restore steps when a seller-won dispute could not
 * write the restored queue row. The buyer's `/access/<token>` link stays
 * blocked until an operator restores the order by hand.
 */
export async function alertRestorationFailure(evt, revocation, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  emailApiKey = null,
  emailFrom = null,
  supportEmail = null
} = {}) {
  const eventType = revocation?.event_type || String(evt?.event_type ?? '').trim().toUpperCase() || null;
  const failedOrderIds = Array.isArray(revocation?.failed_order_ids)
    ? revocation.failed_order_ids
    : [];
  const message = restorationFailureAlert({
    orderIds: failedOrderIds,
    captureIds: revocation?.capture_ids ?? [],
    reason: revocation?.reason ?? null,
    error: revocation?.error ?? null,
    eventType,
    eventId: evt?.id ? String(evt.id) : null,
    disputeId: evt?.resource?.dispute_id ? String(evt.resource.dispute_id).trim() : null
  });
  return sendFailureAlertEmail(evt, message, { env, fetchImpl, emailApiKey, emailFrom, supportEmail });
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
