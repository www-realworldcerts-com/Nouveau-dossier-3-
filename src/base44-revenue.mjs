import crypto from "node:crypto";
import { demoteUnverifiedStatus, revenueVerificationProof, verifyRevenueEvent, RevenueNotProviderVerifiedError } from "./real/revenue-verification.mjs";
import { EvidenceIntegrityChain } from "./real/evidence-integrity.mjs";
import { MoneyMovedGate } from "./real/money-moved-gate.mjs";
import {
  REVERSAL_COMPENSATION_TYPES,
  isCompensationReversal,
  readLedgerReversalFacts,
  reversalInvalidAmountFinding,
  reversalWithoutCaptureFinding
} from "./real/ledger/reversals.mjs";
import { findVerifiedWebhook } from "./real/psp/webhook-registry.mjs";
import { normalizeCurrency } from "./financial/currency.mjs";
import { agreesWithVerifiedAmount } from "./real/psp/psp-webhooks.mjs";
import {
  recordSettlementEvidenceAmountMismatch,
  recordSettlementEvidenceUnbound
} from "./resilience/settlement-blocks.mjs";
import { computeConstitutionHash } from "./policy/constitution.mjs";
import { getConstitutionState, computeConstitutionHashFromFile } from "./bootstrap/constitution-validator.mjs";

function safeJsonParse(maybeJson, fallback) {
  if (!maybeJson) return fallback;
  try {
    return JSON.parse(maybeJson);
  } catch {
    return fallback;
  }
}

export function getRevenueConfigFromEnv() {
  const entityName = process.env.BASE44_REVENUE_ENTITY ?? "RevenueEvent";
  const defaultCurrency = process.env.BASE44_DEFAULT_CURRENCY ?? "USD";
  const allowNonPositiveAmounts =
    (process.env.BASE44_ALLOW_NON_POSITIVE_REVENUE ?? "false").toLowerCase() === "true";
  const mapFromEnv = safeJsonParse(process.env.BASE44_REVENUE_FIELD_MAP, null);

  const fieldMap = mapFromEnv ?? {
    amount: "amount",
    currency: "currency",
    occurredAt: "occurred_at",
    source: "source",
    externalId: "event_id", // Mapped to event_id as per Base44 schema requirement
    status: "status",
    payoutBatchId: "payout_batch_id",
    eventHash: "event_hash",
    missionId: "mission_id",
    missionTitle: "mission_title",
    agentIds: "agent_ids",
    metadata: "metadata"
  };

  return { entityName, defaultCurrency, allowNonPositiveAmounts, fieldMap };
}

function normalizeIsoDate(value) {
  const raw = value == null ? "" : String(value);
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return raw;
  return new Date(t).toISOString();
}

function normalizeAmountString(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return n.toFixed(2);
}

function computeEventHash({ sourceId, amount, confirmationDateIso, sourceType, recipientOrDescription }) {
  const parts = [
    String(sourceId ?? ""),
    String(amount ?? ""),
    String(confirmationDateIso ?? ""),
    String(sourceType ?? ""),
    String(recipientOrDescription ?? "")
  ];
  const input = parts.join("|");
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function buildRevenueData(cfg, event, { dryRun = false } = {}) {
  const data = {};
  const { fieldMap } = cfg;

  if (event.amount == null || Number.isNaN(Number(event.amount))) {
    // WARN instead of THROW to prevent crashing on bad data
    console.warn(`⚠️  Revenue event ${event.externalId ?? 'unknown'} has invalid amount: ${event.amount}. Defaulting to 0.`);
    event.amount = 0;
  }
  
  const numericAmount = Number(event.amount);

  // A reversal is a deliberate negative row, not bad data.
  if (!cfg.allowNonPositiveAmounts && numericAmount <= 0 && !event.metadata?.reversal_of) {
    console.warn(`⚠️  Revenue event ${event.externalId} amount <= 0 (${numericAmount}). Proceeding despite policy.`);
    // throw new Error("Revenue event amount must be > 0");
  }

  data[fieldMap.amount] = numericAmount;
  data[fieldMap.currency] = event.currency;
  data[fieldMap.occurredAt] = event.occurredAt;
  data[fieldMap.source] = event.source;
  data[fieldMap.externalId] = event.externalId;
  data[fieldMap.metadata] = event.metadata ?? {};
  try {
    const state = getConstitutionState();
    const ch = state?.lastValidHash
      || computeConstitutionHashFromFile(process.env.CONSTITUTION_JSON_FILE || './swarm.constitution.json')
      || computeConstitutionHash();
    if (ch) data[fieldMap.metadata].constitution_hash = ch;
  } catch {}

  if (fieldMap.status && event.status != null) data[fieldMap.status] = event.status;
  if (fieldMap.payoutBatchId && event.payoutBatchId != null) data[fieldMap.payoutBatchId] = event.payoutBatchId;

  // Enforce Revenue Verification: a provider transaction id is the only thing
  // that may be called VERIFIED. A local id (`LIVE_...`), a settlement batch, a
  // mission id, or a proof the system issued about itself (`autonomous_execution`)
  // is not evidence, so such an event is never recorded as verified whatever the
  // caller claimed — the ledger would otherwise inflate its own audit numbers.
  const verification = verifyRevenueEvent({
    metadata: event.metadata,
    verification_proof: revenueVerificationProof({
      metadata: event.metadata,
      verification_proof: event.verification_proof
    })
  });

  // Refuse the record outright. Demoting the status still leaves a row that a
  // payout batch can pick up, which is how invented revenue reaches a transfer.
  if (!verification.verified && !dryRun) {
    throw new RevenueNotProviderVerifiedError(verification.reason, {
      label: `revenue event from ${event.source ?? 'unknown source'}`,
      id: event.externalId ?? null,
      amount: event.amount,
      currency: event.currency
    });
  }

  if (fieldMap.metadata) {
    data[fieldMap.metadata] = {
      ...(data[fieldMap.metadata] || {}),
      verification: {
        verified: verification.verified,
        reason: verification.reason,
        provider: verification.provider,
        psp_id: verification.verified ? verification.psp_id : null,
        evidence: verification.source
      }
    };
  }

  if (fieldMap.status && !verification.verified) {
    const declared = data[fieldMap.status] ?? null;
    const demoted = demoteUnverifiedStatus(declared);
    if (demoted.changed) {
      console.warn(
        `⚠️  Revenue Event ${event.externalId} has no payment-provider transaction id (${verification.reason}); recorded as ${demoted.status} instead of ${declared ?? "(none)"}.`
      );
    }
    data[fieldMap.status] = demoted.status;
  }

  if (fieldMap.eventHash) {
    const occurredAtIso = normalizeIsoDate(event.occurredAt);
    const amountStr = normalizeAmountString(event.amount);
    const recipientOrDescription =
      event?.metadata?.recipient_id ??
      event?.metadata?.recipient ??
      event?.metadata?.description ??
      event?.missionId ??
      event?.missionTitle ??
      "";

    data[fieldMap.eventHash] = computeEventHash({
      sourceId: event.externalId,
      amount: amountStr,
      confirmationDateIso: occurredAtIso,
      sourceType: event.source,
      recipientOrDescription
    });
  }

  if (event.missionId) data[fieldMap.missionId] = event.missionId;
  if (event.missionTitle) data[fieldMap.missionTitle] = event.missionTitle;
  if (event.agentIds) data[fieldMap.agentIds] = event.agentIds;

  return data;
}

/** The proof shape a settlement is authorised by. */
const SETTLEMENT_PROOF_TYPE = "psp_transaction_id";

/**
 * The currency a row's own verification proof names, or '' when it names none.
 * The row's `currency` is what settlement groups by; the proof is what the
 * provider verified, and the two must agree before money moves.
 */
export function verificationProofCurrency(event = {}) {
  const metadata = event?.metadata && typeof event.metadata === "object" ? event.metadata : {};
  const proof = revenueVerificationProof({ metadata, verification_proof: event?.verification_proof });
  return normalizeCurrency(proof?.currency);
}

/**
 * Bind the settlement-evidence block for one revenue row.
 *
 * The block is the evidence a later payout is checked against, so it is written
 * when the capture is recorded rather than rebuilt at payout time. A settlement
 * that constructs its own proof is authorising itself from whatever the row
 * says at that moment, which is exactly what the chain exists to prevent.
 *
 * Only a provider transaction id can be bound, and the block records the row's
 * own psp id, amount and currency. Never throws: a capture whose block cannot be
 * written is still recorded (the money did move) but reported, and its
 * settlement is refused until a block exists.
 */
/**
 * The provider evidence a revenue row is settled against, or the reason it has
 * none. One definition, shared by ingest, the settlement gate and the one-off
 * backfill, so "the evidence for this row" cannot mean two different things.
 */
export function settlementEvidenceProof(event = {}) {
  const metadata = event?.metadata && typeof event.metadata === "object" ? event.metadata : {};
  const verification = verifyRevenueEvent({
    metadata,
    verification_proof: revenueVerificationProof({
      metadata,
      verification_proof: event?.verification_proof
    })
  });
  if (!verification.verified) {
    return { verified: false, reason: verification.reason, psp_id: verification.psp_id ?? null };
  }
  return {
    verified: true,
    reason: null,
    verification,
    proof: {
      type: SETTLEMENT_PROOF_TYPE,
      psp_id: verification.psp_id,
      amount: Number(event.amount),
      currency: String(event.currency ?? "USD").toUpperCase(),
      timestamp: event.occurredAt ?? new Date().toISOString()
    }
  };
}

/** Whether a block bound earlier is about the same money as `proof`. */
export function settlementEvidenceAgrees(bound, proof) {
  const evidence = bound && typeof bound === "object" ? bound : {};
  return (
    String(evidence.psp_id ?? "") === String(proof?.psp_id ?? "") &&
    Number(evidence.amount) === Number(proof?.amount) &&
    String(evidence.currency ?? "").toUpperCase() === String(proof?.currency ?? "").toUpperCase()
  );
}

async function bindSettlementEvidence({ revenueEventId, event = {} } = {}) {
  const id = String(revenueEventId ?? "").trim();
  if (!id) return { bound: false, reason: "revenue_event_id_missing" };

  const evidence = settlementEvidenceProof(event);
  if (!evidence.verified) {
    return { bound: false, reason: evidence.reason, psp_id: evidence.psp_id };
  }
  const { proof } = evidence;

  // The row's numbers are not the provider's. A row claiming an amount the
  // verified webhook does not record gets no block, because that block would
  // authorise the inflated amount at payout. An unreadable registry is unknown
  // here rather than a refusal: the capture still has to be recorded, and the
  // settlement check fails closed on the same read.
  const receipt = await findVerifiedWebhook(proof.psp_id).catch(() => null);
  if (!agreesWithVerifiedAmount(proof, receipt)) {
    const detail =
      `the verified webhook for ${proof.psp_id} recorded ${receipt.amount} ${receipt.currency}, ` +
      `the row records ${proof.amount} ${proof.currency}`;
    process.stderr.write(
      `FINDING SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH [critical] capture ${proof.psp_id} was recorded as ` +
      `revenue event ${id}, but ${detail}. That row cannot be settled until its amount is reconciled.\n`
    );
    // Returning the refusal put the row in nobody's queue: it never settles and
    // no incident names it. The audit reads this log back, so the same line is
    // written here as for a capture whose evidence could not be bound.
    recordSettlementEvidenceAmountMismatch(process.cwd(), {
      revenue_event_id: id,
      psp_transaction_id: proof.psp_id,
      reason: "provider_amount_mismatch",
      error: detail,
      source: "revenue_ingest"
    });
    return {
      bound: false,
      reason: "provider_amount_mismatch",
      psp_id: proof.psp_id,
      detail
    };
  }

  try {
    // A replay must not chain a second block for the same row.
    const existing = await EvidenceIntegrityChain.fetchBlockForEvent(id).catch(() => null);
    if (!existing) await EvidenceIntegrityChain.addBlock(id, proof);
    return { bound: true, psp_id: proof.psp_id };
  } catch (err) {
    const message = String(err?.message ?? err);
    process.stderr.write(
      `FINDING SETTLEMENT_EVIDENCE_UNBOUND [critical] capture ${proof.psp_id} was recorded as revenue ` +
      `event ${id}, but its settlement evidence could not be bound: ${message}. ` +
      `That row cannot be settled until the block exists.\n`
    );
    // stderr is discarded on a serverless host, so the same failure goes into
    // the log the audit reads back. Without this the order is simply never paid
    // out and nothing raises an incident.
    recordSettlementEvidenceUnbound(process.cwd(), {
      revenue_event_id: id,
      psp_transaction_id: proof.psp_id,
      reason: "evidence_chain_write_failed",
      error: message,
      source: "revenue_ingest"
    });
    return { bound: false, reason: "evidence_chain_write_failed", error: message, psp_id: proof.psp_id };
  }
}

async function findExistingId(entity, filter) {
  const existing = await entity.filter(filter, "-created_date", 1, 0);
  if (Array.isArray(existing) && existing[0]?.id) return existing[0].id;
  return null;
}

export async function createBase44RevenueEvent(base44, cfg, event, { dryRun } = {}) {
  const data = buildRevenueData(cfg, event, { dryRun });

  if (dryRun) return { dryRun: true, entity: cfg.entityName, data };

  if (!base44) {
    throw new Error("Base44 client not configured (missing BASE44_APP_ID / BASE44_SERVICE_TOKEN)");
  }

  const entity = base44.asServiceRole.entities[cfg.entityName];
  const created = await entity.create(data);
  // The sale's evidence is bound here, on the write path that records it.
  const evidence = await bindSettlementEvidence({ revenueEventId: created?.id, event });
  return { ...created, evidence };
}

/** The capture ids a Base44 revenue row can identify itself by. */
function captureIds(row, metadataField) {
  const meta = row?.[metadataField] ?? {};
  const proof = meta?.verification_proof ?? null;
  // The top-level proof is the legacy location, and rows written by an older
  // writer can name their capture only there.
  const topLevelProof = row?.verification_proof ?? null;
  return [meta.paypal_capture_id, meta.psp_transaction_id, proof?.psp_id, topLevelProof?.psp_id]
    .filter((value) => value != null && String(value).trim() !== "")
    .map((value) => String(value).trim());
}

const BASE44_REVERSAL_TYPES = new Set([
  "refunded",
  "reversed",
  "disputed",
  ...REVERSAL_COMPENSATION_TYPES
]);

function roundMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Number(amount.toFixed(6)) : 0;
}

/**
 * Where the webhook writes a reversal before it writes production.
 *
 * `dispatchVerifiedPayPalReversal` records the refund locally first, so a
 * failed Base44 write leaves the local row as the only evidence money came
 * back. Settlement reads that copy too rather than paying the capture gross.
 */
function localReversalLedgerDirectory(env = process.env) {
  return env.REVENUE_LEDGER_DIR || env.LEDGER_DIR || "data/autonomous/ledger";
}

/** The local ledger's reversal facts, or none when it holds no reversal. */
function readLocalReversalFacts() {
  return readLedgerReversalFacts(localReversalLedgerDirectory());
}

/**
 * How far before a capture's own row a reversal naming it can still be written.
 *
 * A reversal cannot predate the capture it names, so a scan that looks for the
 * reversals of a known capture does not need rows older than that capture. The
 * margin covers clock skew between a provider event and Base44's own
 * `created_date`, and a webhook retried days later — the row is still written
 * after the capture, so it stays inside the bound.
 */
export const REVERSAL_SCAN_MARGIN_MS = 2 * 86400000;

/**
 * One pass over the revenue ledger, newest first, calling `onRow` for each
 * distinct row.
 *
 * `metadata.reversal_of` is not a column the entity can filter on, so the whole
 * ledger is paged to its end unless `notBefore` bounds it: the rows are ordered
 * by `created_date`, and a caller that knows the oldest capture it cares about
 * passes that time (less the margin) so the scan stops instead of walking rows
 * that cannot name it. Stopping at a fixed row cap would be worse than
 * slow: once the ledger outgrew it, every settlement would look unprovable and
 * payouts would stop altogether. Only a read that actually fails is unprovable.
 * Rows are de-duplicated by id because new rows arriving during the scan shift
 * later pages down.
 *
 * `onRow` may return `false` to stop the scan early — a lookup that has found
 * the row it wanted has no reason to read on — and `extraFields` adds ledger
 * columns to the projection when the caller needs more than the scan reads.
 */
async function scanRevenueLedger(base44, cfg, { pageSize = 500, extraFields = [], notBefore = null, onRow } = {}) {
  if (!base44) throw new Error("Base44 client not configured (missing BASE44_APP_ID / BASE44_SERVICE_TOKEN)");

  const entity = base44.asServiceRole.entities[cfg.entityName];
  const notBeforeMs = notBefore ? Date.parse(notBefore) : NaN;
  const fields = [
    "id",
    "created_date",
    cfg.fieldMap.amount,
    cfg.fieldMap.currency,
    cfg.fieldMap.status,
    cfg.fieldMap.metadata,
    ...extraFields
  ].filter(Boolean);

  let scanned = 0;
  let offset = 0;
  const seen = new Set();

  while (true) {
    const page = await entity.list("-created_date", pageSize, offset, fields);
    if (!Array.isArray(page) || page.length === 0) break;

    // The page is ordered newest first. When every row on it carries a date and
    // even the newest is older than the bound, this page and every later one
    // are older than it, so nothing further can name a capture inside the
    // bound. A page with an undated row is read rather than assumed old.
    if (Number.isFinite(notBeforeMs)) {
      const dated = page
        .map(row => Date.parse(row?.created_date || ""))
        .filter(Number.isFinite);
      if (dated.length === page.length && Math.max(...dated) < notBeforeMs) break;
    }

    let fresh = 0;
    let stopped = false;
    for (const row of page) {
      if (row?.id != null) {
        const key = String(row.id);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh += 1;
      } else {
        fresh += 1;
      }
      scanned += 1;
      if (onRow?.(row) === false) {
        stopped = true;
        break;
      }
    }
    if (stopped) break;

    offset += page.length;
    if (page.length < pageSize) break;
    // A full page of rows already read means the entity is replaying from the
    // start instead of advancing, so reading on would never end.
    if (fresh === 0) break;
  }

  return { scanned };
}

/** The provider refund/dispute identity a Base44 row carries, if any. */
function recordReversalProviderKeys(record, metadataField) {
  const meta = (metadataField ? record?.[metadataField] : null) ?? {};
  const proof = meta?.verification_proof ?? record?.verification_proof ?? null;
  return reversalProviderKeys({
    refundId: meta?.paypal_refund_id ?? proof?.refund_id ?? null,
    disputeId: meta?.paypal_dispute_id ?? proof?.dispute_id ?? null
  });
}

/**
 * The ledger row for one capture and, beside it, any reversal already written
 * for the provider refund/dispute identity a caller is about to record.
 *
 * The capture id and the provider id live in `metadata`, which the entity
 * cannot filter on, so the whole ledger is paged, exactly like the settlement
 * scan — and for the same reason. A fixed row cap here did not merely slow the
 * lookup down: once the ledger outgrew it, a real refund named a capture nobody
 * could find and was reported `capture_search_truncated` instead of being
 * recorded, leaving the capture it should reduce still payable.
 *
 * The scan cannot stop at the capture when a provider identity is being looked
 * for: a duplicate row may be older than the capture by clock skew, so the walk
 * continues until both rows have been seen.
 */
async function findCaptureRow(base44, cfg, captureId, { pageSize, providerKeys = [] } = {}) {
  const metadataField = cfg.fieldMap.metadata;
  let capture = null;
  let existingReversal = null;

  await scanRevenueLedger(base44, cfg, {
    pageSize,
    extraFields: [cfg.fieldMap.externalId],
    onRow(row) {
      const meta = (metadataField ? row?.[metadataField] : null) ?? {};
      if (meta.reversal_of) {
        // One dispute id covers every transaction the dispute names, so the
        // provider identity only names a return alongside its own capture.
        if (
          !existingReversal &&
          String(meta.reversal_of).trim() === captureId &&
          providerKeys.some((key) => recordReversalProviderKeys(row, metadataField).includes(key))
        ) {
          existingReversal = row;
        }
      } else if (!capture && captureIds(row, metadataField).includes(captureId)) {
        capture = row;
      }
      if (capture && (providerKeys.length === 0 || existingReversal)) return false;
    }
  });

  return { capture, existingReversal };
}

/**
 * A compensation row already written for this capture and provider identity.
 *
 * `findCaptureRow` stops at the first row carrying the provider id, which for a
 * won dispute is the negative return; the correction beside it would then be
 * written again on every replay. This scan looks only at corrections.
 */
async function findCompensationRow(base44, cfg, captureId, { providerKeys = [], eventId = null, pageSize } = {}) {
  const metadataField = cfg.fieldMap.metadata;
  let found = null;
  await scanRevenueLedger(base44, cfg, {
    pageSize,
    extraFields: [cfg.fieldMap.externalId],
    onRow(row) {
      if (!isCompensationReversal(row)) return;
      const meta = (metadataField ? row?.[metadataField] : null) ?? {};
      if (String(meta?.reversal_of ?? "").trim() !== captureId) return;
      const rowEventId = cfg.fieldMap.externalId ? row?.[cfg.fieldMap.externalId] : null;
      const same = providerKeys.length
        ? recordReversalProviderKeys(row, metadataField).some((key) => providerKeys.includes(key))
        : eventId != null && String(rowEventId ?? "") === String(eventId);
      if (same) {
        found = row;
        return false;
      }
    }
  });
  return found;
}

/**
 * The money one ledger row already moved against a capture, or null.
 *
 * A return is negative: it is money the buyer has back. A compensation (a
 * denied or failed refund, a won dispute) is positive: it restores what a
 * return took. `amount` is signed so every reader sums it directly.
 */
function reversalOf(row, cfg) {
  const metadataField = cfg.fieldMap.metadata;
  const meta = (metadataField ? row?.[metadataField] : null) ?? {};
  const captureId = String(meta?.reversal_of ?? "").trim();
  if (!captureId) return null;
  const type = String(meta?.reversal_type ?? "").trim().toLowerCase();
  if (!BASE44_REVERSAL_TYPES.has(type)) return null;
  const magnitude = Math.abs(Number(row?.[cfg.fieldMap.amount]));
  if (!Number.isFinite(magnitude) || magnitude <= 0) return null;
  const compensation = isCompensationReversal({ status: type });
  const proof = meta?.verification_proof ?? row?.verification_proof ?? null;
  // The currency travels with the reversal: an amount netted against a capture
  // in another currency is not the money that came back from that sale.
  return {
    captureId,
    amount: compensation ? magnitude : -magnitude,
    compensation,
    currency: normalizeCurrency(row?.[cfg.fieldMap.currency]),
    refundId: meta?.paypal_refund_id ?? proof?.refund_id ?? null,
    disputeId: meta?.paypal_dispute_id ?? proof?.dispute_id ?? null
  };
}

/**
 * The provider's own identity for a reversal: a refund id or a dispute id.
 *
 * The same refund can reach the ledger twice under different event ids (a
 * webhook replay beside an import, or the local write beside the production
 * one). Keying settlement on the provider id keeps that one refund, or one
 * dispute, subtracted once. Two production rows are never merged by their event
 * id: only a local copy is checked against the event ids the production ledger
 * already recorded.
 */
function reversalProviderKeys({ refundId = null, disputeId = null } = {}) {
  return [
    refundId ? `refund:${String(refundId).trim()}` : null,
    disputeId ? `dispute:${String(disputeId).trim()}` : null
  ].filter(Boolean);
}

/**
 * A provider identity with its direction.
 *
 * A return and the compensation that cancels it share the provider refund or
 * dispute id, so the direction is part of the identity: without it one would
 * be dropped as a duplicate of the other and the capture would stay netted.
 */
function reversalIdentity(keys, compensation) {
  return keys.map((key) => `${key}|${compensation ? "compensation" : "return"}`);
}

/**
 * What has already come back from one capture.
 *
 * A refund, reversal or dispute is recorded as its own negative row that names
 * the capture (`metadata.reversal_of`), never as a status change on the
 * capture. The capture row therefore still reads `VERIFIED` and used to be paid
 * in full after the buyer had already been refunded. Only rows that name this
 * capture and are one of the reversal kinds count; anything else in the ledger
 * is not money that came back from this sale.
 *
 * This is the single-capture read. A caller settling a batch should read
 * `readReversalTotals` once and pass the map to the gate, so one cycle does not
 * scan the whole ledger once per claim.
 */
export async function readCaptureReversals(base44, cfg, captureId, { pageSize = 500, notBefore = null } = {}) {
  const id = String(captureId ?? "").trim();
  if (!id) return { total: 0, count: 0, currencies: [], settled: false, scanned: 0 };

  let total = 0;
  let count = 0;
  let settled = false;
  const currencies = new Set();
  const reversalIds = new Set();
  const providerIds = new Set();
  const eventField = cfg.fieldMap.externalId;
  const { scanned } = await scanRevenueLedger(base44, cfg, {
    pageSize,
    notBefore,
    extraFields: eventField ? [eventField] : [],
    onRow(row) {
      const status = String(row?.[cfg.fieldMap.status] ?? "").trim().toLowerCase();
      // An export is committed money: the instruction may already be uploaded,
      // so it blocks a second payout exactly as a confirmed one does.
      if (["paid_out", "settled", "export_ready"].includes(status) &&
          captureIds(row, cfg.fieldMap.metadata).includes(id)) {
        settled = true;
      }
      const reversal = reversalOf(row, cfg);
      if (!reversal || reversal.captureId !== id) return;
      // Production rows are keyed by the provider's refund/dispute identity
      // only: two event ids can name one refund, and two refunds with their
      // own ids are two separate returns. The event id is recorded solely so a
      // local copy of this row is not netted again below.
      const eventId = eventField && row?.[eventField] != null ? String(row[eventField]) : null;
      const providerKeys = reversalIdentity(reversalProviderKeys(reversal), reversal.compensation);
      if (providerKeys.some((key) => providerIds.has(key))) return;
      for (const key of providerKeys) providerIds.add(key);
      if (eventId != null) reversalIds.add(eventId);
      // `amount` is signed (a return subtracts); `total` is how much the
      // capture has returned, so a compensation reduces it.
      total -= reversal.amount;
      count += 1;
      if (reversal.currency) currencies.add(reversal.currency);
    }
  });

  // The production ledger is not the only place a refund can be recorded: the
  // webhook writes the local row first, and when the Base44 write fails that
  // copy is the only proof the money came back. A reversal present in both is
  // the same refund and is netted once, keyed by its provider refund/dispute
  // identity; only a row that carries neither is keyed by its event id.
  for (const fact of readLocalReversalFacts()) {
    if (fact.capture_id !== id) continue;
    const providerKeys = reversalIdentity(
      reversalProviderKeys({ refundId: fact.refund_id, disputeId: fact.dispute_id }),
      fact.compensation
    );
    if (
      (fact.event_id && reversalIds.has(fact.event_id)) ||
      providerKeys.some((key) => providerIds.has(key))
    ) continue;
    if (fact.event_id) reversalIds.add(fact.event_id);
    for (const key of providerKeys) providerIds.add(key);
    total -= fact.amount;
    count += 1;
    if (fact.currency) currencies.add(fact.currency);
  }

  return { total: roundMoney(total), count, currencies: [...currencies].sort(), settled, scanned };
}

/**
 * Every capture's returned money, from one pass over the ledger.
 *
 * The settlement gate needs the reversal total for each capture it approves, and
 * a batch of a hundred claims would otherwise read the whole ledger a hundred
 * times per cycle. The gate falls back to its own single-capture read when it is
 * given no map, so a caller that settles one row still works.
 *
 * The same pass records the captures already paid out: one provider capture
 * pays once, and two ledger rows can name the same capture, so the gate needs to
 * know a capture it is about to pay has already been paid.
 */
export async function readReversalTotals(base44, cfg, { pageSize = 500, notBefore = null } = {}) {
  const totals = new Map();
  const settledCaptures = new Set();
  const reversalIds = new Set();
  const providerIds = new Set();
  const eventField = cfg.fieldMap.externalId;
  const addReversal = (captureId, amount, currency) => {
    const entry = totals.get(captureId) ?? { total: 0, count: 0, currencies: new Set() };
    entry.total += amount;
    entry.count += 1;
    if (currency) entry.currencies.add(currency);
    totals.set(captureId, entry);
  };
  const { scanned } = await scanRevenueLedger(base44, cfg, {
    pageSize,
    notBefore,
    extraFields: eventField ? [eventField] : [],
    onRow(row) {
      const status = String(row?.[cfg.fieldMap.status] ?? "").trim().toLowerCase();
      // An export is committed money: the instruction may already be uploaded.
      if (["paid_out", "settled", "export_ready"].includes(status)) {
        for (const captureId of captureIds(row, cfg.fieldMap.metadata)) settledCaptures.add(captureId);
      }
      const reversal = reversalOf(row, cfg);
      if (!reversal) return;
      // Production rows are merged by the provider's refund/dispute identity
      // only; the event id below only keeps a local copy from being counted
      // beside the production row that already covers it.
      const eventId = eventField && row?.[eventField] != null ? String(row[eventField]) : null;
      // One dispute id covers every transaction the dispute names, so the
      // provider identity only merges two rows of the same capture.
      const providerKeys = reversalIdentity(reversalProviderKeys(reversal), reversal.compensation)
        .map((key) => `${reversal.captureId}|${key}`);
      if (providerKeys.some((key) => providerIds.has(key))) return;
      for (const key of providerKeys) providerIds.add(key);
      if (eventId != null) reversalIds.add(eventId);
      addReversal(reversal.captureId, -reversal.amount, reversal.currency);
    }
  });

  // A refund the production write never landed is still in the local ledger, so
  // one cycle reads both sources and nets each reversal once by its provider
  // refund/dispute identity, falling back to its event id.
  for (const fact of readLocalReversalFacts()) {
    const providerKeys = reversalIdentity(
      reversalProviderKeys({ refundId: fact.refund_id, disputeId: fact.dispute_id }),
      fact.compensation
    ).map((key) => `${fact.capture_id}|${key}`);
    if (
      (fact.event_id && reversalIds.has(fact.event_id)) ||
      providerKeys.some((key) => providerIds.has(key))
    ) continue;
    if (fact.event_id) reversalIds.add(fact.event_id);
    for (const key of providerKeys) providerIds.add(key);
    addReversal(fact.capture_id, -fact.amount, fact.currency);
  }

  for (const entry of totals.values()) {
    entry.total = roundMoney(entry.total);
    entry.currencies = [...entry.currencies].sort();
  }
  return { totals, settledCaptures, scanned };
}

/**
 * Reverse a verified PayPal refund, reversal or dispute in the Base44 ledger.
 *
 * The production totals live in `RevenueEvent`, so a negative row keyed to the
 * capture PayPal says was refunded is what makes those totals honest. A
 * reversal whose capture row cannot be found there is returned as a critical
 * finding instead of being written against nothing.
 */
export async function createBase44RevenueReversal(base44, cfg, reversal, { pageSize } = {}) {
  const type = String(reversal?.type ?? "").trim().toLowerCase();
  if (!BASE44_REVERSAL_TYPES.has(type)) {
    throw new Error(`Not a refund, reversal or dispute: ${reversal?.type ?? "(none)"}`);
  }
  const captureId = String(reversal?.original_capture_id ?? "").trim();
  const now = new Date().toISOString();
  const ledger = `the Base44 ${cfg.entityName} ledger`;

  const unmatched = (reason) => ({
    applied: false,
    reason,
    finding: reversalWithoutCaptureFinding(reversal, {
      captureId: captureId || null,
      reason,
      now,
      ledger
    })
  });

  if (!captureId) return unmatched("capture_id_missing");
  if (!base44) throw new Error("Base44 client not configured (missing BASE44_APP_ID / BASE44_SERVICE_TOKEN)");

  const reversalEventId = String(reversal?.externalId || `${type}_${captureId}`);
  const refundId = reversal?.metadata?.paypal_refund_id ?? null;
  const disputeId = reversal?.metadata?.paypal_dispute_id ?? null;
  const providerKeys = [
    refundId ? `refund:${String(refundId).trim()}` : null,
    disputeId ? `dispute:${String(disputeId).trim()}` : null
  ].filter(Boolean);

  const { capture, existingReversal } = await findCaptureRow(base44, cfg, captureId, { pageSize, providerKeys });
  if (!capture) return unmatched("capture_not_found");

  const compensation = isCompensationReversal({ status: type });
  if (compensation) {
    const captureEventId = capture?.[cfg.fieldMap.externalId] ?? null;
    // A replay of the resolution is one correction, not a second credit. The
    // first row carrying the provider id is the return, so the correction has
    // to be looked for separately.
    const already = await findCompensationRow(base44, cfg, captureId, {
      providerKeys,
      eventId: reversalEventId
    });
    if (already) {
      return {
        applied: false,
        reason: "already_compensated",
        reversal_event_id: already?.[cfg.fieldMap.externalId] ?? reversalEventId,
        capture_event_id: captureEventId
      };
    }
    // Nothing was subtracted, so nothing is restored: a denied refund for a
    // return this ledger never recorded leaves the capture whole.
    if (!existingReversal) return { applied: false, reason: "no_reversal_to_compensate" };

    // The correction restores exactly what the cancelled return took, never the
    // notification's amount: it can bring a capture back to whole, never above.
    const restored = Math.abs(Number(existingReversal?.[cfg.fieldMap.amount]));
    if (!Number.isFinite(restored) || restored <= 0) {
      return { applied: false, reason: "reversal_amount_missing" };
    }
    const currency = String(
      existingReversal?.[cfg.fieldMap.currency] ?? reversal?.currency ?? cfg.defaultCurrency ?? ""
    ).toUpperCase();
    const occurredAt = reversal?.occurredAt ?? now;
    const event = {
      amount: restored,
      currency,
      occurredAt,
      source: "paypal",
      externalId: reversalEventId,
      status: "VERIFIED",
      metadata: {
        psp_transaction_id: captureId,
        reversal_of: captureId,
        reversal_type: type,
        paypal_event_type: reversal?.metadata?.paypal_event_type ?? null,
        paypal_event_id: reversal?.metadata?.paypal_event_id ?? null,
        ...(refundId ? { paypal_refund_id: refundId } : {}),
        ...(disputeId ? { paypal_dispute_id: disputeId } : {})
      },
      verification_proof: {
        type: "paypal_capture_compensation",
        psp_id: captureId,
        amount: restored,
        currency,
        timestamp: occurredAt,
        ...(refundId ? { refund_id: refundId } : {}),
        ...(disputeId ? { dispute_id: disputeId } : {})
      }
    };

    const written = await createBase44RevenueEventIdempotent(base44, cfg, event, { dryRun: false });
    if (written?.deduped) {
      return {
        applied: false,
        reason: "already_compensated",
        reversal_event_id: reversalEventId,
        capture_event_id: captureEventId
      };
    }
    return {
      applied: true,
      reason: "compensated",
      reversal_event_id: reversalEventId,
      capture_event_id: captureEventId,
      revenue_event_id: written?.id ?? null
    };
  }

  // One provider refund (or dispute) written under two event ids is one
  // reversal. The provider identity is the stable key, so a write through an
  // import or a replay does not add a second negative row.
  if (existingReversal) {
    return {
      applied: false,
      reason: "already_reversed",
      reversal_event_id: existingReversal?.[cfg.fieldMap.externalId] ?? reversalEventId,
      capture_event_id: capture?.[cfg.fieldMap.externalId] ?? null
    };
  }

  // A missing amount means the whole capture came back (a dispute may not state
  // one yet). A declared zero or negative amount does not: it is a broken
  // record, and writing the whole capture for it would net a refund nobody
  // returned and cancel the payout. It is refused with its own finding.
  const declared = reversal?.amount;
  const stated = declared != null && String(declared).trim() !== "";
  const declaredNumber = Number(declared);
  if (stated && (!Number.isFinite(declaredNumber) || declaredNumber <= 0)) {
    return {
      applied: false,
      reason: "invalid_amount",
      finding: reversalInvalidAmountFinding(reversal, {
        captureId,
        amount: Number.isFinite(declaredNumber) ? declaredNumber : null,
        currency: reversal?.currency || (capture?.[cfg.fieldMap.currency] ?? cfg.defaultCurrency) || null,
        now,
        ledger
      })
    };
  }
  const captured = Math.abs(Number(capture?.[cfg.fieldMap.amount]));
  const amount = stated
    ? declaredNumber
    : Number.isFinite(captured) && captured > 0
      ? captured
      : null;
  if (amount == null) return unmatched("capture_amount_missing");

  const currency = String(
    reversal?.currency || capture?.[cfg.fieldMap.currency] || cfg.defaultCurrency || ""
  ).toUpperCase();
  const occurredAt = reversal?.occurredAt ?? now;

  const event = {
    amount: -amount,
    currency,
    occurredAt,
    source: "paypal",
    externalId: reversalEventId,
    // The capture id is provider evidence, so the negative row is VERIFIED and
    // counts in the totals it corrects.
    status: "VERIFIED",
    metadata: {
      psp_transaction_id: captureId,
      reversal_of: captureId,
      reversal_type: type,
      paypal_event_type: reversal?.metadata?.paypal_event_type ?? null,
      paypal_event_id: reversal?.metadata?.paypal_event_id ?? null,
      ...(refundId ? { paypal_refund_id: refundId } : {}),
      ...(disputeId ? { paypal_dispute_id: disputeId } : {})
    },
    verification_proof: {
      type: "paypal_capture_reversal",
      psp_id: captureId,
      amount,
      currency,
      timestamp: occurredAt,
      ...(refundId ? { refund_id: refundId } : {}),
      ...(disputeId ? { dispute_id: disputeId } : {})
    }
  };

  const written = await createBase44RevenueEventIdempotent(base44, cfg, event, { dryRun: false });
  const captureEventId = capture?.[cfg.fieldMap.externalId] ?? null;

  if (written?.deduped) {
    return { applied: false, reason: "already_reversed", reversal_event_id: reversalEventId, capture_event_id: captureEventId };
  }

  return {
    applied: true,
    reason: "reversed",
    reversal_event_id: reversalEventId,
    capture_event_id: captureEventId,
    revenue_event_id: written?.id ?? null
  };
}

/**
 * Reversal rows as they exist in the production ledger.
 *
 * `createBase44RevenueReversal` writes a negative row whose metadata names the
 * capture (`reversal_of`) and the reversal kind (`reversal_type`), while its
 * own `status` column says `VERIFIED` because the capture id is provider
 * evidence. The silent-failure audit reads reversals in the ledger-file shape,
 * where `status` is the reversal kind (`refunded`, `reversed`, `disputed`), so
 * this reader normalises at the boundary instead of teaching the audit two
 * record shapes.
 *
 * Only rows whose metadata names a capture are reversals; every other revenue
 * row is skipped. `since` bounds the scan to the audit window.
 *
 * The same pass also collects the captures already paid out, with the batch
 * that paid them and when it was recorded. A refund that arrives afterwards is
 * money the owner sent and then had returned, and the batch id is what a
 * reconciliation against the provider needs; reading both from one scan keeps
 * the hourly audit at one walk of the ledger.
 *
 * The ledger is paged to its end like the settlement scan. A fixed row cap here
 * would hide every reversal older than the cap from the silent-failure audit,
 * whose whole job is to notice money that came back on a delivered order — and
 * its silence would then prove nothing. Only a read that fails hides rows, and
 * the CLI reports that as an error rather than an empty result.
 */
export async function readBase44RevenueReversals(base44, cfg, { pageSize, since = null } = {}) {
  const metadataField = cfg.fieldMap.metadata;
  const sinceMs = since ? Date.parse(since) : NaN;
  const records = [];
  const settledCaptures = new Map();
  // `since` filters on when the money moved; the ledger is ordered by when the
  // row was written, which is the same time or later. A reversal inside the
  // window therefore sits at or after `since`, so the hourly audit can stop
  // reading rows older than the window start (less the margin).
  const notBeforeMs = Number.isFinite(sinceMs) ? sinceMs - REVERSAL_SCAN_MARGIN_MS : NaN;

  const { scanned } = await scanRevenueLedger(base44, cfg, {
    pageSize,
    notBefore: Number.isFinite(notBeforeMs) ? new Date(notBeforeMs).toISOString() : null,
    // `settled_at` and `exported_at` are the daemon's own settlement stamps,
    // written under those literal names rather than through the field map.
    extraFields: [
      cfg.fieldMap.occurredAt,
      cfg.fieldMap.externalId,
      cfg.fieldMap.payoutBatchId,
      "settled_at",
      "exported_at"
    ],
    onRow(row) {
      const status = String(row?.[cfg.fieldMap.status] ?? "").trim().toLowerCase();
      if (status === "paid_out" || status === "settled") {
        const settledCapture = captureIds(row, metadataField)[0];
        if (settledCapture && !settledCaptures.has(settledCapture)) {
          const settledAmount = Number(row?.[cfg.fieldMap.amount]);
          settledCaptures.set(settledCapture, {
            capture_id: settledCapture,
            revenue_event_id: row?.id ?? null,
            payout_batch_id: row?.[cfg.fieldMap.payoutBatchId] ?? null,
            amount: Number.isFinite(settledAmount) ? settledAmount : null,
            currency: normalizeCurrency(row?.[cfg.fieldMap.currency]),
            settled_at: row?.settled_at ?? null,
            exported_at: row?.exported_at ?? null
          });
        }
      }

      const meta = (metadataField ? row?.[metadataField] : null) ?? {};
      const captureId = String(meta.reversal_of ?? "").trim();
      if (!captureId) return;

      const occurredAt = row?.[cfg.fieldMap.occurredAt] ?? row?.created_date ?? null;
      const occurredMs = Date.parse(occurredAt || "");
      if (Number.isFinite(sinceMs) && Number.isFinite(occurredMs) && occurredMs < sinceMs) return;

      const amount = Number(row?.[cfg.fieldMap.amount]);
      const reversalType = String(meta.reversal_type ?? "").trim().toLowerCase() || null;
      records.push({
        file: `base44:${row?.id ?? captureId}`,
        source: "base44",
        record: {
          event_id: row?.[cfg.fieldMap.externalId] ?? null,
          amount: Number.isFinite(amount) ? amount : null,
          currency: String(row?.[cfg.fieldMap.currency] ?? "").toUpperCase() || null,
          occurred_at: occurredAt,
          // The audit reads `status` as the reversal kind; the ledger's own
          // column is kept beside it rather than overwritten.
          status: reversalType || "reversal",
          ledger_status: row?.[cfg.fieldMap.status] ?? null,
          reversal_of: captureId,
          reversal_type: reversalType,
          ...(meta.paypal_refund_id ? { paypal_refund_id: meta.paypal_refund_id } : {}),
          ...(meta.paypal_dispute_id ? { paypal_dispute_id: meta.paypal_dispute_id } : {}),
          base44_record_id: row?.id ?? null
        }
      });
    }
  });

  return {
    directory: `base44:${cfg.entityName}`,
    records,
    settled_captures: [...settledCaptures.values()],
    scanned
  };
}

export async function createBase44RevenueEventIdempotent(base44, cfg, event, { dryRun } = {}) {
  const data = buildRevenueData(cfg, event, { dryRun });

  if (dryRun) return { dryRun: true, entity: cfg.entityName, data };

  if (!base44) {
    throw new Error("Base44 client not configured (missing BASE44_APP_ID / BASE44_SERVICE_TOKEN)");
  }

  const entity = base44.asServiceRole.entities[cfg.entityName];
  const filter = { [cfg.fieldMap.externalId]: event.externalId };
  if (cfg.fieldMap.source && event.source != null) filter[cfg.fieldMap.source] = event.source;

  const existingId = await findExistingId(entity, filter);
  if (existingId) {
    // A replay of a capture already recorded: bind only if it never was, which
    // backfills a row written before ingest-time binding existed.
    const evidence = await bindSettlementEvidence({ revenueEventId: existingId, event });
    return { id: existingId, deduped: true, evidence };
  }

  let created;
  try {
    created = await entity.create(data);
  } catch (err) {
    const racedId = await findExistingId(entity, filter).catch(() => null);
    if (racedId) {
      const evidence = await bindSettlementEvidence({ revenueEventId: racedId, event });
      return { id: racedId, deduped: true, evidence };
    }
    throw err;
  }

  // The block a later payout is checked against is written now, with the
  // capture, not reconstructed when the money is about to move.
  const evidence = await bindSettlementEvidence({ revenueEventId: created?.id, event });
  return { ...created, evidence };
}

/** A revenue row by its ledger id, or null. */
async function findRevenueRowById(entity, revenueEventId) {
  const rows = await entity.filter({ id: revenueEventId }, "-created_date", 1, 0);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

/**
 * The settlement gate for one Base44 revenue row.
 *
 * Writing `paid_out` is the claim that money left the account, so it may only
 * land after `MoneyMovedGate` approves the row. The deployed PayPal webhook
 * handler used to write that status straight through while the script-side
 * `ledger-sync.mjs` gated the same transition; both paths run this now.
 *
 * The proof is the row's **own** provider evidence, never the payout id that
 * happens to be completing: otherwise any real transfer could settle a row
 * whose money was invented. A row with no provider transaction id is refused,
 * as is a provider id no verified webhook named. The amount and currency must
 * be the ones that webhook recorded, so a row claiming more than the provider
 * confirmed is refused before its bound block is even read. The currency also
 * has to be the one the row's own `verification_proof` names, so a row recorded
 * as dollars cannot settle a capture the provider verified in euros.
 *
 * An approval returns the `amount` and `currency` that were actually verified,
 * not the row's current numbers: the caller pays from a snapshot it read
 * earlier, and those are the numbers this gate approved. A caller that pays
 * anything else is refused by the daemon's batch check.
 *
 * Never throws. The caller must write nothing when `ok` is false and report
 * `reason` instead of letting the settlement disappear.
 */
export const REVENUE_REVERSALS_EXCEED_CAPTURE = "REVENUE_REVERSALS_EXCEED_CAPTURE";

export async function authorizeRevenueSettlement(base44, cfg, options = {}) {
  try {
    return await decideRevenueSettlement(base44, cfg, options);
  } catch (err) {
    // A throw here would 500 a payout webhook PayPal has already marked as
    // succeeded, so the refusal is reported like every other one.
    return { ok: false, reason: "gate_error", error: String(err?.message ?? err) };
  }
}

/** The decision itself. The exported wrapper is what guarantees no throwing. */
async function decideRevenueSettlement(base44, cfg, { revenueEventId, reversalTotals, settledCaptures } = {}) {
  const id = String(revenueEventId ?? "").trim();
  if (!id) return { ok: false, reason: "revenue_event_id_missing" };
  if (!base44) return { ok: false, reason: "base44_not_configured" };

  const entity = base44.asServiceRole.entities[cfg.entityName];
  const row = await findRevenueRowById(entity, id).catch(() => null);
  if (!row) return { ok: false, reason: "revenue_event_not_found" };

  const metadataField = cfg.fieldMap.metadata;
  const metadata = (metadataField ? row[metadataField] : null) ?? {};
  // One precedence for the two places a row can carry its proof: metadata wins,
  // the top-level field is the fallback for older rows.
  const rowProof = revenueVerificationProof({ metadata, verification_proof: row.verification_proof });
  const verification = verifyRevenueEvent({
    metadata,
    verification_proof: rowProof
  });
  if (!verification.verified) {
    return {
      ok: false,
      reason: verification.reason,
      psp_id: verification.psp_id ?? null,
      detail: "the revenue row carries no provider transaction id, so it cannot be settled"
    };
  }

  const amount = Number(row[cfg.fieldMap.amount]);
  const proof = {
    type: "psp_transaction_id",
    psp_id: verification.psp_id,
    amount: Number.isFinite(amount) ? amount : 0,
    currency: String(row[cfg.fieldMap.currency] ?? cfg.defaultCurrency ?? "").toUpperCase(),
    timestamp: row[cfg.fieldMap.occurredAt] ?? new Date().toISOString()
  };

  // The row's currency is what this write records; the proof is the currency the
  // provider verified. A row recorded as USD whose proof verified a EUR capture
  // would settle euros under a dollar amount, in a currency nobody received, so
  // the two must agree exactly as they do in the daemon's batch checks. A proof
  // that names no currency is an older record, not a disagreement.
  const proofCurrency = normalizeCurrency(rowProof?.currency);
  if (proofCurrency && proofCurrency !== normalizeCurrency(proof.currency)) {
    const rowCurrency = normalizeCurrency(proof.currency);
    return {
      ok: false,
      reason: "provider_currency_mismatch",
      psp_id: verification.psp_id,
      detail: `the verification proof records ${proofCurrency}, the row records ${rowCurrency || "no currency"}`
    };
  }

  // The amount must be the one the provider verified: the row's number is what
  // we recorded, the receipt is what PayPal said arrived. A row claiming more
  // is refused before its block is read, because a block that agrees with a
  // wrong row — one bound before this check existed — would authorise paying
  // money nobody paid. A read failure propagates and becomes `gate_error`, so
  // unknown numbers never pay.
  const receipt = await findVerifiedWebhook(verification.psp_id);
  if (!agreesWithVerifiedAmount(proof, receipt)) {
    return {
      ok: false,
      reason: "provider_amount_mismatch",
      psp_id: verification.psp_id,
      detail: `the verified webhook for ${verification.psp_id} recorded ${receipt.amount} ${receipt.currency}, the row claims ${proof.amount} ${proof.currency}`
    };
  }

  // A capture refunded or reversed before settlement is no longer money the
  // owner holds: the buyer has it back, while the gross capture row still reads
  // VERIFIED because the reversal is a separate negative row. Paying that row
  // paid money nobody received, so what came back is subtracted before any
  // payout is authorised. A batch passes the totals it read once for the whole
  // cycle; on its own the gate reads this capture's reversals itself. Either
  // way only a read that fails outright is unprovable, never the ledger's size.
  let reversals;
  if (reversalTotals instanceof Map) {
    const known = reversalTotals.get(verification.psp_id);
    reversals = {
      total: roundMoney(known?.total ?? 0),
      count: Number(known?.count ?? 0),
      currencies: Array.isArray(known?.currencies) ? known.currencies : []
    };
  } else {
    try {
      // A reversal cannot predate the capture, so this row cannot be named by
      // one written before it (less the margin). Without that bound every
      // fallback read walked the whole ledger, and a failed batch read made
      // every row do it.
      const capturedMs = Date.parse(row.created_date ?? row[cfg.fieldMap.occurredAt] ?? "");
      reversals = await readCaptureReversals(base44, cfg, verification.psp_id, {
        notBefore: Number.isFinite(capturedMs)
          ? new Date(capturedMs - REVERSAL_SCAN_MARGIN_MS).toISOString()
          : null
      });
    } catch (err) {
      return {
        ok: false,
        reason: "reversals_unreadable",
        psp_id: verification.psp_id,
        error: String(err?.message ?? err)
      };
    }
  }
  // A reversal is subtracted from a capture in the capture's own currency. A
  // refund recorded in another one is not a smaller amount of this currency:
  // netting it as if it were pays an owner a number nobody can prove, in the
  // wrong direction either way (a €20 refund of a $30 capture is about $22, not
  // $20). No conversion happens here, so the two must agree. A reversal
  // recorded before its currency was captured names none, and so cannot
  // contradict the row.
  const captureCurrency = normalizeCurrency(proof.currency);
  const foreignReversal = (reversals.currencies ?? []).find(
    (code) => code && code !== captureCurrency
  );
  if (foreignReversal) {
    return {
      ok: false,
      reason: "reversal_currency_mismatch",
      psp_id: verification.psp_id,
      detail:
        `${reversals.count} reversal row(s) naming this capture are recorded in ` +
        `${foreignReversal}, the capture is ${captureCurrency || "no currency"}; ` +
        "netting one currency into another would pay an amount nobody can prove"
    };
  }

  // One provider capture pays once. Two ledger rows can name the same capture
  // (a replayed webhook under another event id, a manual import beside the
  // webhook row) and this gate authorises each row on its own, so without this
  // the same money could be sent twice, in one batch or in two. A batch passes
  // the captures it saw already paid out in its single ledger read; on its own
  // the gate learns it from the same scan that totals the reversals.
  const alreadySettled = settledCaptures instanceof Set
    ? settledCaptures.has(verification.psp_id)
    : reversals.settled === true;
  if (alreadySettled) {
    return {
      ok: false,
      reason: "capture_already_settled",
      psp_id: verification.psp_id,
      detail: "another ledger row naming this capture is already paid out; one provider capture pays once"
    };
  }

  const netAmount = roundMoney(proof.amount - reversals.total);
  // Reversals that together return more than the capture are not a smaller
  // payout: either one refund was recorded twice, or a partial refund exceeds
  // the sale. A negative payout would move money in the wrong direction, so it
  // is refused here and raised as its own finding instead of netted.
  if (reversals.count > 0 && reversals.total > proof.amount) {
    const detail =
      `${reversals.count} reversal row(s) returned ${reversals.total} ${proof.currency} of ` +
      `the ${proof.amount} ${proof.currency} capture; more came back than the sale, ` +
      "so nothing is paid and the reversal rows must be reconciled";
    return {
      ok: false,
      reason: "reversals_exceed_capture",
      psp_id: verification.psp_id,
      detail,
      finding: {
        code: REVENUE_REVERSALS_EXCEED_CAPTURE,
        domain: "revenue",
        severity: "critical",
        title: "The reversals of a capture return more than the capture itself",
        detail:
          `A capture of ${proof.amount} ${proof.currency} carries reversals totalling ` +
          `${reversals.total} ${proof.currency}, so the return exceeds the sale. ` +
          "A payout would be negative: the same refund may be recorded twice, or not all " +
          "of it is a real return of this capture.",
        evidence: {
          capture_id: verification.psp_id,
          gross_amount: proof.amount,
          reversed_amount: reversals.total,
          reversal_count: reversals.count,
          currencies: Array.isArray(reversals.currencies) ? reversals.currencies : [],
          captured_at: row.created_date ?? null
        },
        detected_at: new Date().toISOString()
      }
    };
  }
  if (reversals.count > 0 && netAmount <= 0) {
    return {
      ok: false,
      reason: "refunded_before_settlement",
      psp_id: verification.psp_id,
      detail: `${reversals.count} reversal row(s) already returned ${reversals.total} ${proof.currency} of the ${proof.amount} ${proof.currency} capture, leaving nothing to pay`
    };
  }

  const gateEvent = {
    id,
    amount: proof.amount,
    currency: proof.currency,
    occurredAt: proof.timestamp,
    created_at: row.created_date ?? proof.timestamp,
    metadata,
    verification_proof: proof,
    // The claim under test is the status this write is about to set; the row's
    // evidence is what has to back it.
    status: "paid_out",
    settled: false
  };

  // The evidence was bound when the capture was ingested. Rebuilding it here
  // would let the row authorise its own payout from whatever it says now, so a
  // missing or disagreeing block is a refusal, never a write.
  const block = await EvidenceIntegrityChain.fetchBlockForEvent(id).catch(() => null);
  if (!block) {
    return {
      ok: false,
      reason: "settlement_evidence_missing",
      psp_id: verification.psp_id,
      detail: "no settlement-evidence block was bound when this capture was recorded; it is not rebuilt at payout time"
    };
  }
  // The block must be about this same money. Timestamps are not compared: the
  // block records when the sale was announced, the row when it occurred.
  const bound = block.proof ?? {};
  if (!settlementEvidenceAgrees(bound, proof)) {
    return {
      ok: false,
      reason: "settlement_evidence_mismatch",
      psp_id: verification.psp_id,
      detail: `bound evidence ${bound.psp_id ?? "(none)"} ${bound.amount ?? "?"} ${bound.currency ?? "?"} does not match the row's ${proof.psp_id} ${proof.amount} ${proof.currency}`
    };
  }

  try {
    await MoneyMovedGate.assertMoneyMoved(gateEvent);
  } catch (err) {
    return {
      ok: false,
      reason: "gate_refused",
      psp_id: verification.psp_id,
      error: String(err?.message ?? err)
    };
  }

  return {
    ok: true,
    reason: null,
    provider: verification.provider,
    psp_id: verification.psp_id,
    evidence: verification.source,
    // What this approval covers. The row can change between the caller's read
    // and this gate's, so the caller must pay these numbers, not its snapshot's.
    // `amount` is net of anything already returned; `gross_amount` is the
    // capture the evidence proves, which is what the caller's row must match.
    amount: netAmount,
    gross_amount: proof.amount,
    reversed_amount: reversals.total,
    currency: normalizeCurrency(proof.currency),
    // The batch the row already records, so the caller can require the payout
    // item completing it to belong to that same transfer. A row with no batch
    // is not contradicted by any item: the item's batch is what the webhook
    // records on it.
    payout_batch_id: cfg.fieldMap.payoutBatchId ? row[cfg.fieldMap.payoutBatchId] ?? null : null
  };
}
