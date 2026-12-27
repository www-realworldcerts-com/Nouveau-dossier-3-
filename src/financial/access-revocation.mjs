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
const DISPUTE_REVOCATION_REASONS = new Set([
  'CUSTOMER.DISPUTE.CREATED',
  'paypal_dispute'
]);

/** Dispute ids that still keep the order revoked, including older single-id rows. */
function openDisputeIdsOf(entry) {
  if (Array.isArray(entry?.open_dispute_ids)) {
    return [...new Set(entry.open_dispute_ids.map((id) => String(id ?? '').trim()).filter(Boolean))];
  }
  const disputeId = String(entry?.dispute_id ?? '').trim();
  return disputeId ? [disputeId] : [];
}

function disputeOutcomeCode(evt) {
  return String(evt?.resource?.dispute_outcome?.outcome_code ?? '').trim().toUpperCase();
}

export function isSellerFavourOutcome(outcome) {
  return SELLER_FAVOUR_OUTCOMES.has(String(outcome ?? '').trim().toUpperCase());
}

function isSellerFavourDisputeResolution(evt) {
  return String(evt?.event_type ?? '').trim().toUpperCase() === DISPUTE_RESOLVED_EVENT_TYPE &&
    isSellerFavourOutcome(disputeOutcomeCode(evt));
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
      const leaseMs = webhookClaimLeaseMs();
      const tryClaim = () => {
        const owner = crypto.randomUUID();
        const claimedAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + leaseMs).toISOString();
        const claimFile = claimFileFor(eventId);
        try {
          fs.writeFileSync(
            claimFile,
            JSON.stringify({ event_id: eventId, owner, claimed_at: claimedAt, expires_at: expiresAt }),
            { flag: 'wx' }
          );
          return { claimed: true, owner };
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          return null;
        }
      };
      let claimed = tryClaim();
      if (claimed) {
        const savedAfterClaim = read()[eventId];
        if (savedAfterClaim && typeof savedAfterClaim === 'object') {
          if (readClaim(claimFileFor(eventId))?.owner === claimed.owner) {
            try {
              fs.unlinkSync(claimFileFor(eventId));
            } catch {
              // A leftover claim file is harmless because the saved outcome wins.
            }
          }
          return { claimed: false, saved: savedAfterClaim };
        }
        return claimed;
      }
      const existingClaim = readClaim(claimFileFor(eventId));
      const claimedAtMs = Date.parse(existingClaim?.claimed_at || '');
      const expiryMs = Number.isFinite(Date.parse(existingClaim?.expires_at || ''))
        ? Date.parse(existingClaim.expires_at)
        : (Number.isFinite(claimedAtMs) ? claimedAtMs + leaseMs : NaN);
      if (Number.isFinite(expiryMs) && Date.now() >= expiryMs) {
        try {
          fs.unlinkSync(claimFileFor(eventId));
        } catch {
          // Another request may have reclaimed or completed it first.
        }
        claimed = tryClaim();
        if (claimed) {
          const savedAfterClaim = read()[eventId];
          if (savedAfterClaim && typeof savedAfterClaim === 'object') {
            if (readClaim(claimFileFor(eventId))?.owner === claimed.owner) {
              try {
                fs.unlinkSync(claimFileFor(eventId));
              } catch {
                // A leftover claim file is harmless because the saved outcome wins.
              }
            }
            return { claimed: false, saved: savedAfterClaim };
          }
          return claimed;
        }
      }
      return { claimed: false, saved: { outcome: 'PROCESSING' } };
    },
    async get(eventId) {
      const saved = read()[eventId];
      return saved && typeof saved === 'object' ? saved : null;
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
    async get(eventId) {
      return loadSaved(eventId);
    },
    async claim(eventId) {
      const owner = crypto.randomUUID();
      const leaseMs = webhookClaimLeaseMs();
      const result = await pg.query(
        `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, recorded_at)
         VALUES ($1, 'PROCESSING', $2, now())
         ON CONFLICT (event_id) DO UPDATE
            SET claim_owner = EXCLUDED.claim_owner,
                recorded_at = now()
          WHERE paypal_webhook_events.outcome = 'PROCESSING'
            AND paypal_webhook_events.recorded_at < now() - ($3::bigint * interval '1 millisecond')
         RETURNING event_id`,
        [eventId, owner, leaseMs]
      );
      if (result?.rows?.length) return { claimed: true, owner };
      let saved = null;
      try {
        saved = await loadSaved(eventId);
      } catch {
        // The event exists, so a failed outcome read must not let this request act.
      }
      if (saved) return { claimed: false, saved };
      return { claimed: false, saved: { outcome: 'PROCESSING' } };
    },
    async complete(eventId, owner, outcome, aliases = []) {
      const savedOutcome = String(outcome ?? 'UNKNOWN');
      const result = await pg.query(
        `UPDATE paypal_webhook_events
            SET outcome = $2, recorded_at = now(), claim_owner = NULL
          WHERE event_id = $1 AND outcome = 'PROCESSING'
            AND (claim_owner = $3 OR claim_owner IS NULL)
          RETURNING event_id`,
        [eventId, savedOutcome, owner]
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
            AND (claim_owner = $2 OR claim_owner IS NULL)
          RETURNING event_id`,
        [eventId, owner]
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
  const file = queueFile || (!usesPostgresFulfillmentQueue(env) ? fulfillmentQueueFile(env) : null);
  return file ? fileWebhookEventStore(file) : null;
}

/** Saved outcome for one webhook event key, or null when none is saved. */
export async function getSavedWebhookEventOutcome(eventId, {
  env = process.env,
  client = null,
  queueFile = null
} = {}) {
  const key = String(eventId ?? '').trim();
  if (!key) return null;
  const store = await openWebhookEventStore({ env, client, queueFile });
  if (!store) return null;
  const saved = await store.get(key);
  return saved?.outcome ? String(saved.outcome) : null;
}

const DEFAULT_STUCK_PROCESSING_MS = 15 * 60 * 1000;

function webhookClaimLeaseMs(env = process.env) {
  const ms = Number(env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_STUCK_PROCESSING_MS;
}

/**
 * List PayPal webhook claims that stayed in PROCESSING longer than the stuck
 * threshold, from Postgres or the local file claim store.
 */
export async function listStuckPayPalWebhookEvents({
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date()
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const configuredMs = Number(env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS);
  const thresholdMs = Number.isFinite(configuredMs) && configuredMs > 0
    ? configuredMs
    : DEFAULT_STUCK_PROCESSING_MS;
  const useFile = Boolean(queueFile) || !usesPostgresFulfillmentQueue(env);
  if (useFile) {
    const file = queueFile ? path.resolve(queueFile) : fulfillmentQueueFile(env);
    const claimsDir = `${file}.webhook-events.claims`;
    let names = [];
    try {
      names = fs.readdirSync(claimsDir).filter((name) => name.endsWith('.claim'));
    } catch {
      return [];
    }
    const stuck = [];
    for (const name of names) {
      const claimFile = path.join(claimsDir, name);
      let claim = null;
      try {
        claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
      } catch {
        continue;
      }
      const claimedMs = Date.parse(claim?.claimed_at || '');
      const stampMs = Number.isFinite(claimedMs) ? claimedMs : fs.statSync(claimFile).mtimeMs;
      if (at.getTime() - stampMs < thresholdMs) continue;
      stuck.push({
        event_id: String(claim?.event_id ?? '').trim() || name.replace(/\.claim$/, ''),
        recorded_at: new Date(stampMs).toISOString()
      });
    }
    return stuck.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  }
  const pg = client || await getPostgresClient(env);
  if (!pg) return [];
  const result = await pg.query(
    `SELECT event_id, recorded_at, now() AS state_now
       FROM paypal_webhook_events
      WHERE outcome = 'PROCESSING'
      ORDER BY recorded_at ASC`
  );
  const stuck = [];
  for (const row of result?.rows ?? []) {
    const recordedMs = Date.parse(row.recorded_at);
    const clockMs = Date.parse(row.state_now) || at.getTime();
    if (!Number.isFinite(recordedMs) || clockMs - recordedMs < thresholdMs) continue;
    stuck.push({
      event_id: String(row.event_id),
      recorded_at: new Date(recordedMs).toISOString()
    });
  }
  return stuck;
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
              ? { open_dispute_ids: [...new Set([...openDisputeIdsOf(existing), revocation.dispute_id])] }
              : {})
          };
          delete record.access_restored;
          delete record.restored_at;
          delete record.restored_by;
          delete record.dispute_outcome;
          if (!isDisputeCreated) delete record.open_dispute_ids;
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
 * stays in place, and a different dispute id keeps the order revoked.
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
  if (!isSellerFavourOutcome(outcome)) {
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
          const openDisputes = openDisputeIdsOf(existing);
          if (disputeId && openDisputes.length && !openDisputes.includes(disputeId)) {
            skip = 'DIFFERENT_DISPUTE';
            break;
          }
          const remaining = disputeId
            ? openDisputes.filter((id) => id !== disputeId)
            : openDisputes;
          if (remaining.length) {
            await writeQueueEntry(lockedStore, { ...existing, order_id: orderId, open_dispute_ids: remaining }, restoredAt);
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
  const isDisputeResolution = type === DISPUTE_RESOLVED_EVENT_TYPE;
  if (!REVOCATION_EVENT_TYPES.has(type) && !isDisputeResolution) {
    return { applied: false, reason: 'NOT_A_REFUND_EVENT', orderIds: [] };
  }
  if (isDisputeResolution && !isSellerFavourDisputeResolution(evt)) {
    return {
      applied: false,
      reason: 'DISPUTE_NOT_SELLER_FAVOUR',
      orderIds: [],
      event_type: type,
      dispute_outcome: disputeOutcomeCode(evt) || null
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
  const eventStore = dedupeKey ? await openWebhookEventStore({ env, client, queueFile }) : null;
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
  // A resolution can arrive before its creation event. Do not revoke an order
  // for a dispute that a seller-won resolution already settled.
  if (eventStore && type === 'CUSTOMER.DISPUTE.CREATED' && disputeId) {
    try {
      const resolved = await eventStore.get(`dispute_resolved:${disputeId}`);
      if (['RESTORED', 'NOT_REVOKED'].includes(String(resolved?.outcome ?? ''))) {
        return {
          applied: false,
          reason: 'DISPUTE_ALREADY_RESOLVED',
          orderIds: [],
          event_type: type,
          dispute_id: disputeId,
          saved_outcome: resolved.outcome
        };
      }
    } catch {
      // A read failure must not stop a revocation.
    }
  }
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
        const options = {
          env,
          client: connection,
          queueFile,
          now,
          atomic: true
        };
        const txRevocation = isDisputeResolution
          ? await restoreAccessForPayPalDispute(evt, options)
          : await revokeAccessForPayPalEvent(evt, options);
        if (txRevocation.reason === 'REVOKED' || txRevocation.reason === 'RESTORED') {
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
        orderIds: [],
        failed_order_ids: isDisputeResolution ? disputeResolutionOrderIds : [...orderIds],
        capture_ids: captureIds,
        event_type: type
      };
    }
  }
  if (!revocation) {
    try {
      revocation = isDisputeResolution
        ? await restoreAccessForPayPalDispute(evt, { env, client, queueFile, now })
        : await revokeAccessForPayPalEvent(evt, { env, client, queueFile, now });
    } catch (err) {
      revocation = {
        applied: false,
        reason: 'REVOCATION_FAILED',
        error: String(err?.message ?? err).slice(0, 300),
        orderIds: [],
        failed_order_ids: isDisputeResolution ? disputeResolutionOrderIds : [...orderIds],
        capture_ids: captureIds,
        event_type: type
      };
    }
  }

  const partialRefund = revocation.reason === 'PARTIAL_REFUND';
  const restoreHandled = isDisputeResolution && [
    'RESTORED',
    'NOT_REVOKED',
    'REFUND_REVOCATION_KEPT',
    'DIFFERENT_DISPUTE',
    'OTHER_DISPUTE_OPEN',
    'ORDER_NOT_FOUND',
    'NO_CAPTURE'
  ].includes(revocation.reason);
  if (!isDisputeResolution) {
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
  } else if (!restoreHandled && revocation.reason !== 'DISPUTE_NOT_SELLER_FAVOUR') {
    process.stderr.write(
      `FINDING ACCESS_NOT_RESTORED [critical] A seller-favour PayPal dispute ${evt?.id ? `(${evt.id}) ` : ''}` +
      `could not restore access (${revocation.reason})` +
      `${revocation.capture_ids?.length ? ` for capture ${revocation.capture_ids.join(', ')}` : ''}. ` +
      'Restore the order by hand and check the fulfillment queue.\n'
    );
    try {
      revocation.alert = await alertRestorationFailure(evt, revocation, { env, fetchImpl });
    } catch (err) {
      revocation.alert = {
        ok: false,
        reason: 'ALERT_FAILED',
        error: String(err?.message ?? err).slice(0, 300)
      };
    }
    if (revocation.alert.ok !== true) {
      process.stderr.write(
        `FINDING ACCESS_RESTORATION_ALERT_NOT_SENT [critical] Support was not emailed about the failed restoration ` +
        `(${revocation.reason}): ${revocation.alert.reason ?? 'unknown'}.\n`
      );
    }
  }

  const completed = isDisputeResolution
    ? restoreHandled
    : revocation.reason === 'REVOKED' || partialRefund || revocation.alert?.ok === true;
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
    : (Array.isArray(revocation?.unrevoked_order_ids)
      ? revocation.unrevoked_order_ids
      : (Array.isArray(revocation?.orderIds) ? revocation.orderIds : []));
  const message = restorationFailureAlert({
    orderIds: failedOrderIds,
    captureIds: revocation?.capture_ids ?? [],
    reason: revocation?.reason ?? null,
    error: revocation?.error ?? null,
    eventType,
    eventId: evt?.id ? String(evt.id) : null,
    disputeId: evt?.resource?.dispute_id ? String(evt.resource.dispute_id).trim() : null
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
