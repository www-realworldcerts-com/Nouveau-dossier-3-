import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient } from '../data/postgres-store.mjs';
import {
  appendFulfillmentQueueEntry,
  createPostgresFulfillmentQueue,
  fulfillmentQueueFile,
  isRefundedStatus,
  usesPostgresFulfillmentQueue,
  withLocalOrderLock
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';
import { readFulfillmentQueue } from '../real/fulfillment/paypal-reconciliation.mjs';
import { DEFAULT_SUPPORT_EMAIL, sendResendEmail } from './fulfillment-service.mjs';
import {
  getSavedWebhookEventOutcome,
  isRevokedRecord,
  isSellerFavourOutcome,
  listStuckPayPalWebhookEvents,
  reclaimExpiredPayPalWebhookClaims
} from './access-revocation.mjs';

/**
 * Compare PayPal refunds and disputes with the fulfillment queue. A refunded
 * order whose row is not REFUNDED still answers `/access/<token>`, so the
 * scheduled job raises it to support for manual revocation.
 */

// PayPal reporting transaction event codes: refund, reversal, chargeback.
const REFUND_EVENT_CODES = new Set(['T1107', 'T1106', 'T1201']);
const REFUND_EVENT_KIND = {
  T1107: 'refund',
  T1106: 'reversal',
  T1201: 'chargeback'
};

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
    const amountValue = String(info.transaction_amount?.value ?? '').trim();
    const currency = String(info.transaction_amount?.currency_code ?? '').trim().toUpperCase();
    rows.push({
      kind: REFUND_EVENT_KIND[code] || 'refund',
      refund_id: info.transaction_id ? String(info.transaction_id) : null,
      reference_id: referenceId,
      created_at: info.transaction_initiation_date || null,
      refund_amount: amountValue || null,
      refund_currency: currency || null
    });
  }
  return rows;
}

const OPEN_DISPUTE_STATUSES = new Set([
  'OPEN',
  'WAITING_FOR_BUYER_RESPONSE',
  'WAITING_FOR_SELLER_RESPONSE',
  'UNDER_REVIEW'
]);

function disputeStatus(dispute) {
  return String(dispute?.status ?? '').trim().toUpperCase() || null;
}

function disputeOutcome(dispute) {
  return String(dispute?.dispute_outcome?.outcome_code ?? '').trim().toUpperCase() || null;
}

function isOpenDispute(dispute) {
  return !disputeOutcome(dispute) && OPEN_DISPUTE_STATUSES.has(disputeStatus(dispute));
}

function disputeCaptureIds(dispute) {
  const listed = Array.isArray(dispute?.disputed_transactions) ? dispute.disputed_transactions : [];
  return [...new Set(listed
    .map((item) => String(item?.seller_transaction_id ?? '').trim())
    .filter(Boolean))];
}

/** One reference per transaction a dispute detail names, with its status. */
export function extractPayPalDisputes(disputes) {
  const rows = [];
  for (const dispute of Array.isArray(disputes) ? disputes : []) {
    if (!dispute) continue;
    const disputeOpen = isOpenDispute(dispute);
    const status = disputeStatus(dispute);
    const outcome = disputeOutcome(dispute);
    for (const captureId of disputeCaptureIds(dispute)) {
      rows.push({
        kind: 'dispute',
        dispute_id: dispute.dispute_id ? String(dispute.dispute_id) : null,
        reference_id: captureId,
        created_at: dispute.create_time || null,
        dispute_open: disputeOpen,
        dispute_status: status,
        dispute_outcome: outcome
      });
    }
  }
  return rows;
}

// paypalRequest owns the retry policy, so the scan calls each function once.
export async function loadPayPalRefundAndDisputeReferences({ paypal, from, to } = {}) {
  if (!paypal) throw new Error('PayPal API functions are required to load refunds and disputes');
  const errors = [];
  const skippedDisputes = [];
  let refunds = [];
  let disputes = [];

  // PayPal's transaction search accepts at most 31 days per request, so a
  // longer window (catch-up or a manual --lookback-days) is split into
  // 31-day chunks and the results are merged and de-duplicated.
  try {
    const chunkMs = 31 * 86400000;
    const seen = new Set();
    let cursor = from.getTime();
    while (cursor < to.getTime()) {
      const chunkEnd = Math.min(cursor + chunkMs, to.getTime());
      const response = await paypal.searchTransactions({
        startDate: new Date(cursor).toISOString(),
        endDate: new Date(chunkEnd).toISOString()
      });
      for (const row of extractPayPalRefundTransactions(response)) {
        const key = row.refund_id || row.reference_id;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        refunds.push(row);
      }
      cursor = chunkEnd;
    }
  } catch (error) {
    errors.push({ source: 'refunds', error: error?.message ?? String(error) });
  }

  try {
    const response = await paypal.listDisputes({ startTime: from.toISOString(), endTime: to.toISOString() });
    // The list endpoint returns summaries without transaction ids, so each
    // dispute is read in full.
    const items = Array.isArray(response?.items) ? response.items : [];
    const detailed = [];
    for (const dispute of items) {
      if (!dispute?.dispute_id) continue;
      try {
        detailed.push(await paypal.getDispute(dispute.dispute_id));
      } catch (error) {
        skippedDisputes.push({
          dispute_id: dispute.dispute_id,
          error: error?.message ?? String(error)
        });
      }
    }
    disputes = extractPayPalDisputes(detailed);
  } catch (error) {
    errors.push({ source: 'disputes', error: error?.message ?? String(error) });
  }

  return { refunds, disputes, errors, skippedDisputes };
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

function fileFulfillmentQueue(file) {
  return {
    async latest(orderId) {
      const id = String(orderId ?? '').trim();
      let found = null;
      for (const entry of readFulfillmentQueue(file)) {
        if (String(entry?.order_id ?? entry?.id ?? '').trim() === id) found = entry;
      }
      return found;
    },
    async append(entry) {
      const timestamp = entry?.timestamp ? new Date(entry.timestamp).toISOString() : new Date().toISOString();
      appendFulfillmentQueueEntry(file, { ...entry, timestamp });
      return { status: String(entry?.status || 'PENDING_DELIVERY'), timestamp };
    },
    withOrderLock(orderId, work) {
      return withLocalOrderLock(orderId, () => work(this));
    }
  };
}

const FILE_RUN_STATE_KEY = '__last_success_at';
const FILE_WATCHDOG_ALERT_KEY = '__watchdog_alert_at';
const FILE_STUCK_WEBHOOK_ALERT_KEY = '__stuck_webhook_alert_at';
const FILE_WATCHDOG_ANCHOR_KEY = '__watchdog_anchor_at';
const FILE_RUN_HEALTH_ANCHOR_KEY = '__run_health_anchor_at';
const FILE_SCAN_FAILURE_ALERT_PREFIX = '__scan_failure_alert_at:';
const FILE_SCAN_FAILURE_ANCHOR_PREFIX = '__scan_failure_anchor_at:';

const fileStamp = (raw, key) => (typeof raw[key] === 'string' ? raw[key] : null);

function findingDetails(finding) {
  return {
    order_id: finding?.order_id ?? null,
    reference_id: finding?.reference_id ?? null,
    capture_id: finding?.capture_id ?? null,
    status: finding?.status ?? null,
    kind: finding?.kind ?? null,
    refund_id: finding?.refund_id ?? null,
    dispute_id: finding?.dispute_id ?? null,
    dispute_status: finding?.dispute_status ?? null,
    dispute_outcome: finding?.dispute_outcome ?? null,
    refund_amount: finding?.refund_amount ?? null,
    refund_currency: finding?.refund_currency ?? null,
    refund_items: Array.isArray(finding?.refund_items) ? finding.refund_items : null
  };
}

function queueEntryStatus(entry) {
  return String(entry?.status ?? '').trim().toUpperCase() || null;
}

/** True when a queue row or finding belongs to a dispute restored after a seller win. */
function isRestoredSellerWonDispute(entry, finding) {
  if (entry?.access_restored !== true) return false;
  if (finding?.kind !== 'dispute' || !isSellerFavourOutcome(finding.dispute_outcome)) return false;
  const rowDisputeId = String(entry.dispute_id ?? '').trim();
  const findingDisputeId = String(finding.dispute_id ?? '').trim();
  return !rowDisputeId || !findingDisputeId || rowDisputeId === findingDisputeId;
}

function fileAlertStateStore(file) {
  const read = () => {
    if (!fs.existsSync(file)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const write = (state) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  };
  return {
    async load(at = new Date()) {
      const raw = read();
      const entries = {};
      for (const [fingerprint, value] of Object.entries(raw)) {
        if (fingerprint.startsWith('__')) continue;
        if (typeof value === 'string') {
          entries[fingerprint] = { last_event_at: value, updated_at: value, resolved_at: null };
        } else if (value && typeof value === 'object') {
          entries[fingerprint] = {
            last_event_at: value.last_event_at || null,
            updated_at: value.updated_at || value.last_event_at || null,
            resolved_at: value.resolved_at || null,
            resolved_reason: value.resolved_reason || null,
            ...findingDetails(value)
          };
        }
      }
      const lastSuccessAt = fileStamp(raw, FILE_RUN_STATE_KEY);
      const lastAlertAt = fileStamp(raw, FILE_WATCHDOG_ALERT_KEY);
      const stuckWebhookAlertAt = fileStamp(raw, FILE_STUCK_WEBHOOK_ALERT_KEY);
      const scanFailureAlertAt = {};
      const scanFailureAnchorAt = {};
      for (const [key, value] of Object.entries(raw)) {
        if (key.startsWith(FILE_SCAN_FAILURE_ALERT_PREFIX) && typeof value === 'string') {
          scanFailureAlertAt[key.slice(FILE_SCAN_FAILURE_ALERT_PREFIX.length)] = value;
        }
        if (key.startsWith(FILE_SCAN_FAILURE_ANCHOR_PREFIX) && typeof value === 'string') {
          scanFailureAnchorAt[key.slice(FILE_SCAN_FAILURE_ANCHOR_PREFIX.length)] = value;
        }
      }
      return {
        entries,
        now: at.toISOString(),
        lastSuccessAt,
        lastAlertAt,
        runHealthAnchorAt: fileStamp(raw, FILE_RUN_HEALTH_ANCHOR_KEY),
        stuckWebhookAlertAt,
        scanFailureAlertAt,
        scanFailureAnchorAt
      };
    },
    async loadRunState(at = new Date()) {
      const raw = read();
      return {
        lastSuccessAt: fileStamp(raw, FILE_RUN_STATE_KEY),
        lastAlertAt: fileStamp(raw, FILE_WATCHDOG_ALERT_KEY),
        lastAlertAnchorAt: fileStamp(raw, FILE_WATCHDOG_ANCHOR_KEY),
        now: at.toISOString()
      };
    },
    async save(findings, at = new Date()) {
      const raw = read();
      const stamp = at.toISOString();
      for (const finding of findings) {
        const eventMs = Date.parse(finding?.event_at || '');
        if (!Number.isFinite(eventMs)) continue;
        raw[alertFingerprint(finding)] = {
          last_event_at: new Date(eventMs).toISOString(),
          updated_at: stamp,
          resolved_at: null,
          ...findingDetails(finding)
        };
      }
      write(raw);
    },
    async updateDetails(findings = []) {
      const raw = read();
      let changed = false;
      for (const finding of findings) {
        const fingerprint = alertFingerprint(finding);
        const existing = raw[fingerprint];
        if (!existing || typeof existing !== 'object') continue;
        const details = findingDetails(finding);
        raw[fingerprint] = {
          ...existing,
          refund_amount: details.refund_amount,
          refund_currency: details.refund_currency,
          refund_items: details.refund_items
        };
        changed = true;
      }
      if (changed) write(raw);
    },
    async saveRun(at = new Date(), { clearScanFailureAlerts = true, runHealthAlertSent = false } = {}) {
      const raw = read();
      raw[FILE_RUN_STATE_KEY] = at.toISOString();
      delete raw[FILE_WATCHDOG_ALERT_KEY];
      if (runHealthAlertSent) raw[FILE_RUN_HEALTH_ANCHOR_KEY] = at.toISOString();
      if (clearScanFailureAlerts) {
        for (const key of Object.keys(raw)) {
          if (!key.startsWith(FILE_SCAN_FAILURE_ALERT_PREFIX)) continue;
          const source = key.slice(FILE_SCAN_FAILURE_ALERT_PREFIX.length);
          const anchorKey = `${FILE_SCAN_FAILURE_ANCHOR_PREFIX}${source}`;
          if (typeof raw[anchorKey] !== 'string' && typeof raw[key] === 'string') {
            raw[anchorKey] = raw[key];
          }
          delete raw[key];
        }
      }
      write(raw);
      return raw[FILE_RUN_STATE_KEY];
    },
    async saveWatchdogAlert(at = new Date()) {
      const raw = read();
      raw[FILE_WATCHDOG_ALERT_KEY] = at.toISOString();
      raw[FILE_WATCHDOG_ANCHOR_KEY] = at.toISOString();
      write(raw);
      return raw[FILE_WATCHDOG_ALERT_KEY];
    },
    async saveScanFailureAlert(sources, at = new Date()) {
      const raw = read();
      for (const source of sources) {
        raw[`${FILE_SCAN_FAILURE_ALERT_PREFIX}${source}`] = at.toISOString();
        raw[`${FILE_SCAN_FAILURE_ANCHOR_PREFIX}${source}`] = at.toISOString();
      }
      write(raw);
    },
    async saveStuckWebhookAlert(at = new Date()) {
      const raw = read();
      raw[FILE_STUCK_WEBHOOK_ALERT_KEY] = new Date(at).toISOString();
      write(raw);
    },
    async markResolved(fingerprint, at = new Date(), reason = null) {
      const raw = read();
      if (!(fingerprint in raw)) {
        throw new Error(`No refund reconciliation state row found for ${fingerprint}.`);
      }
      const existing = raw[fingerprint];
      const entry = typeof existing === 'string'
        ? { last_event_at: existing, updated_at: existing, resolved_at: null }
        : { ...existing };
      entry.resolved_at = new Date(at).toISOString();
      entry.resolved_reason = reason;
      raw[fingerprint] = entry;
      write(raw);
      return { fingerprint, resolved_at: entry.resolved_at };
    },
    async reopen(fingerprint, at = new Date()) {
      const raw = read();
      if (!(fingerprint in raw) || typeof raw[fingerprint] !== 'object') return null;
      raw[fingerprint].resolved_at = null;
      raw[fingerprint].resolved_reason = null;
      raw[fingerprint].updated_at = new Date(at).toISOString();
      write(raw);
      return { fingerprint, reopened_at: raw[fingerprint].updated_at };
    }
  };
}

const CREATE_ALERT_STATE_TABLE = `CREATE TABLE IF NOT EXISTS refund_reconciliation_state (
  fingerprint   text PRIMARY KEY,
  last_event_at timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
)`;
const ADD_ALERT_STATE_RESOLVED_COLUMN = 'ALTER TABLE refund_reconciliation_state ADD COLUMN IF NOT EXISTS resolved_at timestamptz';
const ADD_ALERT_STATE_FINDING_COLUMNS = `ALTER TABLE refund_reconciliation_state
  ADD COLUMN IF NOT EXISTS order_id text,
  ADD COLUMN IF NOT EXISTS reference_id text,
  ADD COLUMN IF NOT EXISTS capture_id text,
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS kind text,
  ADD COLUMN IF NOT EXISTS refund_id text,
  ADD COLUMN IF NOT EXISTS dispute_id text,
  ADD COLUMN IF NOT EXISTS dispute_status text,
  ADD COLUMN IF NOT EXISTS dispute_outcome text,
  ADD COLUMN IF NOT EXISTS refund_amount text,
  ADD COLUMN IF NOT EXISTS refund_currency text,
  ADD COLUMN IF NOT EXISTS refund_items jsonb,
  ADD COLUMN IF NOT EXISTS resolved_reason text`;
const CREATE_RUN_STATE_TABLE = `CREATE TABLE IF NOT EXISTS refund_reconciliation_runs (
  job text PRIMARY KEY,
  last_success_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;
const CREATE_WATCHDOG_ALERT_TABLE = `CREATE TABLE IF NOT EXISTS refund_reconciliation_watchdog (
  job text PRIMARY KEY,
  last_alert_at timestamptz NOT NULL
)`;
const RUN_JOB = 'refund_reconciliation';
const RUN_WATCHDOG_ANCHOR_JOB = 'refund_reconciliation_watchdog_anchor';
const RUN_HEALTH_ANCHOR_JOB = 'refund_reconciliation_run_health_anchor';
const RUN_STUCK_WEBHOOK_ALERT_JOB = 'refund_reconciliation_stuck_webhook';
const RUN_SCAN_FAILURE_JOB_PREFIX = 'refund_reconciliation_scan_failure:';
const RUN_SCAN_FAILURE_ANCHOR_JOB_PREFIX = 'refund_reconciliation_scan_failure_anchor:';
const RUN_LOCK_KEY = 'refund_reconciliation_run';
const RUN_WATCHDOG_LOCK_KEY = 'refund_reconciliation_watchdog';

// Queries inside a run lock use the connection that holds the advisory lock,
// so the pool can have any size, including one connection.
const postgresLockContext = new AsyncLocalStorage();

function connectionScopedClient(pg) {
  return {
    query: (text, params) => (postgresLockContext.getStore() || pg).query(text, params)
  };
}

function postgresAlertStateStore(pg) {
  const query = connectionScopedClient(pg).query;
  let ready = null;
  const ensureTable = () => {
    if (!ready) {
      ready = (async () => {
        await query(CREATE_ALERT_STATE_TABLE);
        await query(ADD_ALERT_STATE_RESOLVED_COLUMN);
        await query(ADD_ALERT_STATE_FINDING_COLUMNS);
        await query(CREATE_RUN_STATE_TABLE);
        await query(CREATE_WATCHDOG_ALERT_TABLE);
      })().catch((error) => {
        ready = null;
        throw new Error(`could not create or update refund_reconciliation_state table (${error?.message ?? error}). Run npm run db:migrate with a database owner.`);
      });
    }
    return ready;
  };
  const loadAlertTime = async (job) => {
    const result = await query(
      'SELECT last_alert_at FROM refund_reconciliation_watchdog WHERE job = $1',
      [job]
    );
    const stamp = result?.rows?.[0]?.last_alert_at;
    return stamp ? new Date(stamp).toISOString() : null;
  };
  const saveAlertTime = async (job) => {
    await ensureTable();
    // The database clock matches the now() returned by load and loadRunState.
    const result = await query(
      `INSERT INTO refund_reconciliation_watchdog (job, last_alert_at)
       VALUES ($1, now())
       ON CONFLICT (job) DO UPDATE SET last_alert_at = now()
       RETURNING last_alert_at`,
      [job]
    );
    const stamp = result?.rows?.[0]?.last_alert_at;
    return stamp ? new Date(stamp).toISOString() : null;
  };
  return {
    async load(at = new Date()) {
      await ensureTable();
      const result = await query(
        'SELECT fingerprint, last_event_at, updated_at, resolved_at, resolved_reason, order_id, reference_id, capture_id, status, kind, refund_id, dispute_id, dispute_status, dispute_outcome, refund_amount, refund_currency, refund_items, now() AS state_now FROM refund_reconciliation_state'
      );
      const entries = {};
      let stateNow = null;
      for (const row of result?.rows ?? []) {
        entries[row.fingerprint] = {
          last_event_at: new Date(row.last_event_at).toISOString(),
          updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
          resolved_at: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
          resolved_reason: row.resolved_reason || null,
          ...findingDetails(row)
        };
        if (row.state_now) stateNow = new Date(row.state_now).toISOString();
      }
      const runResult = await query(
        'SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs WHERE job = $1',
        [RUN_JOB]
      );
      const runRow = runResult?.rows?.[0];
      const lastSuccessAt = runRow?.last_success_at
        ? new Date(runRow.last_success_at).toISOString()
        : null;
      const clockNow = runRow?.state_now || stateNow;
      const scanResult = await query(
        'SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE $1',
        [`${RUN_SCAN_FAILURE_JOB_PREFIX}%`]
      );
      const scanFailureAlertAt = {};
      for (const row of scanResult?.rows ?? []) {
        scanFailureAlertAt[row.job.slice(RUN_SCAN_FAILURE_JOB_PREFIX.length)] = new Date(row.last_alert_at).toISOString();
      }
      const anchorResult = await query(
        'SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE $1',
        [`${RUN_SCAN_FAILURE_ANCHOR_JOB_PREFIX}%`]
      );
      const scanFailureAnchorAt = {};
      for (const row of anchorResult?.rows ?? []) {
        scanFailureAnchorAt[row.job.slice(RUN_SCAN_FAILURE_ANCHOR_JOB_PREFIX.length)] = new Date(row.last_alert_at).toISOString();
      }
      return {
        entries,
        now: clockNow ? new Date(clockNow).toISOString() : at.toISOString(),
        lastSuccessAt,
        lastAlertAt: await loadAlertTime(RUN_JOB),
        runHealthAnchorAt: await loadAlertTime(RUN_HEALTH_ANCHOR_JOB),
        scanFailureAlertAt,
        scanFailureAnchorAt,
        stuckWebhookAlertAt: await loadAlertTime(RUN_STUCK_WEBHOOK_ALERT_JOB)
      };
    },
    async loadRunState(at = new Date()) {
      await ensureTable();
      const result = await query(
        'SELECT last_success_at, now() AS state_now FROM refund_reconciliation_runs WHERE job = $1',
        [RUN_JOB]
      );
      const row = result?.rows?.[0];
      const alertResult = await query(
        'SELECT last_alert_at, now() AS state_now FROM refund_reconciliation_watchdog WHERE job = $1',
        [RUN_JOB]
      );
      const alertRow = alertResult?.rows?.[0];
      const stateNow = alertRow?.state_now || row?.state_now;
      return {
        lastSuccessAt: row?.last_success_at ? new Date(row.last_success_at).toISOString() : null,
        lastAlertAt: alertRow?.last_alert_at ? new Date(alertRow.last_alert_at).toISOString() : null,
        lastAlertAnchorAt: await loadAlertTime(RUN_WATCHDOG_ANCHOR_JOB),
        now: stateNow ? new Date(stateNow).toISOString() : at.toISOString()
      };
    },
    async save(findings) {
      await ensureTable();
      for (const finding of findings) {
        const eventMs = Date.parse(finding?.event_at || '');
        if (!Number.isFinite(eventMs)) continue;
        const details = findingDetails(finding);
        await query(
          `INSERT INTO refund_reconciliation_state
             (fingerprint, last_event_at, order_id, reference_id, capture_id, status, kind, refund_id, dispute_id, dispute_status, dispute_outcome, refund_amount, refund_currency, refund_items)
           VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
           ON CONFLICT (fingerprint) DO UPDATE SET
             last_event_at = EXCLUDED.last_event_at,
             order_id = EXCLUDED.order_id,
             reference_id = EXCLUDED.reference_id,
             capture_id = EXCLUDED.capture_id,
             status = EXCLUDED.status,
             kind = EXCLUDED.kind,
             refund_id = EXCLUDED.refund_id,
             dispute_id = EXCLUDED.dispute_id,
             dispute_status = EXCLUDED.dispute_status,
             dispute_outcome = EXCLUDED.dispute_outcome,
             refund_amount = EXCLUDED.refund_amount,
             refund_currency = EXCLUDED.refund_currency,
             refund_items = EXCLUDED.refund_items,
             resolved_at = NULL,
             updated_at = now()`,
          [
            alertFingerprint(finding),
            new Date(eventMs).toISOString(),
            details.order_id,
            details.reference_id,
            details.capture_id,
            details.status,
            details.kind,
            details.refund_id,
            details.dispute_id,
            details.dispute_status,
            details.dispute_outcome,
            details.refund_amount,
            details.refund_currency,
            details.refund_items ? JSON.stringify(details.refund_items) : null
          ]
        );
      }
    },
    async updateDetails(findings = []) {
      await ensureTable();
      for (const finding of findings) {
        const details = findingDetails(finding);
        await query(
          `UPDATE refund_reconciliation_state
           SET refund_amount = $2, refund_currency = $3, refund_items = $4::jsonb
           WHERE fingerprint = $1`,
          [
            alertFingerprint(finding),
            details.refund_amount,
            details.refund_currency,
            details.refund_items ? JSON.stringify(details.refund_items) : null
          ]
        );
      }
    },
    async saveRun(_at = new Date(), { clearScanFailureAlerts = true, runHealthAlertSent = false } = {}) {
      await ensureTable();
      // The database clock matches the now() returned by load and loadRunState.
      const result = await query(
        `INSERT INTO refund_reconciliation_runs (job, last_success_at)
         VALUES ($1, now())
         ON CONFLICT (job) DO UPDATE SET
           last_success_at = now(),
           updated_at = now()
         RETURNING last_success_at`,
        [RUN_JOB]
      );
      if (clearScanFailureAlerts) {
        const cleared = await query(
          'SELECT job, last_alert_at FROM refund_reconciliation_watchdog WHERE job LIKE $1',
          [`${RUN_SCAN_FAILURE_JOB_PREFIX}%`]
        );
        for (const row of cleared?.rows ?? []) {
          const source = row.job.slice(RUN_SCAN_FAILURE_JOB_PREFIX.length);
          await query(
            `INSERT INTO refund_reconciliation_watchdog (job, last_alert_at)
             VALUES ($1, $2::timestamptz)
             ON CONFLICT (job) DO NOTHING`,
            [
              `${RUN_SCAN_FAILURE_ANCHOR_JOB_PREFIX}${source}`,
              new Date(row.last_alert_at).toISOString()
            ]
          );
        }
        await query(
          'DELETE FROM refund_reconciliation_watchdog WHERE job = $1 OR job LIKE $2',
          [RUN_JOB, `${RUN_SCAN_FAILURE_JOB_PREFIX}%`]
        );
      } else {
        await query(
          'DELETE FROM refund_reconciliation_watchdog WHERE job = $1',
          [RUN_JOB]
        );
      }
      if (runHealthAlertSent) await saveAlertTime(RUN_HEALTH_ANCHOR_JOB);
      const stamp = result?.rows?.[0]?.last_success_at;
      return stamp ? new Date(stamp).toISOString() : null;
    },
    async saveWatchdogAlert() {
      const alertAt = await saveAlertTime(RUN_JOB);
      await saveAlertTime(RUN_WATCHDOG_ANCHOR_JOB);
      return alertAt;
    },
    async saveScanFailureAlert(sources) {
      for (const source of sources) {
        await saveAlertTime(`${RUN_SCAN_FAILURE_JOB_PREFIX}${source}`);
        await saveAlertTime(`${RUN_SCAN_FAILURE_ANCHOR_JOB_PREFIX}${source}`);
      }
    },
    async saveStuckWebhookAlert() {
      await saveAlertTime(RUN_STUCK_WEBHOOK_ALERT_JOB);
    },
    async markResolved(fingerprint, at = new Date(), reason = null) {
      await ensureTable();
      const result = await query(
        `UPDATE refund_reconciliation_state
         SET resolved_at = now(),
             resolved_reason = $2
         WHERE fingerprint = $1
         RETURNING fingerprint, resolved_at`,
        [fingerprint, reason]
      );
      const row = result?.rows?.[0];
      if (!row) throw new Error(`No refund reconciliation state row found for ${fingerprint}.`);
      return {
        fingerprint: row.fingerprint,
        resolved_at: new Date(row.resolved_at).toISOString()
      };
    },
    async reopen(fingerprint, at = new Date()) {
      await ensureTable();
      const result = await query(
        `UPDATE refund_reconciliation_state
         SET resolved_at = NULL,
             resolved_reason = NULL,
             updated_at = now()
         WHERE fingerprint = $1
         RETURNING fingerprint, updated_at`,
        [fingerprint]
      );
      const row = result?.rows?.[0];
      return row ? { fingerprint: row.fingerprint, reopened_at: new Date(row.updated_at).toISOString() } : null;
    },
    /** True when a reconciliation scan holds the scan run lock. */
    async scanLockActive() {
      const scoped = connectionScopedClient(pg);
      const result = await scoped.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [RUN_LOCK_KEY]
      );
      if (!result?.rows?.[0]?.locked) return true;
      await scoped.query('SELECT pg_advisory_unlock(hashtext($1))', [RUN_LOCK_KEY]);
      return false;
    },
    /** Hold a session advisory lock on one connection for one scan or watchdog check. */
    async withRunLock(work, key = RUN_LOCK_KEY) {
      const connection = typeof pg.connect === 'function' ? await pg.connect() : pg;
      try {
        const result = await connection.query(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
          [key]
        );
        if (!result?.rows?.[0]?.locked) return { locked: false };
        try {
          return { locked: true, value: await postgresLockContext.run(connection, work) };
        } finally {
          await connection.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
        }
      } finally {
        if (connection !== pg) connection.release?.();
      }
    }
  };
}

export async function loadFulfillmentQueueEntries({ env = process.env, queueFile = null, client = null } = {}) {
  if (queueFile) {
    return {
      entries: latestFileEntries(queueFile),
      source: `file:${queueFile}`,
      alertStateStore: fileAlertStateStore(`${queueFile}.alerts.json`),
      queue: fileFulfillmentQueue(queueFile)
    };
  }
  if (usesPostgresFulfillmentQueue(env)) {
    const pg = client || await getPostgresClient(env);
    if (!pg) throw new Error('Postgres fulfillment queue is not available: set DATABASE_URL.');
    const queue = createPostgresFulfillmentQueue({ client: connectionScopedClient(pg) });
    return {
      entries: await queue.all(),
      source: 'postgres:fulfillment_queue',
      alertStateStore: postgresAlertStateStore(pg),
      queue
    };
  }
  const file = fulfillmentQueueFile(env);
  return {
    entries: latestFileEntries(file),
    source: `file:${file}`,
    alertStateStore: fileAlertStateStore(`${file}.alerts.json`),
    queue: fileFulfillmentQueue(file)
  };
}

async function openAlertStateStore({ env = process.env, queueFile = null, client = null } = {}) {
  if (queueFile) return fileAlertStateStore(`${queueFile}.alerts.json`);
  if (usesPostgresFulfillmentQueue(env)) {
    const pg = client || await getPostgresClient(env);
    if (!pg) throw new Error('Postgres fulfillment queue is not available: set DATABASE_URL.');
    return postgresAlertStateStore(pg);
  }
  return fileAlertStateStore(`${fulfillmentQueueFile(env)}.alerts.json`);
}

/** Mark one finding resolved so unchanged live access stops sending reminders. */
export async function markRefundFindingResolved({
  fingerprint,
  env = process.env,
  queueFile = null,
  client = null,
  at = new Date()
} = {}) {
  const key = String(fingerprint ?? '').trim();
  if (!/^(order|reference):.+/.test(key)) {
    throw new Error('A finding fingerprint is required, for example order:ORD-123 or reference:CAP-123.');
  }
  const store = await openAlertStateStore({ env, queueFile, client });
  return store.markResolved(key, at instanceof Date ? at : new Date(at));
}

function parseRefundCents(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] || '').padEnd(2, '0'));
  return match[1] ? -cents : cents;
}

function formatRefundCents(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function refundItemKey(reference) {
  const refundId = String(reference?.refund_id ?? '').trim();
  if (refundId) return refundId;
  return [reference?.reference_id, reference?.created_at, reference?.refund_amount, reference?.refund_currency]
    .map((value) => String(value ?? '').trim())
    .join('|');
}

function collectRefundItems(references) {
  const items = new Map();
  for (const reference of references) {
    if ((reference?.kind || 'refund') !== 'refund') continue;
    const amountCents = parseRefundCents(reference?.refund_amount);
    const key = refundItemKey(reference);
    if (items.has(key)) continue;
    items.set(key, {
      key,
      amount_cents: amountCents,
      currency: String(reference?.refund_currency ?? '').trim().toUpperCase() || null,
      created_at: reference?.created_at || null
    });
  }
  return [...items.values()];
}

function mergeRefundItems(prior, current) {
  const items = new Map();
  for (const item of [...prior, ...current]) {
    const key = String(item?.key ?? '').trim();
    if (!key || items.has(key)) continue;
    items.set(key, item);
  }
  return [...items.values()];
}

function totalRefundAmount(items) {
  let cents = 0;
  let currency = null;
  for (const item of items) {
    if (!Number.isFinite(item.amount_cents)) return { refund_amount: null, refund_currency: null };
    if (currency && item.currency && item.currency !== currency) {
      return { refund_amount: null, refund_currency: null };
    }
    currency ??= item.currency;
    cents += item.amount_cents;
  }
  if (!items.length) return { refund_amount: null, refund_currency: null };
  return { refund_amount: formatRefundCents(cents), refund_currency: currency };
}

function formatRefundItemLine(item) {
  const amount = Number.isFinite(item.amount_cents)
    ? `${formatRefundCents(item.amount_cents)}${item.currency ? ` ${item.currency}` : ''}`
    : 'amount unknown';
  return `  - refund ${item.key || '(unknown)'}: ${amount}${item.created_at ? ` on ${item.created_at}` : ''}`;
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

  const groups = new Map();
  const revokedOrders = new Set();
  const addReference = (key, group, reference) => {
    if (!groups.has(key)) groups.set(key, { ...group, references: [] });
    groups.get(key).references.push(reference);
  };

  for (const reference of references) {
    if (!reference) continue;
    const refId = String(reference.reference_id ?? '').trim();
    if (!refId) continue;
    const entry = byOrder.get(refId) || byCapture.get(refId);
    if (!entry) {
      addReference(`reference:${refId}`, { orderId: null, referenceId: refId, entry: null }, reference);
      continue;
    }
    const orderId = String(entry.order_id ?? entry.id ?? '').trim();
    if (isRefundedStatus(queueEntryStatus(entry))) {
      revokedOrders.add(orderId);
      continue;
    }
    // Access restored after a seller-won dispute is live on purpose.
    if (isRestoredSellerWonDispute(entry, reference)) continue;
    addReference(`order:${orderId}`, { orderId, referenceId: null, entry }, reference);
  }

  const liveAccess = [...groups.values()].map((group) => {
    const first = group.references[0];
    // An open dispute is the stronger finding when an order also has a refund.
    // It keeps the partial-refund rule from blocking the dispute auto-revoke,
    // and support sees the dispute status.
    const reference = group.references.find(
      (item) => item.kind === 'dispute' && item.dispute_open
    ) || first;
    const refundItems = collectRefundItems(group.references);
    return {
      order_id: group.orderId,
      ...(group.referenceId ? { reference_id: group.referenceId } : {}),
      capture_id: group.entry?.capture_id || null,
      status: group.entry ? queueEntryStatus(group.entry) : 'NO_QUEUE_ROW',
      kind: reference.kind || 'refund',
      refund_id: reference.refund_id || null,
      dispute_id: reference.dispute_id || null,
      dispute_status: reference.dispute_status || null,
      dispute_outcome: reference.dispute_outcome || null,
      refund_items: refundItems,
      ...totalRefundAmount(refundItems),
      order_amount: group.entry?.amount ?? null,
      order_currency: group.entry?.currency ?? null,
      event_at: group.entry?.timestamp || reference.created_at || null
    };
  });

  return {
    live_access: liveAccess,
    already_revoked_count: revokedOrders.size
  };
}

function orderPriceCents(amount) {
  if (amount === null || amount === undefined || amount === '') return null;
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100);
}

/**
 * True only when the order price and the total refund are present in the same
 * currency and the total refund covers the order price. A missing amount, a
 * different currency or mixed currencies cannot be compared, so the finding
 * stays a support alert instead of falling back to auto-revoke.
 */
function isFullRefund(order) {
  const priceCents = orderPriceCents(order.order_amount);
  const refundCents = parseRefundCents(order.refund_amount);
  if (priceCents === null || refundCents === null) return false;
  const orderCurrency = String(order.order_currency ?? '').trim().toUpperCase();
  const refundCurrency = String(order.refund_currency ?? '').trim().toUpperCase();
  if (!orderCurrency || !refundCurrency || orderCurrency !== refundCurrency) return false;
  return Math.abs(refundCents) >= priceCents;
}

function canAutoRevoke(order, openDisputeReferences) {
  if (!order.order_id) return false;
  if (order.kind === 'dispute') {
    return openDisputeReferences.has(order.order_id) ||
      (Boolean(order.capture_id) && openDisputeReferences.has(order.capture_id));
  }
  if (order.kind === 'refund') return isFullRefund(order);
  // A reversal or chargeback has already taken the money back, so it is never
  // held back by the partial-refund rule.
  return true;
}

async function revokeConfirmedOrder(order, { queue, at }) {
  const orderId = order.order_id;
  const isDispute = order.kind === 'dispute';
  const run = async (lockedQueue) => {
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const existing = await lockedQueue.latest(orderId);
        const alreadyRefunded = isRevokedRecord(existing);
        const revokedAt = existing?.revoked_at || at.toISOString();
        if (!alreadyRefunded) {
          await lockedQueue.append({
            ...(existing ?? {}),
            order_id: orderId,
            capture_id: existing?.capture_id ?? order.capture_id ?? null,
            status: 'REFUNDED',
            access_revoked: true,
            revoked_at: revokedAt,
            revoked_by: 'refund_reconciliation',
            reason: isDispute ? 'paypal_dispute' : 'paypal_refund',
            refund_id: isDispute ? null : (order.refund_id || null),
            dispute_id: isDispute ? (order.dispute_id || null) : null,
            timestamp: revokedAt
          });
        }
        const confirmed = await lockedQueue.latest(orderId);
        if (!isRevokedRecord(confirmed)) {
          throw new Error(`queue row status after revoke is ${confirmed?.status || 'missing'}, expected REFUNDED`);
        }
        return {
          revoked: true,
          changed: !alreadyRefunded,
          access_blocked: true,
          revoked_at: confirmed?.revoked_at || revokedAt
        };
      } catch (error) {
        lastError = error;
      }
    }
    return { revoked: false, reason: lastError?.message ?? String(lastError) };
  };
  if (typeof queue?.withOrderLock === 'function') {
    return queue.withOrderLock(orderId, run);
  }
  return run(queue);
}

/** Revoke one finding by hand with the same read-back check as auto-revoke. */
export async function revokeRefundFinding({
  fingerprint,
  env = process.env,
  queueFile = null,
  client = null,
  dryRun = false,
  now = new Date()
} = {}) {
  const key = String(fingerprint ?? '').trim();
  if (!/^(order|reference):.+/.test(key)) {
    throw new Error('A finding fingerprint is required, for example order:ORD-123 or reference:CAP-123.');
  }
  const at = now instanceof Date ? now : new Date(now);
  const loaded = await loadFulfillmentQueueEntries({ env, queueFile, client });
  const store = await openAlertStateStore({ env, queueFile, client });
  const state = await store.load(at);
  const stored = state.entries?.[key] ?? null;
  const isOrder = key.startsWith('order:');
  const id = key.slice(isOrder ? 'order:'.length : 'reference:'.length).trim();
  let orderId = null;
  let existing = null;
  let captureId = null;
  if (isOrder) {
    orderId = id;
    existing = await loaded.queue.latest(orderId);
    captureId = existing?.capture_id ?? stored?.capture_id ?? null;
  } else {
    existing = [...(loaded.entries ?? [])].reverse().find(
      (entry) => String(entry?.capture_id ?? '').trim() === id
    ) ?? null;
    if (!existing) {
      throw new Error(`No fulfillment queue row has capture_id ${id}. Add the row, then run --revoke order:<orderId>.`);
    }
    orderId = String(existing.order_id ?? existing.id ?? '').trim();
    if (!orderId) throw new Error(`The fulfillment queue row for capture_id ${id} has no order_id.`);
    captureId = existing.capture_id ?? id;
  }
  const alreadyRevoked = isRevokedRecord(existing);
  if (dryRun) {
    return {
      dry_run: true,
      fingerprint: key,
      order_id: orderId,
      capture_id: captureId,
      current_status: existing ? queueEntryStatus(existing) : null,
      already_revoked: alreadyRevoked,
      would_write: !alreadyRevoked,
      revoked: false
    };
  }
  const kind = stored?.kind === 'dispute' ? 'dispute' : 'refund';
  const result = await revokeConfirmedOrder({
    order_id: orderId,
    capture_id: captureId,
    kind,
    refund_id: kind === 'dispute' ? null : (stored?.refund_id || null),
    dispute_id: kind === 'dispute' ? (stored?.dispute_id || null) : null
  }, { queue: loaded.queue, at });
  if (!result.revoked) {
    return {
      dry_run: false,
      fingerprint: key,
      order_id: orderId,
      capture_id: captureId,
      ...result
    };
  }
  if (stored) await store.markResolved(key, at);
  return {
    dry_run: false,
    fingerprint: key,
    order_id: orderId,
    capture_id: captureId,
    ...result
  };
}

const DEFAULT_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MISSED_RUN_MS = 90 * 60 * 1000;

function supportAddress(env) {
  return env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL;
}

function alertFingerprint(order) {
  return order.order_id ? `order:${order.order_id}` : `reference:${order.reference_id}`;
}

/** Latest ISO time from the list, or null when none is set. */
function latestAlertStamp(stamps) {
  const valid = stamps.filter(Boolean).sort();
  return valid.length ? valid[valid.length - 1] : null;
}

/**
 * Same alert content and alert cycle get the same key, so a Resend retry is
 * de-duplicated. The anchor is the previous successful alert time of the
 * finding: a retry keeps it, and the next reminder cycle gets a new one, so a
 * short cooldown does not let Resend suppress a real reminder.
 */
function refundAlertIdempotencyKey({ to, subject, text, anchor = null }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([to, subject, text, anchor ?? null]))
    .digest('hex');
}

// idempotencyText keeps the key stable when only the alert text moves, such as
// the rounded gap in a run gap or watchdog retry.
function sendRefundAlertEmail({ to, subject, text, anchor = null, idempotencyText = null }, { env, fetchImpl }) {
  return sendResendEmail(
    {
      to,
      subject,
      text,
      idempotencyKey: refundAlertIdempotencyKey({ to, subject, text: idempotencyText ?? text, anchor })
    },
    {
      fetchImpl,
      apiKey: env.RESEND_API_KEY || '',
      from: env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com'
    }
  );
}

function alertCooldownMs(env) {
  const ms = Number(env.REFUND_RECONCILIATION_ALERT_COOLDOWN_MS);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ALERT_COOLDOWN_MS;
}

function missedRunMs(env) {
  const ms = Number(env.REFUND_RECONCILIATION_MISSED_RUN_MS);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_MISSED_RUN_MS;
}

function assessRunHealth({ lastSuccessAt, at, scanWindowDays, env }) {
  const previousMs = Date.parse(lastSuccessAt || '');
  const gapMs = Number.isFinite(previousMs) ? at.getTime() - previousMs : null;
  const windowDays = Math.ceil(Number(scanWindowDays));
  const windowMs = windowDays * 86400000;
  return {
    last_success_at: lastSuccessAt || null,
    gap_ms: gapMs,
    scan_window_days: Number.isFinite(windowDays) ? windowDays : null,
    missed_run: gapMs !== null && gapMs > missedRunMs(env),
    gap_exceeds_lookback: gapMs !== null && Number.isFinite(windowMs) && windowMs >= 0 && gapMs > windowMs
  };
}

function formatGap(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.round(hours / 24)} days`;
}

async function sendRunHealthAlert(runHealth, { env = process.env, fetchImpl = globalThis.fetch, anchor = null } = {}) {
  const reasons = [];
  if (runHealth.missed_run) {
    reasons.push(`No scheduled refund reconciliation run succeeded for ${formatGap(runHealth.gap_ms)} (last success: ${runHealth.last_success_at}).`);
  }
  if (runHealth.gap_exceeds_lookback) {
    reasons.push(`The gap is longer than the ${runHealth.scan_window_days}-day scan window, so some refunds or disputes were not scanned.`);
  }
  const subject = `ACTION REQUIRED: refund reconciliation ${runHealth.gap_exceeds_lookback ? 'scan gap exceeds scan window' : 'missed scheduled runs'}`;
  const text = [
    'The scheduled PayPal refund reconciliation detected a coverage gap.',
    ...reasons,
    'Check the Swarm Tick schedule and recent workflow runs. For a gap longer than the scan window, run the reconciliation with a larger --lookback-days value to cover the missing period.'
  ].join('\n\n');
  const to = supportAddress(env);
  const result = await sendRefundAlertEmail(
    { to, subject, text, anchor, idempotencyText: 'refund reconciliation run gap' },
    { env, fetchImpl }
  );
  return { to, ...result };
}

const scanFailureSources = (errors) => [...new Set(errors.map((item) => item.source))];

async function sendScanFailureAlert(errors, { env = process.env, fetchImpl = globalThis.fetch, anchor = null } = {}) {
  const sources = scanFailureSources(errors).join(', ');
  const subject = `ACTION REQUIRED: refund reconciliation scan failed (${sources})`;
  const lines = errors.map((item) => `${item.source}: ${item.error}`);
  const text = [
    'The PayPal refund reconciliation scan failed for one or more sources. Refunds or disputes may be unchecked, so a refunded order can still answer /access/<token>.',
    ...lines,
    'Check the PayPal API credentials and status, then run the reconciliation again.'
  ].join('\n\n');
  const to = supportAddress(env);
  const result = await sendRefundAlertEmail({ to, subject, text, anchor }, { env, fetchImpl });
  return { to, ...result };
}

async function maybeSendScanFailureAlert(errors, { env, fetchImpl, store, at, loadedState }) {
  const nowMs = Date.parse(loadedState?.now || '') || at.getTime();
  const cooldownMs = alertCooldownMs(env);
  const lastBySource = loadedState?.scanFailureAlertAt || {};
  // A clean scan clears the alert times but keeps these anchors, so a repeat
  // failure after recovery still gets a new idempotency key.
  const anchorBySource = loadedState?.scanFailureAnchorAt || {};
  const due = errors.filter((item) => {
    const lastMs = Date.parse(lastBySource[item.source] || '');
    return !Number.isFinite(lastMs) || nowMs - lastMs >= cooldownMs;
  });
  if (!due.length) return { ok: true, skipped: 'THROTTLED' };
  const anchor = latestAlertStamp(
    due.map((item) => anchorBySource[item.source] || lastBySource[item.source])
  );
  const result = await sendScanFailureAlert(due, { env, fetchImpl, anchor });
  if (result.ok === true && store) {
    await store.saveScanFailureAlert(scanFailureSources(due), at);
  }
  return result;
}

async function maybeSendStuckWebhookAlert(events, { env = process.env, fetchImpl = globalThis.fetch, store = null, at = new Date(), loadedState = null } = {}) {
  const nowMs = Date.parse(loadedState?.now || '') || at.getTime();
  const lastMs = Date.parse(loadedState?.stuckWebhookAlertAt || '');
  const cooldownMs = alertCooldownMs(env);
  if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
    return { ok: true, skipped: 'THROTTLED' };
  }
  const result = await sendStuckWebhookAlert(events, { env, fetchImpl });
  if (result.ok === true && store) {
    await store.saveStuckWebhookAlert(at);
  }
  return result;
}

async function sendStuckWebhookAlert(events, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const count = events.length;
  const subject = `ACTION REQUIRED: ${count} PayPal webhook event${count === 1 ? '' : 's'} stuck in PROCESSING`;
  const lines = events.map((item) => `- ${item.event_id} (claimed at ${item.recorded_at})`);
  const text = [
    `The scheduled PayPal reconciliation found ${count} webhook claim${count === 1 ? '' : 's'} that stayed in PROCESSING longer than the stuck threshold.`,
    ...lines,
    'A PROCESSING row blocks PayPal retries for that event. Check the webhook logs for the event IDs above. If no live request owns a row, delete or release it so a retry can act, then replay the PayPal webhook. See docs/PAYPAL_WEBHOOK_CLAIMS_RUNBOOK.md.'
  ].join('\n\n');
  const to = supportAddress(env);
  const result = await sendRefundAlertEmail({ to, subject, text }, { env, fetchImpl });
  return { to, ...result };
}

async function sendLiveAccessAlert(orders, { env = process.env, fetchImpl = globalThis.fetch, reminder = false, anchor = null } = {}) {
  const count = orders.length;
  const prefix = reminder ? 'ACTION REQUIRED (REMINDER)' : 'ACTION REQUIRED';
  const subject = `${prefix}: ${count} refunded or disputed order${count === 1 ? '' : 's'} still ${count === 1 ? 'has' : 'have'} live access`;
  const lines = orders.map((order) => {
    const disputeInfo = order.kind === 'dispute'
      ? [
          order.dispute_status ? `status ${order.dispute_status}` : null,
          order.dispute_outcome ? `outcome ${order.dispute_outcome}` : null
        ].filter(Boolean).join(', ')
      : '';
    const refundCount = Array.isArray(order.refund_items) ? order.refund_items.length : 0;
    const detail = order.kind === 'dispute'
      ? `dispute ${order.dispute_id || '(unknown)'}${disputeInfo ? ` (${disputeInfo})` : ''}`
      : order.kind === 'reversal' || order.kind === 'chargeback'
        ? `${order.kind} ${order.refund_id || '(unknown)'}`
        : `refund ${order.refund_id || '(unknown)'}${refundCount > 1 ? ` (1 of ${refundCount} refunds)` : ''}`;
    const amount = order.refund_amount
      ? `; total refund amount ${order.refund_amount}${order.refund_currency ? ` ${order.refund_currency}` : ''}`
      : '';
    const refundLines = refundCount > 1
      ? (order.refund_items || []).map(formatRefundItemLine).join('\n')
      : '';
    const finding = alertFingerprint(order);
    const base = !order.order_id
      ? `No fulfillment_queue row matches ${detail}${amount} (reference ${order.reference_id || '(unknown)'}). Access may still be live. Finding: ${finding}.`
      : `Order ${order.order_id}${order.capture_id ? ` (capture ${order.capture_id})` : ''} is ${order.status || 'unknown'} after ${detail}${amount}. Finding: ${finding}.`;
    return refundLines ? `${base}\n${refundLines}` : base;
  });
  const text = [
    `${reminder ? 'Reminder: the scheduled' : 'The scheduled'} PayPal reconciliation ${reminder ? 'still finds' : 'found'} ${count} refunded or disputed order${count === 1 ? '' : 's'} whose fulfillment_queue row is not REFUNDED. The buyer's /access/<token> link may still work.`,
    ...lines,
    'For each order, set status REFUNDED and access_revoked true in the fulfillment queue (Postgres fulfillment_queue on Vercel or the local queue file in development; add the row if it is missing), then confirm /access returns 410.',
    'After the finding is handled, stop reminders with: npm run reconcile:refunds -- --resolve <finding>. Marking a finding resolved only stops reminders; it does not revoke access.'
  ].join('\n\n');
  const to = supportAddress(env);
  const result = await sendRefundAlertEmail({ to, subject, text, anchor }, { env, fetchImpl });
  return { to, ...result };
}

function mergeStoredRefundFinding(order, stored) {
  if (order.kind === 'dispute' || !stored) return null;
  const currentItems = Array.isArray(order.refund_items) ? order.refund_items : [];
  const priorItems = Array.isArray(stored.refund_items) ? stored.refund_items : null;
  if (!priorItems) {
    if (currentItems.length || !stored.refund_amount) return null;
    return {
      order: {
        ...order,
        refund_amount: stored.refund_amount,
        refund_currency: stored.refund_currency ?? order.refund_currency
      },
      changed: false
    };
  }
  const items = mergeRefundItems(priorItems, currentItems);
  const totals = totalRefundAmount(items);
  const priorKeys = new Set(priorItems.map((item) => item.key));
  const newItems = currentItems.filter((item) => !priorKeys.has(item.key));
  const changed = newItems.length > 0
    || totals.refund_amount !== stored.refund_amount
    || totals.refund_currency !== stored.refund_currency;
  let eventMs = Date.parse(order.event_at || '');
  for (const item of newItems) {
    const createdMs = Date.parse(item?.created_at || '');
    if (Number.isFinite(createdMs) && (!Number.isFinite(eventMs) || createdMs > eventMs)) eventMs = createdMs;
  }
  const eventAt = Number.isFinite(eventMs) ? new Date(eventMs).toISOString() : order.event_at;
  return { order: { ...order, refund_items: items, ...totals, event_at: eventAt }, changed };
}

function eventTimeMs(order) {
  return Date.parse(order.event_at || '');
}

/** Save a usable event time so a finding without one still gets state. */
function savedFindingEventTime(order, entry, at) {
  if (Number.isFinite(eventTimeMs(order))) return order;
  const storedMs = Date.parse(entry?.last_event_at || '');
  return {
    ...order,
    event_at: Number.isFinite(storedMs) ? entry.last_event_at : at.toISOString()
  };
}

/** True when the saved finding does not yet count the current refunds. */
function hasNewRefund(order, entry) {
  if (!entry || (order.kind || 'refund') === 'dispute') return false;
  const current = Array.isArray(order.refund_items) ? order.refund_items : [];
  if (!current.length) return false;
  if (!Array.isArray(entry.refund_items)) {
    return Boolean(entry.refund_amount) && order.refund_amount !== entry.refund_amount;
  }
  const priorKeys = new Set(entry.refund_items.map((item) => item?.key));
  return current.some((item) => !priorKeys.has(item?.key));
}

async function maybeSendLiveAccessAlert(orders, { env, fetchImpl, store, at, loadedState = null }) {
  const to = supportAddress(env);
  let reminder = false;
  let anchor = null;
  let state = {};
  if (store) {
    const loaded = loadedState || await store.load(at);
    state = loaded?.entries ?? {};
    const stateNowMs = Date.parse(loaded?.now || '') || at.getTime();
    const cooldownMs = alertCooldownMs(env);
    anchor = latestAlertStamp(orders.map((order) => {
      const entry = state[alertFingerprint(order)];
      return entry?.updated_at || entry?.last_event_at;
    }));
    let newEventDue = false;
    let reminderDue = false;
    for (const order of orders) {
      const entry = state[alertFingerprint(order)];
      const eventMs = eventTimeMs(order);
      const lastEventMs = Date.parse(entry?.last_event_at || '');
      // A missing or invalid event time cannot advance. It alerts on first
      // sight, a new refund, or a due reminder, and its first alert time is
      // saved so later runs throttle and keep a stable alert cycle.
      const advanced = Number.isFinite(eventMs)
        && (!Number.isFinite(lastEventMs) || eventMs - lastEventMs >= cooldownMs);
      if (!entry || hasNewRefund(order, entry) || advanced) {
        newEventDue = true;
        continue;
      }
      if (entry.resolved_at) continue;
      const lastAlertMs = Date.parse(entry.updated_at || entry.last_event_at || '');
      if (Number.isFinite(lastAlertMs) && stateNowMs - lastAlertMs >= cooldownMs) reminderDue = true;
    }
    if (!newEventDue && !reminderDue) return { to, ok: true, skipped: 'THROTTLED' };
    reminder = !newEventDue && reminderDue;
  }
  const result = await sendLiveAccessAlert(orders, { env, fetchImpl, reminder, anchor });
  if (result.ok === true && store) {
    const toSave = orders.map((order) => savedFindingEventTime(order, state[alertFingerprint(order)], at));
    if (toSave.length) await store.save(toSave, at);
  }
  return reminder ? { ...result, reminder: true } : result;
}

/**
 * Rebuild unresolved findings stored in state that are no longer in the PayPal
 * lookback window. A stored finding is auto-resolved when its fulfillment queue
 * row is REFUNDED; a resolved finding keeps its state row but stops reminding.
 */
function persistedLiveAccessFindings({ state = {}, entries = [], current = [], fixed = new Set(), settledDisputeIds = new Set() }) {
  const byOrder = new Map();
  const byCapture = new Map();
  for (const entry of entries) {
    const orderId = String(entry?.order_id ?? entry?.id ?? '').trim();
    if (orderId) byOrder.set(orderId, entry);
    const captureId = String(entry?.capture_id ?? '').trim();
    if (captureId) byCapture.set(captureId, entry);
  }
  const currentFingerprints = new Set(current.map(alertFingerprint));
  const kept = [];
  const autoResolve = [];
  const autoResolveSettled = [];
  for (const [fingerprint, stored] of Object.entries(state)) {
    if (!stored) continue;
    let finding = null;
    let queueRow = null;
    if (stored.order_id || fingerprint.startsWith('order:')) {
      const orderId = String(stored.order_id || fingerprint.slice('order:'.length)).trim();
      if (!orderId) continue;
      queueRow = byOrder.get(orderId) || null;
      finding = {
        ...findingDetails(stored),
        order_id: orderId,
        reference_id: null,
        capture_id: queueRow?.capture_id ?? stored.capture_id ?? null,
        status: queueRow ? queueEntryStatus(queueRow) : (stored.status || null),
        kind: stored.kind || 'refund'
      };
    } else if (stored.reference_id || fingerprint.startsWith('reference:')) {
      const referenceId = String(stored.reference_id || fingerprint.slice('reference:'.length)).trim();
      if (!referenceId) continue;
      queueRow = byCapture.get(referenceId) || null;
      finding = {
        ...findingDetails(stored),
        order_id: null,
        reference_id: referenceId,
        capture_id: null,
        status: queueRow ? queueEntryStatus(queueRow) : 'NO_QUEUE_ROW',
        kind: stored.kind || 'refund'
      };
    }
    if (!finding) continue;
    const queueRefunded = queueRow && isRefundedStatus(queueRow.status);
    const queueRestored = queueRow && isRestoredSellerWonDispute(queueRow, finding);
    const settledBeforeRevocation = finding.kind === 'dispute'
      && isSellerFavourOutcome(finding.dispute_outcome)
      && settledDisputeIds.has(String(finding.dispute_id ?? '').trim());
    if (queueRefunded || queueRestored || fixed.has(fingerprint)) {
      if (!stored.resolved_at) autoResolve.push(fingerprint);
      continue;
    }
    if (settledBeforeRevocation) {
      if (!stored.resolved_at) autoResolveSettled.push(fingerprint);
      continue;
    }
    finding.event_at = stored.last_event_at || null;
    if (currentFingerprints.has(fingerprint) || stored.resolved_at) continue;
    kept.push(finding);
  }
  return { kept, autoResolve, autoResolveSettled };
}

/**
 * Independent check for a fully stopped schedule. The reconciliation job can
 * only report a gap on its next successful scan; this check reads the stored
 * last success time and emails support when it is missing or too old.
 */
export async function checkRefundReconciliationWatchdog({
  env = process.env,
  queueFile = null,
  client = null,
  now = new Date(),
  fetchImpl = globalThis.fetch
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const store = await openAlertStateStore({ env, queueFile, client });
  const runCheck = async () => {
    const loaded = await store.loadRunState(at);
    const nowMs = Date.parse(loaded?.now || '') || at.getTime();
    const lastMs = Date.parse(loaded?.lastSuccessAt || '');
    const limitMs = missedRunMs(env);
    const gapMs = Number.isFinite(lastMs) ? nowMs - lastMs : null;
    const stale = !Number.isFinite(lastMs) || gapMs > limitMs;
    if (!stale) {
      return { stale: false, last_success_at: loaded.lastSuccessAt, gap_ms: gapMs, alert: null };
    }
    if (store?.scanLockActive && await store.scanLockActive()) {
      // A scan is still working. A slow scan is not a stopped schedule, so do
      // not send a false 'not running' email or mark the outage as alerted.
      return {
        stale: false,
        skipped: 'SCAN_ACTIVE',
        last_success_at: loaded.lastSuccessAt,
        gap_ms: gapMs,
        alert: null
      };
    }

    // One outage gets one email per cooldown, not one every 30 minutes.
    const lastAlertMs = Date.parse(loaded?.lastAlertAt || '');
    if (Number.isFinite(lastAlertMs) && nowMs - lastAlertMs < alertCooldownMs(env)) {
      return {
        stale: true,
        last_success_at: loaded.lastSuccessAt,
        gap_ms: gapMs,
        alert: { ok: true, skipped: 'THROTTLED' }
      };
    }

    const reason = Number.isFinite(lastMs)
      ? `The last successful scan was ${formatGap(gapMs)} ago (${loaded.lastSuccessAt}), longer than the ${formatGap(limitMs)} limit.`
      : 'No successful scan is recorded.';
    const subject = 'ACTION REQUIRED: scheduled refund reconciliation is not running';
    const text = [
      'The independent refund reconciliation check found that the scheduled job has stopped running.',
      reason,
      'Check the Swarm Tick schedule and recent workflow runs. Refunds and disputes are not being checked, so a refunded order may still answer /access/<token>.',
      'After the schedule is fixed, run the reconciliation with a larger --lookback-days value to cover the missing period.'
    ].join('\n\n');
    const to = supportAddress(env);
    const result = await sendRefundAlertEmail(
      {
        to,
        subject,
        text,
        anchor: loaded?.lastAlertAnchorAt || loaded?.lastAlertAt || null,
        idempotencyText: 'refund reconciliation watchdog'
      },
      { env, fetchImpl }
    );
    if (result.ok === true) await store.saveWatchdogAlert(at);
    return {
      stale: true,
      last_success_at: loaded.lastSuccessAt,
      gap_ms: gapMs,
      alert: { to, ...result }
    };
  };

  if (store?.withRunLock) {
    const result = await store.withRunLock(runCheck, RUN_WATCHDOG_LOCK_KEY);
    if (!result.locked) {
      return { stale: false, skipped: 'LOCKED', last_success_at: null, gap_ms: null, alert: null };
    }
    return result.value;
  }
  return runCheck();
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
  catchUpMaxDays = 90,
  alertSupport = true,
  fetchImpl = globalThis.fetch
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const safeCatchUpMaxDays = Number.isFinite(Number(catchUpMaxDays)) && Number(catchUpMaxDays) > 0
    ? Number(catchUpMaxDays)
    : 90;

  let queueEntries = entries;
  let queueSource = 'injected';
  let alertStateStore = null;
  let queue = null;
  if (!Array.isArray(queueEntries)) {
    const loadedQueue = await loadFulfillmentQueueEntries({ env, queueFile, client });
    queueEntries = loadedQueue.entries;
    queueSource = loadedQueue.source;
    alertStateStore = loadedQueue.alertStateStore;
    queue = loadedQueue.queue;
  }
  const runScan = async () => {
    const alertState = alertStateStore ? await alertStateStore.load(at) : null;
    // Postgres run state uses the database clock for last_success_at, the gap
    // check and the watchdog, so compare all of them on that one clock.
    const clockMs = Date.parse(alertState?.now || '') || at.getTime();
    const clockAt = new Date(clockMs);

    // Scan from before the last successful run when it is older than the
    // lookback window, so refunds in the gap are not missed. Add one day of
    // overlap because PayPal can record a refund with a delay. The scan is
    // capped at catchUpMaxDays days so a very long gap cannot make one run huge.
    const lastSuccessMs = alertState?.lastSuccessAt ? Date.parse(alertState.lastSuccessAt) : NaN;
    const gapDays = Number.isFinite(lastSuccessMs) ? (clockMs - lastSuccessMs) / 86400000 : 0;
    const effectiveLookbackDays = Math.max(
      Number(lookbackDays),
      Math.min(safeCatchUpMaxDays, gapDays + 1)
    );
    const from = new Date(clockMs - effectiveLookbackDays * 86400000);

    const loaded = await loadPayPalRefundAndDisputeReferences({ paypal, from, to: clockAt });

    // A seller-won resolution that arrived before any revocation was saved as
    // NOT_REVOKED, so the queue row has no restore marker. Skip those disputes.
    const settledDisputeIds = new Set();
    const sellerWonDisputeIds = new Set(
      loaded.disputes
        .filter((row) => row.kind === 'dispute' && isSellerFavourOutcome(row.dispute_outcome))
        .map((row) => row.dispute_id)
        .filter(Boolean)
    );
    for (const disputeId of sellerWonDisputeIds) {
      let outcome = null;
      try {
        outcome = await getSavedWebhookEventOutcome(`dispute_resolved:${disputeId}`, {
          env,
          client: client ? connectionScopedClient(client) : null,
          queueFile
        });
      } catch (error) {
        process.stderr.write(
          `FINDING PAYPAL_WEBHOOK_OUTCOME_CHECK_FAILED [warning] Could not read saved outcome for dispute ${disputeId}: ` +
          `${error?.message ?? error}.\n`
        );
      }
      if (outcome === 'RESTORED' || outcome === 'NOT_REVOKED') settledDisputeIds.add(disputeId);
    }
    // If a saved seller-won outcome changed and no longer settles the dispute,
    // reopen any finding that was auto-resolved only for that reason.
    if (alertStateStore && alertState?.entries) {
      for (const [fingerprint, stored] of Object.entries(alertState.entries)) {
        if (!stored?.resolved_at || stored.resolved_reason !== 'settled_before_revocation') continue;
        if (stored.kind !== 'dispute' || !isSellerFavourOutcome(stored.dispute_outcome)) continue;
        const disputeId = String(stored.dispute_id ?? '').trim();
        if (!disputeId || !sellerWonDisputeIds.has(disputeId) || settledDisputeIds.has(disputeId)) continue;
        const reopened = await alertStateStore.reopen(fingerprint, clockAt);
        const entry = alertState.entries[fingerprint];
        if (entry && reopened) {
          entry.resolved_at = null;
          entry.resolved_reason = null;
          entry.updated_at = reopened.reopened_at;
        }
      }
    }

    const references = [...loaded.refunds, ...loaded.disputes].filter(
      (row) => !(row.kind === 'dispute' && settledDisputeIds.has(row.dispute_id))
    );
    const found = findRefundedOrdersWithLiveAccess({
      references,
      entries: queueEntries
    });

    // Merge saved refunds before the auto-revoke check so several partial refunds
    // across scan windows count against the order price as one total.
    const foundEntries = found.live_access.map((order) => {
      const merged = mergeStoredRefundFinding(order, alertState?.entries?.[alertFingerprint(order)]);
      return merged ?? { order, changed: false };
    });
    const foundLive = foundEntries.map((entry) => entry.order);

    const autoRevoked = [];
    const autoRevokeFailures = [];
    const revokedFindings = new Set();
    const openDisputeReferences = new Set(
      loaded.disputes.filter((row) => row.dispute_open).map((row) => row.reference_id)
    );
    const revocable = queue
      ? foundLive.filter((order) => canAutoRevoke(order, openDisputeReferences))
      : [];
    for (const order of revocable) {
      const result = await revokeConfirmedOrder(order, { queue, at: clockAt });
      if (result.revoked) {
        revokedFindings.add(alertFingerprint(order));
        autoRevoked.push({
          order_id: order.order_id,
          kind: order.kind || 'refund',
          refund_id: order.refund_id || null,
          dispute_id: order.dispute_id || null,
          status: 'REFUNDED',
          access_blocked: result.access_blocked,
          revoked_at: result.revoked_at,
          changed: result.changed
        });
      } else {
        autoRevokeFailures.push({
          order_id: order.order_id,
          kind: order.kind || 'refund',
          refund_id: order.refund_id || null,
          dispute_id: order.dispute_id || null,
          error: result.reason
        });
      }
    }
    const currentEntries = foundEntries.filter((entry) => !revokedFindings.has(alertFingerprint(entry.order)));
    const currentWithHistory = currentEntries.map((entry) => entry.order);
    const refundUpdates = currentEntries.filter((entry) => entry.changed).map((entry) => entry.order);
    const persisted = persistedLiveAccessFindings({
      state: alertState?.entries ?? {},
      entries: queueEntries,
      current: currentWithHistory,
      fixed: revokedFindings,
      settledDisputeIds
    });
    if (alertStateStore && persisted.autoResolve.length) {
      for (const fingerprint of persisted.autoResolve) {
        await alertStateStore.markResolved(fingerprint, clockAt);
      }
    }
    if (alertStateStore && persisted.autoResolveSettled?.length) {
      for (const fingerprint of persisted.autoResolveSettled) {
        await alertStateStore.markResolved(fingerprint, clockAt, 'settled_before_revocation');
      }
    }
    const liveAccess = [...currentWithHistory, ...persisted.kept];
    const alert = alertSupport && liveAccess.length
      ? await maybeSendLiveAccessAlert(liveAccess, {
        env,
        fetchImpl,
        store: alertStateStore,
        at: clockAt,
        loadedState: alertState
      })
      : null;
    // A sent alert already saved the merged details. A throttled alert still
    // keeps the merged total, and a failed alert leaves the old details so the
    // next run sees the new refund and retries with the new total.
    if (alertSupport && alertStateStore && refundUpdates.length && alert?.skipped === 'THROTTLED') {
      await alertStateStore.updateDetails(refundUpdates);
    }

    let stuckWebhookEvents = [];
    try {
      stuckWebhookEvents = await listStuckPayPalWebhookEvents({
        env,
        client: client ? connectionScopedClient(client) : null,
        queueFile,
        now: clockAt
      });
    } catch (error) {
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_STUCK_CHECK_FAILED [warning] Could not read stuck PayPal webhook claims: ` +
        `${error?.message ?? error}.\n`
      );
    }
    const stuckWebhookAlert = alertSupport && stuckWebhookEvents.length
      ? await maybeSendStuckWebhookAlert(stuckWebhookEvents, {
        env,
        fetchImpl,
        store: alertStateStore,
        at: clockAt,
        loadedState: alertState
      })
      : null;

    let reclaimedWebhookEvents = [];
    try {
      reclaimedWebhookEvents = await reclaimExpiredPayPalWebhookClaims({
        env,
        client: client ? connectionScopedClient(client) : null,
        queueFile,
        now: clockAt
      });
    } catch (error) {
      process.stderr.write(
        `FINDING PAYPAL_WEBHOOK_RECLAIM_FAILED [warning] Could not reclaim expired PayPal webhook claims: ` +
        `${error?.message ?? error}.\n`
      );
    }

    const runHealth = assessRunHealth({
      lastSuccessAt: alertState?.lastSuccessAt || null,
      at: clockAt,
      scanWindowDays: effectiveLookbackDays,
      env
    });
    runHealth.alert = null;
    const scanFailures = [
      ...loaded.errors,
      ...loaded.skippedDisputes.map((item) => ({
        source: 'disputes',
        error: `dispute ${item.dispute_id}: ${item.error}`
      }))
    ];
    const scanErrorAlert = alertSupport && scanFailures.length
      ? await maybeSendScanFailureAlert(scanFailures, {
        env,
        fetchImpl,
        store: alertStateStore,
        at: clockAt,
        loadedState: alertState
      })
      : null;
    if (alertSupport && alertStateStore && !loaded.errors.length) {
      const saveRun = (options = {}) => alertStateStore.saveRun(clockAt, {
        clearScanFailureAlerts: !scanFailures.length,
        ...options
      });
      const gapProblem = runHealth.missed_run || runHealth.gap_exceeds_lookback;
      if (gapProblem) {
        if (alertState?.lastAlertAt) {
          // The watchdog already emailed support about this outage. A successful
          // scan clears its alert time, so a set value belongs to this gap.
          runHealth.alert = { ok: true, skipped: 'ALREADY_ALERTED' };
          await saveRun();
        } else {
          const runAlert = await sendRunHealthAlert(runHealth, {
            env,
            fetchImpl,
            anchor: alertState?.runHealthAnchorAt
          });
          runHealth.alert = runAlert;
          if (runAlert.ok === true) await saveRun({ runHealthAlertSent: true });
        }
      } else {
        await saveRun();
      }
    }

    return {
      at: clockAt.toISOString(),
      window: { from: from.toISOString(), to: clockAt.toISOString() },
      queue: queueSource,
      scanned_refunds: loaded.refunds.length,
      scanned_disputes: loaded.disputes.length,
      skipped_disputes: loaded.skippedDisputes,
      live_access_count: liveAccess.length,
      live_access: liveAccess,
      already_revoked_count: found.already_revoked_count,
      auto_revoked_count: autoRevoked.length,
      auto_revoked: autoRevoked,
      auto_revoke_failed_count: autoRevokeFailures.length,
      auto_revoke_failures: autoRevokeFailures,
      alert,
      scan_error_alert: scanErrorAlert,
      stuck_webhook_event_count: stuckWebhookEvents.length,
      stuck_webhook_events: stuckWebhookEvents,
      stuck_webhook_alert: stuckWebhookAlert,
      reclaimed_webhook_event_count: reclaimedWebhookEvents.length,
      reclaimed_webhook_events: reclaimedWebhookEvents,
      run_health: runHealth,
      errors: loaded.errors
    };
  };

  if (alertStateStore?.withRunLock) {
    const result = await alertStateStore.withRunLock(runScan);
    if (!result.locked) {
      return {
        at: at.toISOString(),
        window: null,
        queue: queueSource,
        skipped: 'LOCKED',
        scanned_refunds: 0,
        scanned_disputes: 0,
        skipped_disputes: [],
        live_access_count: 0,
        live_access: [],
        already_revoked_count: 0,
        auto_revoked_count: 0,
        auto_revoked: [],
        auto_revoke_failed_count: 0,
        auto_revoke_failures: [],
        alert: null,
        scan_error_alert: null,
        stuck_webhook_event_count: 0,
        stuck_webhook_events: [],
        stuck_webhook_alert: null,
        reclaimed_webhook_event_count: 0,
        reclaimed_webhook_events: [],
        run_health: null,
        errors: []
      };
    }
    return result.value;
  }
  return runScan();
}

export default reconcileRefundedAccess;
