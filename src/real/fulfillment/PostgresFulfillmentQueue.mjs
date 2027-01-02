import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getPostgresClient, isConnectionPool, postgresUrlFromEnv } from '../../data/postgres-store.mjs';
import { detectServerlessRuntime, SERVERLESS_RUNTIME_LABELS as RUNTIME_LABELS } from '../../security/storage-classification.mjs';

const DEFAULT_QUEUE_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../logs',
  'fulfillment_queue.log'
);

const localOrderLocks = new Map();

/** Serialize async read-modify-write work for one order in this process. */
export async function withLocalOrderLock(orderId, work) {
  const key = String(orderId ?? '').trim();
  if (!key) return work();
  const previous = localOrderLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  localOrderLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (localOrderLocks.get(key) === tail) localOrderLocks.delete(key);
  }
}

/** The local queue file used by development hosts; ignored on Vercel. */
export function fulfillmentQueueFile(env = process.env) {
  const configured = String(env?.FULFILLMENT_QUEUE_FILE || '').trim();
  return configured ? path.resolve(configured) : DEFAULT_QUEUE_FILE;
}

/**
 * Vercel functions keep no durable disk between requests, so the queue and its
 * revocation rows always go to Postgres there, even when a local queue file is
 * configured. A development host keeps the local file unless DATABASE_URL is
 * set without an explicit FULFILLMENT_QUEUE_FILE.
 */
export function usesPostgresFulfillmentQueue(env = process.env) {
  if (detectServerlessRuntime(env)) return true;
  return Boolean(postgresUrlFromEnv(env)) && !String(env?.FULFILLMENT_QUEUE_FILE || '').trim();
}

export const REFUNDED_STATUS = 'REFUNDED';

export function isRefundedStatus(status) {
  return String(status ?? '').trim().toUpperCase() === REFUNDED_STATUS;
}

function readQueueFile(queueFile) {
  let content;
  try {
    content = fs.readFileSync(queueFile, 'utf8');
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

function queueEntryOrderId(entry) {
  return String(entry?.order_id ?? entry?.id ?? '').trim();
}

/** True when the latest line for the order in the queue file is REFUNDED. */
export function isFileQueueOrderRefunded(queueFile, orderId) {
  const id = String(orderId ?? '').trim();
  if (!id) return false;
  let latest = null;
  for (const entry of readQueueFile(queueFile)) {
    if (queueEntryOrderId(entry) === id) latest = entry;
  }
  return isRefundedStatus(latest?.status);
}

/**
 * Append one line to the file queue. REFUNDED is terminal, so a non-REFUNDED
 * write for an order whose latest line is REFUNDED is ignored, unless the
 * entry is an explicit access restoration from a won dispute.
 */
export function appendFulfillmentQueueEntry(queueFile, entry) {
  const id = queueEntryOrderId(entry);
  if (id && !isRefundedStatus(entry?.status) && entry?.access_restored !== true && isFileQueueOrderRefunded(queueFile, id)) {
    return false;
  }
  fs.mkdirSync(path.dirname(queueFile), { recursive: true });
  fs.appendFileSync(queueFile, `${JSON.stringify(entry)}\n`);
  return true;
}

/**
 * What `/health` reports about the store that holds the fulfillment queue and
 * the access revocation rows. Both live in the same place, so one report shows
 * both. The Postgres probe reuses the readiness check that `/health` already
 * ran, so the endpoint does not query the database twice for the same answer.
 */
function postgresProbeFromReadiness(readiness) {
  if (readiness?.reason === 'STORAGE_CHECK_FAILED') {
    return { connected: false, tablePresent: null };
  }
  if (!readiness || readiness.reason === 'DATABASE_URL_NOT_CONFIGURED') {
    return { connected: null, tablePresent: null };
  }
  return {
    connected: true,
    tablePresent: !(Array.isArray(readiness.missing) ? readiness.missing : []).includes('fulfillment_queue')
  };
}

export function fulfillmentStorageReport(env = process.env, readiness = null) {
  const runtime = detectServerlessRuntime(env);
  const runtimeLabel = runtime ? (RUNTIME_LABELS[runtime] || runtime) : null;
  const databaseUrlConfigured = Boolean(postgresUrlFromEnv(env));
  const queueFileConfigured = Boolean(String(env?.FULFILLMENT_QUEUE_FILE || '').trim());
  const usePostgres = usesPostgresFulfillmentQueue(env);
  const backend = usePostgres ? 'postgres' : 'file';
  const warnings = [];
  const { connected: postgresConnected, tablePresent: queueTablePresent } =
    postgresProbeFromReadiness(readiness);

  if (usePostgres && !databaseUrlConfigured) {
    warnings.push({
      code: 'fulfillment_storage_unconfigured',
      error: `DATABASE_URL is not set: the fulfillment queue and access revocation cannot be stored on ${runtimeLabel || 'this host'} without Postgres, so paid orders cannot be fulfilled and refunds cannot be revoked.`
    });
  }
  if (usePostgres && postgresConnected === false) {
    warnings.push({
      code: 'fulfillment_storage_unreachable',
      error: 'Postgres is not reachable (see storage_readiness): the fulfillment queue and access revocation cannot be stored, so paid orders cannot be fulfilled and refunds cannot be revoked.'
    });
  }
  if (usePostgres && queueTablePresent === false) {
    warnings.push({
      code: 'fulfillment_queue_table_missing',
      error: 'The fulfillment_queue table is missing from Postgres: run npm run db:migrate before taking paid orders so fulfillment and access revocation can be stored.'
    });
  }
  if (usePostgres && queueFileConfigured) {
    warnings.push({
      code: 'fulfillment_queue_file_ignored',
      error: `FULFILLMENT_QUEUE_FILE is set but ignored on ${runtimeLabel || 'this host'}: the fulfillment queue and access revocation use Postgres so a revocation cannot vanish with the function instance.`
    });
  }
  return {
    fulfillment_queue_backend: backend,
    access_revocation_backend: backend,
    durable: usePostgres && databaseUrlConfigured && postgresConnected === true && queueTablePresent === true,
    store: usePostgres ? 'postgres:fulfillment_queue' : `file:${fulfillmentQueueFile(env)}`,
    runtime,
    database_url_configured: databaseUrlConfigured,
    postgres_connected: postgresConnected,
    queue_table_present: queueTablePresent,
    queue_file_configured: queueFileConfigured,
    queue_file_ignored: usePostgres && queueFileConfigured,
    queue_file: usePostgres ? null : fulfillmentQueueFile(env),
    warnings
  };
}

function iso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function payloadOf(row) {
  return row?.payload && typeof row.payload === 'object' ? row.payload : {};
}

function rowToEntry(row) {
  const payload = payloadOf(row);
  const entry = { ...payload };
  entry.order_id = String(row.order_id);
  entry.capture_id = row.capture_id ?? payload.capture_id ?? null;
  entry.status = row.status ?? payload.status ?? null;
  entry.timestamp = payload.timestamp || iso(row.created_at) || new Date().toISOString();
  if (!entry.drain && (row.attempts || row.next_attempt_at || row.last_reason || row.last_skip_at)) {
    entry.drain = {
      attempts: Number(row.attempts || 0),
      next_attempt_at: iso(row.next_attempt_at),
      last_reason: row.last_reason || null,
      last_attempt_at: iso(row.last_attempt_at),
      last_skip_at: iso(row.last_skip_at),
      last_skip_reason: row.last_skip_reason || null
    };
  }
  return entry;
}

export function createPostgresFulfillmentQueue({ client }) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('createPostgresFulfillmentQueue requires a client with query()');
  }
  const query = (text, params) => client.query(text, params);

  const queue = {
    async present() {
      await query('SELECT 1 FROM fulfillment_queue LIMIT 1');
      return true;
    },

    async latest(orderId) {
      const result = await query('SELECT * FROM fulfillment_queue WHERE order_id = $1', [String(orderId)]);
      return result?.rows?.[0] ? rowToEntry(result.rows[0]) : null;
    },

    async all() {
      const result = await query('SELECT * FROM fulfillment_queue ORDER BY created_at ASC');
      return (result?.rows ?? []).map(rowToEntry);
    },

    async undelivered() {
      const result = await query(
        `SELECT order_id, status, capture_id, payload, attempts, next_attempt_at, last_reason, created_at
           FROM fulfillment_queue
          WHERE status NOT IN ('DELIVERED', 'DELIVERY_EXHAUSTED', '${REFUNDED_STATUS}')
          ORDER BY created_at ASC`
      );
      return (result?.rows ?? []).map((row) => {
        const payload = payloadOf(row);
        return {
          order_id: String(row.order_id),
          status: row.status,
          product: payload.product ?? null,
          customer_email: payload.customer_email ?? null,
          action_required: payload.action_required ?? null,
          queued_at: iso(row.created_at),
          attempts: Number(row.attempts || 0),
          next_attempt_at: iso(row.next_attempt_at),
          last_reason: row.last_reason || null
        };
      });
    },

    async exhausted() {
      const result = await query(
        `SELECT order_id, status, capture_id, payload, attempts, last_reason, created_at
           FROM fulfillment_queue
          WHERE status = 'DELIVERY_EXHAUSTED'
          ORDER BY created_at ASC`
      );
      return (result?.rows ?? []).map((row) => {
        const payload = payloadOf(row);
        return {
          order_id: String(row.order_id),
          attempts: Number(row.attempts || 0),
          last_reason: row.last_reason || null,
          action_required: payload.action_required || null,
          queued_at: iso(row.created_at)
        };
      });
    },

    async append(entry) {
      const orderId = String(entry?.order_id || entry?.id || '').trim();
      if (!orderId) throw new Error('fulfillment queue entry requires order_id');
      const drain = entry?.drain && typeof entry.drain === 'object' ? entry.drain : null;
      const attemptsValue = drain && Number.isFinite(Number(drain.attempts))
        ? Math.max(0, Math.round(Number(drain.attempts)))
        : null;
      const nextAttempt = drain?.next_attempt_at ? new Date(drain.next_attempt_at).toISOString() : null;
      const lastReason = drain?.last_reason ?? null;
      const lastAttemptAt = drain?.last_attempt_at ? new Date(drain.last_attempt_at).toISOString() : null;
      const lastSkipAt = drain?.last_skip_at ? new Date(drain.last_skip_at).toISOString() : null;
      const lastSkipReason = drain?.last_skip_reason ?? null;
      const timestamp = entry?.timestamp ? new Date(entry.timestamp).toISOString() : new Date().toISOString();
      const payload = { ...entry, order_id: orderId, timestamp };
      await query(
        `INSERT INTO fulfillment_queue
           (order_id, capture_id, status, payload, attempts, next_attempt_at, last_reason, last_attempt_at, last_skip_at, last_skip_reason, created_at, updated_at)
         VALUES
           ($1, $2, $3, $4::jsonb, COALESCE($5, 0), $6::timestamptz, $7, $8::timestamptz, $9::timestamptz, $10, $11::timestamptz, now())
         ON CONFLICT (order_id) DO UPDATE SET
           capture_id = COALESCE(EXCLUDED.capture_id, fulfillment_queue.capture_id),
           status = EXCLUDED.status,
           payload = EXCLUDED.payload,
           attempts = CASE WHEN $5::integer IS NULL THEN fulfillment_queue.attempts ELSE EXCLUDED.attempts END,
           next_attempt_at = CASE WHEN $5::integer IS NULL THEN fulfillment_queue.next_attempt_at ELSE EXCLUDED.next_attempt_at END,
           last_reason = CASE WHEN $5::integer IS NULL THEN fulfillment_queue.last_reason ELSE EXCLUDED.last_reason END,
           last_attempt_at = COALESCE(EXCLUDED.last_attempt_at, fulfillment_queue.last_attempt_at),
           last_skip_at = COALESCE(EXCLUDED.last_skip_at, fulfillment_queue.last_skip_at),
           last_skip_reason = COALESCE(EXCLUDED.last_skip_reason, fulfillment_queue.last_skip_reason),
           updated_at = now()
         WHERE fulfillment_queue.status <> '${REFUNDED_STATUS}'
            OR EXCLUDED.status = '${REFUNDED_STATUS}'
            OR EXCLUDED.payload->>'access_restored' = 'true'`,
        [
          orderId,
          entry?.capture_id ?? null,
          String(entry?.status || 'PENDING_DELIVERY'),
          JSON.stringify(payload),
          attemptsValue,
          nextAttempt,
          lastReason,
          lastAttemptAt,
          lastSkipAt,
          lastSkipReason,
          timestamp
        ]
      );
      return { status: String(entry?.status || 'PENDING_DELIVERY'), timestamp };
    },

    async recordSkip(entry, reason, at, nowMs, skipHeartbeatMs = 3600000) {
      const latest = await this.latest(entry.order_id);
      const previousSkip = Date.parse(latest?.drain?.last_skip_at || '');
      if (Number.isFinite(previousSkip) && nowMs - previousSkip < skipHeartbeatMs) {
        return false;
      }
      const merged = {
        ...(latest || {}),
        timestamp: latest?.timestamp || entry?.queued_at || at,
        order_id: entry.order_id,
        status: latest?.status || entry?.status || null,
        drain: {
          ...(latest?.drain || {}),
          last_skip_at: at,
          last_skip_reason: reason
        }
      };
      await this.append(merged);
      return true;
    },

    async withOrderLock(orderId, work) {
      const key = `fulfillment_order:${String(orderId ?? '').trim()}`;
      const ownsConnection = isConnectionPool(client);
      const connection = ownsConnection ? await client.connect() : client;
      try {
        await connection.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
        try {
          const lockedQueue = ownsConnection
            ? createPostgresFulfillmentQueue({ client: connection })
            : queue;
          return await work(lockedQueue);
        } finally {
          await connection.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
        }
      } finally {
        if (ownsConnection) connection.release?.();
      }
    }
  };
  return queue;
}

export async function getPostgresFulfillmentQueue(env = process.env) {
  const client = await getPostgresClient(env);
  if (!client) return null;
  return createPostgresFulfillmentQueue({ client });
}