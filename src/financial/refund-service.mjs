import crypto from 'node:crypto';

import { capturedOrderDetails, DEFAULT_SUPPORT_EMAIL, escapeHtml, sendResendEmail } from './fulfillment-service.mjs';
import { isRefundedStatus } from '../real/fulfillment/PostgresFulfillmentQueue.mjs';

/** Same revocation alert content gets the same Resend key, so a retry is de-duplicated. */
export function refundAlertIdempotencyKey({ to, subject, text }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([to, subject, text]))
    .digest('hex');
}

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

/**
 * A refund already visible on the PayPal order. Running the admin script
 * twice must not send a second refund for the same capture.
 */
function existingPaypalRefund(order) {
  const units = Array.isArray(order?.purchase_units) ? order.purchase_units : [];
  const refunds = units.flatMap((unit) => (Array.isArray(unit?.payments?.refunds) ? unit.payments.refunds : []));
  const refund = refunds.find((item) => !['CANCELLED', 'FAILED'].includes(String(item?.status ?? '').toUpperCase()));
  if (refund) return { id: refund.id ? String(refund.id) : null };
  const captures = units.flatMap((unit) => (Array.isArray(unit?.payments?.captures) ? unit.payments.captures : []));
  const refunded = captures.some((capture) => ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(String(capture?.status ?? '').toUpperCase()));
  return refunded ? { id: null } : null;
}

function duplicateRefundResult({ orderId, details = { orderId }, existingEntry }) {
  const revokedAt = existingEntry?.revoked_at ?? existingEntry?.refunded_at ?? null;
  return {
    ok: true,
    refunded: true,
    duplicate: true,
    reason: 'ALREADY_REFUNDED',
    details,
    captureId: details.captureId ?? existingEntry?.capture_id ?? null,
    orderId,
    refundId: existingEntry?.refund_id ?? null,
    refunded_by: existingEntry?.refunded_by ?? existingEntry?.revoked_by ?? null,
    refunded_at: revokedAt,
    access_revoked: true,
    access_revoked_at: revokedAt,
    action_required: null,
    revocation_alert: null,
    email: null,
    queue: existingEntry
  };
}

async function enqueue(queue, entry) {
  if (typeof queue !== 'function') {
    return { ok: false, result: null, error: new Error('revocation queue is not configured') };
  }
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return { ok: true, result: await queue(entry), error: null };
    } catch (error) {
      // A retry keeps a refunded order from keeping a working access link.
      lastError = error;
    }
  }
  return { ok: false, result: null, error: lastError };
}

export function revocationFailureAlert({
  orderId = null,
  orderIds = [],
  captureId = null,
  captureIds = [],
  refundId = null,
  productName = null,
  amount = null,
  currency = null,
  reason = '',
  error = null,
  eventType = null,
  eventId = null
}) {
  const orderList = [...new Set([orderId, ...orderIds]
    .map((id) => (id == null ? '' : String(id).trim()))
    .filter(Boolean))];
  const captureList = [...new Set([captureId, ...captureIds]
    .map((id) => (id == null ? '' : String(id).trim()))
    .filter(Boolean))];
  const orderText = orderList.join(', ');
  const captureText = captureList.join(', ');
  const amountText = amount != null && Number.isFinite(Number(amount))
    ? `${String(currency || 'USD').toUpperCase()} ${Number(amount).toFixed(2)}`
    : null;
  const fromWebhook = !!eventType;
  const queueStep = 'set status REFUNDED and access_revoked true for this order in the fulfillment queue (Postgres fulfillment_queue on Vercel or the local queue file in development), then confirm /access returns 410.';
  const subject = orderText
    ? `ACTION REQUIRED: refunded order ${orderText} was not revoked`
    : `ACTION REQUIRED: ${fromWebhook ? `${eventType} webhook` : 'refund'} could not revoke the buyer access link`;
  const manualStep = orderText
    ? `Revoke order ${orderText} by hand: ${queueStep}`
    : `Find the order${captureText ? ` for capture ${captureText}` : ''} in PayPal, then revoke it by hand: ${queueStep}`;
  const text = [
    fromWebhook
      ? `A verified PayPal ${eventType} webhook${eventId ? ` (event ${eventId})` : ''} could not write the revocation record${orderList.length ? ` for order ${orderText}` : ''} (${reason || 'unknown reason'}). The buyer can still open /access/<token> unless access is revoked by hand.`
      : `Refund ${refundId || '(no refund id)'} succeeded for order ${orderText}, but the revocation record could not be written. The buyer can still open /access/<token>.`,
    manualStep,
    captureText ? `Capture: ${captureText}` : null,
    fromWebhook ? `Event: ${eventType}${eventId ? ` (${eventId})` : ''}` : null,
    productName ? `Product: ${productName}` : null,
    amountText ? `Amount: ${amountText}` : null,
    fromWebhook ? `Revocation failure: ${reason}` : `Refund reason: ${reason}`,
    error ? `Queue error: ${error}` : null
  ].filter(Boolean).join('\n\n');
  return { subject, text };
}

export function restorationFailureAlert({
  orderIds = [],
  captureIds = [],
  reason = '',
  error = null,
  eventType = null,
  eventId = null,
  disputeId = null
}) {
  const orderList = [...new Set(orderIds.map((id) => (id == null ? '' : String(id).trim())).filter(Boolean))];
  const captureList = [...new Set(captureIds.map((id) => (id == null ? '' : String(id).trim())).filter(Boolean))];
  const orderText = orderList.join(', ');
  const captureText = captureList.join(', ');
  const subject = orderText
    ? `ACTION REQUIRED: dispute-won order ${orderText} was not restored`
    : `ACTION REQUIRED: ${eventType ? `${eventType} webhook` : 'seller-won dispute'} could not restore access`;
  const manualStep = orderText
    ? `Restore order ${orderText} by hand: set status DELIVERED and access_revoked false in the fulfillment queue (Postgres fulfillment_queue on Vercel or the local queue file in development), then confirm /access returns 200.`
    : `Find the order${captureText ? ` for capture ${captureText}` : ''} in PayPal, then restore it by hand: set status DELIVERED and access_revoked false in the fulfillment queue, then confirm /access returns 200.`;
  const text = [
    `A seller-won PayPal dispute${eventId ? ` (event ${eventId})` : ''} could not restore access${orderList.length ? ` for order ${orderText}` : ''} (${reason || 'unknown reason'}). The buyer may still see 410 until access is restored by hand.`,
    manualStep,
    captureText ? `Capture: ${captureText}` : null,
    eventType ? `Event: ${eventType}${eventId ? ` (${eventId})` : ''}` : null,
    disputeId ? `Dispute: ${disputeId}` : null,
    `Restoration failure: ${reason || 'unknown'}`,
    error ? `Queue error: ${error}` : null
  ].filter(Boolean).join('\n\n');
  return { subject, text };
}

function refundConfirmationEmail({ productName, orderId, amount, currency, refundId, supportEmail }) {
  const amountText = amount != null && Number.isFinite(Number(amount))
    ? `${String(currency || 'USD').toUpperCase()} ${Number(amount).toFixed(2)}`
    : null;
  const product = productName || 'your order';
  const processing = 'PayPal is processing the refund. It can take several business days to appear on your statement.';
  const support = supportEmail || DEFAULT_SUPPORT_EMAIL;
  const subject = `Your RealWorldCerts refund is processing: ${product}`;
  const text = [
    `We are processing a refund for ${product}.`,
    amountText ? `Refund amount: ${amountText}` : null,
    `Order: ${orderId}`,
    refundId ? `Refund reference: ${refundId}` : null,
    processing,
    `If you have questions, reply to this email or write to ${support} quoting order ${orderId}.`
  ].filter(Boolean).join('\n\n');
  const html = `<!doctype html><html><body style="margin:0;background:#0b0c10;color:#eaeef2;font-family:system-ui,sans-serif;padding:24px">
<div style="max-width:560px;margin:0 auto;border:1px solid #1e2532;border-radius:12px;background:#0e1118;padding:24px">
<h1 style="font-size:22px;margin:0 0 12px">Your refund is processing</h1>
<p style="line-height:1.6;color:#b8c1cf">We are processing a refund for <strong>${escapeHtml(product)}</strong>${amountText ? ` (${escapeHtml(amountText)})` : ''}.</p>
<p style="line-height:1.6;color:#b8c1cf">${processing}</p>
<p style="margin:24px 0"><a href="mailto:${escapeHtml(support)}?subject=${encodeURIComponent(`Refund question ${orderId}`)}" style="display:inline-block;background:#2f81f7;color:#fff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:700">Email support</a></p>
<p style="font-size:13px;color:#8b949e">Order ${escapeHtml(orderId)}${refundId ? ` &middot; Refund ${escapeHtml(refundId)}` : ''}</p>
</div></body></html>`;
  return { subject, text, html };
}

export async function refundPaidOrder({
  order,
  product = null,
  ledger = null,
  queue = null,
  refundImpl,
  fetchImpl = globalThis.fetch,
  emailApiKey = process.env.RESEND_API_KEY || '',
  emailFrom = process.env.FULFILLMENT_FROM_EMAIL || 'billing@realworldcerts.com',
  supportEmail = process.env.FULFILLMENT_SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL,
  now = new Date(),
  purchasedAt = null,
  createdAt = null,
  reason = 'customer_request',
  actor = null,
  existingEntry = null
} = {}) {
  const details = capturedOrderDetails(order);
  if (!details.orderId || !details.captureId) {
    return { ok: false, refunded: false, reason: 'NO_CAPTURE', details };
  }

  // A second run must stop before it touches PayPal again. The queue row is
  // the revocation record and carries who ran the first refund, when and why.
  if (isRefundedStatus(existingEntry?.status)) {
    return duplicateRefundResult({ orderId: details.orderId, details, existingEntry });
  }

  const referenceNow = asDate(now) || new Date();
  const base = {
    details,
    product,
    queue,
    reason,
    actor,
    referenceNow,
    fetchImpl,
    emailApiKey,
    emailFrom,
    supportEmail,
    existingEntry
  };

  // PayPal may already hold the refund even when the queue row is missing or
  // not updated yet. Do not refund the same capture a second time; still write
  // the revocation record so the buyer's access link stops working.
  const paypalRefund = existingPaypalRefund(order);
  if (paypalRefund) {
    return recordRefund({
      ...base,
      refundResult: { ok: true, id: paypalRefund.id, existing: true },
      duplicate: true
    });
  }

  const purchased = purchaseTime(order, { purchasedAt, createdAt });
  if (!isWithinRefundWindow(purchased || referenceNow, referenceNow)) {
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

  return recordRefund({ ...base, refundResult });
}

async function recordRefund({
  details,
  product,
  queue,
  reason,
  actor,
  referenceNow,
  refundResult,
  duplicate = false,
  fetchImpl,
  emailApiKey,
  emailFrom,
  supportEmail,
  existingEntry = null
}) {
  const productName = product?.name || details.productName || 'Paid order';
  let email = null;
  if (!duplicate && details.payerEmail) {
    const message = refundConfirmationEmail({
      productName,
      orderId: details.orderId,
      amount: details.amount,
      currency: details.currency,
      refundId: refundResult.id ?? null,
      supportEmail
    });
    email = await sendResendEmail(
      { to: details.payerEmail, ...message },
      { fetchImpl, apiKey: emailApiKey, from: emailFrom }
    );
  } else if (!duplicate) {
    email = { ok: false, reason: 'MISSING_PAYER_EMAIL' };
  }

  const revokedAt = referenceNow.toISOString();
  const refundedBy = actor ? String(actor) : null;
  const queueWrite = await enqueue(queue, {
    id: details.orderId,
    capture_id: details.captureId,
    product: productName,
    customer_email: details.payerEmail,
    revenue: details.amount,
    currency: details.currency,
    status: 'REFUNDED',
    access_revoked: true,
    // Keep the marker so a later seller-favour dispute cannot restore access.
    ...(existingEntry?.buyer_favour_won === true ? { buyer_favour_won: true } : {}),
    revoked_at: revokedAt,
    refunded_by: refundedBy,
    refunded_at: revokedAt,
    action_required: email?.ok === false ? 'Refund done; send refund confirmation manually' : null,
    reason,
    refund_id: refundResult.id ?? null,
    email
  });
  const accessRevoked = queueWrite.ok;

  let actionRequired = null;
  let revocationAlert = null;
  if (!accessRevoked) {
    actionRequired = `Refund succeeded but access revocation was not recorded for order ${details.orderId}. Revoke the order by hand: set fulfillment_queue status REFUNDED and access_revoked true, then confirm /access returns 410.`;
    const error = queueWrite.error?.message ?? String(queueWrite.error ?? 'queue write failed');
    process.stderr.write(
      `FINDING ACCESS_NOT_REVOKED [critical] Refund ${refundResult.id ?? details.orderId} succeeded, ` +
      `but order ${details.orderId} was not recorded as revoked (${error}). ${actionRequired}\n`
    );
    const alertMessage = revocationFailureAlert({
      orderId: details.orderId,
      captureId: details.captureId,
      refundId: refundResult.id ?? null,
      productName,
      amount: details.amount,
      currency: details.currency,
      reason,
      error
    });
    revocationAlert = await sendResendEmail(
      {
        to: supportEmail,
        ...alertMessage,
        idempotencyKey: refundAlertIdempotencyKey({ to: supportEmail, ...alertMessage })
      },
      { fetchImpl, apiKey: emailApiKey, from: emailFrom }
    );
  }

  return {
    ok: true,
    refunded: true,
    duplicate,
    reason: duplicate ? 'ALREADY_REFUNDED' : 'REFUNDED',
    details,
    captureId: details.captureId,
    orderId: details.orderId,
    refund: refundResult,
    refundId: refundResult.id ?? null,
    refunded_by: refundedBy,
    refunded_at: revokedAt,
    access_revoked: accessRevoked,
    access_revoked_at: accessRevoked ? revokedAt : null,
    action_required: actionRequired,
    revocation_alert: revocationAlert,
    email,
    queue: queueWrite.result
  };
}

/**
 * Admin refund entry point. It checks the queue row and the PayPal order for an
 * existing refund before it calls PayPal to move money again, and records who
 * ran the refund, when, and why on the REFUNDED queue row.
 */
export async function refundAdminOrder({ orderId, queue, getOrder, refundImpl, ...options } = {}) {
  const id = String(orderId ?? '').trim();
  if (!queue || typeof queue.append !== 'function') {
    return { ok: false, refunded: false, reason: 'QUEUE_UNAVAILABLE', orderId: id };
  }

  let existingEntry;
  try {
    existingEntry = await queue.latest(id);
  } catch (error) {
    return { ok: false, refunded: false, reason: 'QUEUE_READ_FAILED', orderId: id, error: error?.message ?? String(error) };
  }
  if (isRefundedStatus(existingEntry?.status)) {
    return duplicateRefundResult({ orderId: id, existingEntry });
  }

  let order;
  try {
    order = await getOrder(id);
  } catch (error) {
    return { ok: false, refunded: false, reason: 'PAYPAL_ORDER_READ_FAILED', orderId: id, error: error?.message ?? String(error) };
  }

  return refundPaidOrder({
    ...options,
    order,
    refundImpl,
    queue: (entry) => queue.append(entry),
    existingEntry
  });
}

export default refundPaidOrder;