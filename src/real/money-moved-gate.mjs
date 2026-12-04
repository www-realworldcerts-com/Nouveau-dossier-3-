// src/real/money-moved-gate.mjs
import { ProofValidator } from './proof-validator.mjs';
import { EvidenceIntegrityChain } from './evidence-integrity.mjs';
import { classifyRevenueProof, revenueVerificationProof } from './revenue-verification.mjs';
import { RedressEngine } from '../resilience/redress.mjs';
import { readLedgerReversalFacts } from './ledger/reversals.mjs';
import { recordSettlementPspUnverified } from '../resilience/settlement-blocks.mjs';
import { PSP_UNVERIFIED_SKIP_ENV, verifyPayPalCapture } from './psp/paypal-capture-verifier.mjs';

/** The only statuses that can mean money moved. */
const MOVED_STATUSES = ['VERIFIED', 'settled', 'paid_out'];

/** Amounts this close are the same money; two floats can differ by rounding. */
const AMOUNT_TOLERANCE = 0.005;

/** Where the revenue ledger lives, matching the CLI and the dispatching webhook. */
function ledgerDirectory(env, override) {
  return override || env.REVENUE_LEDGER_DIR || env.LEDGER_DIR || 'data/autonomous/ledger';
}

/**
 * The money the ledger records as returned for one capture.
 *
 * Reversal rows are the negative, capture-keyed events `reversals.mjs` writes,
 * so the refunded total is the magnitude of the rows keyed to this capture.
 */
function ledgerRefundTotal(captureId, dir) {
  const id = String(captureId ?? '').trim();
  if (!id) return 0;
  let total = 0;
  for (const fact of readLedgerReversalFacts(dir)) {
    if (String(fact.capture_id) !== id) continue;
    const amount = Math.abs(Number(fact.amount));
    if (Number.isFinite(amount)) total += amount;
  }
  return total;
}

export class MoneyMovedGate {
  /**
   * PSP-backed capture verifier. Reassignable in tests (stubbed provider).
   * Production uses verifyPayPalCapture, which contacts PayPal when creds exist.
   */
  static verifyCapture = verifyPayPalCapture;

  /**
   * HARD GATE:
   * This must be called before:
   * - settlement
   * - reporting
   * - revenue aggregation
   */
  static async assertMoneyMoved(event, {
    reversalDir = null,
    reversalTotal = null,
    env = process.env
  } = {}) {
    if (!event) {
      throw new Error('MONEY_GATE_FAIL: event_missing');
    }

    // A velocity-without-revenue freeze halts new settlements until the
    // capital-efficiency audit is done or the freeze expires.
    const redress = new RedressEngine();
    if (!redress.isSettlementAllowed()) {
      throw new Error('MONEY_GATE_FAIL: settlement_frozen_velocity_without_revenue');
    }

    if (event.status === 'hallucination') {
      throw new Error('MONEY_GATE_FAIL: hallucinated_event');
    }

    // 1. The proof object must name a transaction a provider issued. A proof
    //    the system generated about itself (`autonomous_execution`, a
    //    `PROOF_*` id) is a claim, not evidence that money moved, so the gate
    //    refuses it here instead of trusting a downstream validator to keep
    //    noticing.
    const proof = revenueVerificationProof({
      metadata: event.metadata,
      verification_proof: event.verification_proof
    });
    if (proof) {
      const verdict = classifyRevenueProof(proof);
      if (!verdict.verified) {
        const id = verdict.psp_id ? `: ${verdict.psp_id}` : '';
        throw new Error(`MONEY_GATE_FAIL: proof_not_provider_backed (${verdict.reason}${id})`);
      }
    }

    // 2. Proof must be invariant-valid
    await ProofValidator.assertValid(event);

    // 3. Evidence must be immutably chained
    await EvidenceIntegrityChain.assertEventBound(event.id);

    // 4. Settlement is a one-way door: an event that is already settled must
    //    not be settled (or reported as newly moved money) a second time.
    if (event.settled === true) {
      throw new Error('MONEY_GATE_FAIL: already_settled');
    }

    // 5. The event must claim money moved. Anything else is still verifying,
    //    and this gate is not the place to confirm it.
    if (!MOVED_STATUSES.includes(event.status)) {
      throw new Error(`MONEY_GATE_FAIL: invalid_status (${event.status})`);
    }

    // 6. PSP-backed confirmation. The registry and evidence chain are records
    //    we hold; before money moves, ask the provider itself whether the
    //    capture exists with the recorded amount and currency, so a row can
    //    never be marked paid_out on a capture PayPal never confirmed.
    const pspProof = revenueVerificationProof({
      metadata: event.metadata,
      verification_proof: event.verification_proof
    });
    if (pspProof?.psp_id) {
      let pspResult;
      try {
        pspResult = await MoneyMovedGate.verifyCapture(pspProof.psp_id, {
          amount: pspProof.amount,
          currency: pspProof.currency
        });
      } catch (err) {
        throw new Error(`MONEY_GATE_FAIL: psp_capture_unreachable (${err?.message ?? err})`);
      }
      // The provider was not asked. That is only reachable when the operator
      // acknowledged it, and even then it is reported: a gate that silently
      // stopped verifying looks exactly like a gate that verified, and the
      // revenue would be paid on stored proof alone.
      if (pspResult?.skipped === true) {
        const detail = pspResult.detail ? ` (${pspResult.detail})` : '';
        const message =
          `capture ${pspProof.psp_id} was not verified against PayPal` +
          `${pspResult.reason ? `: ${pspResult.reason}` : ''}${detail}; ` +
          `${PSP_UNVERIFIED_SKIP_ENV} allows the skip, so the capture is paid unconfirmed`;
        recordSettlementPspUnverified(process.cwd(), {
          revenue_event_id: event.id ?? null,
          psp_transaction_id: pspProof.psp_id,
          amount: pspProof.amount ?? null,
          currency: pspProof.currency ?? null,
          reason: pspResult.reason ?? 'psp_not_configured',
          detail: message,
          source: 'money-moved-gate'
        });
        process.stderr.write(`FINDING REVENUE_PSP_VERIFICATION_SKIPPED [high] ${message}\n`);
      } else if (!pspResult || pspResult.ok !== true) {
        if (pspResult?.reason === 'psp_not_configured') {
          const detail = pspResult.detail ? `: ${pspResult.detail}` : '';
          throw new Error(
            `MONEY_GATE_FAIL: psp_verification_unavailable (PayPal credentials are not configured${detail}; ` +
            `set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET, or ${PSP_UNVERIFIED_SKIP_ENV}=1 to skip the check deliberately)`
          );
        }
        const reason = pspResult?.reason ? `: ${pspResult.reason}` : '';
        const providerAmount = pspResult?.amount != null
          ? ` (provider: ${pspResult.amount} ${pspResult.currency ?? ''})`
          : '';
        throw new Error(`MONEY_GATE_FAIL: psp_capture_not_confirmed${reason}${providerAmount}`);
      }

      // The provider's refunded amount must be the refund the ledger records.
      // A capture refunded at PayPal still reads COMPLETED at the full amount,
      // and the ledger only knows about a refund once its webhook was written:
      // a refund PayPal took back that the ledger has not recorded would be
      // paid out at the full capture amount, and one the ledger records that
      // the provider does not would be netted against money that was never
      // returned. A skip asked the provider nothing, so there is nothing to
      // compare and the skip is already reported on its own.
      // Only a verifier that reports the refunded amount can be compared, and
      // the production verifier always does (0 included). One that says nothing
      // about refunds — an older verifier — cannot answer the question.
      if (pspResult?.ok === true && pspResult.skipped !== true
          && pspResult.refunded_amount != null
          && Number.isFinite(Number(pspResult.refunded_amount))) {
        const providerRefunded = Number(pspResult.refunded_amount);
        const currency = pspResult.currency || pspProof.currency || '';
        const recorded = reversalTotal != null
          ? Number(reversalTotal)
          : ledgerRefundTotal(pspProof.psp_id, ledgerDirectory(env, reversalDir));
        if (!Number.isFinite(providerRefunded) || !Number.isFinite(recorded)) {
          throw new Error(`MONEY_GATE_FAIL: psp_refund_unreadable (capture ${pspProof.psp_id})`);
        }
        if (Math.abs(providerRefunded - recorded) > AMOUNT_TOLERANCE) {
          throw new Error(
            `MONEY_GATE_FAIL: psp_refund_mismatch (provider: ${providerRefunded} ${currency}, ` +
            `ledger: ${recorded} ${currency}; capture ${pspProof.psp_id})`
          );
        }
      }
    }

    // If this returns, money is REAL
    return true;
  }
}
