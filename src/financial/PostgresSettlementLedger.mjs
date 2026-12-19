import { withPostgresTransaction } from '../data/postgres-store.mjs';

function toCents(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100);
}

function detailsOf(row) {
  return row?.details && typeof row.details === 'object' ? row.details : {};
}

function iso(value) {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function transactionFromRow(row) {
  const details = detailsOf(row);
  return {
    id: row.entry_key,
    timestamp: iso(row.created_at),
    channel: row.channel,
    amount: Number(row.amount_cents || 0) / 100,
    status: row.status,
    details
  };
}

async function availableCents(query, currency) {
  const result = await query(
    `SELECT COALESCE(SUM(CASE WHEN channel = 'REVENUE_PAYPAL' THEN amount_cents WHEN channel = 'FULFILLMENT' THEN -amount_cents ELSE 0 END), 0)::bigint AS available_cents
       FROM ledger_entries
      WHERE status = 'COMPLETED' AND currency = $1`,
    [currency]
  );
  return Number(result?.rows?.[0]?.available_cents ?? 0);
}

export function createPostgresSettlementLedger({ client }) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('createPostgresSettlementLedger requires a client with query()');
  }

  async function prepayFulfillment({ orderId, revenueAmount, currency = 'USD', costCents = 0, productId = null, captureId = null, now = new Date() } = {}) {
    const orderKey = String(orderId || '').trim();
    if (!orderKey) throw new Error('prepayFulfillment requires an orderId');
    const resolvedCaptureId = captureId ?? null;
    const targetCurrency = String(currency || 'USD').toUpperCase();
    const requestedCost = Math.max(0, Math.round(Number(costCents) || 0));
    const stamp = new Date(now).toISOString();

    return withPostgresTransaction(client, async (conn) => {
      const query = (text, params) => conn.query(text, params);
      await query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ledger:${targetCurrency}`]);
      const ensureQueueRow = async () => {
        await query(
          `INSERT INTO fulfillment_queue (order_id, capture_id, status, payload, created_at, updated_at)
           VALUES ($1, $2, 'PENDING_DELIVERY', $3::jsonb, $4::timestamptz, $4::timestamptz)
           ON CONFLICT (order_id) DO NOTHING`,
          [orderKey, resolvedCaptureId, JSON.stringify({ order_id: orderKey, capture_id: resolvedCaptureId, status: 'PENDING_DELIVERY', timestamp: stamp }), stamp]
        );
      };

      const existing = await query(
        `SELECT * FROM ledger_entries WHERE order_id = $1 AND kind = $2 LIMIT 1`,
        [orderKey, 'fulfillment_prepayment']
      );
      if (existing?.rows?.[0]) {
        const row = existing.rows[0];
        const transaction = transactionFromRow(row);
        const currentAvailable = await availableCents(query, targetCurrency);
        const rowDetails = detailsOf(row);
        await ensureQueueRow();
        return {
          ok: true,
          duplicate: true,
          availableCents: currentAvailable,
          costCents: Math.round(Number(transaction.amount || 0) * 100),
          revenueCents: toCents(rowDetails.revenue_amount),
          emailStatus: rowDetails.email_status || null,
          emailId: rowDetails.email_id || null,
          transaction
        };
      }

      const revenueCents = toCents(revenueAmount);
      if (revenueCents <= 0) {
        const currentAvailable = await availableCents(query, targetCurrency);
        return {
          ok: false,
          reason: 'INVALID_CAPTURED_REVENUE',
          availableCents: currentAvailable,
          costCents: requestedCost
        };
      }

      await query(
        `INSERT INTO ledger_entries (entry_key, order_id, channel, kind, amount_cents, currency, status, details, created_at, updated_at)
         VALUES ($1, $2, 'REVENUE_PAYPAL', 'order_revenue', $3, $4, 'COMPLETED', $5::jsonb, $6::timestamptz, $6::timestamptz)
         ON CONFLICT (entry_key) DO NOTHING`,
        [`rev_${orderKey}`, orderKey, revenueCents, targetCurrency, JSON.stringify({
          kind: 'order_revenue',
          order_id: orderKey,
          currency: targetCurrency,
          product_id: productId || null
        }), stamp]
      );

      const currentAvailable = await availableCents(query, targetCurrency);
      if (requestedCost > currentAvailable) {
        return {
          ok: false,
          reason: 'INSUFFICIENT_SWARM_REVENUE',
          availableCents: currentAvailable,
          costCents: requestedCost,
          currency: targetCurrency
        };
      }

      const costDetails = {
        kind: 'fulfillment_prepayment',
        order_id: orderKey,
        currency: targetCurrency,
        product_id: productId || null,
        prepaid_by: 'swarm',
        funding_source: 'swarm_revenue',
        revenue_transaction_id: `rev_${orderKey}`,
        revenue_amount: revenueCents / 100
      };
      const inserted = await query(
        `INSERT INTO ledger_entries (entry_key, order_id, channel, kind, amount_cents, currency, status, details, created_at, updated_at)
         VALUES ($1, $2, 'FULFILLMENT', 'fulfillment_prepayment', $3, $4, 'COMPLETED', $5::jsonb, $6::timestamptz, $6::timestamptz)
         ON CONFLICT (entry_key) DO NOTHING
         RETURNING *`,
        [`ful_${orderKey}`, orderKey, requestedCost, targetCurrency, JSON.stringify(costDetails), stamp]
      );

      const row = inserted?.rows?.[0];
      if (!row) {
        throw new Error(`fulfillment prepayment for ${orderKey} was not inserted`);
      }

      const transaction = transactionFromRow(row);
      await ensureQueueRow();
      return {
        ok: true,
        duplicate: false,
        availableCents: currentAvailable - requestedCost,
        costCents: requestedCost,
        revenueCents,
        currency: targetCurrency,
        transaction
      };
    });
  }

  async function markFulfillmentEmail(orderId, { status, emailId = null, reason = null, at = new Date() } = {}) {
    const orderKey = String(orderId || '').trim();
    if (!orderKey) throw new Error('markFulfillmentEmail requires an orderId');
    const stamp = new Date(at).toISOString();
    const result = await client.query(
      `UPDATE ledger_entries
          SET details = details || jsonb_build_object(
                'email_status', $2::text,
                'email_id', $3::text,
                'email_error', $4::text,
                'email_updated_at', $5::text
              ),
              updated_at = now()
        WHERE order_id = $1
          AND kind = $6
      RETURNING *`,
      [orderKey, String(status || '').toLowerCase(), emailId, reason, stamp, 'fulfillment_prepayment']
    );
    if (!result?.rows?.[0]) throw new Error(`No ledger entry for order ${orderKey}`);
    return { ok: true, transaction: transactionFromRow(result.rows[0]) };
  }

  async function getDailyUsage(channel) {
    const result = await client.query(
      `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS cents
         FROM ledger_entries
        WHERE channel = $1
          AND status IN ('COMPLETED', 'IN_TRANSIT')
          AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [String(channel)]
    );
    return Number(result?.rows?.[0]?.cents ?? 0) / 100;
  }

  async function recordTransaction(channel, amount, status, txId, details = {}) {
    const detailsObj = details && typeof details === 'object' ? details : {};
    const entryKey = txId || `tx_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const kind = detailsObj.kind || 'transaction';
    const stamp = new Date().toISOString();
    const orderId = detailsObj.order_id ?? null;
    const result = await client.query(
      `INSERT INTO ledger_entries (entry_key, order_id, channel, kind, amount_cents, currency, status, details, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $9::timestamptz)
       ON CONFLICT (entry_key) DO NOTHING
       RETURNING *`,
      [
        String(entryKey),
        orderId,
        String(channel),
        String(kind),
        toCents(amount),
        String(detailsObj.currency || 'USD').toUpperCase(),
        String(status),
        JSON.stringify(detailsObj),
        stamp
      ]
    );
    const row = result?.rows?.[0] || {
      entry_key: entryKey,
      channel,
      amount_cents: toCents(amount),
      status,
      created_at: stamp,
      details: detailsObj
    };
    return transactionFromRow(row);
  }

  async function queueTransaction(channel, amount, reason) {
    return recordTransaction(channel, amount, 'QUEUED', null, { kind: 'queued', reason });
  }

  return {
    prepayFulfillment,
    markFulfillmentEmail,
    getDailyUsage,
    recordTransaction,
    queueTransaction
  };
}