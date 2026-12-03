/**
 * The amount PayPal stated and its currency, or nulls when it stated neither.
 *
 * A stated zero, negative or unusable amount is preserved, not nulled: null
 * means "no amount stated" to the ledger, which reverses the whole capture. A
 * provider-stated zero or negative refund would then cancel a payout nobody
 * returned, so it has to reach the ledger's refusal instead.
 */
function readAmount(amount) {
  const raw = amount?.value;
  const stated = raw != null && String(raw).trim() !== "";
  const value = Number(raw);
  return {
    value: stated ? (Number.isFinite(value) ? value : String(raw)) : null,
    currency: amount?.currency_code || amount?.currency || null
  };
}

/** A refund's `up` link is the capture it takes money back from. */
function captureFromLinks(links) {
  const up = Array.isArray(links) ? links.find((link) => link?.rel === "up") : null;
  return String(up?.href ?? "").split("/").filter(Boolean).pop() || null;
}

/**
 * The transactions a dispute names, each with its own capture.
 *
 * A fresh dispute may not list them yet and falls back to the single
 * transaction id on the dispute itself. Two entries naming one capture are one
 * reversal, not two.
 */
function disputedTransactions(resource) {
  const listed = Array.isArray(resource?.disputed_transactions) ? resource.disputed_transactions : [];
  const transactions = [];
  const seen = new Set();
  for (const transaction of listed) {
    const captureId = String(transaction?.seller_transaction_id ?? "").trim();
    if (!captureId || seen.has(captureId)) continue;
    seen.add(captureId);
    transactions.push({ captureId, transaction });
  }
  if (transactions.length) return transactions;
  const captureId = String(resource?.seller_transaction_id ?? "").trim();
  return captureId ? [{ captureId, transaction: null }] : [];
}

/**
 * One reversal per transaction a dispute covers, never only the first.
 *
 * The dispute total cannot be split across several captures, so with more than
 * one transaction each reversal is keyed and named by its own capture, and the
 * amount comes from the transaction itself (or the ledger's whole capture when
 * it states none). A single-transaction dispute keeps its old event id and the
 * dispute's own amount, so a replay still finds the row it already wrote.
 */
function disputeReversals(resource, { type, externalPrefix, eventId = null }) {
  const transactions = disputedTransactions(resource);
  const multi = transactions.length > 1;
  const disputeId = resource?.dispute_id ?? null;
  return transactions.map(({ captureId, transaction }) => {
    const amount = multi
      ? readAmount(transaction?.seller_amount)
      : readAmount(resource?.dispute_amount ?? transaction?.seller_amount);
    return {
      type,
      captureId,
      externalId: multi
        ? `${externalPrefix}_${disputeId ?? eventId ?? ""}_${captureId}`
        : `${externalPrefix}_${disputeId ?? eventId ?? ""}`,
      ...amount,
      metadata: {
        paypal_dispute_id: disputeId,
        // The dispute id alone is one key for every transaction it covers, so
        // a multi-transaction dispute also names the transaction its line is
        // about and the unmatched log keeps one line per capture.
        ...(multi ? { paypal_dispute_transaction_id: captureId } : {})
      }
    };
  });
}

/** What a reversal event takes money back from, or null for other events. */
function reversalSubject(evt) {
  const resource = evt?.resource ?? null;

  if (evt?.event_type === "PAYMENT.CAPTURE.REFUNDED") {
    const refundId = resource?.id ?? null;
    return {
      type: "refunded",
      captureId: captureFromLinks(resource?.links),
      externalId: `REFUND_${refundId ?? evt.id ?? ""}`,
      ...readAmount(resource?.amount),
      metadata: { paypal_refund_id: refundId }
    };
  }

  // PayPal denied or failed the refund: no money went back, so a return that
  // was already recorded must be restored, never subtracted twice.
  if (evt?.event_type === "PAYMENT.CAPTURE.REFUND.DENIED" ||
      evt?.event_type === "PAYMENT.CAPTURE.REFUND.FAILED") {
    const refundId = resource?.id ?? null;
    const denied = evt.event_type === "PAYMENT.CAPTURE.REFUND.DENIED";
    return {
      type: denied ? "refund_denied" : "refund_failed",
      captureId: captureFromLinks(resource?.links),
      // A different id from the return's own row, so the correction gets its
      // own ledger file instead of overwriting the return it cancels.
      externalId: `${denied ? "REFUND_DENIED" : "REFUND_FAILED"}_${refundId ?? evt.id ?? ""}`,
      ...readAmount(resource?.amount),
      metadata: { paypal_refund_id: refundId }
    };
  }

  if (evt?.event_type === "PAYMENT.CAPTURE.REVERSED") {
    return {
      type: "reversed",
      captureId: resource?.id ?? null,
      externalId: `REVERSAL_${resource?.id ?? ""}`,
      ...readAmount(resource?.amount),
      metadata: {}
    };
  }

  if (evt?.event_type === "CUSTOMER.DISPUTE.CREATED") {
    // A dispute can cover several transactions, and each one is money taken
    // back from its own capture: only the first was reversed, so the rest
    // stayed counted as revenue the buyer took back.
    return disputeReversals(resource, {
      type: "disputed",
      externalPrefix: "DISPUTE",
      eventId: evt.id
    });
  }

  // A dispute resolved in the seller's favour means the money stayed with us:
  // the negative row written at dispute creation is restored. A buyer-favours
  // resolution leaves that row in place, which is what it is for.
  if (evt?.event_type === "CUSTOMER.DISPUTE.RESOLVED") {
    const outcome = String(resource?.dispute_outcome?.outcome_code ?? "").toUpperCase();
    if (outcome !== "RESOLVED_SELLER_FAVOURS") return null;
    // A won dispute restores every return it had subtracted, one per
    // transaction, not only the first.
    return disputeReversals(resource, {
      type: "dispute_won",
      externalPrefix: "DISPUTE_WON",
      eventId: evt.id
    });
  }

  return null;
}

/**
 * Map a refund, reversal or dispute to every capture it takes money back from.
 * Returns an empty list for every other event, and one entry per transaction
 * when a dispute covers several. `amount` is null when the provider did not
 * state one, so the ledger can reverse the original capture amount instead.
 */
export function mapPayPalWebhookToRevenueReversals(evt, { defaultCurrency = "USD" } = {}) {
  const subject = evt && typeof evt === "object" ? reversalSubject(evt) : null;
  const subjects = Array.isArray(subject) ? subject : subject ? [subject] : [];

  return subjects.filter(one => one?.captureId).map(one => ({
    type: one.type,
    amount: one.value,
    currency: String(one.currency || defaultCurrency).toUpperCase(),
    occurredAt: evt.create_time ?? new Date().toISOString(),
    source: "paypal",
    externalId: one.externalId,
    original_capture_id: String(one.captureId),
    metadata: {
      paypal_event_type: evt.event_type ?? null,
      paypal_event_id: evt.id ?? null,
      ...one.metadata
    }
  }));
}

/**
 * The first reversal of an event that covers several transactions.
 *
 * The ledger path uses the plural so no transaction is left counted as
 * revenue; this stays for a caller that handles one reversal.
 */
export function mapPayPalWebhookToRevenueReversal(evt, options = {}) {
  return mapPayPalWebhookToRevenueReversals(evt, options)[0] ?? null;
}

export function mapPayPalWebhookToRevenueEvent(evt, { defaultCurrency = "USD" } = {}) {
  if (evt?.event_type !== "PAYMENT.CAPTURE.COMPLETED") return null;

  const resource = evt.resource ?? null;
  const amount = readAmount(resource?.amount);
  if (!amount.value) return null;

  const externalId = evt.id ?? resource?.id ?? null;
  if (!externalId) return null;

  return {
    amount: amount.value,
    currency: (amount.currency ?? defaultCurrency) || defaultCurrency,
    occurredAt: evt.create_time ?? new Date().toISOString(),
    source: "paypal",
    externalId,
    metadata: {
      kind: "client_to_owner",
      paypal_event_type: evt.event_type ?? null,
      paypal_capture_id: resource?.id ?? null,
      paypal_status: resource?.status ?? null,
      paypal_custom_id: resource?.custom_id ?? null,
      paypal_invoice_id: resource?.invoice_id ?? null
    }
  };
}
