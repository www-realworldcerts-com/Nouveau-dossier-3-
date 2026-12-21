import { capturedOrderDetails, DEFAULT_SUPPORT_EMAIL, escapeHtml, sendResendEmail } from './fulfillment-service.mjs';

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

function revocationFailureAlert({ orderId, captureId, refundId, productName, amount, currency, reason, error }) {
  const amountText = amount != null && Number.isFinite(Number(amount))
    ? `${String(currency || 'USD').toUpperCase()} ${Number(amount).toFixed(2)}`
    : null;
  const subject = `ACTION REQUIRED: refunded order ${orderId} was not revoked`;
  const text = [
    `Refund ${refundId || '(no refund id)'} succeeded for order ${orderId}, but the revocation record could not be written. The buyer can still open /access/<token>.`,
    `Revoke order ${orderId} by hand: set status REFUNDED and access_revoked true for this order in the fulfillment queue (Postgres fulfillment_queue on Vercel or the local queue file in development), then confirm /access returns 410.`,
    `Capture: ${captureId}`,
    productName ? `Product: ${productName}` : null,
    amountText ? `Amount: ${amountText}` : null,
    `Refund reason: ${reason}`,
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
  reason = 'customer_request'
} = {}) {
  const details = capturedOrderDetails(order);
  if (!details.orderId || !details.captureId) {
    return { ok: false, refunded: false, reason: 'NO_CAPTURE', details };
  }

  const purchased = purchaseTime(order, { purchasedAt, createdAt });
  const referenceNow = asDate(now) || new Date();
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

  const productName = product?.name || details.productName || 'Paid order';
  let email;
  if (details.payerEmail) {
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
  } else {
    email = { ok: false, reason: 'MISSING_PAYER_EMAIL' };
  }

  const revokedAt = referenceNow.toISOString();
  const queueWrite = await enqueue(queue, {
    id: details.orderId,
    capture_id: details.captureId,
    product: productName,
    customer_email: details.payerEmail,
    revenue: details.amount,
    currency: details.currency,
    status: 'REFUNDED',
    access_revoked: true,
    revoked_at: revokedAt,
    action_required: email.ok ? null : 'Refund done; send refund confirmation manually',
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
    revocationAlert = await sendResendEmail(
      {
        to: supportEmail,
        ...revocationFailureAlert({
          orderId: details.orderId,
          captureId: details.captureId,
          refundId: refundResult.id ?? null,
          productName,
          amount: details.amount,
          currency: details.currency,
          reason,
          error
        })
      },
      { fetchImpl, apiKey: emailApiKey, from: emailFrom }
    );
  }

  return {
    ok: true,
    refunded: true,
    reason: 'REFUNDED',
    details,
    captureId: details.captureId,
    orderId: details.orderId,
    refund: refundResult,
    refundId: refundResult.id ?? null,
    access_revoked: accessRevoked,
    access_revoked_at: accessRevoked ? revokedAt : null,
    action_required: actionRequired,
    revocation_alert: revocationAlert,
    email,
    queue: queueWrite.result
  };
}

export default refundPaidOrder;