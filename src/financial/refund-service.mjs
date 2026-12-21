import { capturedOrderDetails } from './fulfillment-service.mjs';

function asDate(value) {
  if (value instanceof Date) return value;
  if (value == null) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isWithinRefundWindow(purchasedAt, now = new Date()) {
  const purchased = asDate(purchasedAt);
  if (!purchased) return true;
  const ageMs = new Date(now).getTime() - purchased.getTime();
  if (ageMs < 0) return false;
  return ageMs <= 7 * 24 * 60 * 60 * 1000;
}

function purchaseTime(order, options = {}) {
  const candidates = [
    options.purchasedAt,
    options.createdAt,
    order?.purchased_at,
    order?.created_at,
    order?.create_time,
    order?.createdAt,
    order?.purchase_units?.[0]?.create_time,
    order?.purchase_units?.[0]?.payments?.captures?.[0]?.create_time
  ];
  for (const c of candidates) {
    const d = asDate(c);
    if (d) return d;
  }
  return null;
}

async function callLedgerRefund(ledger, details, refundResult) {
  if (!ledger) return;
  for (const name of ['refund', 'applyRefund', 'recordRefund', 'reverse']) {
    if (typeof ledger[name] === 'function') {
      try {
        await ledger[name]({ orderId: details.orderId, captureId: details.captureId, amount: details.amount, currency: details.currency, refundId: refundResult?.id ?? null });
      } catch {
        // The PayPal webhook remains the source of truth for revenue reversal.
      }
      return;
    }
  }
}

async function enqueue(queue, entry) {
  try { return await queue(entry); } catch { return null; }
}

export async function refundPaidOrder({
  order,
  product = null,
  ledger = null,
  queue = null,
  refundImpl,
  now = new Date(),
  purchasedAt = null,
  createdAt = null,
  reason = 'customer_request'
} = {}) {
  const details = capturedOrderDetails(order);
  if (!details.orderId || !details.captureId) {
    return { ok: false, refunded: false, reason: 'NO_CAPTURE', details };
  }

  const purchased = purchaseTime(order, { purchasedAt, createdAt });
  const referenceNow = asDate(now) || new Date();
  const within = isWithinRefundWindow(purchased || referenceNow, referenceNow);
  if (!within) {
    return { ok: false, refunded: false, reason: 'OUTSIDE_REFUND_WINDOW', details };
  }

  if (typeof refundImpl !== 'function') {
    return { ok: false, refunded: false, reason: 'NO_REFUND_IMPLEMENTATION', details };
  }

  let refundResult;
  try {
    refundResult = await refundImpl(details.captureId, details.amount, details.currency);
  } catch (error) {
    refundResult = { ok: false, reason: 'REFUND_FAILED', error: error?.message ?? String(error) };
  }
  if (!refundResult || refundResult.ok !== true) {
    return { ok: false, refunded: false, reason: refundResult?.reason || 'REFUND_FAILED', details, refund: refundResult ?? null };
  }

  await callLedgerRefund(ledger, details, refundResult);

  const productName = product?.name || details.productName || 'Paid order';
  const queued = queue ? await enqueue(queue, {
    id: details.orderId,
    capture_id: details.captureId,
    product: productName,
    customer_email: details.payerEmail,
    revenue: details.amount,
    currency: details.currency,
    status: 'REFUNDED',
    action_required: null,
    reason,
    refund_id: refundResult.id ?? null
  }) : null;

  return { ok: true, refunded: true, reason: 'REFUNDED', details, captureId: details.captureId, orderId: details.orderId, refund: refundResult, refundId: refundResult.id ?? null, queue: queued };
}

export default refundPaidOrder;