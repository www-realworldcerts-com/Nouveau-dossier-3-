import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
    appendAudit,
    heartbeatAgeMs,
    heartbeatPath,
    missingLiveEnv,
    readHeartbeat
} from '../swarm/loop-health.mjs';
import { ProcurementStore } from '../procurement/store.mjs';
import { evaluatePo } from '../procurement/po.mjs';
import { buildContentieuxCases } from '../procurement/contentieux.mjs';
import { RedressEngine } from './redress.mjs';
import { probeVerdictHint } from './webhook-probe.mjs';
import { normalizeDeadLetterOldestAgeHours } from '../financial/paypal-webhook-dead-letter.mjs';
import { storefrontVerdictHint } from './storefront-probe.mjs';
import { loadWebhookMetricsBaseline, saveWebhookMetricsBaseline } from './webhook-metrics-baseline.mjs';
import { isCompensationReversal, readLedgerRecords } from '../real/ledger/reversals.mjs';
import {
    assessPayoutClaimStoreBackup,
    assessPayoutClaimStoreStorage,
    autoApprovedTotals,
    exportedClaimsAwaitingConfirmation,
    openPayoutClaims,
    PAYOUT_CLAIM_STORE_ENV,
    PAYOUT_CLAIM_STORE_BACKUP_MALFORMED,
    PAYOUT_CLAIM_STORE_BACKUP_MISSING,
    PAYOUT_CLAIM_STORE_BACKUP_STALE,
    PAYOUT_CLAIM_STORE_INSTANCE_LOCAL,
    PAYOUT_CLAIM_STORE_MALFORMED,
    PAYOUT_CLAIM_STORE_UNCLASSIFIABLE,
    payoutClaimStorePath,
    payoutClaimStoreStorageReport,
    readPayoutClaims,
    readSettlementHealth,
    settlementHealthSummary
} from '../financial/payout-claims.mjs';
import {
    SETTLEMENT_DAEMON_ERROR,
    SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH,
    SETTLEMENT_EVIDENCE_UNBOUND,
    SETTLEMENT_HELD,
    SETTLEMENT_PSP_UNVERIFIED,
    openSettlementBlocks,
    readSettlementBlocks
} from './settlement-blocks.mjs';
import {
    openUnmatchedReversals,
    readUnmatchedReversals
} from './unmatched-reversals.mjs';

/**
 * Silent-failure ("faillite silencieuse") protocol.
 *
 * Silent failure is the failure mode this repository has actually suffered:
 * the loop stopped, nothing recorded it, no alarm fired, and the absence of a
 * signal was mistaken for the absence of a problem. This module treats a
 * missing, stale or blocked signal as a finding, quantifies the obligations
 * that are not being met, and produces a redress plan with an owner action,
 * a deadline and a verification step for every finding.
 *
 * It never moves money. Monetary redress stays owner-gated.
 */

export const SEVERITY_RANK = { low: 1, warning: 2, medium: 2, high: 3, critical: 4 };

/**
 * Whether an unresolved finding escalates under the silence budget.
 *
 * The budget is what stops a tolerated signal from being silent forever, so it
 * applies to every finding by default, drifts included. A catalog entry can set
 * `escalates: false` when the condition it reports cannot be cleared by acting
 * on it — a host that cannot classify its storage will measure the same way on
 * every run — because for those the choice would otherwise be silence or a
 * permanently critical host: a finding that escalates is one an owner can never
 * close, which teaches everyone to ignore the alarm. Such an entry stays an
 * advisory: it is reported, kept in state and printed, and it never becomes
 * critical or trips `--fail-on` on its own.
 */
export function findingEscalates(code) {
    return FINDING_CATALOG[code]?.escalates !== false;
}
export const DEFAULT_MAX_SILENCE_MIN = 90;
export const DEFAULT_STALL_DAYS = 7;
export const DEFAULT_EXPORT_CONFIRM_DAYS = 3;
export const DEFAULT_SILENCE_BUDGET_HOURS = 24;
export const DEFAULT_DEAD_LETTER_RETRY_STALE_MIN = 30;
export const DEFAULT_REVERSAL_WINDOW_DAYS = 30;
// Two figures for the same money can differ by float noise when the amounts are
// summed in another order; half a cent is not a disagreement about what the
// daemon approved.
const BUDGET_MISMATCH_TOLERANCE = 0.005;

export const FINDING_CATALOG = {
    LOOP_HEARTBEAT_MISSING: {
        domain: 'operations',
        severity: 'critical',
        title: 'Swarm loop has never recorded a heartbeat',
        impact: 'No tick is proven to run: sales, payouts and PO tracking are all unowned.',
        containment: 'Treat every autonomous claim as stale; no settlement may be reported as successful.',
        obligation: 'Restore a scheduled loop and prove it with a fresh heartbeat.',
        remedy: 'Configure the live environment, run a bounded tick, confirm the heartbeat file is fresh.',
        mitigation: 'Dead-man switch: the tick workflow fails when the heartbeat is older than 90 minutes.',
        verification: '`node scripts/swarm-tick.mjs --check-only` exits 0.',
        owner_action: 'Set live credentials and run `npm run swarm:tick`.',
        sla_hours: 1
    },
    LOOP_HEARTBEAT_STALE: {
        domain: 'operations',
        severity: 'critical',
        title: 'Swarm loop heartbeat is stale',
        impact: 'The loop may have stopped silently; nothing is executing or earning.',
        containment: 'Fail the pipeline, page the owner and block money-moving tasks.',
        obligation: 'Restart the loop and record why it stopped.',
        remedy: 'Inspect the last tick log, fix the failing step, run a tick and confirm the heartbeat.',
        mitigation: 'Scheduled workflow with `--check-only --max-silence-min 90` plus the supervisor backoff.',
        verification: 'A heartbeat younger than the silence budget exists and the next scheduled tick succeeds.',
        owner_action: 'Run `npm run swarm:doctor`, then `npm run swarm:tick`.',
        sla_hours: 1
    },
    LOOP_BLOCKED: {
        domain: 'revenue',
        severity: 'high',
        title: 'Loop ticks but is blocked from earning',
        impact: 'The system looks alive — fresh heartbeat, green process — while no revenue or delivery can happen.',
        containment: 'Label the loop "running but non-earning"; stop reporting healthy status.',
        obligation: 'Provide the missing configuration so ticks can execute revenue work.',
        remedy: 'Add the missing environment variables/secrets listed in the evidence, then run a live tick.',
        mitigation: 'Doctor preflight and this sentinel classify blocked ticks as findings, not success.',
        verification: 'A tick reports `ok` with `revenue_enabled: true` and missing_env empty.',
        owner_action: 'Set the missing secrets and rerun the tick workflow.',
        sla_hours: 4
    },
    REVENUE_STALL: {
        domain: 'revenue',
        severity: 'high',
        title: 'No confirmed revenue for longer than the stall window',
        impact: 'Operating costs and pre-paid obligations continue while inflow is zero: the definition of silent bankruptcy.',
        containment: 'Halt new settlements and require a capital-efficiency audit before resuming.',
        obligation: 'Restore a revenue path or stop incurring obligations.',
        remedy: 'Audit pricing/publish/checkout, publish approved offers, verify a real payment and record it.',
        mitigation: 'Velocity-without-revenue circuit breaker in the self-redress engine.',
        verification: 'A new externally confirmed revenue event appears in the ledger within the stall window.',
        owner_action: 'Review the sales pipeline and confirm one end-to-end paid order.',
        sla_hours: 24
    },
    PROCUREMENT_DELIVERY_STALL: {
        domain: 'procurement',
        severity: 'high',
        title: 'Placed purchase orders have not been delivered',
        impact: 'Owner funds are committed and the swarm cannot show a successful delivery.',
        containment: 'Keep the POs open; never mark them delivered without carrier evidence.',
        obligation: 'Obtain delivery or a refund for every stalled PO.',
        remedy: 'Contact the carrier/supplier with the tracking number, ingest scans, record POD, verify 3-way match.',
        mitigation: 'PO delivery evidence gate and AMANA scan ingestion.',
        verification: 'Each stalled PO reaches delivered/verified with POD, weight, city and invoice match.',
        owner_action: 'Provide carrier tracking/POD or escalate the order with the supplier.',
        sla_hours: 48
    },
    PROCUREMENT_CONTENTIEUX: {
        domain: 'procurement',
        severity: 'high',
        title: 'Purchase orders need contentieux action',
        impact: 'Paid or committed orders are late, held or unverifiable, so owner funds are exposed without a delivery.',
        containment: 'Keep every listed case open; do not close a PO or release payment without the missing evidence.',
        obligation: 'Resolve every contentieux case by obtaining delivery or a refund.',
        remedy: 'Open the case file, request the missing evidence from the supplier/carrier, and escalate per the case next action.',
        mitigation: 'Contentieux case generation in every audit, with case IDs, amounts and aging.',
        verification: 'The next audit reports zero contentieux cases and no PO older than the stall window.',
        owner_action: 'Work the high-severity cases first and provide carrier POD or supplier refund evidence.',
        sla_hours: 48
    },
    DELIVERY_UNVERIFIED: {
        domain: 'procurement',
        severity: 'medium',
        title: 'Deliveries recorded without completed verification',
        impact: 'Goods may be missing or short while the PO looks fulfilled.',
        containment: 'Keep the PO on hold; no closure and no payout against it.',
        obligation: 'Complete the 3-way match or reject the delivery.',
        remedy: 'Attach the goods receipt and supplier invoice, resolve holds, re-run verification.',
        mitigation: 'Verified-only closure (`close` requires status verified).',
        verification: '`npm run procurement -- verify` exits 0 and the PO status is verified.',
        owner_action: 'Supply the goods receipt and invoice, or confirm the dispute.',
        sla_hours: 24
    },
    FULFILLMENT_BACKLOG: {
        domain: 'fulfillment',
        severity: 'high',
        title: 'Customer fulfillment queue has aged pending items',
        impact: 'Customers paid but received nothing; silent churn and refund exposure.',
        containment: 'Stop new sales promises until the backlog is cleared.',
        obligation: 'Deliver or refund every pending order.',
        remedy: 'Work the fulfillment queue oldest-first and record proof of delivery/refund.',
        mitigation: 'Backlog age detection in this sentinel.',
        verification: 'No order whose latest queue line is PENDING_DELIVERY is older than the stall window.',
        owner_action: 'Fulfil or refund the oldest pending orders.',
        sla_hours: 48
    },
    FULFILLMENT_QUEUE_STALLED: {
        domain: 'fulfillment',
        severity: 'high',
        title: 'Fulfillment queue stopped advancing',
        impact: 'Orders are still owed delivery, but no attempt, retry or delivery line has been written for longer than the stall window. The drain is not running, is stuck, or keeps skipping the order without recording an attempt, so the queue looks merely old while nothing will move it.',
        containment: 'Treat the drain as down: do not report fulfilment as healthy or the pending orders as progressing, and stop promising delivery dates until it advances again.',
        obligation: 'Restore a drain that appends a queue line for every attempt, and deliver or refund every order still pending.',
        remedy: 'Check that the supervisor/tick runs the fulfilment drain (it drains before the audit) and read its output for the failing step; fix the cause, run `npm run fulfillment:drain -- --apply`, and confirm each order\'s latest queue line moves.',
        mitigation: 'Every drain attempt appends a queue line with attempt bookkeeping, and every audit compares each undelivered order\'s latest line against the stall window.',
        verification: 'No undelivered order outside the pending-delivery backlog has its latest queue line older than the stall window.',
        owner_action: 'Check the drain output and whether the loop is running it, then rerun the drain and confirm the queue advances.',
        sla_hours: 24
    },
    FULFILLMENT_DELIVERY_EXHAUSTED: {
        domain: 'fulfillment',
        severity: 'critical',
        title: 'Paid order stopped being delivered after exhausting its retries',
        impact: 'The buyer was charged, delivery kept failing, and the drain has stopped retrying: without a human the order never delivers, so the customer sees a paid order with no product and a refund or chargeback follows.',
        containment: 'Treat the fulfilment queue as unhealthy while a dead order sits in it; do not report the order as delivered or fulfilled.',
        obligation: 'Deliver the purchased access manually or refund the captured payment.',
        remedy: 'Read the recorded last_reason (payer email, FULFILLMENT_ACCESS_SECRET, Resend), fix the cause, deliver by hand, then append a DELIVERED line for the order id; refund instead if delivery is impossible.',
        mitigation: 'The drain caps retries and writes DELIVERY_EXHAUSTED to the queue; every audit reads the queue and records it as an incident finding, so it is not left in drain/supervisor output only.',
        verification: 'The latest queue line for each order is DELIVERED (or a recorded refund) and the next audit reports no FULFILLMENT_DELIVERY_EXHAUSTED finding.',
        owner_action: 'Deliver or refund the listed orders and record the outcome in the fulfilment queue.',
        sla_hours: 4
    },
    REVENUE_REVERSAL_SOURCE_MISMATCH: {
        domain: 'revenue',
        severity: 'critical',
        title: 'The local and production copies of a reversal disagree on the money',
        impact: 'One refund or dispute exists in both ledgers under one provider id but with different amounts or currencies. The merge keeps one copy, so whichever source is read first decides how much money the books say came back: a wrong amount is netted against a capture and every total, payout and reconciliation built on it is wrong, with no signal that the two writers disagreed.',
        containment: 'Do not trust either copy or settle the affected capture until the provider amount is known. Do not hand-edit one copy to match the other without provider evidence.',
        obligation: 'Reconcile the disagreed reversal against the provider refund or dispute and record the correct amount and currency in both ledgers.',
        remedy: 'Look up the refund or dispute id at PayPal, compare its amount and currency with both recorded copies, then correct the wrong row through the idempotent reversal write (the provider id keeps one row) and confirm the duplicate write is refused.',
        mitigation: 'mergeRevenueReversals compares every duplicate provider identity before keeping the first record and reports each disagreement, so an amount or currency conflict is an incident instead of a silent choice of source.',
        verification: 'Both ledgers hold one row for the provider refund or dispute, with the provider\'s amount and currency, and the next audit reports no REVENUE_REVERSAL_SOURCE_MISMATCH finding.',
        owner_action: 'Check each listed refund or dispute at PayPal and correct the ledger copy that disagrees.',
        sla_hours: 4
    },
    REVENUE_REVERSED_AFTER_FULFILLMENT: {
        domain: 'revenue',
        severity: 'high',
        title: 'A delivered order was refunded, reversed or disputed',
        impact: 'The buyer paid, received the product, and the money was returned. A refund after delivery erases revenue that was already earned, and a dispute or reversal is a chargeback the provider already took back: unanswered, it becomes a permanent loss plus a fee.',
        containment: 'Do not re-charge the buyer or delete the reversal row; treat the delivered order as disputed until the reason is reviewed.',
        obligation: 'Decide whether each reversal is an accepted refund, and answer every dispute with delivery evidence.',
        remedy: 'Read the reversal and its capture row, confirm what was delivered to the buyer, then either accept the refund or submit the access pass, delivery time and support thread to PayPal for the dispute.',
        mitigation: 'Every audit nets reversal rows against their capture and matches them to the fulfilment queue by capture id, so a reversed delivered order is an incident finding instead of only a smaller revenue total.',
        verification: 'Each listed order has a recorded decision (refund accepted or dispute contested) and the next audit reports no REVENUE_REVERSED_AFTER_FULFILLMENT finding for it.',
        owner_action: 'Review the reversed orders and record whether the refund is accepted or the dispute is contested with delivery evidence.',
        sla_hours: 24
    },
    REVENUE_REVERSED_AFTER_SETTLEMENT: {
        domain: 'revenue',
        severity: 'high',
        title: 'A capture was refunded, reversed or disputed after it was paid out',
        impact: 'The owner sent the settlement, and the buyer then had the payment returned. The payout is gone and the revenue it settled is no longer money the business holds, but nothing reads a reversal back against a settled row: the loss appears only as a smaller ledger total, and a chargeback unanswered because nobody noticed becomes a permanent loss plus a fee.',
        containment: 'Do not re-pay the capture, and do not delete the reversal row. Treat the payout batch as reconciled-not-paid until the provider state is known.',
        obligation: 'Reconcile each listed payout batch with the provider, and decide whether the reversal is an accepted loss or a dispute to answer with delivery evidence.',
        remedy: 'Read the batch id and amount, find the payout batch and its reversal at the provider, then either accept the returned amount as a loss or submit delivery evidence for the dispute. The revenue row stays paid_out: this finding is about money that left the owner\'s account, not about settling it again.',
        mitigation: 'The Base44 reversal read collects paid-out captures with their payout batch from the same ledger pass as the reversals, and every audit joins the two, so a refund after settlement is an incident finding instead of only a smaller revenue total.',
        verification: 'Each listed batch has a recorded decision and the next audit reports no REVENUE_REVERSED_AFTER_SETTLEMENT finding for it.',
        owner_action: 'Check each listed payout batch with the provider and record whether the returned amount is accepted or contested.',
        sla_hours: 24
    },
    REVENUE_SETTLEMENT_BLOCKED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A payout succeeded but its revenue row was not marked paid_out',
        impact: 'PayPal paid the recipient while the ledger still says the money is unpaid. The payout is gone and the revenue it settled keeps being counted as outstanding, so every balance and every later payout decision is computed from a row that is already wrong.',
        containment: 'Do not replay the payout and do not hand-edit the revenue row without the provider evidence; treat the row as unknown until it is reconciled.',
        obligation: 'Reconcile the revenue row against the provider payout and record the outcome.',
        remedy: 'Read the recorded reason (self-issued proof, no provider id, gate refusal, update failure), confirm the capture against PayPal, then settle the row through the gated path or correct the proof so the gate can pass.',
        mitigation: 'The webhook appends every refused settlement to data/resilience/settlement-blocks.ndjson and every audit reads it back; a later successful settlement of the same row appends a closing line.',
        verification: 'The listed revenue rows are paid_out with a provider-confirmed proof and the next audit reports no REVENUE_SETTLEMENT_BLOCKED finding.',
        owner_action: 'Reconcile each listed revenue row against the PayPal payout and settle or correct it.',
        sla_hours: 4
    },
    REVENUE_REVERSALS_EXCEED_CAPTURE: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A capture carries refunds that exceed the capture itself',
        impact: 'More came back than the sale: either a refund was recorded twice, or part of it is not a real return of this capture. The gate refuses to pay a negative amount, so the capture is stuck and its exposure is unaccounted for.',
        containment: 'Do not net the excess into a negative payout and do not delete a refund row to make the capture payable again.',
        obligation: 'Reconcile the capture and its refunds against the provider and correct the duplicated or misattributed refund.',
        remedy: 'Read the capture id, gross amount, reversed amount and exposure on the finding, confirm them against the provider, then correct or remove the duplicated refund row; the capture settles normally once the refunds no longer exceed it.',
        mitigation: 'The money-moved gate computes the capture\'s reversal total and returns the excess as its own finding, and the audit reads the settlement block log back so a refused capture is an incident until it is reconciled.',
        verification: 'The capture\'s refunds no longer exceed it and the next audit reports no REVENUE_REVERSALS_EXCEED_CAPTURE finding.',
        owner_action: 'Reconcile the capture and its refunds with the provider and remove or correct the duplicated refund.',
        sla_hours: 4
    },
    REVENUE_PSP_VERIFICATION_SKIPPED: {
        domain: 'revenue',
        severity: 'high',
        title: 'A capture was paid without the provider confirming it',
        impact: 'The money-moved gate asks PayPal whether the capture exists, at the recorded amount and currency, before a row can be marked paid_out. This one was paid while the provider was never asked, because the deployment had no PayPal credentials and `MONEY_GATE_ALLOW_UNVERIFIED_PSP` allowed the skip. The payment rests on stored proof alone: a capture id the system recorded, an evidence chain the system wrote. If the capture does not exist at the provider, money left against revenue nobody paid.',
        containment: 'Treat the listed captures as unconfirmed until PayPal answers for them. Do not settle more rows this way and do not screenshot stored proof as payment confirmation.',
        obligation: 'Restore provider credentials so the gate can verify, then confirm every listed capture against PayPal and correct any that the provider does not hold.',
        remedy: 'Set `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` for the deployment (and confirm `PAYPAL_API_BASE_URL` points at the live API), then remove `MONEY_GATE_ALLOW_UNVERIFIED_PSP`. Look each listed capture id up in PayPal: one the provider confirms needs nothing further, and the row\'s next settlement closes this finding; one the provider does not hold is revenue that must be reversed and investigated as a fabricated or mis-keyed row.',
        mitigation: 'The gate appends a `psp_unverified` line to data/resilience/settlement-blocks.ndjson for every capture it pays with the check skipped, keyed by the revenue row, and every audit reads that log back; a later settlement of the same row closes the line.',
        verification: 'The deployment holds PayPal credentials with `MONEY_GATE_ALLOW_UNVERIFIED_PSP` unset, every listed capture is confirmed at the provider, and the next audit reports no REVENUE_PSP_VERIFICATION_SKIPPED finding.',
        owner_action: 'Set the PayPal credentials, remove the skip acknowledgement, then confirm each listed capture at the provider and reverse any the provider does not hold.',
        sla_hours: 4
    },
    SETTLEMENT_DAEMON_ERROR: {
        domain: 'revenue',
        severity: 'high',
        title: 'The settlement daemon is failing its cycles',
        impact: 'The daemon writes the payout claim, builds the batch and marks revenue settled. A cycle that fails before it can read the ledger settles nothing, and a rail batch that throws leaves its revenue unpaid. Until this line the failure reached console.error and an in-memory array only, so a daemon failing every cycle looked exactly like a queue with nothing due: health stayed green, no incident was raised, and settlements stalled for as long as the fault lasted.',
        containment: 'Do not re-pay or hand-edit the affected rows. A failure after a payout claim was written may have left a batch in flight, so treat its open claims as possibly paid until the provider is checked.',
        obligation: 'Restore the daemon until a full cycle completes, and reconcile any batch that failed around its claim.',
        remedy: 'Read the recorded phase, rail and error. A cycle failure usually means the revenue ledger could not be read (expired credentials, a Base44 outage, a malformed response); a batch failure means the claim store, the money-moved gate or a rail refused the batch. Fix the cause and confirm the next cycle completes. If a claim was left open, settle it with the provider before anything is retried.',
        mitigation: 'Every cycle and rail-batch failure appends a daemon_error line to data/resilience/settlement-blocks.ndjson, keyed on the daemon rather than a revenue row; a later cycle that completes without one appends the closing line, so the finding clears by itself.',
        verification: 'The daemon completes a full cycle, the settlement block log has no open daemon_error line, and the next audit reports no SETTLEMENT_DAEMON_ERROR finding.',
        owner_action: 'Read the recorded phase and error, fix the cause (ledger access, claim store, gate or rail), then confirm a full settlement cycle completes.',
        sla_hours: 4
    },
    SETTLEMENT_DAEMON_STALE: {
        domain: 'revenue',
        severity: 'high',
        title: 'The settlement daemon stopped publishing its budget',
        impact: 'The daemon publishes the money it may approve by itself every cycle, because those figures exist only in its process. A snapshot that is missing, unreadable or older than the daemon said it would refresh means no cycle has completed since then: the cap figures on disk are not the current budget, and settlement itself may have stopped. Unlike SETTLEMENT_DAEMON_ERROR this needs no failing cycle to be recorded — a daemon that died after a clean one leaves no failure anywhere.',
        containment: 'Do not treat the published budget as current, and do not raise a cap to make a batch fit: the queue may simply not be running.',
        obligation: 'Restore the daemon and confirm a cycle republishes the snapshot.',
        remedy: 'Check that the daemon process is running on the settlement host (`node auto_settlement_daemon.js --once` runs a single cycle and republishes the file), that `SETTLEMENT_CHECK_INTERVAL_MS` matches how often it should run, and that the path `SETTLEMENT_HEALTH_FILE` names (default: beside the payout claim store) is writable. A cycle that cannot read the claim store writes no snapshot on purpose, so the claim-store finding names that cause instead.',
        mitigation: 'Every cycle that reads the day\'s claims writes the per-currency budget with the time, the pid and the age at which a reader must consider it stale; the payout sentinel reads that file on the settlement host and reports it when it is missing, unreadable or older than promised.',
        verification: 'The snapshot exists, its `at` is within its `stale_after_ms`, and the next audit reports no SETTLEMENT_DAEMON_STALE finding.',
        owner_action: 'Restart the daemon or run one settlement cycle, then confirm the snapshot is republished.',
        sla_hours: 4
    },
    SETTLEMENT_AUTO_APPROVAL_EXHAUSTED: {
        domain: 'revenue',
        severity: 'medium',
        title: 'A currency has no auto-approval budget left for the UTC day',
        impact: 'The daemon approves batches by itself only up to a daily cap per currency. This currency has reached it, so every further batch is held for manual approval until the cap resets at 00:00 UTC. No payout failed and no revenue is lost, but nothing pays it until someone approves the batch or the day turns — and the first sign otherwise is a batch already stuck.',
        containment: 'Do not raise the day cap just to drain the queue; check whether the volume is real before changing what the daemon may approve on its own.',
        obligation: 'Decide whether today\'s held batches are approved manually, and whether the cap fits this currency.',
        remedy: 'Read the listed currencies and their approved/cap figures. A batch held for `DAILY_PAYOUT_CAP_REACHED` is approved through the operator path or waits for the UTC reset; if the volume is legitimate and recurring, raise `AUTO_APPROVE_DAY_CAP` (or its `_<CCY>` form) deliberately instead of approving the same way by hand every day.',
        mitigation: 'The daemon publishes the cycle and day budget per currency every cycle, the hold itself records the reason and the numbers it hit, and the audit reports an exhausted day before the next batch is refused.',
        verification: 'The currency has room left for the day, or its held batches are approved, and the next audit reports no SETTLEMENT_AUTO_APPROVAL_EXHAUSTED finding.',
        owner_action: 'Approve the held batches that are legitimate and review whether the day cap matches the currency\'s expected volume.',
        sla_hours: 24
    },
    SETTLEMENT_APPROVAL_CAP_INVALID: {
        domain: 'revenue',
        severity: 'high',
        title: 'An aggregate auto-approval cap cannot be used as configured',
        impact: 'The daemon reads `AUTO_APPROVE_CYCLE_CAP` / `AUTO_APPROVE_DAY_CAP` (or a `_<CCY>` form) to bound what it pays without a human. A value that is not a non-negative number used to be treated as absent, so the cap silently became the derived default — one batch ceiling per cycle, five per day — and the daemon kept approving money under a figure nobody configured. It now approves none in that window instead, so batches wait for manual approval until the variable is fixed.',
        containment: 'Do not approve the waiting batches in bulk to drain the queue, and do not replace the value with a guess: confirm what the window should spend before setting it.',
        obligation: 'Set each named variable to the figure the operator intends, or to 0 to disable auto-approval in that window deliberately.',
        remedy: 'Read the variable, its value and the currency and window in the evidence. Fix the number (a comma, a currency symbol or a stray unit makes it invalid), or remove the variable to return to the derived cap. The daemon does not fall back by itself: that fallback is what used to approve under the default.',
        mitigation: 'The daemon reports each unusable cap at startup (`FINDING SETTLEMENT_APPROVAL_CAP_INVALID`) and publishes it in its health snapshot; the audit raises it from that snapshot on a host where nobody reads the daemon console.',
        verification: 'The published snapshot carries no issue for the variable, its budget shows a non-zero cap for the currency, and the next audit reports no SETTLEMENT_APPROVAL_CAP_INVALID finding.',
        owner_action: 'Correct the named `AUTO_APPROVE_*_CAP` variable on the settlement host, restart the daemon, and confirm the snapshot carries the intended figure.',
        sla_hours: 4
    },
    SETTLEMENT_AUTO_APPROVAL_DISABLED: {
        domain: 'revenue',
        severity: 'medium',
        title: 'Auto-approval is switched off by a zero aggregate cap',
        impact: 'A `...=0` used to be ignored and the derived default took its place, so an operator who set 0 to stop automatic payouts got the opposite. It is now honoured: the daemon approves no batch in that currency and window, and every batch waits for manual approval. Nothing is lost and nothing pays by itself until it is raised, so a queue that looks idle is the only sign.',
        containment: 'Do not raise the cap to clear a queue without checking that the waiting batches are the ones the ledger should have produced.',
        obligation: 'Confirm the disable is intended and keep approving by hand, or restore a figure that matches the volume the daemon may pay itself.',
        remedy: 'Read the variable, currency and window in the evidence. If auto-approval should stay off, leave it and approve legitimate batches through the operator path; otherwise raise the variable or remove it to use the derived cap (one batch ceiling per cycle, five per day).',
        mitigation: 'Reported at daemon startup (`FINDING SETTLEMENT_AUTO_APPROVAL_DISABLED`), published in the health snapshot beside the per-currency budget, and raised by the audit from that snapshot.',
        verification: 'Either the variable is removed or positive and the budget shows room, or the batches waiting under it have been approved deliberately; the next audit reports no SETTLEMENT_AUTO_APPROVAL_DISABLED finding.',
        owner_action: 'Decide whether the daemon should pay by itself in that currency, and set the cap accordingly.',
        sla_hours: 24
    },
    SETTLEMENT_BUDGET_MISMATCH: {
        domain: 'revenue',
        severity: 'high',
        title: 'The published auto-approval budget disagrees with the claim store',
        impact: 'The per-cycle and per-day caps are enforced against the budget the daemon publishes, and that budget has to be the sum of the claims it wrote. A total published above the store spends budget on money no claim agrees with, so legitimate batches are held; one published below it lets the cap approve more than the operator configured. Either way the figure being enforced is not reproducible from the store.',
        containment: 'Do not raise a cap to make a held batch fit while the two disagree: the budget, not the cap, is what is in question.',
        obligation: 'Reconcile the published figures with the claims they should count, and correct whichever is wrong.',
        remedy: 'Read the currency, the window and both figures in the evidence. A published total above the store usually means an approval counted before its claim was written (the gross before a re-plan, a batch a check refused) or a claim removed or edited behind the daemon; one below it means a claim the daemon wrote is missing from its total, which a restart rebuilds from the store. Confirm the claims in the store are the ones the ledger should have produced, let the next cycle republish, and if the store itself is wrong reconcile it with the provider first.',
        mitigation: 'The daemon records an approval only once its claim is written and publishes the claims-derived totals every cycle; the audit rebuilds the same totals from the store as of the snapshot time and reports any figure that differs.',
        verification: 'A fresh snapshot\'s cycle and day totals equal the claim store\'s auto-approved totals for the same cycle id and UTC day, and the next audit reports no SETTLEMENT_BUDGET_MISMATCH finding.',
        owner_action: 'Compare the listed figures with the claims in the payout claim store and correct the one that is wrong before changing any cap.',
        sla_hours: 12
    },
    SETTLEMENT_CYCLE_REBUILT: {
        domain: 'revenue',
        severity: 'medium',
        title: 'The settlement cycle record was rebuilt from the payout claims',
        impact: 'The cycle record is what keeps a crash-loop from spending a fresh per-cycle budget on every restart. When it is missing or unreadable the daemon rebuilds its window from the claims already approved in the last interval, so settlement continues and the cap is counted from the store — but the file that would have held that window is gone, and the repair is the only trace of it. Nothing is lost by the rebuild itself; what it signals (a deleted state file, a corrupt write, a state directory that is not durable) may also affect the claim store.',
        containment: 'Do not delete the rebuilt record or the claim store to "start clean": another rebuild would follow, and a deletion while the store still holds approvals is exactly the reset this repair avoids.',
        obligation: 'Find why the record was missing or unreadable and make the state directory durable before relying on the empty-window case.',
        remedy: 'Read the reason and the window start in the evidence. A missing file points at a cleanup job, a deploy that replaces the state directory, or `SETTLEMENT_CYCLE_FILE` pointing somewhere transient; an unreadable one at a partial write or a full disk. Confirm the claim store beside it is intact, check that the daemon and the audit resolve the same `SETTLEMENT_CYCLE_FILE`, then let the next cycle write a normal record — this finding clears with it.',
        mitigation: 'A missing or unreadable record is rebuilt from the earliest auto-approved claim in the last interval, written atomically, and published in the health snapshot (`cycle_rebuilt_at`, `cycle_rebuilt_because`) for the audit to raise.',
        verification: 'The rebuilt window has ended and the next snapshot carries no `cycle_rebuilt_at`, with the per-cycle budget unchanged by the repair.',
        owner_action: 'Check why the cycle record disappeared or could not be read, confirm the claim file beside it is healthy, and confirm the next cycle writes a fresh record.',
        sla_hours: 24
    },
    SETTLEMENT_EVIDENCE_UNBOUND: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A revenue row was recorded without the evidence its payout requires',
        impact: 'The buyer paid and the revenue row exists, but the block that authorises paying it out was never written, so the row can never settle through the gated path. The failure used to reach stderr only, which a serverless host discards: the order simply never paid out and no one was told.',
        containment: 'Do not settle the row by hand and do not rebuild the block from the row itself; that is the reconstruction the evidence chain exists to prevent.',
        obligation: 'Bind the evidence from the provider capture and settle the row through the gated path.',
        remedy: 'Confirm the capture against PayPal, fix the evidence-chain volume (EVIDENCE_CHAIN_PATH must be writable and durable), then replay the capture so bindSettlementEvidence writes the block; the row settles normally afterwards.',
        mitigation: 'Capture ingest appends an evidence_unbound line to the settlement block log, and every audit reads that log back; a later settlement of the same row closes it.',
        verification: 'The listed revenue rows have a bound evidence block, are paid_out, and the next audit reports no SETTLEMENT_EVIDENCE_UNBOUND finding.',
        owner_action: 'Check that the evidence-chain volume is writable, then replay the listed captures.',
        sla_hours: 24
    },
    SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A revenue row claims an amount the verified webhook never recorded',
        impact: 'The capture was recorded at an amount PayPal did not confirm, so the evidence its payout is checked against is refused and the row can never settle through the gated path. Binding it would authorise a payment the provider never took, and the revenue total it feeds is wrong.',
        containment: 'Do not settle the row from its own numbers and do not overwrite the amount to make the bind pass; treat the revenue total and any payout decision for this capture as wrong until it is reconciled.',
        obligation: 'Reconcile the revenue row against the verified capture and record the correction with its provider evidence.',
        remedy: 'Read the recorded difference, confirm the capture against PayPal, then correct the ledger to the provider amount (a reversal row plus a corrected capture row, keeping the webhook id as evidence) and replay the capture so bindSettlementEvidence binds the block.',
        mitigation: 'Capture ingest refuses to bind an amount the verified webhook contradicts and appends an evidence_amount_mismatch line to data/resilience/settlement-blocks.ndjson; every audit reads that log back, and a later settlement of the same row closes it.',
        verification: 'The listed revenue rows match their verified capture amounts, have a bound evidence block, and the next audit reports no SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH finding.',
        owner_action: 'Confirm each listed capture against PayPal and correct the revenue row to the provider amount.',
        sla_hours: 24
    },
    PAYOUT_CLAIM_STORE_INSTANCE_LOCAL: {
        domain: 'revenue',
        severity: 'critical',
        title: 'The settlement daemon refuses to pay from its claim store',
        impact: 'The daemon writes a claim before a rail can move money, because that claim is the only record that a payout may already be in flight. This host can prove the store is its own instance\'s alone (a memory-backed filesystem, or a serverless runtime that mounts no shared volume), so a claim written there would be lost on a restart while the rail may already have paid: the next cycle would pay the same revenue rows a second time. Every cycle is refusing before it builds a batch, which means settlement has stopped — and until this finding, the only sign was a critical line on the daemon\'s stderr, which a serverless host discards.',
        containment: 'Do not point the daemon at a per-instance directory to get it moving, and do not disable the gate: paying twice is worse than paying late. Treat the revenue queue as unowned until a durable store exists.',
        obligation: 'Put the claim store on storage that survives a restart and is readable from every settlement host, then let a cycle run.',
        remedy: 'Point `PAYOUT_CLAIM_STORE` at a file on a shared volume (an NFS, CIFS or SMB mount every settlement host sees; the default is `data/financial/payout-claims.json` on this checkout\'s own disk) and restart the daemon. `npm run doctor:money` reports the same verdict before a cycle needs it, and the next audit reports no PAYOUT_CLAIM_STORE_INSTANCE_LOCAL finding once the class is shared.',
        mitigation: 'Every cycle measures the store\'s filesystem before it writes a claim and refuses on provable instance locality with `FINDING PAYOUT_CLAIM_STORE_INSTANCE_LOCAL [critical]`; the class is published in `daemon-health.json`, in daemon health and here.',
        verification: 'The claim store classifies as shared, a settlement cycle completes, and the next audit reports no PAYOUT_CLAIM_STORE_INSTANCE_LOCAL finding.',
        owner_action: 'Move `PAYOUT_CLAIM_STORE` to a volume that survives a restart, restart the daemon and confirm a cycle completes.',
        sla_hours: 4
    },
    PAYOUT_CLAIM_STORE_UNCLASSIFIABLE: {
        domain: 'revenue',
        severity: 'low',
        // A host whose filesystem cannot be measured will measure the same way
        // every run: escalating would leave it permanently critical with no
        // action that clears it. The daemon and doctor:money both pay from such
        // a store after a warning, so this is reported, never escalated.
        escalates: false,
        title: 'The payout claim store is on storage this host cannot classify',
        impact: 'The daemon writes a claim before a rail can move money, because that claim is the only record that a payout may already be in flight. This host could not measure the store\'s filesystem, so it proved neither shared nor instance-local storage: the store may be on a volume another settlement host sees, or it may be this instance\'s alone. Nothing here says the store is unsafe — but nothing proves it is durable either, so a claim lost on a restart while the rail already paid cannot be ruled out.',
        containment: 'Do not treat the store as durable because this host did not complain, and do not move it to a per-instance directory to silence the warning. Confirm the mount from a host whose filesystem can actually be measured.',
        obligation: 'Confirm from at least one settlement host that the claim store is on shared storage.',
        remedy: 'Run `npm run doctor:money` on a settlement host whose filesystem it can classify (`statfs` reports NFS, CIFS or SMB). If no host can, point `PAYOUT_CLAIM_STORE` at a file on a shared volume such as an NFS mount and restart the daemon; the class then measures as shared and this advisory closes.',
        mitigation: 'Every audit measures the store itself, publishes the class beside the daemon\'s, and reports an unclassifiable store as this advisory; the class is also published in `daemon-health.json` and reported by `doctor:money`.',
        verification: 'The claim store classifies as shared on at least one settlement host, and the next audit reports no PAYOUT_CLAIM_STORE_UNCLASSIFIABLE finding.',
        owner_action: 'Check the store\'s mount on a settlement host and move `PAYOUT_CLAIM_STORE` to a shared volume if it is not one.',
        sla_hours: 72
    },
    PAYOUT_CLAIM_STORE_MALFORMED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'The payout claim store parses but does not hold valid claims',
        impact: 'The claim store is the only record that a payout may already be in flight, and every reader filters it on `status` and trusts the fields of the rows it keeps. A claim whose status no writer uses is invisible to `openPayoutClaims()`, so the queue reads as empty; a claim missing its batch id, rail, rows or amount cannot be reconciled against the provider; and a duplicated batch id means one id covers two payments, which both the daemon\'s claim write and every later reconcile rely on never happening. Any of these looks exactly like a clean queue while money may be in flight.',
        containment: 'Do not let the daemon pay, and do not overwrite the file with a fresh one: both erase the only record that these claims exist. Treat every claim the store cannot describe as possibly paid.',
        obligation: 'Restore every claim the store cannot describe, or account for it against the provider, before settlement runs again.',
        remedy: 'Restore `data/financial/payout-claims.json` — or the file `PAYOUT_CLAIM_STORE` names — from its last good copy (`node auto_settlement_daemon.js --claim-store-backup` shows the differences; add `--restore` to put the copy back), then read each claim the finding lists and reconcile its batch with the provider. Repair a duplicated batch id by recording which claim actually paid and closing the other with `node auto_settlement_daemon.js --resolve-claim <batch_id>` only after the provider confirms nothing was sent for it.',
        mitigation: 'Every audit and `npm run doctor:money` read the store through `readPayoutClaims()`, which now validates the store shape, each claim\'s batch_id, rail, revenue_event_ids, amount, currency, status and claimed_at, and that no batch id repeats, so a malformed store is reported instead of reading as no open claims.',
        verification: 'The store parses, every claim has a batch_id, rail, revenue_event_ids, amount, currency, a known status and a claimed_at, no batch id repeats, and the next audit reports no PAYOUT_CLAIM_STORE_MALFORMED finding.',
        owner_action: 'Restore the claim store from its last good copy and reconcile every claim the finding lists with the provider.',
        sla_hours: 4
    },
    PAYOUT_CLAIM_STORE_WRITE_REFUSED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'The daemon was refused when it tried to record a payout claim',
        impact: 'The settlement daemon writes a claim before a rail can move money, and this cycle was stopped at that step: the claim store parsed but holds records the writers refuse to rewrite (a duplicated batch id, a status no lifecycle writes, a claim missing its amount), so no claim was recorded and the batch was not paid. Refusing is the safe outcome — the alternative was rewriting the store and dropping the record that may be money in flight — but settlement is now stopped on this host, and before this signal the only trace of the refusal was the daemon\'s console.',
        containment: 'Do not let the daemon pay, and do not overwrite, truncate or delete the store to get it moving: that erases the only record that these claims exist. Treat every claim the store cannot describe as possibly paid.',
        obligation: 'Restore the claim store to a state its writers accept, then reconcile every claim it could not describe with the provider before settlement runs again.',
        remedy: 'Read the refusal\'s batch, rail and problems in the evidence, restore `data/financial/payout-claims.json` — or the file `PAYOUT_CLAIM_STORE` names — from its last good copy, and reconcile each claim the problems name with the provider. A store this host cannot repair must stay stopped: run `npm run doctor:money` to confirm the store passes integrity, then let a cycle run.',
        mitigation: 'The daemon publishes the store\'s integrity, its writability and the last malformed-store refusal in `daemon-health.json` and in daemon health, and every audit reports the refusal from that snapshot, so a stopped payout is visible where the daemon\'s stderr is discarded.',
        verification: 'The claim store passes `payout_claim_store_integrity`, a settlement cycle records its claim, and the next audit reports no PAYOUT_CLAIM_STORE_WRITE_REFUSED finding.',
        owner_action: 'Restore the claim store from its last good copy and reconcile the refused batch with the provider, then run `npm run doctor:money`.',
        sla_hours: 4
    },
    PAYOUT_CLAIM_STORE_BACKUP_MISSING: {
        domain: 'revenue',
        severity: 'low',
        // The copy is written when a rewrite replaces the store, so a store with
        // a single claim legitimately has none yet. Reported, never escalated:
        // the next rewrite closes it, and there is no action that forces one.
        escalates: false,
        title: 'The payout claim store has no last-known-good copy',
        impact: 'Every malformed-store refusal points an operator at a last-known-good copy to compare with or restore from. This store holds claims but that copy does not exist, so recovering from a damaged or deleted store would mean reconstructing its claims from the provider instead.',
        containment: 'Do not damage, truncate or delete the store: it is currently the only record of its claims. Keep a copy before any hand repair.',
        obligation: 'Get a last-known-good copy written beside the store.',
        remedy: 'Let the next successful claim write replace the store: `savePayoutClaims()` copies the store it replaces to `<store>.bak` first, so any new claim, outcome or confirmation creates it. If settlement is paused, copy the store aside before editing it by hand.',
        mitigation: '`savePayoutClaims()` writes the copy before every successful rewrite, and this audit and `npm run doctor:money` report when it is missing.',
        verification: '`<store>.bak` exists and the next audit reports no PAYOUT_CLAIM_STORE_BACKUP_MISSING finding.',
        owner_action: 'Run a settlement cycle, or confirm a payout, so the next rewrite writes the copy.',
        sla_hours: 72
    },
    PAYOUT_CLAIM_STORE_BACKUP_STALE: {
        domain: 'revenue',
        severity: 'medium',
        // A stale copy is repaired by the next rewrite, which nothing here can
        // force; escalating would leave a quiet host permanently red.
        escalates: false,
        title: 'The payout claim store copy predates claims it should already hold',
        impact: 'The last-known-good copy is meant to be the store as it was before the last rewrite. This copy lacks claims the store had already recorded when the copy was written, so a restore would silently drop them and a comparison would not show them. A recovery from this copy would pay less than the store recorded — or hide a claim that may have moved money.',
        containment: 'Do not restore this copy over the store. Keep the store: it holds claims the copy does not.',
        obligation: 'Refresh the copy from a store that is known to be valid, or investigate why a rewrite bypassed the copy.',
        remedy: 'Run `node auto_settlement_daemon.js --claim-store-backup` to see the differences. If the store is valid, let the next successful claim write replace the copy; if a writer other than `savePayoutClaims()` is editing the store, stop it.',
        mitigation: 'The audit compares the copy with the store by batch id and claim time, and reports a copy that lacks claims the store already had when it was written.',
        verification: 'The copy holds every claim the store held when it was written, and the next audit reports no PAYOUT_CLAIM_STORE_BACKUP_STALE finding.',
        owner_action: 'Check the differences with `--claim-store-backup` and let the next rewrite refresh the copy.',
        sla_hours: 48
    },
    PAYOUT_CLAIM_STORE_BACKUP_MALFORMED: {
        domain: 'revenue',
        severity: 'high',
        // The copy is replaced by the next successful rewrite, so this clears
        // without an operator action that this protocol could require.
        escalates: false,
        title: 'The payout claim store copy cannot be used to recover the store',
        impact: 'The last-known-good copy is the file every malformed-store refusal names as the recovery path. This copy does not parse or does not hold valid claims, so it can neither be restored nor compared with the store. A store damaged before the next rewrite would have no usable recovery copy.',
        containment: 'Do not restore this copy over the store; a restore refuses a malformed copy for exactly this reason. Keep the store and the damaged copy for inspection.',
        obligation: 'Replace the copy with one that reads cleanly, or find out why it does not.',
        remedy: 'Let the next successful claim write replace the copy (`savePayoutClaims()` only copies a store with no integrity problems). If the store is itself malformed, restore it by hand from a known-good state first; until then settlement refuses and this copy cannot help.',
        mitigation: '`savePayoutClaims()` only copies a clean store, the restore command refuses a malformed copy, and this audit and `npm run doctor:money` report one so it is not discovered mid-incident.',
        verification: 'The copy parses, passes the store integrity check, and the next audit reports no PAYOUT_CLAIM_STORE_BACKUP_MALFORMED finding.',
        owner_action: 'Let the next claim rewrite replace the copy, and check the store\'s own integrity step.',
        sla_hours: 24
    },
    PAYOUT_CLAIM_UNRESOLVED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A settlement batch may have been paid but its outcome was never recorded',
        impact: 'The settlement daemon writes a claim before a rail can move money. This one is still open: the process died, or the rail failed, before any outcome was recorded, so money may already have left while the revenue rows still read unpaid. The daemon withholds those rows, so the revenue stays unsettled and every later payout decision is made from a ledger that may be missing a payment.',
        containment: 'Do not settle or re-pay the listed rows from the ledger, and do not delete the claim. Treat the batch as possibly paid until the provider says otherwise.',
        obligation: 'Reconcile the claimed batch with the provider and record the outcome.',
        remedy: 'Read what the finding reports before acting. If it lists no batch because the claim store could not be read, nothing else on this host can be trusted: restore `data/financial/payout-claims.json` — or the file `PAYOUT_CLAIM_STORE` names — from its last good copy, and check the ledger for batches the lost store can no longer rule out. Otherwise the finding lists open batches: check the provider for each batch and for its payout items. If one was paid, record the outcome — a rail batch by recording its payout items so the next daemon cycle marks the rows, a batch whose CSV file the owner uploaded with `node auto_settlement_daemon.js --confirm-payout <batch_id> --note …`, which also accepts a claim that is still open when its CSV export was recorded and that file is on disk — the state a crash leaves between writing the file and closing the claim. Only if nothing was sent, close the claim with `node auto_settlement_daemon.js --resolve-claim <batch_id>`, which records that no payment was made and returns its rows to the settlement queue: `VERIFIED` again, with `settled`, `paid_out`, `payout_batch_id` and `exported_at` cleared.',
        mitigation: 'The daemon claims a batch before calling its rail, reconciles every claim before paying anything and reads payout items as evidence; an unresolved claim is reported here, exposed in daemon health and its rows withheld from every later batch.',
        verification: 'The claim store is readable and every listed claim is closed, and the next audit reports no PAYOUT_CLAIM_UNRESOLVED finding.',
        owner_action: 'If the claim store could not be read, restore it before acting. Otherwise check each open batch with the provider, then record its payout items, confirm an uploaded export once its claim is closed, or close the claim as not sent.',
        sla_hours: 4
    },
    PAYOUT_EXPORT_UNCONFIRMED: {
        domain: 'revenue',
        severity: 'high',
        title: 'An exported payout batch was never confirmed as paid',
        impact: 'The daemon wrote a CSV instruction and stopped, because only a human can upload it. Nobody recorded whether the transfer happened, so the batch\'s revenue rows still read export_ready: if the file was paid, the ledger counts money the owner already received as unsettled, and if it was never uploaded, nobody is paying an obligation the system thinks it has already met.',
        containment: 'Do not export or pay the listed rows again, and do not mark them paid from the daemon\'s guess; treat each batch as unpaid until someone says what happened to its file.',
        obligation: 'Find out whether each exported batch was uploaded and paid, then record the answer against the batch.',
        remedy: 'Open the recorded export file (exports/…), check the owner account for the transfer, then run `node auto_settlement_daemon.js --confirm-payout <batch_id> --note …` if it was paid, or `--resolve-claim <batch_id>` if it was never sent, which releases its rows to be exported again.',
        mitigation: 'Every audit reads the claim store and ages closed manual-CSV claims; a confirmation stamps the claim paid and a not-sent closure removes the batch from the queue, so neither can stay here unnoticed.',
        verification: 'Each listed batch has a paid or not-sent resolution, and the next audit reports no PAYOUT_EXPORT_UNCONFIRMED finding.',
        owner_action: 'Compare the listed export files with the owner account, then confirm or close each batch.',
        sla_hours: 24
    },
    REVENUE_SETTLEMENT_HELD: {
        domain: 'revenue',
        severity: 'high',
        title: 'The settlement daemon is holding revenue instead of paying it',
        impact: 'Verified revenue is sitting in the settlement queue while the daemon refuses to pay it: no owner account can receive its currency, a row has no usable currency code at all, the row and its verification proof name different currencies, a capture\'s refunds changed between the batch scan and the transfer, or the batch is waiting for manual approval. Nothing failed loudly — the row is simply never selected again — so the revenue looks outstanding while no payment is even being attempted.',
        containment: 'Do not force the row through by relabelling its currency or by editing a paid row; hold it until the account or the row is correct, because a payout built on the wrong currency pays the wrong money. Never fill a missing currency from another row, from the amount or from a default: a transfer built on a guessed currency pays the wrong money. A row a late refund held is not a failed payout either: do not delete its refund rows or raise its amount to make it payable, because that money is already back with the buyer.',
        obligation: 'Decide for each held row or batch whether the destination must be corrected, the row re-recorded with the currency it was paid in, the capture\'s refunds reconciled, or the batch approved, then let settlement run.',
        remedy: 'Read the reason on each listed hold. `NO_PAYABLE_OWNER_ACCOUNT` means no owner account can receive that currency: add the currency to the correct account in the recipient registry only after confirming that account receives it, or correct the row. `CURRENCY_MISMATCH` means the ledger and its verification proof disagree: reconcile the row against the provider capture and re-record it, never change one field to match the other. `CURRENCY_MISSING` means the row has no usable currency code: re-record it with the currency its provider capture states, because a transfer cannot be built without one. `MANUAL_APPROVAL_REQUIRED` means the batch is above its auto-approve ceiling or its currency has no ceiling: set `AUTO_APPROVE_THRESHOLD_<CCY>` (with `_ABOVE_USD=1` if it exceeds the dollar tier) or approve the transfer on purpose. `REVERSALS_CHANGED` means the capture\'s refunds changed between the batch scan and the transfer, so the row was dropped from that batch and left unsettled: compare its `authorized_net` and `fresh_total` with the capture\'s refund rows and with the provider, then let the next cycle pay the net they leave. The hold names its own half: `REVERSALS_UNREADABLE` means the total could not be re-read — fix the ledger read, never read a failure as "no refund" — and `REVERSALS_COVER_CAPTURE` means the refunds now cover the capture, so nothing is left to pay and the row has to be recorded as not payable: check the capture and its refunds against the provider, then run `node auto_settlement_daemon.js --write-off-row <event_id> --note …`, which re-reads the reversals and refuses unless they cover the whole capture, and leaves the row `refunded` so it leaves the queue and this hold closes on the next cycle. Its refund rows are never deleted to make the row payable again. `CYCLE_PAYOUT_CAP_REACHED` and `DAILY_PAYOUT_CAP_REACHED` mean the batch would take the total this daemon auto-approved in that cycle or UTC day above its aggregate cap: first confirm the approved batches in that window are the ones the ledger should have produced, because a duplicated queue or a corrupt ledger shows up as several approved batches, then either let the next cycle or day pay it, or approve it on purpose; raise `AUTO_APPROVE_CYCLE_CAP` or `AUTO_APPROVE_DAY_CAP` only as a recorded decision. The hold closes on the next cycle that can settle the row.',
        mitigation: 'Every cycle writes the holds it decided on to `data/resilience/settlement-blocks.ndjson` and closes the ones it no longer holds, and daemon health lists the same set, so a held row cannot exist only in a console line or an in-memory array.',
        verification: 'Every listed row is settled or has a recorded decision, no hold remains open in the settlement log, and the next audit reports no REVENUE_SETTLEMENT_HELD finding.',
        owner_action: 'Check each held row or batch against the owner accounts, its verified capture and the approval ceilings, then correct the cause or approve the batch.',
        sla_hours: 48
    },
    PAYOUT_RETURNED_UNRESOLVED: {
        domain: 'revenue',
        severity: 'high',
        title: 'A payout came back and its revenue rows are held instead of paid again',
        impact: 'The provider returned a payout the daemon had already recorded as paid: the money is back with the owner, so the revenue behind it was never received, but re-sending it to the same destination would return the same way. Those rows are held at `payout_returned` and left out of every automatic batch, so the revenue stays unsettled until someone looks at why it bounced.',
        containment: 'Do not mark the held rows settled, and do not force them back to VERIFIED to pay the same destination again.',
        obligation: 'Find out why the payout came back, correct the destination, then decide whether and how to pay it.',
        remedy: 'Read the listed batch and rows, then check the owner account and the provider for the returned transfer and its reason (a closed recipient account, a wrong or unverified address, a currency the recipient cannot hold). Correct the owner account details for that rail, then set the affected rows back to `VERIFIED` with `settled`, `paid_out` and `payout_batch_id` cleared, which puts them through the same gate, proof and ceiling as any other settlement. The returned payout itself stays recorded on the row and on its claim, so the corrected transfer is a new attempt with a new batch id.',
        mitigation: 'The daemon reads each provider-paid batch back from the provider; a batch whose items all came back is stamped `returned`, its rows are reopened once for a new attempt, and any further return is held and reported here and in daemon health.',
        verification: 'Every listed batch\'s rows have a corrected destination or a recorded decision, and the next audit reports no PAYOUT_RETURNED_UNRESOLVED finding.',
        owner_action: 'Check why the transfer returned, correct the owner account, then return the affected rows to the queue once the destination is right.',
        sla_hours: 48
    },
    SILENT_EXCEPTION_SWALLOW: {
        domain: 'code',
        severity: 'medium',
        title: 'Empty catch blocks swallow failures',
        impact: 'Errors disappear and components appear healthy while doing nothing.',
        containment: 'Treat swallowed errors as unknown state until logged.',
        obligation: 'Make every failure observable.',
        remedy: 'Log or rethrow inside each empty catch block; never leave a silent catch.',
        mitigation: 'Static scan in this sentinel fails the audit when silent catches exist.',
        verification: 'The scan reports zero empty catch blocks in src/ and scripts/.',
        owner_action: 'Assign each listed file and add logging/rethrow.',
        sla_hours: 72
    },
    AUDIT_BLINDSPOT: { 
        domain: 'governance',
        severity: 'medium',
        title: 'No audit record within the governance window',
        impact: 'Actions cannot be reconstructed; silent failures leave no evidence trail.',
        containment: 'Freeze policy changes until auditing is restored.',
        obligation: 'Record every autonomous action with a timestamp.',
        remedy: 'Restore audit writes on tick/redress paths and backfill the missing window.',
        mitigation: 'Mandatory audit append in the redress engine and freeze release.',
        verification: 'A new audit entry exists within the governance window.',
        owner_action: 'Check that `audits/autonomous/` is writable and the tick is appending.',
        sla_hours: 72
    },
    STOREFRONT_NOT_TRANSACTIONAL: {
        domain: 'revenue',
        severity: 'critical',
        title: 'Storefront has no transactional runtime',
        impact: 'The domain can answer 200 while serving static HTML from a directory with no API routes: checkout and webhook delivery are impossible, so every marketing visit is dead-end traffic.',
        containment: 'Stop treating the live domain as a working sales channel; do not report sales readiness.',
        obligation: 'Deploy the application build to the domain, or wire the static site to a hosted checkout/payment rail.',
        remedy: 'Confirm which Vercel project is attached to the domain; repoint it at the application repository and root, or add hosted payment links and a reachable webhook.',
        mitigation: 'Storefront capability probe on every tick distinguishes a static build from a working application.',
        verification: 'The homepage exposes an application runtime and /api/webhooks/paypal returns 400 invalid_json.',
        owner_action: 'Repoint the Vercel project serving www.realworldcerts.com at the app root, or attach a hosted checkout to the static site.',
        sla_hours: 24
    },
    STOREFRONT_UNREACHABLE: {
        domain: 'revenue',
        severity: 'warning',
        title: 'Storefront reachability could not be verified',
        impact: 'A network error or edge 5xx hides whether the domain can transact. It is not evidence of a broken deployment, but a sustained outage still blocks sales.',
        containment: 'Do not claim the storefront is healthy or broken while reachability is unknown; retry on the next tick.',
        obligation: 'Confirm the domain answers before drawing any conclusion about the deployed build.',
        remedy: 'Check DNS, the Vercel deployment status and upstream errors; rerun the probe once the edge recovers.',
        mitigation: 'Transport failures are retried with backoff and reported separately from deployment findings.',
        verification: 'A later probe returns application or static_only with an HTTP response from the origin.',
        owner_action: 'Check the Vercel deployment/edge status if this persists beyond one tick.',
        sla_hours: 72
    },
    STOREFRONT_HTTP_ERROR: {
        domain: 'revenue',
        severity: 'warning',
        title: 'Storefront answered with an unexpected HTTP status',
        impact: 'The origin responded, so this is not a network blip, but the page or API is not serving the expected 200/404 contract.',
        containment: 'Do not treat the deployment as verified while the unexpected status persists.',
        obligation: 'Identify which layer returns the status and restore the expected response.',
        remedy: 'Check the deployment logs for the storefront and its health routes (/api/healthz, /health); fix the failing page or API.',
        mitigation: 'HTTP errors are reported separately from static builds and from transport failures.',
        verification: 'The homepage returns 200 and a health route returns 200 or 404.',
        owner_action: 'Inspect the Vercel deployment logs for the failing response.',
        sla_hours: 48
    },
    PAYPAL_UNFULFILLED_ORDERS: {
        domain: 'revenue',
        severity: 'critical',
        title: 'Paid PayPal orders are missing fulfilment',
        impact: 'Buyers were charged and PayPal captured the payment, but no delivery was queued. Missed webhooks become silent revenue loss and refund exposure.',
        containment: 'Stop reporting fulfilment as healthy; do not mark these orders delivered.',
        obligation: 'Deliver or refund every captured order that is absent from the fulfilment queue.',
        remedy: 'Run the reconciliation with --apply (idempotent), then deliver each queued order and fix the webhook path that missed it.',
        mitigation: 'Dry-run reconciliation in every tick; any drift is a critical finding.',
        verification: 'A later dry run reports missing_count 0 and every order has a fulfilment record.',
        owner_action: 'Run `npm run reconcile:paypal -- --apply`, then deliver/refund the listed orders.',
        sla_hours: 4
    },
    PAYPAL_RECONCILIATION_UNAVAILABLE: {
        domain: 'revenue',
        severity: 'medium',
        title: 'PayPal reconciliation could not verify fulfilment',
        impact: 'Paid-but-unfulfilled orders cannot be seen, so webhook drift is unknown.',
        containment: 'Do not read "no missing orders" as verified while this check is failing.',
        obligation: 'Restore read access so every captured order can be compared with the queue.',
        remedy: 'Fix PayPal credentials or reporting API access, then rerun the dry run.',
        mitigation: 'A failed reconciliation is recorded as a finding, never silently skipped.',
        verification: 'The reconciliation returns a report with search_error null.',
        owner_action: 'Check PayPal credentials and reporting API access.',
        sla_hours: 24
    },
    PAYPAL_ORDER_PRICE_DRIFT: {
        domain: 'revenue',
        severity: 'high',
        title: 'Captured order price differs from the canonical catalog',
        impact: 'A buyer was charged an amount that no longer matches the price book. That creates refund exposure, customer disputes and a mismatch between revenue and the catalog.',
        containment: 'Do not change catalog or Shopify prices automatically; treat the captured amount as the source of the payment dispute until reviewed.',
        obligation: 'Reconcile every captured order to the canonical price and make the owner-approved refund or adjustment.',
        remedy: 'Review the listed order and capture ids, refund or collect the difference under owner authorization, and fix the stale checkout or price deployment that produced it.',
        mitigation: 'Every tick runs the read-only PayPal reconciliation and the purchase-time price assertion rejects stale checkout amounts before a charge.',
        verification: 'A later reconciliation reports price_mismatch_count 0 and the order amount matches the canonical catalog in its currency.',
        owner_action: 'Review the affected orders and decide whether to refund, collect the difference or accept the captured amount.',
        sla_hours: 4
    },
    PAYPAL_QUOTE_METADATA_DRIFT: {
        domain: 'revenue',
        severity: 'high',
        title: 'Captured order has missing, malformed or stale quote metadata',
        impact: 'A captured order cannot prove which signed catalog revision authorized its checkout. A legacy or bypassed checkout, a corrupted metadata field, or a price book change after order creation is invisible without this evidence.',
        containment: 'Do not rewrite order metadata or prices automatically; treat the affected orders as unverified until the quote or catalog revision is reviewed.',
        obligation: 'Identify why each order lacks valid quote metadata or references a different catalog revision, and decide whether its capture is acceptable.',
        remedy: 'Review the listed order ids, allowlist only genuine pre-quote legacy orders, repair the checkout or deployment that omitted/corrupted the metadata, and rerun reconciliation.',
        mitigation: 'ACP checkout requires a signed quote, stores its id/version/digest in PayPal metadata, and reconciliation reports missing, malformed and stale metadata without changing prices.',
        verification: 'A later reconciliation reports quote_metadata_finding_count 0 for the affected orders, with genuine legacy orders explicitly allowlisted.',
        owner_action: 'Review the quote metadata findings and allowlist only orders created before quote enforcement.',
        sla_hours: 4
    },
    REVENUE_REVERSAL_WITHOUT_CAPTURE: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A refund, reversal or dispute has no matching capture in the ledger',
        impact: 'Money that PayPal returned is still counted as revenue, or a chargeback is invisible: the ledger reports revenue the business no longer holds.',
        containment: 'Do not net the reversal against unrelated revenue; keep the original capture untouched until the missing record is found.',
        obligation: 'Locate or reconstruct the capture the reversal refers to, then record the reversal against it.',
        remedy: 'Run `npm run ledger:reverse -- --event=<paypal-event.json> --apply` once the capture exists, or import the missing capture from PayPal and reverse it.',
        mitigation: 'Every reversal is keyed to the original capture id and unmatched reversals are reported at critical severity, never dropped.',
        verification: 'A later reversal run reports the capture matched and the ledger nets the refund to zero.',
        owner_action: 'Provide the PayPal capture id or replay the original capture webhook, then rerun the reversal.',
        sla_hours: 4
    },
    REVENUE_REVERSAL_AMOUNT_INVALID: {
        domain: 'revenue',
        severity: 'critical',
        title: 'A refund, reversal or dispute declares a zero or negative amount',
        impact: 'A zero or negative return cannot be netted: treating it as the whole capture cancels a payout nobody returned, and a negative amount would move money in the wrong direction.',
        containment: 'Do not net the reversal or reduce the capture; keep the affected payout blocked until the provider amount is known.',
        obligation: 'Reconcile the reversal against the provider and record the amount PayPal actually returned.',
        remedy: 'Fetch the refund or dispute from the provider, correct the notification or import, then replay the reversal with its stated amount.',
        mitigation: 'A declared amount of zero or less is refused with this finding instead of falling back to the capture amount.',
        verification: 'The reversal is recorded with a positive amount, or the provider confirms no refund, and the capture settles at its correct net.',
        owner_action: 'Check the refund or dispute in PayPal and replay it with its real amount.',
        sla_hours: 4
    },
    PAYMENT_WEBHOOK_UNREACHABLE: {
        domain: 'revenue',
        severity: 'critical',
        title: 'Payment webhook cannot deliver to the application',
        impact: 'A buyer can pay and never receive the product: the payment succeeds, fulfilment never runs, and PayPal eventually stops retrying. Silent revenue loss with no alarm.',
        containment: 'Treat webhook fulfilment as unavailable; do not rely on the backup delivery path.',
        obligation: 'Restore a reachable, authenticated webhook endpoint and deliver every missed order.',
        remedy: 'Deploy a build containing the webhook route, configure its credentials, remove or bypass the protection layer, then replay missed notifications.',
        mitigation: 'Public reachability probe expects HTTP 400 invalid_json; 404/401/503 are findings, not benign responses.',
        verification: 'POST not-json to the public webhook URL returns 400, and a signed PayPal sandbox notification is fulfilled idempotently.',
        owner_action: 'Fix the deployment surface (route deployed, protection bypass or preview-only SSO) and verify with the P8 acceptance probe.',
        sla_hours: 4
    },
    CHECKOUT_GATE_BLOCKED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'Deployed checkout gate is blocked',
        impact: 'Every checkout order creation answers 503 before PayPal is called: the store takes no money while the loop, the heartbeat and the deployment all look alive.',
        containment: 'Do not report the storefront as selling; treat every checkout attempt as lost until the gate is open.',
        obligation: 'Restore a checkout whose replay protection is durable, then prove a buyer can start an order again.',
        remedy: 'Mount a volume shared by every instance and point CHECKOUT_ATTEMPT_STORE_DIR at it, or set CHECKOUT_REPLAY_PROTECTION=provider, then redeploy.',
        mitigation: 'Every audit reads the deployed /health gate, so a blocked checkout is a finding in the incident ledger, not only a red workflow run.',
        verification: 'The deployed /health reports blocks_checkout=false and the next audit reports no CHECKOUT_GATE_BLOCKED finding.',
        owner_action: 'Fix the configuration named in block_reason, redeploy, then rerun the tick audit.',
        sla_hours: 4
    },
    MONEY_READINESS_UNCONFIGURED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'Deployed checkout cannot complete a paid order',
        impact: 'The storefront answers and accepts a checkout, but the deployment itself reports it cannot quote, create, capture or deliver a paid order. A buyer can be charged and receive nothing, which is a chargeback and a refund rather than a sale.',
        containment: 'Do not report the store as taking paid orders; treat every checkout as at risk until the deployment reports can_take_paid_order=true.',
        obligation: 'Configure the missing quote, PayPal, fulfillment and Resend settings on the deployment itself, then prove the same deployment reports readiness.',
        remedy: 'Set the variables named in `missing` (PRICE_QUOTE_SECRET, PAYPAL_CLIENT_ID/PAYPAL_CLIENT_SECRET, PAYPAL_ENABLE_ORDER_CREATE, FULFILLMENT_ACCESS_SECRET, RESEND_API_KEY), redeploy, then confirm /health returns money_readiness.ok=true.',
        mitigation: 'The verdict is read from the deployment\'s own /health, so an audit runner without credentials cannot report the store as ready.',
        verification: 'The deployed /health reports money_readiness.can_take_paid_order=true with an empty `missing` list, and the next audit reports no MONEY_READINESS_UNCONFIGURED finding.',
        owner_action: 'Add the named credentials to the deployment, redeploy, then rerun the tick audit.',
        sla_hours: 5
    },
    PAYPAL_WEBHOOK_REVOCATION_FAILED: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook revocation or restoration failures rose',
        impact: 'A verified refund, reversal or dispute webhook could not revoke or restore buyer access. A refunded buyer may keep access, or a buyer who won a dispute may stay blocked, and until now the failure reached only a log line.',
        containment: 'Treat the affected orders as unresolved: check the failed reasons and revoke or restore them by hand before trusting the access state.',
        obligation: 'Find every order behind the new failures, correct its fulfillment queue state, and fix the cause of the failed writes or lookups.',
        remedy: 'Read the failed reasons in the finding evidence and in paypal_webhook_metrics, fix the queue or Postgres fault, then run `npm run webhooks:retry-dead-letters` or replay the events.',
        mitigation: 'Each webhook counts failed revocations in paypal_webhook_metrics, /health reports the totals, and this audit compares them with the previous run so a new failure enters the incident ledger.',
        verification: 'The next audit reports no rise in failed revocations and the affected orders show the right access state.',
        owner_action: 'Review the failed reasons, repair the affected orders by hand or with the retry job, then rerun the tick audit.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_ALERT_FAILED: {
        domain: 'revenue',
        severity: 'high',
        title: 'PayPal webhook support alert failures rose',
        impact: 'Support was not told that a PayPal webhook revocation or restoration failed. A failed revocation can go unnoticed while the buyer keeps access.',
        containment: 'Do not rely on the support alert for the failed webhook events; check the dead letter queue and the failed revocation reasons.',
        obligation: 'Restore the alert transport and make sure support saw every failed webhook event or an operator handled it by hand.',
        remedy: 'Check RESEND_API_KEY, FULFILLMENT_FROM_EMAIL and the Resend status, fix the send failure, then run `npm run webhooks:retry-dead-letters` for pending events.',
        mitigation: 'Each webhook counts every alert attempt as sent or failed in paypal_webhook_metrics, /health reports the totals, and this audit compares them with the previous run.',
        verification: 'A later alert is sent and the next audit reports no rise in failed alerts.',
        owner_action: 'Fix the email transport, review the dead letter queue, then confirm every failed webhook event reached support.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_PENDING: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter queue has pending revocations',
        impact: 'A verified refund, reversal or dispute webhook could not revoke or restore buyer access, and its support alert also failed. The event is saved in paypal_webhook_dead_letters and is waiting for a retry or manual revocation, so the buyer may keep or lose access until it is handled.',
        containment: 'Treat the affected orders as unresolved: check the pending dead letters and revoke or restore them by hand before trusting the access state.',
        obligation: 'Retry or manually revoke every pending dead letter and fix the cause of the failed writes or lookups.',
        remedy: 'Run `npm run webhooks:retry-dead-letters`, read the still-pending reasons, repair the affected orders by hand if needed, then rerun the audit.',
        mitigation: 'The retry job and this audit read paypal_webhook_dead_letters, so a pending revocation is an incident until it is resolved.',
        verification: 'The next audit reports no pending rows in paypal_webhook_dead_letters.',
        owner_action: 'Review the pending dead letters, retry or repair them, then rerun the tick audit.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_STUCK: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter queue has stuck revocations',
        impact: 'A verified refund, reversal or dispute webhook could not revoke or restore buyer access, its support alert also failed, and the row reached the retry limit. The retry job will not retry it again until it is requeued, so the buyer keeps or loses access until someone acts by hand.',
        containment: 'Treat the affected orders as unresolved and do not expect the retry job to clear them: revoke or restore them by hand before trusting the access state.',
        obligation: 'Revoke or restore access for every stuck row by hand, then clear the row with `--resolve` or `--requeue`.',
        remedy: 'Run `npm run webhooks:retry-dead-letters -- --json` to list the stuck rows, repair the affected orders with the steps in the failed support alert section, then run `npm run webhooks:retry-dead-letters -- --resolve <dead_letter_key>` to mark each row RESOLVED. If the cause is fixed and the retry job should try again, run `npm run webhooks:retry-dead-letters -- --requeue <dead_letter_key>` instead.',
        mitigation: 'The retry job stops retrying a row at the attempts cap or age limit, marks it STUCK with a reason, and this audit reports stuck rows under their own finding.',
        verification: 'The owner command `npm run webhooks:retry-dead-letters -- --resolve <dead_letter_key>` or `--requeue <dead_letter_key>` clears each listed row, paypal_webhook_dead_letters has no row with status STUCK, and the next audit reports no PAYPAL_WEBHOOK_DEAD_LETTER_STUCK finding.',
        owner_action: 'Revoke or restore the listed orders by hand, then run `npm run webhooks:retry-dead-letters -- --resolve <dead_letter_key>` (or `--requeue`).',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter escalation was not delivered',
        impact: 'Stuck PayPal webhook dead letters passed the escalation SLA or came close to it, but the on-call email or webhook send failed and is saved for retry. The stuck rows stay hidden from on-call until a retry or watchdog run delivers the alert.',
        containment: 'Do not wait for the alert. List the stuck rows with `npm run webhooks:retry-dead-letters -- --json` and repair them by hand if needed.',
        obligation: 'Restore the alert channel and confirm on-call received the stuck-row alert.',
        remedy: 'Check PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL or the support email settings, fix the transport, then run `npm run webhooks:retry-dead-letters:watchdog` or wait for the next retry run to resend the alert.',
        mitigation: 'A failed escalation or warning send is saved in silent_failure_baseline and the next retry or watchdog run retries it before the cooldown applies.',
        verification: 'The next retry or watchdog run sends the alert, the saved failure is replaced by a last_alert_at time, and the next audit reports no PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT finding.',
        owner_action: 'Fix the on-call alert transport, run `npm run webhooks:retry-dead-letters:watchdog`, and confirm the alert was delivered.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter backlog or stuck alert was not delivered',
        impact: 'Pending or stuck PayPal webhook dead letters need support repair, but the backlog or stuck email send failed and is saved for retry. The rows stay open while support does not know.',
        containment: 'Do not wait for the alert. List the pending and stuck rows with `npm run webhooks:retry-dead-letters -- --json` and repair them by hand if needed.',
        obligation: 'Restore the email alert channel and confirm support received the backlog or stuck alert.',
        remedy: 'Check RESEND_API_KEY, FULFILLMENT_FROM_EMAIL and the Resend status, fix the send failure, then run `npm run webhooks:retry-dead-letters`.',
        mitigation: 'A failed backlog or stuck alert send is saved in silent_failure_baseline, the next retry run tries again, and the audit raises this finding while the failure is saved.',
        verification: 'The next retry run sends the alert, clears the saved failure, and the next audit reports no PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT finding.',
        owner_action: 'Fix the email transport, run `npm run webhooks:retry-dead-letters`, and confirm the alert was delivered.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter cleanup alert was not delivered',
        impact: 'Dead-letter cleanup failed, but the support alert about that failure did not send and is saved for retry. Old resolved rows and sensitive payloads stay in the table while support does not know.',
        containment: 'Do not wait for the alert. Check the dead-letter table for old resolved rows and unredacted payloads, and run cleanup by hand if needed.',
        obligation: 'Restore the email alert channel and confirm support received the cleanup failure alert and cleanup runs again.',
        remedy: 'Check RESEND_API_KEY, FULFILLMENT_FROM_EMAIL and the Resend status, fix the send failure and the cleanup failure, then run `npm run webhooks:retry-dead-letters:watchdog`.',
        mitigation: 'A failed cleanup alert send is saved in silent_failure_baseline, the next watchdog run retries it, and the audit raises this finding while the failure is saved.',
        verification: 'The next watchdog run sends the cleanup alert, clears the saved failure, and cleanup finishes without error.',
        owner_action: 'Fix the email transport and cleanup failure, run `npm run webhooks:retry-dead-letters:watchdog`, and confirm the alert was delivered and cleanup succeeded.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter audit-gap alert was not delivered',
        impact: 'A resolved dead letter is missing its replay audit row, and the support alert about that gap did not send and is saved for retry. A replay happened outside the tracked paths while support does not know.',
        containment: 'Do not wait for the alert. Check the resolved dead letters without a replay audit and confirm the outcome of each one by hand.',
        obligation: 'Restore the email alert channel and confirm support received the audit-gap alert and each gap is explained.',
        remedy: 'Check RESEND_API_KEY, FULFILLMENT_FROM_EMAIL and the Resend status, fix the send failure, then run `npm run webhooks:retry-dead-letters:watchdog`.',
        mitigation: 'A failed audit-gap alert send is saved in silent_failure_baseline, the next watchdog run retries it, and the audit raises this finding while the failure is saved.',
        verification: 'The next watchdog run sends the audit-gap alert, clears the saved failure, and every resolved row has a replay audit row.',
        owner_action: 'Fix the email transport, run `npm run webhooks:retry-dead-letters:watchdog`, and confirm the alert was delivered and the audit gaps are resolved.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUED_FAILED_ALERT_NOT_SENT: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter requeued-failure alert was not delivered',
        impact: 'A requeued dead-letter row failed again after a manual repair, but the support alert about that failed repair did not send and is saved for retry. The repair looks done while the row stays broken.',
        containment: 'Do not wait for the alert. List the pending and stuck rows with `npm run webhooks:retry-dead-letters -- --json` and check the requeued rows by hand.',
        obligation: 'Restore the email alert channel and confirm support received the requeued-failure alert.',
        remedy: 'Check RESEND_API_KEY, FULFILLMENT_FROM_EMAIL and the Resend status, fix the send failure, then run `npm run webhooks:retry-dead-letters`.',
        mitigation: 'A failed requeued-failure alert send is saved in silent_failure_baseline, the next retry run tries again, and the audit raises this finding while the failure is saved.',
        verification: 'The next retry run sends the alert, clears the saved failure, and the next audit reports no PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUED_FAILED_ALERT_NOT_SENT finding.',
        owner_action: 'Fix the email transport, run `npm run webhooks:retry-dead-letters`, and confirm the alert was delivered.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID: {
        domain: 'revenue',
        severity: 'critical',
        title: 'PayPal webhook dead letter escalation settings are invalid',
        impact: 'A bad webhook URL, a near-SLA warning point at or above the SLA, or a missing alert address breaks dead-letter escalation. On-call may never hear about stuck rows, so a buyer could keep or lose access while the queue looks handled.',
        containment: 'Do not rely on the configured escalation path. Check the stuck rows with `npm run webhooks:retry-dead-letters -- --json` and alert or repair by hand.',
        obligation: 'Fix the escalation settings and confirm on-call receives the escalation and warning alerts.',
        remedy: 'Set PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WEBHOOK_URL to a valid http(s) URL or set PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_EMAIL or FULFILLMENT_SUPPORT_EMAIL, and keep PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_WARNING_HOURS below PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_AGE_HOURS, then rerun the watchdog.',
        mitigation: 'The retry job and the watchdog validate the escalation settings on every run and print this finding instead of failing silently.',
        verification: 'The next run prints no PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID finding and a test escalation reaches the webhook or mailbox.',
        owner_action: 'Fix the escalation environment settings, run `npm run webhooks:retry-dead-letters:watchdog`, and confirm the alert was delivered.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_UNAVAILABLE: {
        domain: 'revenue',
        severity: 'high',
        title: 'PayPal webhook dead letter counts cannot be read',
        impact: 'The audit could not read paypal_webhook_dead_letters, so pending and stuck failed revocations are unknown. A buyer could keep or lose access while the queue looks empty.',
        containment: 'Do not treat the absence of a count as zero pending or stuck revocations. Treat the dead letter state as unknown until the table can be read.',
        obligation: 'Restore read access to paypal_webhook_dead_letters and confirm the pending and stuck counts.',
        remedy: 'Check DATABASE_URL, the Postgres connection and migrations 012 and 015, then rerun the audit and `npm run webhooks:retry-dead-letters` for any pending or stuck rows.',
        mitigation: 'The audit raises this finding when its own Postgres read fails instead of reporting a clean dead letter state.',
        verification: 'The next audit reads paypal_webhook_dead_letters and reports a count with no unavailable error.',
        owner_action: 'Fix Postgres access for the audit host, then confirm the dead letter queue is empty or retried.',
        sla_hours: 4
    },
    PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE: {
        domain: 'revenue',
        severity: 'high',
        title: 'PayPal webhook dead letter retry command has not run recently',
        impact: 'Pending or stuck failed revocations exist in paypal_webhook_dead_letters, but the retry command has no recent recorded run. The queue looks handled while revocations wait forever, so the buyer may keep or lose access.',
        containment: 'Do not assume pending rows are handled. Treat the rows as open until PayPal replays the webhook or the retry command runs, and revoke or restore listed orders by hand if the wait is long.',
        obligation: 'Let PayPal replay the webhook or run the retry command, then confirm a fresh run and no open rows.',
        remedy: 'Run `npm run webhooks:retry-dead-letters` by hand after fixing the cause, or wait for PayPal to replay the 503 response, and confirm the next audit shows a fresh last retry time.',
        mitigation: 'Every retry run records its time in silent_failure_baseline, and the audit raises this finding when pending or stuck rows exist and the last run is missing or older than the limit.',
        verification: '`npm run webhooks:retry-dead-letters` records a fresh run and the next audit reports no PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE finding.',
        owner_action: 'Run `npm run webhooks:retry-dead-letters` or confirm the PayPal replay cleared the row, then verify the recorded run time is fresh.',
        sla_hours: 4
    },
    SHOPIFY_PRICE_DRIFT: {
        domain: 'revenue',
        severity: 'high',
        title: 'Catalog, edge/origin checkout and Shopify prices diverge',
        impact: 'A buyer can be shown one price at checkout and charged another on Shopify, the CDN edge can serve a stale price, or a course can be missing a live price entirely. That creates lost sales, refund exposure and broken price promises.',
        containment: 'Do not change prices while the drift is open; treat the edge, origin, checkout and Shopify as inconsistent until every row is reconciled.',
        obligation: 'Reconcile the canonical catalog, the buyer-facing edge payload, the direct origin payload and every live Shopify variant to the same price.',
        remedy: 'Run `npm run shopify:price-audit -- --json` to identify each drift, purge the stale edge payload or use shopify:reprice for active prices, then rerun the audit until it reports ok.',
        mitigation: 'The audit is read-only and compares the edge, a cache-busted edge, the direct origin and Shopify; it never writes prices itself.',
        verification: 'The audit returns status ok with edge, origin and Shopify prices matching the canonical catalog and no stale marker.',
        owner_action: 'Review the drift rows and authorize a checkout refresh or shopify:reprice for the affected courses.',
        sla_hours: 4
    },
    SHOPIFY_PRICE_DRIFT_UNCHECKED: {
        domain: 'revenue',
        severity: 'medium',
        title: 'Price drift could not be verified',
        impact: 'Without both the checkout payload and live Shopify reads, a price divergence can go unnoticed while checkout and the store continue selling.',
        containment: 'Do not report price consistency as verified while the audit is unavailable.',
        obligation: 'Restore read access to the checkout payload and Shopify Admin API.',
        remedy: 'Set the Shopify Admin credentials, confirm the storefront checkout payload URL responds, set CHECKOUT_PRICE_ORIGIN_URL to the direct deployment origin, then rerun the price audit.',
        mitigation: 'Missing credentials, a missing origin or a failed read is reported explicitly instead of producing a clean audit from the edge alone.',
        verification: 'The audit returns status ok or drift with no unavailable reasons and both edge and origin responses checked.',
        owner_action: 'Check SHOPIFY_STORE_DOMAIN, SHOPIFY_ADMIN_TOKEN, CHECKOUT_PRICE_ORIGIN_URL and the storefront /data/store-prices.json route.',
        sla_hours: 24
    }
};

const REVENUE_DIRS = ['data/sales', 'data/finance/events', 'data/commerce'];
const DATE_KEYS = new Set(['timestamp', 'created_at', 'at', 'settled_at', 'date', 'updated_at']);

const iso = value => new Date(value).toISOString();
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * A file the audit parsed, or the error that kept it from being read.
 *
 * A separate reader from `readJson`: the audit state file is a trusted record
 * whose absence is null, while an evidence file that cannot be parsed must be
 * named instead of disappearing.
 */
function readJsonOrError(file) {
    try {
        return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (error) {
        return { error: String(error?.message ?? error) };
    }
}

function walkFiles(dir, visit, state, maxFiles) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkFiles(file, visit, state, maxFiles);
            continue;
        }
        if (!entry.isFile() || !/\.json$/i.test(entry.name)) continue;
        // The budget bounds what is parsed, not the truth of the audit: a file
        // left unread because the cap is spent is named as a blindspot below
        // instead of vanishing from a ledger that then looks clean.
        if (state.scanned >= maxFiles) {
            state.capped = true;
            continue;
        }
        state.scanned += 1;
        visit(file);
    }
}

/**
 * Latest externally-confirmed revenue timestamp. Only records that look
 * financial (amount/revenue/total or a settled_at field) are considered, so a
 * setup report cannot masquerade as revenue activity.
 */
export function readRevenueEvidence(root = process.cwd(), { maxFiles = 300 } = {}) {
    let latest = 0;
    const sources = [];
    const state = { scanned: 0, capped: false };
    const unreadable = [];
    let unreadableCount = 0;
    for (const rel of REVENUE_DIRS) {
        walkFiles(path.join(root, rel), file => {
            const read = readJsonOrError(file);
            if (read.error) {
                // A file the audit cannot parse is not evidence of absence. It
                // is counted (with the first few named) so the audit reports
                // its own blindspot instead of reading as a clean ledger.
                unreadableCount += 1;
                if (unreadable.length < 20) unreadable.push({ file, error: read.error });
                return;
            }
            const data = read.value;
            if (!data) return;
            const visit = (node, depth = 0) => {
                if (!node || typeof node !== 'object' || depth > 4) return;
                if (Array.isArray(node)) {
                    for (const item of node) visit(item, depth + 1);
                    return;
                }
                const financial = ['amount', 'revenue', 'total', 'settled_at']
                    .some(key => (key === 'settled_at' ? key in node : Number.isFinite(Number(node[key]))));
                if (financial) {
                    for (const [key, value] of Object.entries(node)) {
                        if (!DATE_KEYS.has(key) || typeof value !== 'string') continue;
                        const time = Date.parse(value);
                        if (Number.isFinite(time) && time > latest) {
                            latest = time;
                            sources.length = 0;
                            sources.push(file);
                        }
                    }
                }
                for (const value of Object.values(node)) {
                    if (value && typeof value === 'object') visit(value, depth + 1);
                }
            };
            visit(data);
        }, state, maxFiles);
    }
    return {
        last_activity_at: latest ? iso(latest) : null,
        sources: [...new Set(sources)],
        scanned_files: state.scanned,
        // What this read could not see: files past the budget, and files that
        // could not be parsed. The audit raises both, never neither.
        max_files: maxFiles,
        capped: state.capped,
        unreadable,
        unreadable_count: unreadableCount
    };
}

export function readProcurementPos(root = process.cwd()) {
    const dir = path.join(root, 'data', 'procurement');
    if (!fs.existsSync(path.join(dir, 'pos.ndjson'))) return [];
    return new ProcurementStore({ dir }).listPos();
}

export function readFulfillmentQueue(root = process.cwd(), { queueFile } = {}) {
    // Same file the webhook and the drain use, including its env override.
    const file = queueFile || path.join(root, 'logs', 'fulfillment_queue.log');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            try {
                return JSON.parse(line);
            } catch {
                return null;
            }
        })
        .filter(Boolean);
}

/**
 * Reversal rows written by `reversals.mjs` (refund, reversal or dispute).
 *
 * Only the `reversal_*.json` files are read: the rest of the ledger is
 * thousands of batch files this audit has no business scanning on every tick.
 */
export function readRevenueReversals(root = process.cwd(), { ledgerDir } = {}) {
    const dir = ledgerDir
        || process.env.REVENUE_LEDGER_DIR
        || process.env.LEDGER_DIR
        || path.join(root, 'data', 'autonomous', 'ledger');
    const ledger = readLedgerRecords(dir, {
        fileFilter: name => name.toLowerCase().startsWith('reversal_')
    });
    // A compensation is money coming *back*, not a return: the audit's
    // after-settlement questions are about returns, so including a correction
    // here would report a refund on an order that was never refunded.
    return {
        ...ledger,
        records: ledger.records.filter(({ record }) => !isCompensationReversal(record))
    };
}

/**
 * One reversal list from several ledgers.
 *
 * Production reversals land in Base44; the loop's own reversals land in the
 * local ledger. The same refund can be in both (a local run and a deployed
 * webhook), so records are deduplicated by the provider refund/dispute id,
 * falling back to the event id. Sources are merged in the order given, and
 * the first record for an id wins, so a caller that passes the production
 * ledger first gets its row rather than the local copy. A duplicate that
 * states a different amount or currency is reported in `conflicts`: keeping
 * one copy silently would let whichever source came first decide the money.
 */
/** The signed amount and currency of a reversal row, normalised to compare. */
function reversalMoney(record) {
    const amount = Math.abs(Number(record?.amount));
    return {
        amount: Number.isFinite(amount) ? Number(amount.toFixed(6)) : null,
        currency: String(record?.currency ?? '').trim().toUpperCase() || null
    };
}

/**
 * How two copies of one provider refund or dispute disagree, or null.
 *
 * A missing amount or currency on one copy is unknown, not a disagreement:
 * older rows can lack a field without contradicting the other ledger. Only two
 * stated values that differ raise the incident.
 */
function reversalSourceConflict(identity, kept, ignored) {
    const keptMoney = reversalMoney(kept?.record);
    const ignoredMoney = reversalMoney(ignored?.record);
    const amountDisagrees =
        keptMoney.amount != null && ignoredMoney.amount != null && keptMoney.amount !== ignoredMoney.amount;
    const currencyDisagrees =
        Boolean(keptMoney.currency && ignoredMoney.currency) && keptMoney.currency !== ignoredMoney.currency;
    if (!amountDisagrees && !currencyDisagrees) return null;

    const [providerType, ...providerRest] = identity.split(':');
    const row = (entry, money) => ({
        file: entry?.file ?? null,
        source: entry?.source ?? null,
        event_id: entry?.record?.event_id ?? null,
        ...money
    });
    return {
        identity,
        provider_type: providerType,
        provider_id: providerRest.join(':') || null,
        capture_id: kept?.record?.reversal_of ?? ignored?.record?.reversal_of ?? null,
        disagreement: [
            ...(amountDisagrees ? ['amount'] : []),
            ...(currencyDisagrees ? ['currency'] : [])
        ],
        kept: row(kept, keptMoney),
        ignored: row(ignored, ignoredMoney)
    };
}

export function mergeRevenueReversals(sources = [], { base44 = null } = {}) {
    const records = [];
    const seen = new Map();
    const conflicts = [];
    const seenConflicts = new Set();
    const settledCaptures = [];
    const seenSettled = new Set();
    const parts = [];
    for (const source of sources) {
        if (!source) continue;
        if (source.directory) parts.push(source.directory);
        for (const settled of source.settled_captures || []) {
            const captureId = String(settled?.capture_id ?? '').trim();
            if (!captureId || seenSettled.has(captureId)) continue;
            seenSettled.add(captureId);
            settledCaptures.push(settled);
        }
        for (const entry of source.records || []) {
            const record = entry?.record ?? {};
            const meta = record.metadata ?? {};
            const proof = record.verification_proof ?? meta.verification_proof ?? null;
            const refundId = record.paypal_refund_id ?? meta.paypal_refund_id ?? proof?.refund_id ?? null;
            const disputeId = record.paypal_dispute_id ?? meta.paypal_dispute_id ?? proof?.dispute_id ?? null;
            // One provider refund (or dispute) can be written under two event
            // ids, so the provider identity is what keeps the record single.
            const identity = refundId
                ? `refund:${String(refundId).trim()}`
                : disputeId
                    ? `dispute:${String(disputeId).trim()}`
                    : (record.event_id
                        ? `event:${record.event_id}`
                        : (record.reversal_of
                            ? `capture:${record.reversal_of}|${record.status || ''}|${record.amount ?? ''}`
                            : null));
            if (identity) {
                const kept = seen.get(identity);
                if (kept) {
                    // One provider identity, two values: the first copy is still
                    // kept, but the disagreement is reported, not swallowed.
                    const conflict = reversalSourceConflict(identity, kept, entry);
                    if (conflict && !seenConflicts.has(identity)) {
                        seenConflicts.add(identity);
                        conflicts.push(conflict);
                    }
                    continue;
                }
                seen.set(identity, entry);
            }
            records.push(entry);
        }
    }
    return {
        directory: parts.join(' + ') || null,
        records,
        // Copies of one provider refund/dispute that state different money.
        conflicts,
        settled_captures: settledCaptures,
        ...(base44 ? { base44 } : {})
    };
}

export function scanSilentCatchBlocks(root = process.cwd(), { dirs = ['src', 'scripts'] } = {}) {
    const pattern = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}/g;
    const samples = [];
    let count = 0;
    const walk = dir => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (['node_modules', '.git', 'test', 'tests'].includes(entry.name)) continue;
                walk(file);
                continue;
            }
            if (!/\.(?:mjs|cjs|js)$/i.test(entry.name)) continue;
            const content = fs.readFileSync(file, 'utf8');
            for (const match of content.matchAll(pattern)) {
                count += 1;
                if (samples.length < 10) {
                    const line = content.slice(0, match.index).split('\n').length;
                    samples.push(`${path.relative(root, file)}:${line}`);
                }
            }
        }
    };
    for (const rel of dirs) walk(path.join(root, rel));
    return { count, samples, dirs };
}

export function latestAuditAt(root = process.cwd()) {
    const dir = path.join(root, 'audits', 'autonomous');
    if (!fs.existsSync(dir)) return null;
    let latest = 0;
    for (const name of fs.readdirSync(dir)) {
        try {
            latest = Math.max(latest, fs.statSync(path.join(dir, name)).mtimeMs);
        } catch {
            // ignore unreadable entries
        }
    }
    return latest ? iso(latest) : null;
}

export function readTickMonotony(root = process.cwd()) {
    const file = path.join(root, 'data', 'swarm-tick-log.ndjson');
    if (!fs.existsSync(file)) return { samples: 0, duplicate_rate: 0 };
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-20)
        .map(line => {
            try {
                return JSON.parse(line);
            } catch {
                return null;
            }
        })
        .filter(Boolean);
    if (rows.length < 5) return { samples: rows.length, duplicate_rate: 0 };
    const statuses = rows.map(row => String(row.status || row.outcome || 'unknown'));
    const unique = new Set(statuses).size;
    return { samples: rows.length, duplicate_rate: round(1 - unique / statuses.length, 2) };
}

const DRIFT_CODES = new Set(['SHOPIFY_PRICE_DRIFT', 'PAYPAL_ORDER_PRICE_DRIFT']);
const MAX_RESOLVED_DRIFTS = 200;

function driftFingerprint(code, subject) {
    const identity = String(subject || 'unknown').trim();
    const digest = crypto.createHash('sha256')
        .update(`${code}|${identity}`)
        .digest('hex')
        .slice(0, 12);
    return `${code.toLowerCase()}:${digest}`;
}

function driftRows(finding) {
    if (finding.code === 'SHOPIFY_PRICE_DRIFT') return finding.evidence?.drift || [];
    if (finding.code === 'PAYPAL_ORDER_PRICE_DRIFT') return finding.evidence?.mismatches || [];
    return [];
}

function attachDriftFingerprints(findings) {
    for (const finding of findings) {
        if (!DRIFT_CODES.has(finding.code)) continue;
        const rows = driftRows(finding);
        if (!rows.length) continue;
        const seen = new Set();
        const drifts = [];
        for (const row of rows) {
            const subject = finding.code === 'PAYPAL_ORDER_PRICE_DRIFT'
                ? (row.order_id || row.product_id || 'unknown')
                : (row.course_id || 'catalog');
            const fingerprint = driftFingerprint(finding.code, subject);
            if (seen.has(fingerprint)) continue;
            seen.add(fingerprint);
            drifts.push({
                fingerprint,
                subject,
                ...(row.product_id ? { product_id: row.product_id } : {}),
                ...(row.sources ? { sources: row.sources } : {}),
                ...(row.reasons ? { reasons: row.reasons } : {}),
                ...(row.expected !== undefined ? { expected: row.expected } : {}),
                ...(row.actual !== undefined ? { actual: row.actual } : {})
            });
        }
        finding.drifts = drifts;
        finding.drift_fingerprints = drifts.map(drift => drift.fingerprint);
    }
}

function canResolveDrifts(code, evidence) {
    if (code !== 'SHOPIFY_PRICE_DRIFT') return false;
    const report = evidence.shopify_price_drift;
    if (!report) return false;
    if (report.status === 'ok') return true;
    return report.status === 'drift'
        && !(report.unavailable || []).length
        && !(report.unchecked || []).length;
}

/**
 * A class an `assessPayoutClaimStoreStorage()` measurement proved: `shared` or
 * `instance_local`. `unknown` is not one — it says only that this host could not
 * decide, so it is no evidence the store changed.
 */
function confirmedStoreClass(value) {
    return value === 'shared' || value === 'instance_local';
}

/**
 * Where the daemon's published claim-store report and the audit's own
 * measurement disagree.
 *
 * Both describe the same store, so they should name the same path and the same
 * class. A different path means the two hosts resolved different
 * `PAYOUT_CLAIM_STORE` files: this audit is judging claims the daemon never
 * wrote, while the claims it did write are invisible here. A different class
 * for the same path means the sharing changed under one of the hosts — a
 * volume mounted or unmounted since the daemon's cycle.
 *
 * Classes are compared only when both sides proved one. A host that reports
 * `unknown` could not classify the store at all (an unmeasurable filesystem),
 * and that is not a change: comparing it would make every audit run from such
 * a host warn against a daemon that published a real class, drowning the
 * warning that does mean something. The unconfirmed class stays readable in
 * the evidence beside the published one; it is never reported as a change.
 *
 * This is a warning, not a finding. The daemon and `doctor:money` both tolerate
 * an unclassifiable store, and every finding escalates to critical after the
 * silence budget, so a mismatch between two legitimately different hosts (an
 * audit run from a checkout against a daemon on a shared volume) would pin the
 * host red with nothing that clears it. The warning reaches the printed audit
 * and the evidence, and never `--fail-on`.
 */
export function payoutClaimStoreDisagreement(measured, published) {
    if (!measured || !published) return null;
    const measuredClass = measured.storage ?? null;
    const publishedClass = published.storage ?? null;
    const measuredConfirmed = confirmedStoreClass(measuredClass);
    const publishedConfirmed = confirmedStoreClass(publishedClass);
    const reasons = [];
    if (measured.path && published.path && measured.path !== published.path) {
        reasons.push(`different store paths (published ${published.path}, measured ${measured.path})`);
    }
    if (measuredConfirmed && publishedConfirmed && measuredClass !== publishedClass) {
        reasons.push(`different storage classes (published ${publishedClass}, measured ${measuredClass})`);
    }
    if (!reasons.length) return null;
    // A path mismatch is reported whatever the classes are; say plainly that the
    // classes beside it were not compared, so `unknown` is not read as a change.
    const unconfirmed = [];
    if (!measuredConfirmed) unconfirmed.push('measured');
    if (!publishedConfirmed) unconfirmed.push('published');
    const classNote = unconfirmed.length
        ? ` The storage classes were not compared, because the ${unconfirmed.join(' and ')} side could not confirm one.`
        : '';
    return {
        path: measured.path || published.path || null,
        measured_path: measured.path || null,
        published_path: published.path || null,
        measured_storage: measuredClass,
        published_storage: publishedClass,
        classes_comparable: unconfirmed.length === 0,
        unconfirmed_sides: unconfirmed,
        reasons,
        summary: `The daemon published ${publishedClass ?? 'no class'} for the payout claim store and this audit measured ` +
            `${measuredClass ?? 'no class'}: ${reasons.join('; ')}. Claims written by one host may be invisible to the other.${classNote}`
    };
}

function deadLetterState(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return { available: true, pending: Math.max(0, Math.floor(value)), stuck: 0, last_retry_at: null, oldest_age_hours: null, error: null };
    }
    return value ?? null;
}

export function detectSilentFailures({
    root = process.cwd(),
    now = new Date(),
    env = process.env,
    heartbeat,
    maxSilenceMin = DEFAULT_MAX_SILENCE_MIN,
    stallDays = DEFAULT_STALL_DAYS,
    revenue,
    procurement,
    fulfillment,
    silentCatches,
    auditLatest,
    tickMonotony,
    webhookProbes,
    paypalReconciliation,
    storefrontProbe,
    shopifyPriceDrift,
    checkoutGate,
    webhookMetricsBaseline,
    reversals,
    reversalWindowDays = DEFAULT_REVERSAL_WINDOW_DAYS,
    unmatchedReversals,
    settlementBlocks,
    payoutClaims,
    settlementHealth,
    payoutClaimStorage,
    exportConfirmDays = DEFAULT_EXPORT_CONFIRM_DAYS,
    deadLetters
} = {}) {
    const at = now instanceof Date ? now : new Date(now);
    const findings = [];
    const add = (code, detail, evidence, severity) => {
        const meta = FINDING_CATALOG[code];
        findings.push({
            code,
            domain: meta.domain,
            severity: severity || meta.severity,
            title: meta.title,
            detail,
            evidence: evidence || null,
            detected_at: iso(at)
        });
    };

    const hb = heartbeat === undefined ? readHeartbeat(heartbeatPath(root)) : heartbeat;
    let heartbeatStatus = null;
    let heartbeatAge = null;
    if (!hb) {
        add('LOOP_HEARTBEAT_MISSING', 'No heartbeat file exists: no tick has ever been recorded.', {
            path: heartbeatPath(root)
        });
    } else {
        heartbeatAge = heartbeatAgeMs(hb, at.getTime());
        heartbeatStatus = hb.status || (hb.ok === false ? 'blocked' : 'ok');
        if (heartbeatAge > maxSilenceMin * 60000) {
            add('LOOP_HEARTBEAT_STALE', `Last heartbeat was ${round(heartbeatAge / 60000)} minutes ago (budget ${maxSilenceMin} minutes).`, {
                last_tick: hb.at || hb.tick_at || null,
                status: heartbeatStatus,
                last_error: hb.last_error || null
            });
        } else if (heartbeatStatus === 'blocked' || hb.ok === false) {
            const missing = hb.missing_env || missingLiveEnv(env);
            add('LOOP_BLOCKED', hb.blocked_reason || `Tick reports blocked with missing env: ${missing.join(', ')}`, {
                heartbeat_status: heartbeatStatus,
                missing_env: missing,
                revenue_enabled: hb.revenue_enabled ?? null,
                last_success_at: hb.last_success_at ?? null
            });
        }
    }

    const rev = revenue === undefined ? readRevenueEvidence(root) : revenue;
    // An audit that could not read its evidence must not read as a clean
    // ledger: a spent file budget or an unparsable file is named here, with
    // the cap or the file, instead of narrowing what the audit claims to know.
    if (rev?.capped || rev?.unreadable_count > 0 || (rev?.unreadable || []).length) {
        const files = (rev.unreadable || [])
            .map(item => (typeof item === 'string' ? item : item?.file))
            .filter(Boolean);
        const reasons = [];
        if (rev.capped) {
            reasons.push(`the evidence read stopped at its ${rev.max_files ?? 300}-file budget`);
        }
        if (rev.unreadable_count > 0 || files.length) {
            const count = rev.unreadable_count || files.length;
            reasons.push(
                `${count} evidence file(s) could not be parsed`
                + (files.length ? `: ${files.slice(0, 5).join(', ')}` : '')
            );
        }
        add(
            'AUDIT_BLINDSPOT',
            `${reasons.join('; ')}; revenue evidence outside this read is not audited.`,
            {
                max_files: rev.max_files ?? null,
                capped: Boolean(rev.capped),
                scanned_files: rev.scanned_files ?? null,
                unreadable: files,
                unreadable_count: rev.unreadable_count || files.length
            }
        );
    }
    let stallDaysObserved = null;
    if (rev?.last_activity_at) {
        stallDaysObserved = round((at.getTime() - Date.parse(rev.last_activity_at)) / 86400000, 1);
        if (stallDaysObserved >= stallDays) {
            add('REVENUE_STALL', `No financially-relevant record for ${stallDaysObserved} days (stall window ${stallDays} days).`, {
                last_activity_at: rev.last_activity_at,
                sources: rev.sources || [],
                stalled_days: stallDaysObserved
            });
        }
    }

    const pos = procurement === undefined ? readProcurementPos(root) : procurement;
    const views = pos.map(po => evaluatePo(po, { now: at }));
    const stalled = views.filter(view => ['placed', 'shipped'].includes(view.status) && view.waiting_days >= stallDays);
    const unverified = views.filter(view => {
        if (!['delivered', 'on_hold'].includes(view.status)) return false;
        const po = pos.find(candidate => candidate.po_ref === view.po_ref);
        const since = Date.parse(po?.delivered_at || po?.updated_at || po?.created_at || '');
        const age = Number.isFinite(since) ? (at.getTime() - since) / 86400000 : Infinity;
        return age >= Math.max(1, stallDays / 2);
    });
    if (stalled.length) {
        add('PROCUREMENT_DELIVERY_STALL', `${stalled.length} PO(s) placed but not delivered within ${stallDays} days.`, {
            po_refs: stalled.map(view => view.po_ref),
            waiting_days: stalled.map(view => ({ po_ref: view.po_ref, days: view.waiting_days })),
            value_mad: round(stalled.reduce((sum, view) => sum + Number(view.subtotal_mad || 0), 0), 2)
        });
    }
    if (unverified.length) {
        add('DELIVERY_UNVERIFIED', `${unverified.length} delivery record(s) not verified/closed.`, {
            po_refs: unverified.map(view => view.po_ref),
            statuses: unverified.map(view => ({ po_ref: view.po_ref, status: view.status, holds: view.holds }))
        });
    }

    const contentieux = buildContentieuxCases(pos, { now: at, minDays: stallDays });
    if (contentieux.cases.length) {
        const severityRank = { low: 1, medium: 2, high: 3 };
        const highest = [...contentieux.cases].sort((a, b) => severityRank[b.severity] - severityRank[a.severity])[0];
        const oldest = Math.max(...contentieux.cases.map(item => item.waiting_days));
        add(
            'PROCUREMENT_CONTENTIEUX',
            `${contentieux.cases.length} contentieux case(s), ${contentieux.totals.amount_mad} MAD at stake, oldest ${round(oldest)} days.`,
            {
                case_ids: contentieux.cases.map(item => item.case_id),
                cases: contentieux.cases.map(item => ({
                    case_id: item.case_id,
                    po_ref: item.po_ref,
                    supplier: item.supplier,
                    status: item.status,
                    amount_mad: item.amount_mad,
                    waiting_days: item.waiting_days,
                    severity: item.severity,
                    holds: item.holds.map(hold => hold.code),
                    next_action: item.next_action
                })),
                amount_at_stake_mad: contentieux.totals.amount_mad,
                oldest_waiting_days: round(oldest),
                high_severity: contentieux.totals.high
            },
            highest.severity
        );
    }

    const queue = fulfillment === undefined
        ? readFulfillmentQueue(root, { queueFile: env?.FULFILLMENT_QUEUE_FILE || undefined })
        : fulfillment;
    // The queue is append-only, so only an order's latest line says where it
    // stands. This is the same view the drain uses: an order delivered or
    // exhausted later must not keep counting as a pending backlog entry.
    const latestByOrder = new Map();
    for (const entry of queue) {
        const orderId = entry?.order_id ? String(entry.order_id) : null;
        if (orderId) latestByOrder.set(orderId, entry);
    }
    const latest = [...latestByOrder.values()];
    const pending = latest.filter(entry => String(entry.status || '').toUpperCase() === 'PENDING_DELIVERY');
    const pendingDays = pending.map(entry => {
        const time = Date.parse(entry.timestamp || '');
        return Number.isFinite(time) ? (at.getTime() - time) / 86400000 : Infinity;
    });
    const oldestPending = pendingDays.length ? Math.max(...pendingDays) : 0;
    if (pending.length && oldestPending >= stallDays) {
        add('FULFILLMENT_BACKLOG', `${pending.length} customer order(s) pending delivery, oldest ${round(oldestPending)} days.`, {
            pending_count: pending.length,
            oldest_days: round(oldestPending)
        });
    }

    // A running drain appends a queue line for every attempt it makes — success,
    // failure or the next retry time — so an undelivered order whose latest line
    // is older than the stall window has nothing advancing it: the drain is not
    // running, or it is stuck. An unpaid order records only a throttled
    // `drain.last_skip_at` heartbeat and keeps aging, which is the intended
    // signal that a human has to resolve it.
    // `PENDING_DELIVERY` is FULFILLMENT_BACKLOG's finding — it is reported there
    // by the same age — so it is excluded here to keep the two disjoint. Terminal
    // lines are excluded because they are already done.
    const terminalStatuses = ['DELIVERED', 'DELIVERY_EXHAUSTED'];
    const stalledQueue = latest
        .filter(entry => {
            const status = String(entry.status || '').toUpperCase();
            return !terminalStatuses.includes(status) && status !== 'PENDING_DELIVERY';
        })
        .map(entry => {
            const time = Date.parse(entry.timestamp || '');
            // Every writer stamps an ISO timestamp, so a line that cannot be
            // aged is a corrupt append, not proof the queue stopped advancing.
            if (!Number.isFinite(time)) return null;
            const days = (at.getTime() - time) / 86400000;
            return {
                order_id: String(entry.order_id),
                status: entry.status || null,
                attempts: Number(entry.drain?.attempts) || 0,
                last_line_at: entry.timestamp,
                stalled_days: round(days),
                next_attempt_at: entry.drain?.next_attempt_at || null,
                days
            };
        })
        .filter(entry => entry && entry.days >= stallDays)
        .map(({ days, ...entry }) => entry);
    if (stalledQueue.length) {
        const oldest = Math.max(...stalledQueue.map(order => order.stalled_days));
        add('FULFILLMENT_QUEUE_STALLED', `${stalledQueue.length} undelivered order(s) have had no queue line for at least ${stallDays} days (oldest ${oldest}) — nothing is advancing ${stalledQueue.map(order => order.order_id).join(', ')}.`, {
            stalled_count: stalledQueue.length,
            stall_window_days: stallDays,
            orders: stalledQueue
        });
    }

    // The drain stops retrying an order after its attempt cap and records
    // DELIVERY_EXHAUSTED as the queue's latest line. Detect it from the same
    // latest-line view so a dead paid order becomes an incident finding, and a
    // later DELIVERED line for that order clears it.
    const exhausted = latest
        .filter(entry => String(entry.status || '').toUpperCase() === 'DELIVERY_EXHAUSTED')
        .map(entry => ({
            order_id: String(entry.order_id),
            attempts: Number(entry.drain?.attempts) || null,
            last_reason: entry.drain?.last_reason || null,
            action_required: entry.action_required || null,
            exhausted_at: entry.timestamp || null
        }));
    if (exhausted.length) {
        add('FULFILLMENT_DELIVERY_EXHAUSTED', `${exhausted.length} paid order(s) stopped being retried after delivery failed: ${exhausted.map(order => order.order_id).join(', ')}.`, {
            exhausted_count: exhausted.length,
            orders: exhausted
        });
    }

    // The drain records each unpaid-order skip, throttled to once an hour per
    // order, on the order's latest line. The newest of those records is what
    // separates "the drain ran and found nothing paid" from "the drain never
    // ran": the queue alone cannot say which, because both leave the delivery
    // state untouched.
    const notPaidSkips = latest
        .map(entry => ({
            order_id: String(entry.order_id),
            at: entry.drain?.last_skip_at || null,
            reason: entry.drain?.last_skip_reason || null
        }))
        .filter(item => item.at && Number.isFinite(Date.parse(item.at)));
    const lastSkipAt = notPaidSkips.length
        ? notPaidSkips.map(item => item.at).sort().pop()
        : null;

    // A reversal nets a capture to zero, but the buyer keeps the product. No
    // other step reads reversal rows back once they are written, so a chargeback
    // or refund on a delivered order would otherwise appear only as a smaller
    // revenue number. The join key is the capture id the fulfilment path now
    // records on the queue line of a delivered order.
    const ledgerReversals = reversals === undefined ? readRevenueReversals(root) : reversals;
    // The merge keeps the production copy of a reversal seen in both ledgers.
    // That is only safe while the copies agree: if they state different amounts
    // or currencies, silently trusting the first one would make a wrong figure
    // the ledger total. The merge reports the disagreement instead.
    const reversalSourceConflicts = Array.isArray(ledgerReversals.conflicts)
        ? ledgerReversals.conflicts
        : [];
    if (reversalSourceConflicts.length) {
        const listed = reversalSourceConflicts.map(conflict =>
            `${conflict.provider_type} ${conflict.provider_id || 'unknown'} ` +
            `(${conflict.kept.amount ?? '?'} ${conflict.kept.currency || '?'} vs ` +
            `${conflict.ignored.amount ?? '?'} ${conflict.ignored.currency || '?'})`);
        add('REVENUE_REVERSAL_SOURCE_MISMATCH', `${reversalSourceConflicts.length} provider reversal(s) are recorded differently in the local and production ledgers: ${listed.join(', ')}. One of the two copies is wrong, so no total that uses it can be trusted until the provider amount is confirmed.`, {
            count: reversalSourceConflicts.length,
            ledger: ledgerReversals.directory || null,
            base44: ledgerReversals.base44 || null,
            conflicts: reversalSourceConflicts
        });
    }
    const deliveredByCapture = new Map();
    for (const entry of latest) {
        const captureId = String(entry.capture_id || '').trim();
        if (!captureId) continue;
        if (String(entry.status || '').toUpperCase() !== 'DELIVERED') continue;
        deliveredByCapture.set(captureId, entry);
    }
    const reversedAfterFulfillment = [];
    let undatedReversals = 0;
    for (const { record } of ledgerReversals.records || []) {
        const captureId = String(record?.reversal_of ?? '').trim();
        if (!captureId) continue;
        const delivered = deliveredByCapture.get(captureId);
        if (!delivered) continue;
        const reversedAt = record?.occurred_at ?? record?.created_at ?? null;
        const reversedMs = Date.parse(reversedAt || '');
        // An undateable row cannot be placed in the window; count it rather than
        // either inventing a date or dropping it silently.
        if (!Number.isFinite(reversedMs)) {
            undatedReversals += 1;
            continue;
        }
        if ((at.getTime() - reversedMs) / 86400000 > reversalWindowDays) continue;
        const amount = Number(record?.amount);
        reversedAfterFulfillment.push({
            order_id: String(delivered.order_id),
            capture_id: captureId,
            reversal_event_id: record?.event_id ?? null,
            reversal_type: String(record?.status || 'reversal').toLowerCase(),
            amount: Number.isFinite(amount) ? Math.abs(amount) : null,
            currency: String(record?.currency || '').toUpperCase() || null,
            reversed_at: reversedAt,
            delivered_at: delivered.timestamp || null,
            product: delivered.product || null
        });
    }
    if (reversedAfterFulfillment.length) {
        add('REVENUE_REVERSED_AFTER_FULFILLMENT', `${reversedAfterFulfillment.length} delivered order(s) had their payment refunded, reversed or disputed within ${reversalWindowDays} days: ${reversedAfterFulfillment.map(order => order.order_id).join(', ')}. The buyer kept the product.`, {
            count: reversedAfterFulfillment.length,
            window_days: reversalWindowDays,
            undated_reversals: undatedReversals,
            ledger: ledgerReversals.directory || null,
            base44: ledgerReversals.base44 || null,
            orders: reversedAfterFulfillment
        });
    }

    // A reversal on a capture that was already paid out is money the owner sent
    // and then had returned. The delivery join above does not see it: a settled
    // row need not have a delivered queue line at all, and the reversal can
    // arrive long after the order closed. Nothing else reads a reversal back
    // against settlement, so the loss appeared only as a smaller ledger total.
    // The settled row carries the batch that paid it, which is what a
    // reconciliation against the provider needs.
    const settledByCapture = new Map();
    for (const settled of ledgerReversals.settled_captures || []) {
        const captureId = String(settled?.capture_id ?? '').trim();
        if (captureId) settledByCapture.set(captureId, settled);
    }
    const reversedAfterSettlement = [];
    let unsettledReversalTiming = 0;
    for (const { record } of ledgerReversals.records || []) {
        const captureId = String(record?.reversal_of ?? '').trim();
        if (!captureId) continue;
        const settled = settledByCapture.get(captureId);
        if (!settled) continue;
        const reversedAt = record?.occurred_at ?? record?.created_at ?? null;
        const reversedMs = Date.parse(reversedAt || '');
        // When the money left: the daemon stamps `settled_at` at the payout and
        // `exported_at` when a CSV instruction is written (a lower bound, since
        // the batch is committed before the file exists). A row settled by the
        // provider webhook carries neither, so its ordering cannot be proven
        // and it is counted rather than guessed at.
        const settledMs = Date.parse(settled?.settled_at || settled?.exported_at || '');
        if (!Number.isFinite(reversedMs) || !Number.isFinite(settledMs)) {
            unsettledReversalTiming += 1;
            continue;
        }
        // A reversal recorded before the payout was authorised was netted
        // against it at settlement; only one that lands afterwards is money
        // the owner sent out and had returned.
        if (reversedMs <= settledMs) continue;
        if ((at.getTime() - reversedMs) / 86400000 > reversalWindowDays) continue;
        const amount = Number(record?.amount);
        reversedAfterSettlement.push({
            revenue_event_id: settled?.revenue_event_id ?? null,
            capture_id: captureId,
            payout_batch_id: settled?.payout_batch_id ?? null,
            reversal_event_id: record?.event_id ?? null,
            reversal_type: String(record?.status || 'reversal').toLowerCase(),
            amount: Number.isFinite(amount) ? Math.abs(amount) : null,
            currency: String(record?.currency || '').toUpperCase() || null,
            reversed_at: reversedAt,
            settled_at: settled?.settled_at ?? settled?.exported_at ?? null
        });
    }
    if (reversedAfterSettlement.length) {
        const listed = reversedAfterSettlement.map(item =>
            `${item.capture_id} (batch ${item.payout_batch_id || 'unrecorded'}, ` +
            `${item.amount ?? '?'} ${item.currency || '?'})`);
        add('REVENUE_REVERSED_AFTER_SETTLEMENT', `${reversedAfterSettlement.length} settled capture(s) had their payment refunded, reversed or disputed after the payout within ${reversalWindowDays} days: ${listed.join(', ')}. The owner paid out revenue that came back.`, {
            count: reversedAfterSettlement.length,
            window_days: reversalWindowDays,
            unplaced_reversals: unsettledReversalTiming,
            ledger: ledgerReversals.directory || null,
            base44: ledgerReversals.base44 || null,
            reversals: reversedAfterSettlement
        });
    }

    // A verified refund whose capture no ledger holds used to be only a stderr
    // line: the money PayPal returned stayed counted as revenue, and nothing
    // retried it. The webhook persists every such reversal, so the owner sees
    // the money that is unaccounted for until the capture is recorded.
    const unmatchedLog = unmatchedReversals === undefined
        ? readUnmatchedReversals(root, { env })
        : unmatchedReversals;
    const unmatchedReversalRecords = openUnmatchedReversals(
        Array.isArray(unmatchedLog) ? unmatchedLog : unmatchedLog?.records ?? []
    );
    if (unmatchedReversalRecords.length) {
        const listed = unmatchedReversalRecords.map(record =>
            `${record.capture_id || 'no capture'} ` +
            `(${record.reversal_type || 'reversal'}, ${record.amount ?? '?'} ${record.currency || '?'})`);
        add('REVENUE_REVERSAL_WITHOUT_CAPTURE', `${unmatchedReversalRecords.length} verified reversal(s) name a capture neither ledger holds: ${listed.join(', ')}. The money came back and cannot be netted until the capture is recorded and the reversal applied.`, {
            count: unmatchedReversalRecords.length,
            path: unmatchedLog?.path ?? null,
            reversals: unmatchedReversalRecords.map(record => {
                const detectedMs = Date.parse(record.at || '');
                return {
                    capture_id: record.capture_id ?? null,
                    reversal_event_id: record.reversal_event_id ?? null,
                    reversal_type: record.reversal_type ?? null,
                    amount: record.amount ?? null,
                    currency: record.currency ?? null,
                    occurred_at: record.occurred_at ?? null,
                    detected_at: record.at ?? null,
                    age_hours: Number.isFinite(detectedMs)
                        ? round((at.getTime() - detectedMs) / 3600000)
                        : null,
                    reason: record.reason ?? null,
                    ledger: record.ledger ?? null
                };
            })
        });
    }

    // A payout PayPal reported as succeeded whose revenue row stayed unpaid used
    // to leave a trace only in stderr. The webhook appends that refusal to an
    // append-only log, so the block is a finding until a later settlement of the
    // same revenue row closes it.
    const settlementBlockLog = settlementBlocks === undefined
        ? readSettlementBlocks(root, { env })
        : settlementBlocks;
    const openSettlements = openSettlementBlocks(settlementBlockLog.records || []).map(record => {
        const blockedAt = record.at || null;
        const blockedMs = Date.parse(blockedAt || '');
        return {
            outcome: record.outcome || null,
            revenue_event_id: record.revenue_event_id || null,
            psp_transaction_id: record.psp_transaction_id || null,
            reason: record.reason || null,
            phase: record.phase || null,
            rail: record.rail || null,
            batch_id: record.batch_id || null,
            error: record.error || null,
            webhook_event_id: record.webhook_event_id || null,
            source: record.source || null,
            detail: record.detail || null,
            amount: record.amount ?? null,
            currency: record.currency || null,
            // Present on an aggregate-cap hold: the budget it hit and what was
            // already approved against it, so the operator sees the numbers.
            cap: record.cap ?? null,
            approved_so_far: record.approved_so_far ?? null,
            capture_id: record.capture_id || null,
            gross_amount: record.gross_amount ?? null,
            reversed_amount: record.reversed_amount ?? null,
            rows: Array.isArray(record.rows) ? record.rows : [],
            blocked_at: blockedAt,
            age_hours: Number.isFinite(blockedMs) ? round((at.getTime() - blockedMs) / 3600000) : null
        };
    });
    // A row with no bound evidence is a different incident: no payout went out,
    // the row is simply unsettleable until the block is written.
    const unboundEvidence = openSettlements
        .filter(row => row.outcome === SETTLEMENT_EVIDENCE_UNBOUND)
        .map(row => ({
            revenue_event_id: row.revenue_event_id,
            psp_transaction_id: row.psp_transaction_id,
            reason: row.reason,
            error: row.error,
            source: row.source,
            unbound_at: row.blocked_at,
            age_hours: row.age_hours
        }));
    if (unboundEvidence.length) {
        add(
            'SETTLEMENT_EVIDENCE_UNBOUND',
            `${unboundEvidence.length} revenue row(s) were recorded without the settlement evidence their payout is checked against: ` +
                `${unboundEvidence.map(row => row.revenue_event_id).filter(Boolean).join(', ')}. ` +
                `They cannot settle until the block is written.`,
            {
                count: unboundEvidence.length,
                log: settlementBlockLog.path || null,
                rows: unboundEvidence
            }
        );
    }

    // The mirror incident: the row's evidence was refused because the provider
    // recorded another amount. No payout went out either, but the ledger number
    // is wrong, so the remedy is different from a missing block.
    const mismatchedEvidence = openSettlements
        .filter(row => row.outcome === SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH)
        .map(row => ({
            revenue_event_id: row.revenue_event_id,
            psp_transaction_id: row.psp_transaction_id,
            reason: row.reason,
            error: row.error,
            source: row.source,
            recorded_at: row.blocked_at,
            age_hours: row.age_hours
        }));
    if (mismatchedEvidence.length) {
        add(
            'SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH',
            `${mismatchedEvidence.length} revenue row(s) claim an amount the verified webhook never recorded: ` +
                `${mismatchedEvidence.map(row => row.revenue_event_id).filter(Boolean).join(', ')}. ` +
                `Their evidence cannot be bound, so they cannot settle and the ledger total is wrong.`,
            {
                count: mismatchedEvidence.length,
                log: settlementBlockLog.path || null,
                rows: mismatchedEvidence
            }
        );
    }

    // A capture paid while the provider was never asked. The gate allows that
    // only on an explicit acknowledgement, and it records the skip, so the
    // audit reports an unconfirmed payment instead of trusting stored proof.
    const unverifiedPsp = openSettlements
        .filter(row => row.outcome === SETTLEMENT_PSP_UNVERIFIED)
        .map(row => ({
            revenue_event_id: row.revenue_event_id,
            psp_transaction_id: row.psp_transaction_id,
            reason: row.reason,
            detail: row.detail,
            amount: row.amount,
            currency: row.currency,
            source: row.source,
            skipped_at: row.blocked_at,
            age_hours: row.age_hours
        }));
    if (unverifiedPsp.length) {
        add(
            'REVENUE_PSP_VERIFICATION_SKIPPED',
            `${unverifiedPsp.length} capture(s) were paid without PayPal confirming them: ` +
                `${unverifiedPsp.map(row => row.psp_transaction_id || row.revenue_event_id || 'unknown').join(', ')}. ` +
                'The provider was never asked, so the payment rests on stored proof alone.',
            {
                count: unverifiedPsp.length,
                log: settlementBlockLog.path || null,
                rows: unverifiedPsp
            }
        );
    }

    // The daemon's own failures used to live only in its process. A cycle that
    // cannot read the ledger, or a rail batch that throws, means settlement is
    // not running at all; the daemon appends that to the same log, keyed on
    // itself, and a later clean cycle closes the line.
    const daemonErrors = openSettlements
        .filter(row => row.outcome === SETTLEMENT_DAEMON_ERROR)
        .map(row => ({
            phase: row.phase,
            rail: row.rail,
            batch_id: row.batch_id,
            error: row.error,
            source: row.source,
            at: row.blocked_at,
            age_hours: row.age_hours
        }));
    if (daemonErrors.length) {
        const latest = daemonErrors[0];
        add(
            'SETTLEMENT_DAEMON_ERROR',
            `The settlement daemon's last cycle or rail batch failed and no later cycle completed without one: ` +
                `${latest.phase || 'unknown phase'}${latest.rail ? ` (${latest.rail})` : ''} — ${latest.error || 'no error recorded'}` +
                `${latest.age_hours === null ? '' : ` (${latest.age_hours}h ago)`}. No settlement has run cleanly since.`,
            {
                count: daemonErrors.length,
                log: settlementBlockLog.path || null,
                rows: daemonErrors
            }
        );
    }

    // The daemon publishes the budget it holds batches against, because the
    // figures only exist in its process. A snapshot that is missing, unreadable
    // or older than the daemon promised means no cycle has completed since: its
    // numbers are not the current budget, and settlement may have stopped.
    //
    // It is read only where the payout claim store exists — the state a
    // settlement host has and a fresh CI checkout does not — so no tick reports
    // an unwatched daemon. An injected snapshot is an explicit check, so it is
    // used as given.
    // The claim store is read before the snapshot is judged, because the
    // snapshot's budget is checked against it below and the claim findings need
    // the same read.
    const payoutClaimStore = payoutClaims === undefined
        ? readPayoutClaims(root, { env })
        : payoutClaims;
    // The last-known-good copy is the recovery path every malformed-store
    // refusal names, and nothing else reads it: assess it beside the store.
    const payoutClaimStoreBackup = assessPayoutClaimStoreBackup(root, { env });

    // The store is a settlement host's state: a CI checkout that neither has one
    // nor names one has no settlement to judge, so the snapshot is not read there
    // and no tick reports an unwatched daemon. Naming a path counts as having
    // one: the daemon creates the store on its first claim, so a production host
    // whose directory is still empty would otherwise be judged by its stale
    // snapshot alone and its refusal would go unreported.
    const claimStoreExists = fs.existsSync(payoutClaimStorePath(root, env));
    const claimStoreConfigured = String(env?.[PAYOUT_CLAIM_STORE_ENV] ?? '').trim() !== '';

    // The daemon refuses to write a claim into storage it can prove is this
    // instance's alone, and pays from a store it cannot classify with a warning.
    // That refusal otherwise reaches only its stderr, which a serverless host
    // discards, so the same assessment the gate and `doctor:money` use is
    // reported here: the class, and whether production would refuse it. Only the
    // refusal is a finding: an unclassifiable store is one the daemon and
    // `doctor:money` both tolerate, and a finding would escalate to critical
    // after the silence budget with no way for such a host to clear it.
    const claimStoreStorage = payoutClaimStorage !== undefined
        ? payoutClaimStorage
        : ((claimStoreExists || claimStoreConfigured) ? assessPayoutClaimStoreStorage({ root, env }) : null);
    const claimStoreReport = payoutClaimStoreStorageReport(claimStoreStorage);

    const healthRead = settlementHealth !== undefined
        ? settlementHealth
        : (claimStoreExists ? readSettlementHealth(root, { env }) : null);
    // What the daemon itself measured last cycle, beside what this audit
    // measures now. A disagreement is the signal: the daemon named another
    // store (a different `PAYOUT_CLAIM_STORE` or root on the two hosts), or the
    // sharing changed under one of them. Only the audit's own measurement can
    // report the refusal, because a blocked cycle publishes nothing.
    const publishedClaimStore = payoutClaimStoreStorageReport(healthRead?.snapshot?.payout_claim_store);
    const claimStoreEvidence = { store: claimStoreReport, published: publishedClaimStore, log: claimStoreReport?.path ?? null };
    const claimStoreDisagreement = payoutClaimStoreDisagreement(claimStoreReport, publishedClaimStore);

    if (claimStoreReport?.blocked) {
        add(
            PAYOUT_CLAIM_STORE_INSTANCE_LOCAL,
            `The claim store at ${claimStoreReport.path} is on instance-local storage ` +
                `(${claimStoreReport.filesystem ?? claimStoreReport.runtime ?? 'unmeasured'}), so the daemon refuses every payout ` +
                'before it writes a claim or builds a batch: a claim written there would not survive a restart, and the same revenue ' +
                'rows could be paid twice. Settlement is stopped until the store is durable.',
            claimStoreEvidence
        );
    } else if (claimStoreReport?.storage === 'unknown') {
        // Neither shared nor provably instance-local. The daemon and
        // `doctor:money` both pay from a store they cannot classify, so this is
        // not a refusal; it is reported as an advisory that never escalates,
        // because the host measures the same way every run and an escalated
        // finding could never be cleared here.
        add(
            PAYOUT_CLAIM_STORE_UNCLASSIFIABLE,
            `The claim store at ${claimStoreReport.path} is on a filesystem this host cannot classify ` +
                `(${claimStoreReport.filesystem ?? claimStoreReport.runtime ?? 'unmeasured'}): neither proven shared nor proven ` +
                'instance-local, so a claim written there may not survive a restart and a duplicate payout cannot be ruled out. ' +
                'This advisory never escalates; confirm the mount from a settlement host that can measure it.',
            claimStoreEvidence
        );
    }

    // Valid JSON is not a valid store. Every reader filters claims on `status`
    // and trusts the rest of their fields, so a broken record is skipped and the
    // queue reads as empty: report what the store cannot describe instead of
    // letting it look like nothing is in flight.
    const claimStoreIntegrity = Array.isArray(payoutClaimStore.integrity) ? payoutClaimStore.integrity : null;
    // A refusal the daemon published is the write path's own answer: the store
    // it read could not be rewritten, so the payout it tried to claim is stopped.
    // It is read from the snapshot, not the daemon's console, so the audit can
    // report settlement stopped where stderr is discarded. Only a store that is
    // still unwritable is published as a refusal, so a repair closes it.
    const publishedWriteRefusal = healthRead?.snapshot?.payout_claim_write_refusal ?? null;
    const claimStoreEvidenceWithRefusal = publishedWriteRefusal
        ? { ...claimStoreEvidence, write_refusal: publishedWriteRefusal }
        : claimStoreEvidence;
    if (claimStoreIntegrity?.length) {
        const listed = claimStoreIntegrity.slice(0, 4).map(problem => problem.detail).join('; ');
        const more = claimStoreIntegrity.length > 4 ? ` (${claimStoreIntegrity.length - 4} more)` : '';
        // The daemon's refusal adds what the store read alone cannot say: it
        // tried to record this batch and was stopped, so no payout was made and
        // no claim exists for it.
        const refused = publishedWriteRefusal
            ? publishedWriteRefusal.phase === 'preflight'
                ? ` The daemon refused to build or approve a${publishedWriteRefusal.rail ? ` ${publishedWriteRefusal.rail}` : ''} batch` +
                    ` at ${publishedWriteRefusal.at ?? 'an unknown time'} for this reason, so no payout was attempted.`
                : ` The daemon tried to record batch ${publishedWriteRefusal.batch_id ?? '(unknown)'}` +
                    `${publishedWriteRefusal.rail ? ` (${publishedWriteRefusal.rail})` : ''} at ` +
                    `${publishedWriteRefusal.at ?? 'an unknown time'} and was refused for this reason, so no payout was made.`
            : '';
        add(
            PAYOUT_CLAIM_STORE_MALFORMED,
            `The payout claim store at ${payoutClaimStore.path} parses as JSON but is not a valid store: ${listed}${more}. ` +
                'A claim this store cannot describe may already have paid, so "no open claims" here is not proof that nothing is in flight.' +
                refused,
            { path: payoutClaimStore.path, problems: claimStoreIntegrity, write_refusal: publishedWriteRefusal }
        );
    } else if (publishedWriteRefusal) {
        // The daemon's own view of the store was unwritable when it refused, but
        // this audit reads a clean or unreadable file (a repair, or a different
        // file the two hosts see): the refusal is the only record that the daemon
        // stopped, so it is reported on its own rather than folded into a
        // malformed-store finding this host cannot see.
        const batch = publishedWriteRefusal.batch_id ?? '(unknown batch)';
        const problems = Array.isArray(publishedWriteRefusal.problems)
            ? publishedWriteRefusal.problems.slice(0, 4).map(problem => problem.detail ?? String(problem)).join('; ')
            : '';
        const refusedWhat = publishedWriteRefusal.phase === 'preflight'
            ? `refused to build or approve a${publishedWriteRefusal.rail ? ` ${publishedWriteRefusal.rail}` : ''} batch`
            : `tried to record a payout claim for ${batch}`;
        add(
            'PAYOUT_CLAIM_STORE_WRITE_REFUSED',
            `The settlement daemon ${refusedWhat} at ` +
                `${publishedWriteRefusal.at ?? 'an unknown time'} and was refused because the claim store ` +
                `${publishedWriteRefusal.path ?? payoutClaimStore.path} could not be rewritten` +
                `${problems ? `: ${problems}` : ''}. That stops settlement until the store is repaired` +
                `${claimStoreIntegrity?.length ? '' : ' — and this audit reads a different or already-repaired file, so the refusal is the only evidence the daemon is not paying'}.`,
            claimStoreEvidenceWithRefusal
        );
    }

    // A refusal points an operator at the last-known-good copy, so the copy has
    // to be able to do that job. A copy nobody reads is discovered only when it
    // is needed — which is when the store is already the only record of a payout.
    if (payoutClaimStoreBackup.status === 'malformed' || payoutClaimStoreBackup.status === 'unreadable') {
        const listed = payoutClaimStoreBackup.status === 'unreadable'
            ? `cannot be read (${payoutClaimStoreBackup.error})`
            : `parses but is not a valid store (${payoutClaimStoreBackup.integrity.slice(0, 4).map(problem => problem.detail).join('; ')})`;
        add(
            PAYOUT_CLAIM_STORE_BACKUP_MALFORMED,
            `The last-known-good copy of the payout claim store at ${payoutClaimStoreBackup.backup_path} ${listed}, ` +
                `so it cannot restore or be compared with the store at ${payoutClaimStoreBackup.path}. The copy is rewritten by the next successful claim write; ` +
                'until then a malformed store has nothing to recover from.',
            payoutClaimStoreBackup
        );
    } else if (payoutClaimStoreBackup.status === 'stale') {
        const ids = payoutClaimStoreBackup.out_of_sync;
        add(
            PAYOUT_CLAIM_STORE_BACKUP_STALE,
            `The last-known-good copy of the payout claim store at ${payoutClaimStoreBackup.backup_path} was written at ` +
                `${payoutClaimStoreBackup.mtime ?? 'an unknown time'} and does not hold ${ids.length === 1 ? 'claim' : 'claims'} ${ids.join(', ')}, ` +
                'which the store already recorded by then. A rewrite did not refresh the copy, so restoring it would silently drop those claims ' +
                'and comparing the two hides them.',
            payoutClaimStoreBackup
        );
    } else if (payoutClaimStoreBackup.status === 'missing') {
        add(
            PAYOUT_CLAIM_STORE_BACKUP_MISSING,
            `The payout claim store at ${payoutClaimStoreBackup.path} holds ${payoutClaimStoreBackup.store_claims} claim(s) but no last-known-good copy exists at ` +
                `${payoutClaimStoreBackup.backup_path}. The copy is written when a rewrite replaces the store, so if the store is malformed before then ` +
                'there is nothing to compare it with or restore from.',
            payoutClaimStoreBackup
        );
    }

    if (healthRead) {
        const health = settlementHealthSummary(healthRead, { now: at });
        const healthEvidence = {
            path: health.path,
            at: health.at,
            pid: health.pid,
            age_hours: health.age_ms === null ? null : round(health.age_ms / 3600000),
            stale_after_ms: health.stale_after_ms
        };
        if (health.status === 'missing' || health.status === 'unreadable') {
            const reason = health.reason || 'no snapshot has been written';
            add(
                'SETTLEMENT_DAEMON_STALE',
                `The daemon's published budget at ${health.path} cannot be read (${reason}): no cycle has published what it may approve, so neither the budget nor the daemon is observed.`,
                healthEvidence
            );
        } else if (health.status === 'undated') {
            add(
                'SETTLEMENT_DAEMON_STALE',
                `The daemon's published budget at ${health.path} has no readable \`at\`, so its figures cannot be dated.`,
                healthEvidence
            );
        } else if (health.status === 'future') {
            add(
                'SETTLEMENT_DAEMON_STALE',
                `The daemon's published budget at ${health.path} is dated ${round(-health.age_ms / 60000)} minutes in the future, so its age cannot be trusted.`,
                healthEvidence
            );
        } else if (health.status === 'stale') {
            add(
                'SETTLEMENT_DAEMON_STALE',
                `The daemon's published budget is ${round(health.age_ms / 3600000)}h old; the daemon said it would refresh within ${round(health.stale_after_ms / 60000)} minutes. Its last snapshot was at ${health.at}, so the figures are not the current budget and settlement may not be running.`,
                healthEvidence
            );
        } else {
            // Only the day's budget is reported. The cycle figure resets every
            // cycle, so no room left there is the normal end of a cycle that
            // approved up to its ceiling; the day's is the one that keeps
            // batches waiting until UTC midnight. A currency with no ceiling
            // shows cap 0 and approves nothing by itself, so it cannot be
            // exhausted.
            const exhausted = health.currencies
                .filter(entry => entry.day.cap > 0 && entry.day.remaining <= 0)
                .map(entry => ({
                    currency: entry.currency,
                    approved: entry.day.approved,
                    cap: entry.day.cap
                }));
            if (exhausted.length) {
                add(
                    'SETTLEMENT_AUTO_APPROVAL_EXHAUSTED',
                    `${exhausted.map(row => `${row.currency ?? 'unknown currency'} (${row.approved} of ${row.cap} approved today)`).join(', ')}: ` +
                        'no auto-approval room is left for the UTC day, so further batches are held for manual approval until it resets.',
                    { ...healthEvidence, currencies: exhausted }
                );
            }
        }

        // The aggregate caps decide what the daemon pays without a human. A
        // snapshot that publishes a value it could not use is reported here,
        // because the startup line exists only on a host nobody is watching.
        for (const issue of health.aggregate_approval_cap_issues) {
            const disabled = issue.issue === 'disabled';
            const window = issue.kind === 'day' ? 'UTC day' : 'cycle';
            const detail = disabled
                ? `${issue.name}=0 turns auto-approval off for ${issue.currency}: the daemon approves no ${issue.currency} batch this ${window}, and every batch waits for manual approval. Raise the variable, or remove it to use the derived cap.`
                : `${issue.name}="${issue.value}" is not a non-negative number, so the daemon approves no ${issue.currency} batch this ${window} instead of falling back to the derived cap, which would approve money nobody configured.`;
            add(
                disabled ? 'SETTLEMENT_AUTO_APPROVAL_DISABLED' : 'SETTLEMENT_APPROVAL_CAP_INVALID',
                detail,
                { ...healthEvidence, cap_config: issue }
            );
        }

        // The cycle record is the crash-loop throttle. A daemon that could not
        // read it rebuilt the window from the claims instead of stalling or
        // resetting the cap — a repair, but one the operator should know about,
        // because the file it stands for was lost, deleted or unreadable.
        if (health.cycle_rebuilt_at) {
            add(
                'SETTLEMENT_CYCLE_REBUILT',
                `The settlement cycle record was rebuilt from the payout claims at ${health.cycle_rebuilt_at} ` +
                    `(${health.cycle_rebuilt_because || 'no reason recorded'}). The cycle window starts at ` +
                    `${health.cycle_started_at ?? 'an unknown time'}, so this cycle's cap counts the approvals the claims ` +
                    'already carry; the record that would have said so is gone.',
                {
                    ...healthEvidence,
                    cycle_id: health.cycle_id,
                    cycle_started_at: health.cycle_started_at,
                    rebuilt: { at: health.cycle_rebuilt_at, because: health.cycle_rebuilt_because }
                }
            );
        }

        // The published budget is the daemon's own arithmetic over its claims.
        // A process that counted an approval it never claimed — the gross
        // before a re-plan, a batch a check refused — or a store whose claims
        // were removed behind it leaves the two disagreeing, and the cap is
        // enforced on a figure nobody can reproduce from the store. Only a
        // current snapshot is checked: an old one is already reported as stale,
        // and comparing it with today's claims would report the age twice.
        if (health.status === 'fresh' && !payoutClaimStore.error) {
            // The keys are the snapshot's own: the cycle it names, and the UTC
            // day its figures were counted on. A snapshot written before the
            // day was published used its own timestamp's date, so that is the
            // fallback for one.
            const expected = autoApprovedTotals(payoutClaimStore.claims || [], {
                day: health.day ?? String(health.at ?? '').slice(0, 10),
                cycleId: health.cycle_id,
                since: health.cycle_started_at,
                asOf: health.at
            });
            // A cycle figure can only be rebuilt when the snapshot names the
            // cycle — or the window start — its claims belong to; without
            // either, the day figure is compared alone rather than a total
            // nothing can corroborate.
            const windows = health.cycle_id ? ['cycle', 'day'] : ['day'];
            const mismatches = [];
            for (const entry of health.currencies) {
                for (const window of windows) {
                    const published = Number(entry[window]?.approved ?? 0);
                    const claimed = expected[window].get(entry.currency) ?? 0;
                    if (Math.abs(published - claimed) <= BUDGET_MISMATCH_TOLERANCE) continue;
                    mismatches.push({
                        currency: entry.currency,
                        window,
                        published,
                        claim_store: round(claimed, 6),
                        difference: round(published - claimed, 6)
                    });
                }
            }
            if (mismatches.length) {
                const detail = mismatches
                    .map(row => `${row.currency} ${row.window}: published ${row.published}, claim store ${row.claim_store}`)
                    .join('; ');
                add(
                    'SETTLEMENT_BUDGET_MISMATCH',
                    `The daemon's published auto-approval budget disagrees with its claim store for ${mismatches.length} figure(s): ${detail}. ` +
                        'The cap holds batches against the snapshot, so until the two agree it is bounding an amount the claims do not support.',
                    { ...healthEvidence, cycle_id: health.cycle_id, mismatches }
                );
            }
        }
    }

    // A claim the daemon could not reconcile is money whose fate is unknown: the
    // batch may already have been paid while its rows still read unpaid, and the
    // daemon withholds those rows rather than pay twice. The claim store is the
    // state, so closing the claim (provider payout items or an owner
    // confirmation) removes the finding.
    const openClaims = openPayoutClaims(payoutClaimStore.claims || []).map(claim => {
        const claimedMs = Date.parse(claim.claimed_at || '');
        return {
            batch_id: claim.batch_id ?? null,
            rail: claim.rail ?? null,
            status: claim.status ?? null,
            revenue_event_ids: claim.revenue_event_ids ?? [],
            amount: claim.amount ?? null,
            currency: claim.currency ?? null,
            claimed_at: claim.claimed_at ?? null,
            age_hours: Number.isFinite(claimedMs) ? round((at.getTime() - claimedMs) / 3600000) : null,
            error: claim.error ?? null
        };
    });
    if (payoutClaimStore.error) {
        add(
            'PAYOUT_CLAIM_UNRESOLVED',
            `The payout claim store could not be read (${payoutClaimStore.error}), so an in-flight payout cannot be ruled out.`,
            { count: null, store_error: payoutClaimStore.error, log: payoutClaimStore.path || null, rows: [] }
        );
    } else if (openClaims.length) {
        add(
            'PAYOUT_CLAIM_UNRESOLVED',
            `${openClaims.length} settlement batch(es) may already have been paid without their outcome being recorded: ` +
                `${openClaims.map(claim => claim.batch_id).filter(Boolean).join(', ')}. ` +
                `Their revenue rows are withheld until the provider is reconciled.`,
            {
                count: openClaims.length,
                log: payoutClaimStore.path || null,
                rows: openClaims
            }
        );
    }

    // A CSV batch stops at `export_ready` by design: only a human can upload the
    // file. That leaves the last step of the payout unowned, so an export nobody
    // confirms ages here until the ledger and reality are reconciled.
    const awaitingExports = payoutClaimStore.error
        ? []
        : exportedClaimsAwaitingConfirmation(payoutClaimStore.claims || []).map(claim => {
            // The claim closed when the file was written, so that is the age of
            // the row it left at `export_ready`.
            const exportedAt = claim.closed_at || claim.claimed_at || null;
            const exportedMs = Date.parse(exportedAt || '');
            return {
                batch_id: claim.batch_id ?? null,
                rail: claim.rail ?? null,
                amount: claim.amount ?? null,
                currency: claim.currency ?? null,
                revenue_event_ids: claim.revenue_event_ids ?? [],
                export_filename: claim.execution?.export_filename ?? null,
                exported_at: exportedAt,
                age_days: Number.isFinite(exportedMs) ? round((at.getTime() - exportedMs) / 86400000) : null
            };
        });
    // An age that cannot be read is not treated as young: an unconfirmed export
    // is money nobody owns either way.
    const staleExports = awaitingExports.filter(row => row.age_days === null || row.age_days >= exportConfirmDays);
    if (staleExports.length) {
        add(
            'PAYOUT_EXPORT_UNCONFIRMED',
            `${staleExports.length} exported payout batch(es) passed the ${exportConfirmDays}-day confirmation window without being confirmed or closed: ` +
                `${staleExports.map(row => `${row.batch_id} (${row.age_days === null ? 'age unknown' : `${row.age_days} days`})`).join(', ')}. ` +
                'Their revenue rows stay export_ready until someone says whether the transfer happened.',
            {
                count: staleExports.length,
                threshold_days: exportConfirmDays,
                log: payoutClaimStore.path || null,
                rows: staleExports
            }
        );
    }

    // A payout the provider returned is money that came back after the daemon
    // had recorded it as received. The daemon reopens such rows by itself, but a
    // row it has already reopened once is held instead: re-sending to a
    // destination that keeps bouncing is a loop, and only a human can correct
    // where the money should go.
    const returnedHolds = payoutClaimStore.error
        ? []
        : (payoutClaimStore.claims || [])
            .filter(claim => claim?.resolution?.outcome === 'returned' && (claim?.payout_return?.held_rows ?? []).length > 0)
            .map(claim => ({
                batch_id: claim.batch_id ?? null,
                rail: claim.rail ?? null,
                amount: claim.amount ?? null,
                currency: claim.currency ?? null,
                provider_batch_id: claim.payout_return?.provider_batch_id ?? null,
                statuses: claim.payout_return?.statuses ?? [],
                held_rows: claim.payout_return?.held_rows ?? [],
                returned_at: claim.payout_return?.at ?? null
            }));
    if (returnedHolds.length) {
        add(
            'PAYOUT_RETURNED_UNRESOLVED',
            `${returnedHolds.length} returned payout batch(es) have rows held at payout_returned: ` +
                `${returnedHolds.map(row => `${row.batch_id} (${row.held_rows.join(', ')})`).join('; ')}. ` +
                'The provider already sent these transfers back, so the revenue is unsettled, but paying again ' +
                'to the same destination would bounce the same way.',
            {
                count: returnedHolds.length,
                log: payoutClaimStore.path || null,
                rows: returnedHolds
            }
        );
    }

    // Revenue the daemon built or considered but did not settle: a currency no
    // owner account receives, a row whose proof names another currency, or a
    // batch waiting for manual approval. No payout failed, so this is not a
    // blocked settlement: the revenue is simply held, and it stays held until
    // the row settles or the daemon stops holding it.
    const heldRevenue = openSettlements
        .filter(row => row.outcome === SETTLEMENT_HELD)
        .map(row => ({
            key: row.revenue_event_id || row.batch_id || null,
            revenue_event_id: row.revenue_event_id,
            batch_id: row.batch_id,
            rail: row.rail,
            reason: row.reason,
            detail: row.detail,
            amount: row.amount,
            currency: row.currency,
            // Present on an aggregate-cap hold: the budget it hit and what was
            // already approved against it, so the operator sees the numbers.
            cap: row.cap,
            approved_so_far: row.approved_so_far,
            rows: row.rows,
            held_at: row.blocked_at,
            age_hours: row.age_hours
        }));
    if (heldRevenue.length) {
        add(
            'REVENUE_SETTLEMENT_HELD',
            `${heldRevenue.length} revenue hold(s) the settlement daemon is not paying: ` +
                `${heldRevenue.map(row => `${row.key ?? 'unknown'} (${row.reason ?? 'held'})`).join(', ')}. ` +
                'The money is neither paid nor blocked by a payout — the daemon refuses to settle it, and nothing changes until the cause is fixed.',
            {
                count: heldRevenue.length,
                log: settlementBlockLog.path || null,
                holds: heldRevenue
            }
        );
    }

    const blockedSettlements = openSettlements.filter(
        row => row.outcome !== SETTLEMENT_EVIDENCE_UNBOUND
            && row.outcome !== SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH
            && row.outcome !== SETTLEMENT_DAEMON_ERROR
            && row.outcome !== SETTLEMENT_HELD
            && row.outcome !== SETTLEMENT_PSP_UNVERIFIED
            && row.reason !== 'reversals_exceed_capture'
    );
    if (blockedSettlements.length) {
        add(
            'REVENUE_SETTLEMENT_BLOCKED',
            `${blockedSettlements.length} payout(s) succeeded while the revenue row was not marked paid_out: ` +
                `${blockedSettlements.map(row => row.revenue_event_id).join(', ')}.`,
            {
                count: blockedSettlements.length,
                log: settlementBlockLog.path || null,
                blocks: blockedSettlements
            }
        );
    }

    // A capture whose refunds exceed it is refused by the money-moved gate and
    // left unpaid. The block names the capture and its exposure, so it is its
    // own finding rather than a generic blocked settlement.
    const exceededCaptures = openSettlements
        .filter(row => row.reason === 'reversals_exceed_capture')
        .map(row => {
            const gross = Number(row.gross_amount ?? row.amount);
            const reversed = Number(row.reversed_amount);
            const exposure = Number.isFinite(gross) && Number.isFinite(reversed)
                ? round(reversed - gross)
                : null;
            return {
                capture_id: row.capture_id ?? row.psp_transaction_id ?? null,
                revenue_event_id: row.revenue_event_id ?? null,
                gross_amount: Number.isFinite(gross) ? gross : null,
                reversed_amount: Number.isFinite(reversed) ? reversed : null,
                currency: row.currency ?? null,
                exposure,
                blocked_at: row.blocked_at,
                age_hours: row.age_hours
            };
        });
    if (exceededCaptures.length) {
        const listed = exceededCaptures.map(row =>
            `${row.capture_id ?? 'unknown'} (${row.reversed_amount ?? '?'} of ${row.gross_amount ?? '?'} ${row.currency || ''})`.trim()
        );
        add(
            'REVENUE_REVERSALS_EXCEED_CAPTURE',
            `${exceededCaptures.length} capture(s) carry refunds that exceed the capture: ${listed.join(', ')}. ` +
                'The gate refused to pay a negative amount, so the capture is stuck and its excess is unaccounted for.',
            {
                count: exceededCaptures.length,
                log: settlementBlockLog.path || null,
                captures: exceededCaptures
            }
        );
    }

    const catches = silentCatches === undefined ? scanSilentCatchBlocks(root) : silentCatches;
    if (catches?.count > 0) {
        add('SILENT_EXCEPTION_SWALLOW', `${catches.count} empty catch block(s) hide failures.`, {
            count: catches.count,
            samples: catches.samples || []
        });
    }

    const audit = auditLatest === undefined ? latestAuditAt(root) : auditLatest;
    const auditAgeDays = audit ? (at.getTime() - Date.parse(audit)) / 86400000 : null;
    if (hb && heartbeatAge !== null && heartbeatAge <= maxSilenceMin * 60000 && audit && auditAgeDays > 7) {
        add('AUDIT_BLINDSPOT', `No audit entry for ${round(auditAgeDays)} days while the loop reports ticks.`, {
            latest_audit_at: audit,
            age_days: round(auditAgeDays)
        });
    }

    if (paypalReconciliation && typeof paypalReconciliation === 'object') {
        if (paypalReconciliation.report) {
            const report = paypalReconciliation.report;
            if (Number(report.missing_count) > 0) {
                add('PAYPAL_UNFULFILLED_ORDERS', `${report.missing_count} captured order(s) are absent from the fulfilment queue.`, {
                    order_ids: (report.missing || []).map(order => order.order_id),
                    missing: report.missing || [],
                    window: report.window || null
                });
            }
            if (Number(report.price_mismatch_count) > 0) {
                add('PAYPAL_ORDER_PRICE_DRIFT', `${report.price_mismatch_count} captured order(s) were charged a price different from the canonical catalog.`, {
                    order_ids: (report.price_mismatches || []).map(order => order.order_id),
                    mismatches: report.price_mismatches || [],
                    price_unchecked: report.price_unchecked || [],
                    price_catalog_error: report.price_catalog_error || null,
                    window: report.window || null
                });
            }
            if (Number(report.quote_metadata_finding_count) > 0) {
                const rows = report.quote_metadata_findings || [];
                add('PAYPAL_QUOTE_METADATA_DRIFT', `${rows.length} captured order(s) have missing, malformed or stale quote metadata.`, {
                    order_ids: rows.map(order => order.order_id),
                    findings: rows,
                    legacy_order_ids: (report.quote_metadata_legacy || []).map(order => order.order_id),
                    window: report.window || null
                });
            }
        } else if (paypalReconciliation.error) {
            add('PAYPAL_RECONCILIATION_UNAVAILABLE', paypalReconciliation.error, {
                reason: paypalReconciliation.error
            });
        }
    }

    if (shopifyPriceDrift && typeof shopifyPriceDrift === 'object') {
        if (shopifyPriceDrift.status === 'drift') {
            const affected = shopifyPriceDrift.affected_courses ?? shopifyPriceDrift.drift.length;
            add(
                'SHOPIFY_PRICE_DRIFT',
                `${affected} course(s) with a real price divergence between the catalog, checkout and Shopify.`,
                {
                    checked_at: shopifyPriceDrift.checked_at,
                    catalog_file: shopifyPriceDrift.catalog_file,
                    store_currency: shopifyPriceDrift.store_currency,
                    checkout_url: shopifyPriceDrift.checkout?.url || null,
                    checkout: shopifyPriceDrift.checkout || null,
                    checked: shopifyPriceDrift.checked,
                    affected_courses: affected,
                    drift: shopifyPriceDrift.drift,
                    unchecked: shopifyPriceDrift.unchecked || [],
                    unavailable: shopifyPriceDrift.unavailable || []
                }
            );
        } else if (shopifyPriceDrift.status === 'unavailable') {
            const unchecked = [
                ...(shopifyPriceDrift.unavailable || []),
                ...(shopifyPriceDrift.unchecked || []).map(row =>
                    `${row.source}:${row.course_id || 'catalog'} ${row.reason}`
                )
            ];
            add(
                'SHOPIFY_PRICE_DRIFT_UNCHECKED',
                unchecked.join('; ') || 'Price audit did not complete.',
                {
                    checked_at: shopifyPriceDrift.checked_at,
                    catalog_file: shopifyPriceDrift.catalog_file,
                    checkout_url: shopifyPriceDrift.checkout?.url || null,
                    checkout: shopifyPriceDrift.checkout || null,
                    checked: shopifyPriceDrift.checked,
                    unchecked: shopifyPriceDrift.unchecked || [],
                    unavailable: shopifyPriceDrift.unavailable || []
                }
            );
        }
    }

    if (storefrontProbe && typeof storefrontProbe === 'object' && !storefrontProbe.ok) {
        const verdict = storefrontProbe.verdict;
        const code = verdict === 'unreachable'
            ? 'STOREFRONT_UNREACHABLE'
            : (verdict === 'http_error' ? 'STOREFRONT_HTTP_ERROR' : 'STOREFRONT_NOT_TRANSACTIONAL');
        add(code, `${storefrontProbe.url} -> ${verdict}: ${storefrontVerdictHint(verdict)}`, {
            status: storefrontProbe.status,
            health_status: storefrontProbe.health_status,
            health_path: storefrontProbe.health_path || null,
            health_error: storefrontProbe.health_error || null,
            app_runtime: storefrontProbe.app_runtime,
            api_alive: storefrontProbe.api_alive,
            checkout_link: storefrontProbe.checkout_link,
            verdict,
            attempts: storefrontProbe.attempts || null,
            error: storefrontProbe.error || null
        });
    }

    const probes = webhookProbes || [];
    const failingProbes = probes.filter(probe => !probe.ok);
    if (failingProbes.length) {
        add('PAYMENT_WEBHOOK_UNREACHABLE', failingProbes.map(probe => `${probe.url} -> ${probe.status ?? 'no response'} (${probe.verdict}: ${probeVerdictHint(probe.verdict)})`).join('; '), {
            probes: failingProbes
        });
    }

    if (checkoutGate && typeof checkoutGate === 'object' && checkoutGate.reported && checkoutGate.blocks) {
        add('CHECKOUT_GATE_BLOCKED', `${checkoutGate.url} reports blocks_checkout=true (${checkoutGate.block_reason || 'no reason given'}): every checkout order creation answers 503.`, {
            status: checkoutGate.status,
            block_reason: checkoutGate.block_reason,
            replay_protection: checkoutGate.replay_protection
        });
    }

    // The gate only says a checkout can be started. The deployment's own money
    // readiness says whether a started checkout can ever be paid and delivered;
    // an unreported verdict is not a failure, so an older deployment is not
    // accused of something it never claimed.
    if (checkoutGate?.money?.reported && checkoutGate.money.can_take_paid_order === false) {
        const missing = Array.isArray(checkoutGate.money.missing) ? checkoutGate.money.missing : [];
        add('MONEY_READINESS_UNCONFIGURED', `${checkoutGate.url} reports can_take_paid_order=false${missing.length ? ` (missing ${missing.join(', ')})` : ''}: a paid order cannot be quoted, created, captured or delivered.`, {
            status: checkoutGate.status,
            can_take_paid_order: false,
            missing
        });
    }

    // The webhook counters are cumulative. A rise since the previous audit is a
    // new failure; an unchanged total is history that was already recorded. The
    // first reading sets the baseline, so an old failure is not accused forever.
    const webhookMetrics = checkoutGate?.webhookMetrics || null;
    const webhookMetricsReported = webhookMetrics?.reported === true;
    const failedReasons = webhookMetricsReported ? webhookMetrics.revoke_failed || {} : {};
    const failedRevocations = Object.values(failedReasons).reduce((sum, value) => sum + Number(value || 0), 0);
    const failedAlerts = webhookMetricsReported ? Number(webhookMetrics.alert_failed || 0) : 0;
    const metricsBaseline = webhookMetricsBaseline && typeof webhookMetricsBaseline === 'object'
        ? {
            revoke_failed: Math.max(0, Number(webhookMetricsBaseline.revoke_failed) || 0),
            alert_failed: Math.max(0, Number(webhookMetricsBaseline.alert_failed) || 0)
        }
        : null;
    if (webhookMetricsReported && metricsBaseline) {
        if (failedRevocations > metricsBaseline.revoke_failed) {
            const reasons = Object.entries(failedReasons)
                .map(([reason, count]) => `${reason}=${count}`)
                .join(', ');
            add('PAYPAL_WEBHOOK_REVOCATION_FAILED', `${checkoutGate.url} reports ${failedRevocations} failed PayPal webhook revocation(s), up from ${metricsBaseline.revoke_failed}${reasons ? ` (${reasons})` : ''}.`, {
                url: checkoutGate.url,
                previous: metricsBaseline.revoke_failed,
                total: failedRevocations,
                rise: failedRevocations - metricsBaseline.revoke_failed,
                by_reason: failedReasons
            });
        }
        if (failedAlerts > metricsBaseline.alert_failed) {
            add('PAYPAL_WEBHOOK_ALERT_FAILED', `${checkoutGate.url} reports ${failedAlerts} failed PayPal webhook support alert(s), up from ${metricsBaseline.alert_failed}.`, {
                url: checkoutGate.url,
                previous: metricsBaseline.alert_failed,
                total: failedAlerts,
                rise: failedAlerts - metricsBaseline.alert_failed
            });
        }
    }

    // Pending rows in paypal_webhook_dead_letters mean a verified refund,
    // reversal or dispute webhook could not be revoked and its support alert
    // also failed. They stay open until the retry job or a manual revocation
    // clears them, so report them as an incident instead of leaving them in
    // the table only.
    const deadLetterInput = deadLetterState(deadLetters ?? checkoutGate?.deadLetters);
    const normalizeDeadLetters = (value) => {
        if (!value || typeof value !== 'object') return null;
        if (value.available === false) {
            return { available: false, pending: null, stuck: null, last_retry_at: null, oldest_age_hours: null, error: value.error != null ? String(value.error) : null };
        }
        if (value.available !== true) return null;
        const pending = Number(value.pending);
        const stuck = Number(value.stuck ?? 0);
        if (value.pending == null || !Number.isFinite(pending) || !Number.isFinite(stuck)) return null;
        const retryMs = value.last_retry_at ? Date.parse(value.last_retry_at) : NaN;
        const oldestAge = normalizeDeadLetterOldestAgeHours(value.oldest_age_hours);
        return {
            available: true,
            pending: Math.max(0, Math.floor(pending)),
            stuck: Math.max(0, Math.floor(stuck)),
            last_retry_at: Number.isFinite(retryMs) ? new Date(retryMs).toISOString() : null,
            oldest_age_hours: oldestAge,
            error: null
        };
    };
    const deadLetterData = normalizeDeadLetters(deadLetterInput);
    if (deadLetterData && deadLetterData.available === false) {
        add('PAYPAL_WEBHOOK_DEAD_LETTER_UNAVAILABLE', `The PayPal webhook dead letter count is unavailable${deadLetterData.error ? `: ${deadLetterData.error}` : '.'}`, { ...deadLetterData });
    } else if (deadLetterData) {
        const failedAlertStates = Array.isArray(deadLetterInput?.escalation_alert_failed_states)
            ? deadLetterInput.escalation_alert_failed_states
            : [];
        if (failedAlertStates.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_NOT_SENT', 'The last PayPal webhook dead-letter escalation or near-SLA warning send failed, so on-call may not know about the stuck rows. The next retry or watchdog run tries again.', { failed_states: failedAlertStates });
        }
        const stuckFailedStates = Array.isArray(deadLetterInput?.stuck_alert_failed_states)
            ? deadLetterInput.stuck_alert_failed_states
            : [];
        const backlogFailedStates = Array.isArray(deadLetterInput?.backlog_alert_failed_states)
            ? deadLetterInput.backlog_alert_failed_states
            : [];
        const deadLetterAlertFailedStates = [...stuckFailedStates, ...backlogFailedStates];
        if (deadLetterAlertFailedStates.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_ALERT_NOT_SENT', 'The last PayPal webhook dead-letter backlog or stuck alert send failed, so support may not know pending or stuck rows need repair. The next retry run tries again.', {
                failed_states: deadLetterAlertFailedStates,
                stuck_alert_failed_states: stuckFailedStates,
                backlog_alert_failed_states: backlogFailedStates
            });
        }
        const cleanupFailedStates = Array.isArray(deadLetterInput?.cleanup_alert_failed_states)
            ? deadLetterInput.cleanup_alert_failed_states
            : [];
        if (cleanupFailedStates.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_CLEANUP_ALERT_NOT_SENT', 'The last PayPal webhook dead-letter cleanup failure alert could not be sent, so support may not know old rows and payloads were not removed. The next watchdog run tries again.', { failed_states: cleanupFailedStates });
        }
        const auditGapFailedStates = Array.isArray(deadLetterInput?.audit_gap_alert_failed_states)
            ? deadLetterInput.audit_gap_alert_failed_states
            : [];
        if (auditGapFailedStates.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_AUDIT_GAP_ALERT_NOT_SENT', 'The last PayPal webhook dead-letter audit-gap alert could not be sent, so support may not know a resolved row is missing its replay audit. The next watchdog run tries again.', { failed_states: auditGapFailedStates });
        }
        const requeuedFailedStates = Array.isArray(deadLetterInput?.requeued_failed_alert_failed_states)
            ? deadLetterInput.requeued_failed_alert_failed_states
            : [];
        if (requeuedFailedStates.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_REQUEUED_FAILED_ALERT_NOT_SENT', 'The last PayPal webhook dead-letter requeued-failure alert could not be sent, so support may not know a requeued row failed again. The next retry run tries again.', { failed_states: requeuedFailedStates });
        }
        const configIssues = Array.isArray(deadLetterInput?.escalation_config_issues)
            ? deadLetterInput.escalation_config_issues
            : [];
        if (configIssues.length > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_ESCALATION_CONFIG_INVALID', `Dead-letter escalation settings are invalid: ${configIssues.map((issue) => issue.message).join(' ')}`, { issues: configIssues });
        }
        if (deadLetterData.stuck > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_STUCK', `${deadLetterData.stuck} PayPal webhook revocation(s) reached the retry limit and are stuck in paypal_webhook_dead_letters.`, { ...deadLetterData });
        }
        if (deadLetterData.pending > 0) {
            add('PAYPAL_WEBHOOK_DEAD_LETTER_PENDING', `${deadLetterData.pending} PayPal webhook revocation(s) are still pending in paypal_webhook_dead_letters.`, { ...deadLetterData });
        }
        if (deadLetterData.pending + deadLetterData.stuck > 0) {
            const configured = Number(env?.PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE_MINUTES);
            const staleAfterMin = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DEAD_LETTER_RETRY_STALE_MIN;
            const lastMs = deadLetterData.last_retry_at ? Date.parse(deadLetterData.last_retry_at) : NaN;
            const ageMin = Number.isFinite(lastMs) ? Math.max(0, Math.floor((at.getTime() - lastMs) / 60000)) : null;
            if (ageMin == null || ageMin >= staleAfterMin) {
                const detail = ageMin == null
                    ? 'No retry run has been recorded.'
                    : `The last retry run was ${ageMin} minute(s) ago.`;
                add('PAYPAL_WEBHOOK_DEAD_LETTER_RETRY_STALE', `PayPal webhook dead letters exist but the retry command has not run recently. ${detail}`, {
                    ...deadLetterData,
                    age_minutes: ageMin,
                    stale_after_minutes: staleAfterMin
                });
            }
        }
    }

    const deadLetterEvidence = deadLetterData ? { ...deadLetterData } : null;

    const monotony = tickMonotony === undefined ? readTickMonotony(root) : tickMonotony;
    const duplicates = pos.length
        ? Object.entries(pos.reduce((acc, po) => {
            if (!po.external_id) return acc;
            acc[po.external_id] = (acc[po.external_id] || 0) + 1;
            return acc;
        }, {})).filter(([, count]) => count > 1)
            .map(([external_id, count]) => ({ external_id, count }))
        : [];

    attachDriftFingerprints(findings);

    return {
        findings,
        evidence: {
            heartbeat: hb ? { status: heartbeatStatus, age_ms: heartbeatAge } : { status: 'missing', age_ms: null },
            revenue: { ...rev, stalled_days: stallDaysObserved },
            procurement: {
                total: pos.length,
                stalled: stalled.length,
                unverified: unverified.length,
                stalled_value_mad: round(stalled.reduce((sum, view) => sum + Number(view.subtotal_mad || 0), 0), 2),
                contentieux: {
                    cases: contentieux.cases.length,
                    amount_at_stake_mad: contentieux.totals.amount_mad,
                    oldest_waiting_days: contentieux.cases.length
                        ? round(Math.max(...contentieux.cases.map(item => item.waiting_days)))
                        : 0,
                    high_severity: contentieux.totals.high
                },
                contentieux_cases: contentieux.cases
            },
            fulfillment: {
                pending: pending.length,
                oldest_days: round(oldestPending),
                delivery_exhausted: exhausted.length,
                queue_stalled: stalledQueue.length,
                not_paid_skips: notPaidSkips.length,
                reversed_after_fulfillment: reversedAfterFulfillment.length,
                undated_reversals: undatedReversals,
                last_skip_at: lastSkipAt,
                skip_age_hours: lastSkipAt
                    ? round((at.getTime() - Date.parse(lastSkipAt)) / 3600000)
                    : null
            },
            reversals: {
                ledger: ledgerReversals.directory || null,
                scanned: (ledgerReversals.records || []).length,
                settled_captures: settledByCapture.size,
                reversed_after_settlement: reversedAfterSettlement.length,
                unmatched: unmatchedReversalRecords.length,
                unmatched_path: unmatchedLog?.path ?? null,
                base44: ledgerReversals.base44 || null
            },
            settlement_blocks: {
                // Every line still open, whatever stopped it: a blocked payout
                // and an unsettleable capture are both work in this log.
                open: openSettlements.length,
                unbound_evidence: unboundEvidence.length,
                amount_mismatch: mismatchedEvidence.length,
                daemon_errors: daemonErrors.length,
                path: settlementBlockLog.path || null
            },
            payout_claims: {
                open: openClaims.length,
                awaiting_confirmation: awaitingExports.length,
                path: payoutClaimStore.path || null,
                store_error: payoutClaimStore.error || null,
                // Empty for a healthy or missing store, null when the file did
                // not parse; a non-empty list is PAYOUT_CLAIM_STORE_MALFORMED.
                integrity: Array.isArray(payoutClaimStore.integrity) ? payoutClaimStore.integrity : null,
                // The daemon's own refused write, from its published snapshot:
                // null when it was not refused, or the store is writable again.
                write_refusal: healthRead?.snapshot?.payout_claim_write_refusal ?? null,
                // Null where the audit did not look: no claim store, so this is
                // not a settlement host and no class is claimed for it.
                storage: claimStoreReport,
                // The recoverable copy itself: a missing, outdated or malformed
                // one is a safety net that is not there.
                backup: payoutClaimStoreBackup,
                published_storage: publishedClaimStore,
                // Null when they agree or there is nothing to compare: a
                // disagreement is a warning (printed by the audit), never a
                // finding, which would escalate on hosts that cannot clear it.
                storage_disagreement: claimStoreDisagreement
            },
            // null says the audit did not look: no claim store, so no daemon
            // is expected to be publishing here.
            settlement_health: healthRead
                ? {
                    path: healthRead.path || null,
                    at: healthRead.snapshot?.at ?? null,
                    error: healthRead.error || null,
                    budget: healthRead.snapshot?.auto_approval_budget ?? null
                }
                : null,
            silent_catches: catches,
            audit: { latest_at: audit, age_days: auditAgeDays === null ? null : round(auditAgeDays) },
            webhook_probes: probes,
            checkout_gate: checkoutGate || null,
            webhook_metrics: webhookMetricsReported
                ? {
                    url: checkoutGate.url,
                    revoke_failed: failedRevocations,
                    revoke_failed_by_reason: failedReasons,
                    alert_failed: failedAlerts,
                    baseline: metricsBaseline
                }
                : null,
            webhook_dead_letters: deadLetterEvidence,
            paypal_reconciliation: paypalReconciliation || null,
            storefront_probe: storefrontProbe || null,
            shopify_price_drift: shopifyPriceDrift || null,
            monotony,
            duplicates: { count: duplicates.reduce((sum, row) => sum + (row.count - 1), 0), cycles: duplicates, cycle_id: duplicates.length ? 'procurement' : null }
        }
    };
}

export function listMitigations() {
    return [
        { id: 'heartbeat_contract', control: 'Every tick writes a heartbeat; absent signal counts as failure.', status: 'implemented', where: 'src/swarm/loop-health.mjs' },
        { id: 'dead_man_switch', control: 'Scheduled CI fails when no heartbeat was written for 90 minutes.', status: 'implemented', where: '.github/workflows/swarm-tick.yml' },
        { id: 'silence_budget', control: 'Unresolved findings escalate to critical after 24 hours.', status: 'implemented', where: 'src/resilience/silent-failure.mjs' },
        { id: 'fail_loud_sentinel', control: 'Silent-failure audit exits non-zero at or above the configured severity.', status: 'implemented', where: 'scripts/silent-failure.mjs' },
        { id: 'error_swallow_ban', control: 'Static scan reports empty catch blocks.', status: 'implemented', where: 'src/resilience/silent-failure.mjs' },
        { id: 'delivery_verification_gate', control: 'POs cannot close without POD evidence and 3-way match.', status: 'implemented', where: 'src/procurement/' },
        { id: 'pre_paid_invariant', control: 'Owner-initiated procurement must be pre-paid by the swarm; recipients are never charged.', status: 'implemented', where: 'src/procurement/po.mjs' },
        { id: 'owner_gated_freeze_release', control: 'A stale money-safety freeze is cleared only with --ack-owner and an audit entry.', status: 'implemented', where: 'scripts/swarm-doctor.mjs' },
        { id: 'self_redress_actions', control: 'Reversible velocity breaker, routing entropy, cycle mutex and context hydration.', status: 'implemented', where: 'src/resilience/redress.mjs' },
        { id: 'settlement_freeze_gate', control: 'Settlement assertions fail while the velocity breaker is active.', status: 'implemented', where: 'src/real/money-moved-gate.mjs' },
        { id: 'audit_trail', control: 'Every trigger, clear and incident is appended to audits/autonomous/.', status: 'implemented', where: 'src/resilience/redress.mjs' },
        { id: 'owner_gated_money', control: 'No redress or audit path moves money; monetary remedies require explicit owner authorization.', status: 'implemented', where: 'docs/SILENT_FAILURE_REMEDIATION.md' }
    ];
}

export function buildRedressPlan(findings, { now = new Date(), evidence = {}, resolvedDrifts = [] } = {}) {
    const at = now instanceof Date ? now : new Date(now);
    const sorted = [...findings].sort((a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0));
    const severity = sorted.length ? sorted[0].severity : 'none';
    const digest = crypto.createHash('sha256')
        .update(`${sorted.map(finding => finding.code).join('|')}|${at.toISOString().slice(0, 10)}`)
        .digest('hex')
        .slice(0, 8);

    return {
        protocol: 'faillite-silencieuse/remediation-v1',
        incident_id: `SF-${at.toISOString().slice(0, 10).replace(/-/g, '')}-${digest}`,
        generated_at: iso(at),
        classification: sorted.length ? 'silent_failure_detected' : 'clear',
        severity,
        summary: sorted.length
            ? `${sorted.length} silent-failure finding(s); highest severity ${severity}`
            : 'No silent-failure signals detected',
        resolved_drifts: resolvedDrifts,
        findings: sorted.map(finding => {
            const meta = FINDING_CATALOG[finding.code] || {};
            const deadline = new Date(at.getTime() + Number(meta.sla_hours || 24) * 3600000);
            return {
                ...meta,
                ...finding,
                severity: finding.severity || meta.severity,
                sla_hours: meta.sla_hours || 24,
                sla_deadline: iso(deadline),
                silent_hours: finding.silent_hours ?? 0,
                occurrences: finding.occurrences ?? 1,
                first_seen: finding.first_seen || iso(at),
                escalates: meta.escalates !== false,
                escalated: Boolean(finding.escalated)
            };
        }),
        redress: {
            obligations: sorted.map(finding => ({
                code: finding.code,
                obligation: FINDING_CATALOG[finding.code]?.obligation || 'Resolve the finding.',
                owner_action: FINDING_CATALOG[finding.code]?.owner_action || 'Owner review required.',
                deadline: iso(new Date(at.getTime() + Number(FINDING_CATALOG[finding.code]?.sla_hours || 24) * 3600000))
            })),
            exposure: {
                stalled_po_value_mad: evidence.procurement?.stalled_value_mad || 0,
                unverified_po_value_mad: evidence.procurement?.unverified_value_mad || 0,
                contentieux_amount_mad: evidence.procurement?.contentieux?.amount_at_stake_mad || 0,
                contentieux_cases: evidence.procurement?.contentieux?.cases || 0,
                pending_fulfillments: evidence.fulfillment?.pending || 0,
                exhausted_fulfillments: evidence.fulfillment?.delivery_exhausted || 0,
                stalled_fulfillments: evidence.fulfillment?.queue_stalled || 0,
                reversed_after_fulfillment: evidence.fulfillment?.reversed_after_fulfillment || 0,
                revenue_stalled_days: evidence.revenue?.stalled_days ?? null,
                swallowed_exceptions: evidence.silent_catches?.count || 0
            },
            money_movement: 'none — this protocol never moves money; monetary remedies require explicit owner authorization',
            postconditions: [
                'Every finding has a completed owner action and a passing verification.',
                'The next audit reports no finding at or above the configured severity.',
                'The incident record and audit entries are retained as evidence.'
            ],
            residual_risk: sorted.length
                ? 'Open until every owner action is completed and verified; escalation continues while findings persist.'
                : 'None detected at audit time.'
        },
        mitigations: listMitigations()
    };
}

export async function runSilentFailureAudit({
    root = process.cwd(),
    now = new Date(),
    env = process.env,
    heartbeat,
    maxSilenceMin = DEFAULT_MAX_SILENCE_MIN,
    stallDays = DEFAULT_STALL_DAYS,
    silenceBudgetHours = DEFAULT_SILENCE_BUDGET_HOURS,
    write = false,
    engine = null,
    webhookProbes = [],
    paypalReconciliation = null,
    storefrontProbe = null,
    shopifyPriceDrift = null,
    checkoutGate = null,
    reversals,
    reversalWindowDays = DEFAULT_REVERSAL_WINDOW_DAYS,
    unmatchedReversals,
    settlementBlocks,
    payoutClaims,
    settlementHealth,
    payoutClaimStorage,
    exportConfirmDays = DEFAULT_EXPORT_CONFIRM_DAYS,
    deadLetters
} = {}) {
    const at = now instanceof Date ? now : new Date(now);
    const stamp = iso(at);
    const stateFile = path.join(root, 'data', 'resilience', 'silent-state.json');
    const previous = readJson(stateFile) || { findings: {} };
    const previousDrifts = previous.drifts && typeof previous.drifts === 'object' && !Array.isArray(previous.drifts)
        ? previous.drifts
        : {};
    const previousResolved = Array.isArray(previous.resolved_drifts) ? previous.resolved_drifts : [];
    // Prefer the Postgres baseline: CI starts from a fresh checkout, so the
    // state file alone cannot carry it between runs. File-only hosts fall back
    // to the baseline saved in silent-state.json.
    const fileWebhookMetrics = previous.webhook_metrics && typeof previous.webhook_metrics === 'object'
        ? previous.webhook_metrics
        : null;
    const previousWebhookMetrics = (await loadWebhookMetricsBaseline(env)) ?? fileWebhookMetrics;
    // Pending PayPal webhook dead letters: prefer an explicit caller value,
    // otherwise read the count from Postgres so a local audit sees rows the
    // retry job has not cleared yet.
    const deadLetterInput = deadLetterState(deadLetters ?? checkoutGate?.deadLetters);
    let deadLetterValue = deadLetterInput;
    let deadLetterError = null;
    if (deadLetterValue && typeof deadLetterValue === 'object' && deadLetterValue.available === false) {
        deadLetterError = deadLetterValue.error ? String(deadLetterValue.error).slice(0, 200) : 'unavailable';
        deadLetterValue = null;
    }
    if (deadLetterValue == null) {
        try {
            const { pendingPaypalWebhookDeadLetterCount } = await import('../financial/paypal-webhook-dead-letter.mjs');
            const report = await pendingPaypalWebhookDeadLetterCount(env);
            if (report && report.available) {
                deadLetterValue = report;
                deadLetterError = null;
            } else {
                deadLetterValue = null;
                deadLetterError = report?.error ? String(report.error).slice(0, 200) : (deadLetterError || 'unavailable');
            }
        } catch (error) {
            deadLetterValue = null;
            deadLetterError = String(error?.message ?? error).slice(0, 200);
        }
    }
    const deadLetterAuditInput = deadLetterValue ?? (deadLetterError ? { available: false, pending: null, stuck: null, last_retry_at: null, oldest_age_hours: null, error: deadLetterError } : null);
    const detected = detectSilentFailures({ root, now: at, env, heartbeat, maxSilenceMin, stallDays, webhookProbes, paypalReconciliation, storefrontProbe, shopifyPriceDrift, checkoutGate, webhookMetricsBaseline: previousWebhookMetrics, reversals, reversalWindowDays, unmatchedReversals, settlementBlocks, payoutClaims, settlementHealth, payoutClaimStorage, exportConfirmDays, deadLetters: deadLetterAuditInput });
    const metricsEvidence = detected.evidence?.webhook_metrics;
    const nextWebhookMetrics = metricsEvidence
        ? { revoke_failed: metricsEvidence.revoke_failed, alert_failed: metricsEvidence.alert_failed }
        : previousWebhookMetrics;
    const nextFindings = {};
    const openDrifts = {};
    const activeFingerprints = new Set();
    const resolvedDrifts = [...previousResolved];
    const newlyResolvedDrifts = [];

    for (const finding of detected.findings) {
        const prior = previous.findings?.[finding.code];
        const priorDriftFirstSeen = Object.values(previousDrifts)
            .filter(drift => drift.code === finding.code)
            .map(drift => Date.parse(drift.first_seen))
            .filter(Number.isFinite)
            .sort((a, b) => a - b)[0];
        const firstSeen = prior?.first_seen || (priorDriftFirstSeen ? iso(priorDriftFirstSeen) : stamp);
        const silentHours = round((at.getTime() - Date.parse(firstSeen)) / 3600000, 1);
        finding.first_seen = firstSeen;
        finding.silent_hours = silentHours;
        finding.occurrences = Number(prior?.occurrences || 0) + 1;
        if (findingEscalates(finding.code) && silentHours >= silenceBudgetHours) {
            finding.escalated = true;
            if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK.critical) finding.severity = 'critical';
            finding.detail = `${finding.detail} (unresolved for ${silentHours}h; silence budget ${silenceBudgetHours}h exceeded)`;
        }

        finding.new_drifts = [];
        finding.newly_escalated_drifts = [];
        for (const drift of finding.drifts || []) {
            const priorDrift = previousDrifts[drift.fingerprint];
            const driftFirstSeen = priorDrift?.first_seen || stamp;
            const driftSilentHours = round((at.getTime() - Date.parse(driftFirstSeen)) / 3600000, 1);
            // An opted-out finding stays an advisory, so its drifts do too:
            // otherwise the finding would be critical through a drift alone.
            const driftEscalated = findingEscalates(finding.code)
                && (Boolean(priorDrift?.escalated) || driftSilentHours >= silenceBudgetHours);
            const entry = {
                ...drift,
                code: finding.code,
                status: 'open',
                first_seen: driftFirstSeen,
                last_seen: stamp,
                occurrences: Number(priorDrift?.occurrences || 0) + 1,
                silent_hours: driftSilentHours,
                severity: driftEscalated
                    ? 'critical'
                    : (FINDING_CATALOG[finding.code]?.severity || finding.severity),
                escalated: driftEscalated,
                escalated_at: priorDrift?.escalated_at || (driftEscalated ? stamp : null)
            };
            openDrifts[drift.fingerprint] = entry;
            activeFingerprints.add(drift.fingerprint);
            Object.assign(drift, {
                status: entry.status,
                first_seen: entry.first_seen,
                last_seen: entry.last_seen,
                occurrences: entry.occurrences,
                silent_hours: entry.silent_hours,
                severity: entry.severity,
                escalated: entry.escalated,
                escalated_at: entry.escalated_at
            });
            if (!priorDrift) finding.new_drifts.push(drift.fingerprint);
            if (driftEscalated && !priorDrift?.escalated) finding.newly_escalated_drifts.push(drift.fingerprint);
        }

        nextFindings[finding.code] = {
            first_seen: firstSeen,
            last_seen: stamp,
            occurrences: finding.occurrences,
            severity: finding.severity,
            drift_fingerprints: finding.drift_fingerprints || [],
            new_drift_fingerprints: finding.new_drifts,
            open_drift_count: (finding.drifts || []).length,
            escalated_drift_count: (finding.drifts || []).filter(drift => drift.escalated).length
        };
    }

    for (const [fingerprint, priorDrift] of Object.entries(previousDrifts)) {
        if (activeFingerprints.has(fingerprint)) continue;
        if (canResolveDrifts(priorDrift.code, detected.evidence)) {
            const resolved = {
                ...priorDrift,
                status: 'resolved',
                resolved_at: stamp
            };
            resolvedDrifts.push(resolved);
            newlyResolvedDrifts.push(resolved);
        } else {
            // An audit that could not verify this source must not silently
            // resolve a previously observed drift.
            openDrifts[fingerprint] = {
                ...priorDrift,
                status: 'open',
                unchecked_at: stamp
            };
        }
    }

    const cappedResolvedDrifts = resolvedDrifts.slice(-MAX_RESOLVED_DRIFTS);
    const plan = buildRedressPlan(detected.findings, {
        now: at,
        evidence: detected.evidence,
        resolvedDrifts: newlyResolvedDrifts
    });
    let triggered = [];
    let written = null;

    if (write) {
        const incidentDir = path.join(root, 'data', 'resilience', 'incidents');
        fs.mkdirSync(incidentDir, { recursive: true });
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, JSON.stringify({
            updated_at: stamp,
            findings: nextFindings,
            drifts: openDrifts,
            resolved_drifts: cappedResolvedDrifts,
            webhook_metrics: nextWebhookMetrics
        }, null, 2));
        if (metricsEvidence) {
            await saveWebhookMetricsBaseline(nextWebhookMetrics, env);
        }
        fs.writeFileSync(
            path.join(root, 'data', 'resilience', 'contentieux.json'),
            JSON.stringify({
                generated_at: stamp,
                total_pos: detected.evidence.procurement?.total || 0,
                min_days: stallDays,
                totals: detected.evidence.procurement?.contentieux || { cases: 0, amount_at_stake_mad: 0, oldest_waiting_days: 0, high_severity: 0 },
                cases: detected.evidence.procurement?.contentieux_cases || []
            }, null, 2)
        );
        if (detected.findings.length) {
            const incidentFile = path.join(incidentDir, `${plan.incident_id}.json`);
            fs.writeFileSync(incidentFile, JSON.stringify({ plan, evidence: detected.evidence }, null, 2));
            appendAudit(root, {
                level: 'policy',
                message: 'Silent-failure audit recorded',
                data: {
                    incident_id: plan.incident_id,
                    severity: plan.severity,
                    codes: detected.findings.map(finding => finding.code)
                }
            }, at);
            written = { incident: incidentFile, state: stateFile };
        } else {
            written = { incident: null, state: stateFile };
        }

        const redressEngine = engine || new RedressEngine({ root });
        triggered = redressEngine.evaluate({
            revenue_stall_days: detected.evidence.revenue?.stalled_days ?? 0,
            heartbeat_ok: detected.evidence.heartbeat?.status === 'ok',
            stall_days: stallDays,
            duplicate_rate: detected.evidence.monotony?.duplicate_rate || 0,
            duplicate_settlements_on_cycle: detected.evidence.duplicates?.count || 0,
            current_cycle_id: detected.evidence.duplicates?.cycle_id || null,
            context_drift_detected: false
        }).triggered;
    }

    return {
        findings: detected.findings,
        evidence: detected.evidence,
        plan,
        state: {
            updated_at: stamp,
            findings: nextFindings,
            drifts: openDrifts,
            resolved_drifts: cappedResolvedDrifts,
            webhook_metrics: nextWebhookMetrics
        },
        resolved_drifts: newlyResolvedDrifts,
        triggered,
        written
    };
}

export default runSilentFailureAudit;
