// scripts/auto-settlement-daemon.mjs
// AUTONOMOUS SETTLEMENT: Immediate owner payouts with ZERO unnecessary delays

import {
  OWNER_ACCOUNTS,
  accountCurrencies,
  enforceOwnerDirective,
  selectOptimalOwnerAccount,
  generateOwnerPayoutConfig,
  validateOwnerDirectiveSetup,
  preExecutionOwnerCheck
} from './src/owner-directive.mjs';
import { buildBase44Client } from './src/base44-client.mjs';
import {
  REVERSAL_SCAN_MARGIN_MS,
  authorizeRevenueSettlement,
  getRevenueConfigFromEnv,
  readReversalTotals,
  verificationProofCurrency
} from './src/base44-revenue.mjs';
import { normalizeCurrency } from './src/financial/currency.mjs';
import { changedCaptureReversals, replanChangedReversals } from './src/financial/reversal-recheck.mjs';
import { revenueVerificationProof } from './src/real/revenue-verification.mjs';
import {
  flushSettlementHolds,
  recordSettlementCycleOk,
  recordSettlementDaemonError
} from './src/resilience/settlement-blocks.mjs';
import { createPayPalPayoutBatch, getPayoutBatchDetails } from './src/paypal-api.mjs';
import {
  PAYOUT_RETURNED,
  assessReturnedPayout
} from './src/financial/payout-returns.mjs';
import { applyManualExportReturn } from './src/financial/export-returns.mjs';
import { parseCsv, normalizeTransactions } from './src/financial/payout-statements.mjs';
import { loadPayoutLedger } from './src/financial/payout-ledger.mjs';
import {
  PAYOUT_EVIDENCE_FAILED,
  PAYOUT_EVIDENCE_SETTLED,
  PAYOUT_EVIDENCE_UNKNOWN,
  readPayoutClaimEvidence
} from './src/financial/payout-claim-evidence.mjs';
import {
  clearEmergencyStop,
  latchEmergencyStop,
  readEmergencyStop
} from './src/financial/settlement-emergency-stop.mjs';
import {
  assessPayoutClaimStoreStorage,
  autoApprovedTotals as claimAutoApprovedTotals,
  claimPayoutBatch,
  claimedRevenueEventIds,
  claimStoreBackupText,
  claimStoreProblemText,
  comparePayoutClaimStoreBackup,
  claimStoreUnwritable,
  claimSettlementCyclePayouts,
  completeSettlementCycle,
  confirmPayoutBatch,
  exportedClaimsAwaitingConfirmation,
  openPayoutClaims,
  openSettlementCycle,
  payoutClaimStorePath,
  payoutClaimStoreStorageReport,
  preflightPayoutClaimStore,
  readPayoutClaims,
  releaseSettlementCyclePayouts,
  settlementHealthPath,
  recordPayoutOutcome,
  recordPayoutReturn,
  recordPayoutReturnCheck,
  releasedPayoutAttempts,
  resolvePayoutClaim,
  restorePayoutClaimStoreBackup,
  PAYOUT_CLAIM_CLOSED,
  PAYOUT_CLAIM_EXECUTED
} from './src/financial/payout-claims.mjs';
import { writeJsonPlainAtomic } from './src/security/data-at-rest.mjs';
import { pathToFileURL } from 'url';
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import './src/load-env.mjs';

// ============================================================================
// CONFIGURATION
// ============================================================================

const CONFIG = {
  // Settlement frequency - start conservative
  CHECK_INTERVAL_MS: Number(process.env.SETTLEMENT_CHECK_INTERVAL_MS) || 5 * 60 * 1000, // Check every 5 minutes

  // Gradual auto-approval thresholds (increases over time)
  AUTO_APPROVE_THRESHOLD: {
    week1: Number(process.env.AUTO_APPROVE_THRESHOLD_WEEK1) || 100,    // $100 max for first week
    week2: Number(process.env.AUTO_APPROVE_THRESHOLD_WEEK2) || 500,    // $500 max for second week
    week3: Number(process.env.AUTO_APPROVE_THRESHOLD_WEEK3) || 1000,   // $1,000 max for third week
    default: Number(process.env.AUTO_APPROVE_THRESHOLD_DEFAULT) || 5000 // $5,000 max after 3 weeks
  },

  // Batch configuration
  MIN_BATCH_SIZE: 1, // Settle even single events
  MAX_BATCH_SIZE: 100, // Max events per batch

  // Settlement urgency - gradual release (batch small amounts)
  MAX_SETTLEMENT_DELAY_HOURS: Number(process.env.MAX_SETTLEMENT_DELAY_HOURS) || 24, // Hold an event this long before settling it
  MIN_SETTLEMENT_AMOUNT: Number(process.env.MIN_SETTLEMENT_AMOUNT) || 10, // Don't settle amounts under $10

  // Rail preferences (in order)
  RAIL_PRIORITY: ['PAYPAL', 'BANK_WIRE', 'PAYONEER'],

  // Modes
  ENABLE_IMMEDIATE_SETTLEMENT: false, // Start with batching for safety
  ENABLE_EMERGENCY_MODE: false, // Bypass all checks (use with caution)

  // Deployment tracking
  DEPLOYMENT_START_DATE: new Date(process.env.DEPLOYMENT_START_DATE || '2026-01-04'),
};

/**
 * A reversal is stored as a negative revenue event. Settling one would pay the
 * owner for money that was taken back, so only strictly positive amounts are
 * ever payouts.
 */
function isSettleableAmount(event) {
  const amount = Number(event?.amount);
  return Number.isFinite(amount) && amount > 0;
}

/**
 * The money a batch item moves for this revenue row: what the settlement gate
 * approved, which is the capture less anything already refunded. The row keeps
 * its gross amount (its reversal rows stay beside it); `payout_amount` is
 * settlement-only and is stripped again when the row is written.
 */
function payoutAmount(event) {
  const value = Number(event?.payout_amount ?? event?.amount);
  return Number.isFinite(value) ? value : 0;
}

function normalizeBatchAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value ?? '');
  return String(Number(amount.toFixed(6)));
}

/**
 * PayPal rejects a reused `sender_batch_id` for 30 days, so the id must be a
 * function of the batch contents, not of when the batch was built. A retry of
 * the same attempt then reproduces the id and is refused by the provider
 * instead of paying twice.
 *
 * The id names each row's amount and currency as well as its id: the same
 * revenue rows with a changed total are a different transfer, and an id that
 * only hashed the row ids could cover both. `attempt` separates a batch that
 * was released as never sent from the one that carried the same rows before —
 * its export file and closed claim keep the old id, so the next transfer must
 * not be paid under it.
 */
export function computeBatchId(rail, events, { attempt = 0 } = {}) {
  const tries = Number.isInteger(Number(attempt)) && Number(attempt) > 0 ? Number(attempt) : 0;
  const rows = (events ?? [])
    .map(event => [
      String(event?.id ?? ''),
      normalizeBatchAmount(payoutAmount(event)),
      String(event?.currency ?? '')
    ].join('\t'))
    .filter(row => row.split('\t')[0])
    .sort()
    .join('\n');
  const content = `rail=${rail}\nattempt=${tries}\n${rows}`;
  const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 24);
  return `BATCH_${rail}_${digest}`;
}

/**
 * The reason a row cannot be paid as `currency`, or null when both records
 * that name one agree with it: the ledger row's own currency and the proof the
 * provider verified.
 */
function currencyMismatch(event, currency) {
  const ledger = normalizeCurrency(event?.currency);
  if (ledger !== currency) return `its ledger records ${ledger || 'no currency'}`;
  const proof = verificationProofCurrency(event);
  if (proof && proof !== currency) return `its verification proof records ${proof}`;
  return null;
}

/**
 * The difference between a batch item and the amount/currency the settlement
 * gate approved for it, or null when they are the same money.
 */
function snapshotDisagreement(event, authorization) {
  const approvedCurrency = normalizeCurrency(authorization.currency);
  const snapshotCurrency = normalizeCurrency(event?.currency);
  if (approvedCurrency !== snapshotCurrency) {
    return `the gate verified ${approvedCurrency || 'no currency'}, this batch item records ${snapshotCurrency || 'no currency'}`;
  }
  // The gate's `amount` is net of reversals; the snapshot it must agree with is
  // the gross capture the evidence proves.
  const approvedAmount = Number(authorization.gross_amount ?? authorization.amount);
  const snapshotAmount = Number(event?.amount);
  if (!Number.isFinite(approvedAmount) || !Number.isFinite(snapshotAmount) || approvedAmount !== snapshotAmount) {
    return `the gate verified ${authorization.gross_amount ?? authorization.amount} ${approvedCurrency || ''}, this batch item records ${event?.amount} ${snapshotCurrency || ''}`.trim();
  }
  return null;
}

function envFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * The auto-approve ceiling for a currency, or null when that currency has no
 * ceiling configured.
 *
 * The tier figures are dollars. Another currency gets its own figure from
 * `AUTO_APPROVE_THRESHOLD_<CCY>` (or a per-tier `..._WEEK1`/`_WEEK2`/
 * `_WEEK3`/`_DEFAULT`), and until one is set the batch waits for manual
 * approval: a dollar ceiling is never compared with a total in another
 * currency, because the comparison would approve an amount nobody chose.
 */
export function getCurrentAutoApproveThreshold(currency = 'USD') {
  const now = new Date();
  const daysSinceDeployment = Math.floor(
    (now - CONFIG.DEPLOYMENT_START_DATE) / (1000 * 60 * 60 * 24)
  );
  const tier = daysSinceDeployment < 7
    ? 'week1'
    : daysSinceDeployment < 14
      ? 'week2'
      : daysSinceDeployment < 21 ? 'week3' : 'default';
  const usdCeiling = CONFIG.AUTO_APPROVE_THRESHOLD[tier];

  const code = normalizeCurrency(currency);
  if (!code) return null;
  if (code === 'USD') return usdCeiling;

  const prefix = `AUTO_APPROVE_THRESHOLD_${code}`;
  const configured = process.env[`${prefix}_${tier.toUpperCase()}`] ?? process.env[prefix];
  const value = Number(configured);
  if (!Number.isFinite(value) || value <= 0) return null;

  // A per-currency figure above the dollar tier raises the effective limit, so
  // an extra zero in the env var would auto-approve a transfer nobody chose.
  // It is honoured only when the operator acknowledges it for that currency:
  // the tier comparison is nominal (this file does not convert), so the
  // acknowledgement is what makes the exception deliberate rather than a typo.
  if (value > usdCeiling && !envFlag(process.env[`${prefix}_ABOVE_USD`])) {
    console.warn(
      `⚠️ Ignoring ${prefix}=${value}: it is above the USD tier ceiling ${usdCeiling}. ` +
      `Set ${prefix}_ABOVE_USD=1 to use it deliberately; ${code} batches wait for manual approval until then.`
    );
    return null;
  }

  return value;
}

const AGGREGATE_APPROVAL_CAP_BASE = {
  cycle: 'AUTO_APPROVE_CYCLE_CAP',
  day: 'AUTO_APPROVE_DAY_CAP'
};

/**
 * The variable an aggregate cap is read from: the currency's `_<CCY>` form when
 * that is set, otherwise the base one for USD (and only that one elsewhere).
 * Reading the scoped form for USD too means `AUTO_APPROVE_CYCLE_CAP_USD` is
 * either honoured or reported, never quietly ignored beside the base name.
 */
function aggregateApprovalCapName(kind, code, env = process.env) {
  const base = AGGREGATE_APPROVAL_CAP_BASE[kind] ?? AGGREGATE_APPROVAL_CAP_BASE.cycle;
  const scoped = `${base}_${code}`;
  if (env?.[scoped] !== undefined) return scoped;
  return code === 'USD' ? base : scoped;
}

/**
 * One aggregate cap as the operator wrote it, or null when it is not set.
 *
 * `0` is a figure, not an absent one: it says the daemon may approve nothing by
 * itself in that window, which is how auto-approval is turned off. Any other
 * value that is not a non-negative number keeps the cap at 0 as well, with the
 * reason returned as `issue` — the daemon refuses rather than quietly using the
 * derived default, because that default approves money nobody chose.
 */
function aggregateApprovalCapSetting(kind, code, env = process.env) {
  if (!code) return null;
  const name = aggregateApprovalCapName(kind, code, env);
  const raw = env?.[name];
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  const value = Number(text);
  const setting = { name, kind, currency: code, value: text, cap: 0, issue: null };
  if (text === '' || !Number.isFinite(value) || value < 0) {
    return { ...setting, issue: 'invalid' };
  }
  if (value === 0) return { ...setting, issue: 'disabled' };
  return { ...setting, cap: value };
}

/**
 * The most this daemon may auto-approve by itself in one currency.
 *
 * `kind` is `cycle` (one settlement cycle) or `day` (one UTC day). An explicit
 * `AUTO_APPROVE_CYCLE_CAP` / `AUTO_APPROVE_DAY_CAP` (or the `_<CCY>` form for
 * any currency, USD included) wins; otherwise the cap scales from that
 * currency's own per-batch ceiling — one ceiling-sized batch per cycle, five per
 * day — so the bound follows the deployment tier without another knob and is
 * never compared across currencies. A currency with no ceiling has no
 * auto-approved budget: the daemon already holds its batches at the ceiling
 * check, before this one.
 *
 * A configured value that is not a non-negative number yields 0, not the
 * derived default: an operator who sets 0 to stop auto-approval must not get
 * the opposite, and a typo must not approve money nobody configured.
 */
export function getAggregateApprovalCap(kind, currency = 'USD') {
  const code = normalizeCurrency(currency);
  const setting = aggregateApprovalCapSetting(kind, code);
  let base = 0;
  if (setting) base = setting.cap;
  else {
    const ceiling = code ? Number(getCurrentAutoApproveThreshold(code)) : 0;
    if (Number.isFinite(ceiling) && ceiling > 0) base = kind === 'day' ? ceiling * 5 : ceiling;
  }
  // Operator-initiated reopen of an exhausted daily cap: the persisted override
  // adds to the effective day cap for today, so held batches are re-evaluated
  // through the normal checks with the reopened room.
  if (kind === 'day') base += dailyCapOverrideTotal(code);
  return base;
}

/**
 * Every configured aggregate cap the daemon cannot use as written.
 *
 * Both cases used to be silent: a value that did not parse was treated as
 * absent and became the derived default, and `0` fell through the same way, so
 * an operator who set 0 to disable auto-approval got the opposite. Only the
 * variables the daemon actually reads are examined — a `_<CCY>` form that a
 * more specific setting shadows is not reported as if it were in force.
 */
export function aggregateApprovalCapIssues(env = process.env) {
  const issues = [];
  for (const name of Object.keys(env ?? {})) {
    const match = /^AUTO_APPROVE_(CYCLE|DAY)_CAP(?:_([A-Za-z0-9]+))?$/.exec(String(name));
    if (!match) continue;
    const kind = match[1].toLowerCase();
    const currency = normalizeCurrency(match[2] ?? 'USD');
    const setting = aggregateApprovalCapSetting(kind, currency, env);
    if (!setting?.issue || setting.name !== name) continue;
    issues.push(setting);
  }
  return issues.sort((a, b) => a.name.localeCompare(b.name));
}

const AGGREGATE_APPROVAL_CAP_FINDINGS = {
  invalid: { code: 'SETTLEMENT_APPROVAL_CAP_INVALID', severity: 'high' },
  disabled: { code: 'SETTLEMENT_AUTO_APPROVAL_DISABLED', severity: 'medium' }
};

/**
 * Reports the configured aggregate caps the daemon cannot use as written.
 *
 * Run at startup, so the operator sees it in the process log rather than only
 * as batches that never move. The same issues are published in the daemon's
 * health snapshot, because a finding that exists only on the settlement host's
 * console is exactly the silent failure this repository keeps closing.
 * Returns the issues so a caller can report them in its own words too.
 */
export function reportAggregateApprovalCapConfig({ env = process.env, stderr = process.stderr } = {}) {
  const issues = aggregateApprovalCapIssues(env);
  for (const issue of issues) {
    const finding = AGGREGATE_APPROVAL_CAP_FINDINGS[issue.issue];
    if (!finding) continue;
    const window = issue.kind === 'day' ? 'UTC day' : 'cycle';
    const message = issue.issue === 'invalid'
      ? `${issue.name}="${issue.value}" is not a non-negative number, so the daemon approves no ${issue.currency} batch this ${window}. It does not fall back to the derived ${issue.kind} cap: that default approves money the operator did not choose. Fix the value, or set it to 0 to disable auto-approval on purpose.`
      : `${issue.name}=0 disables auto-approval for ${issue.currency}: no ${issue.currency} batch is approved by the daemon this ${window}, and every batch waits for manual approval. Remove the variable to use the derived cap again.`;
    stderr.write(`FINDING ${finding.code} [${finding.severity}] ${message}\n`);
  }
  return issues;
}

/** Amounts this close are the same money when a cap is compared. */
const CAP_TOLERANCE = 1e-9;

/** An amount for a hold message, rounded the way a ledger records it. */
function money(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? String(Number(amount.toFixed(2))) : String(value ?? '');
}

export const SETTLEMENT_DAILY_CAP_OVERRIDE_FILE_ENV = 'SETTLEMENT_DAILY_CAP_OVERRIDE_FILE';
export const SETTLEMENT_DAILY_CAP_OVERRIDE_FILENAME = 'settlement-daily-cap-overrides.json';

export function dailyCapOverridePath(root = process.cwd(), env = process.env) {
  const configured = String(env?.[SETTLEMENT_DAILY_CAP_OVERRIDE_FILE_ENV] ?? '').trim();
  if (configured) return path.resolve(configured);
  const claimStore = String(env?.PAYOUT_CLAIM_STORE ?? '').trim();
  const dir = claimStore ? path.dirname(path.resolve(claimStore)) : path.join(root, 'data', 'financial');
  return path.join(dir, SETTLEMENT_DAILY_CAP_OVERRIDE_FILENAME);
}

function readDailyCapOverrides(root = process.cwd(), env = process.env) {
  const file = dailyCapOverridePath(root, env);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { path: file, overrides: [], error: null };
    return { path: file, overrides: [], error: String(error?.message ?? error) };
  }
  try {
    const parsed = JSON.parse(text);
    const overrides = Array.isArray(parsed?.overrides) ? parsed.overrides : (Array.isArray(parsed) ? parsed : []);
    return { path: file, overrides, error: null };
  } catch (error) {
    return { path: file, overrides: [], error: String(error?.message ?? error) };
  }
}

function todayUtc() { return new Date().toISOString().slice(0, 10); }

function dailyCapOverrideTotal(currency, root = process.cwd(), env = process.env, day = todayUtc()) {
  const code = normalizeCurrency(currency);
  const store = readDailyCapOverrides(root, env);
  if (store.error) return 0;
  return store.overrides.reduce((sum, entry) => {
    if (!entry || String(entry.currency ?? '').toUpperCase() !== code) return sum;
    if (String(entry.day ?? '') !== String(day)) return sum;
    const added = Number(entry.added_cap ?? entry.amount ?? entry.cap_increase ?? 0);
    return Number.isFinite(added) && added > 0 ? sum + added : sum;
  }, 0);
}

/**
 * Operator-initiated reopen of an exhausted daily auto-approval cap within the
 * day. Persisted (auditable) and applied to the effective day cap, so held
 * batches are re-evaluated through the normal checks on the next cycle.
 */
export function reopenDailyApprovalCap(...args) {
  // Flexible signature: reopenDailyApprovalCap(amount, { currency, ... }) or
  // reopenDailyApprovalCap({ amount, currency, ... }).
  let options = {};
  let amount = null;
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    options = args[0];
    amount = options.amount ?? options.cap_increase ?? options.added_cap ?? options.value ?? null;
  } else {
    amount = args[0];
    if (args[1] && typeof args[1] === 'object') options = args[1];
  }
  const root = String(options.root ?? process.cwd());
  const env = options.env ?? process.env;
  const currency = normalizeCurrency(options.currency ?? options.code ?? 'USD');
  const added = Number(amount);
  if (!Number.isFinite(added) || added <= 0) {
    throw new Error('reopenDailyApprovalCap requires a positive amount');
  }
  const by = String(options.by ?? options.operator ?? process.env.USER ?? 'operator');
  const note = options.note ?? null;
  const day = String(options.day ?? todayUtc());
  const store = readDailyCapOverrides(root, env);
  const entry = {
    id: `REOPEN_${new Date().toISOString()}_${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
    day,
    currency,
    added_cap: added,
    by,
    note: note ?? null
  };
  const file = store.path;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { version: 1, overrides: [...(store.overrides ?? []), entry] };
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  return { reopened: true, override: entry, path: file };
}

// Aliases for compatibility with possible caller names.
export const reopenDailyCap = reopenDailyApprovalCap;
export const reopenDailyPayoutCap = reopenDailyApprovalCap;
export const recordDailyCapReopen = reopenDailyApprovalCap;
export const recordDailyCapOverride = reopenDailyApprovalCap;
export const overrideDailyApprovalCap = reopenDailyApprovalCap;

/**
 * Why a batch that is under its own ceiling may still not be auto-approved,
 * or null when both aggregate caps leave room for it.
 *
 * The per-batch ceiling bounds one transfer. A corrupt ledger or a duplicated
 * queue can put many individually-approved batches in one cycle, so the daemon
 * also bounds the total it approves by itself: per cycle and per UTC day, each
 * in the batch's own currency. The returned `reason` is the hold the settlement
 * log records. The batch is non-empty and every row was gated at a positive
 * amount, and it only reaches this check after its currency's ceiling was
 * confirmed, so the amount and both caps are always real here.
 */
export function aggregateApprovalHold({
  currency,
  amount,
  cycleApproved = 0,
  dayApproved = 0
} = {}) {
  const code = normalizeCurrency(currency);
  const batchAmount = Number(amount);
  const cycleCap = getAggregateApprovalCap('cycle', code);
  const dayCap = getAggregateApprovalCap('day', code);

  const soFarCycle = Number(cycleApproved) || 0;
  const cycleTotal = soFarCycle + batchAmount;
  if (cycleTotal > cycleCap + CAP_TOLERANCE) {
    return {
      reason: 'CYCLE_PAYOUT_CAP_REACHED',
      cap: cycleCap,
      approved_so_far: soFarCycle,
      batch_amount: batchAmount,
      detail:
        `this batch (${money(batchAmount)} ${code}) would take this cycle's auto-approved total to ` +
        `${money(cycleTotal)} ${code}, above the ${money(cycleCap)} ${code} per-cycle cap`
    };
  }

  const soFarDay = Number(dayApproved) || 0;
  const dayTotal = soFarDay + batchAmount;
  if (dayTotal > dayCap + CAP_TOLERANCE) {
    return {
      reason: 'DAILY_PAYOUT_CAP_REACHED',
      cap: dayCap,
      approved_so_far: soFarDay,
      batch_amount: batchAmount,
      detail:
        `this batch (${money(batchAmount)} ${code}) would take today's auto-approved total to ` +
        `${money(dayTotal)} ${code}, above the ${money(dayCap)} ${code} per-day cap`
    };
  }

  return null;
}


// ============================================================================
// STATE MANAGEMENT
// ============================================================================

class SettlementState {
  constructor() {
    this.running = false;
    // Latched: once stopped, this process sends no further payout. Only a
    // restart clears it, so a stray config write cannot resume payments.
    this.emergencyStopped = false;
    this.lastCheck = null;
    this.lastSettlement = null;
    this.totalSettled = 0;
    this.settlementCount = 0;
    this.errors = [];
    // Revenue this cycle decided not to settle. It is persisted to the
    // settlement log when the cycle ends and exposed in health, because a hold
    // that exists only in this array is invisible to the payout sentinel.
    this.held = new Map();
    this.holdCycle = false;
    // Auto-approved money this cycle, and the day's total read when the cycle
    // started. Both bound what the daemon may pay by itself; see the
    // aggregate caps in `aggregateApprovalHold`.
    //
    // `cycleApproved` counts only what this process approved; `cycleBaseline`
    // is what the same cycle's claims already carry when a restart joins a
    // cycle that is still open. The two are kept apart because the day total
    // read at cycle start already includes the baseline, so adding it again
    // would count the same money twice against the day cap.
    this.cycleId = null;
    // When the cycle's window started: its budget counts the claims written
    // since then, which is how a rebuilt cycle owns approvals that predate its
    // id.
    this.cycleStartedAt = null;
    // Set when the cycle record had to be rebuilt from the claims.
    this.cycleRebuilt = null;
    this.cycleEpoch = null;
    // The UTC day the day figure is keyed on. Published in the snapshot, so a
    // reader does not have to derive it from the snapshot's own timestamp.
    this.budgetDay = null;
    this.cycleApproved = new Map();
    this.cycleBaseline = new Map();
    this.dayApproved = new Map();
    // Approvals this process made whose claim is dated `budgetDay`. A claim
    // written just after midnight belongs to the next day and is counted when
    // the next cycle reads the store, so the published day figure is exactly
    // the claims the store dates that day.
    this.dayApprovedRun = new Map();
  }

  /**
   * Start a cycle's holds and budget. `cycleId` names the persisted cycle this
   * run belongs to and `approved` is what its claims already spent, so a
   * restart continues the cycle instead of granting a fresh cap.
   */
  beginHoldCycle({ cycleId = null, approved = null, startedAt = null, rebuilt = null, epoch = null } = {}) {
    this.held.clear();
    this.cycleId = cycleId ? String(cycleId) : null;
    this.cycleStartedAt = startedAt ? String(startedAt) : null;
    this.cycleRebuilt = rebuilt ?? null;
    this.cycleEpoch = epoch ?? null;
    this.cycleBaseline = approved instanceof Map ? new Map(approved) : new Map();
    this.cycleApproved.clear();
    this.dayApprovedRun.clear();
    this.holdCycle = true;
  }

  /** Record that this cycle is holding a revenue row or a batch. */
  hold(key, record = {}) {
    const id = String(key ?? '').trim();
    if (!id) return;
    this.held.set(id, { ...record, key: id });
  }

  heldRecords() {
    return [...this.held.values()];
  }

  endHoldCycle() {
    this.holdCycle = false;
  }

  /** The day's auto-approved totals read from the claim store at cycle start. */
  setDayApprovals(totals, day = null) {
    this.dayApproved = totals instanceof Map ? new Map(totals) : new Map();
    this.budgetDay = day ? String(day) : null;
  }

  approvedThisCycle(currency) {
    const code = String(currency ?? '').toUpperCase();
    return (this.cycleBaseline.get(code) ?? 0) + (this.cycleApproved.get(code) ?? 0);
  }

  approvedToday(currency) {
    const code = String(currency ?? '').toUpperCase();
    // The day total read at cycle start already includes `cycleBaseline`.
    return (this.dayApproved.get(code) ?? 0) + (this.dayApprovedRun.get(code) ?? 0);
  }

  /**
   * Count a batch the daemon approved by itself against this cycle's cap, and
   * against the day when its claim is dated the day the day figure counts.
   * The claim's own timestamp is what the audit will filter the store by, so
   * using it here is what keeps the two figures equal.
   */
  recordAutoApproval(currency, amount, claimedAt = null) {
    const code = String(currency ?? '').toUpperCase();
    const value = Number(amount);
    if (!code || !Number.isFinite(value) || value <= 0) return;
    // Only the run map: `approvedThisCycle` already adds the baseline, so
    // storing the sum back into it would count the cycle's earlier approvals
    // again on every batch.
    this.cycleApproved.set(code, (this.cycleApproved.get(code) ?? 0) + value);
    if (this.budgetDay && claimedAt && !String(claimedAt).startsWith(this.budgetDay)) return;
    this.dayApprovedRun.set(code, (this.dayApprovedRun.get(code) ?? 0) + value);
  }

  markCheck() {
    this.lastCheck = new Date().toISOString();
  }

  markSettlement(amount) {
    this.lastSettlement = new Date().toISOString();
    this.totalSettled += amount;
    this.settlementCount += 1;
  }

  addError(error) {
    this.errors.push({
      timestamp: new Date().toISOString(),
      message: error.message,
      stack: error.stack
    });
    // Keep only last 50 errors
    if (this.errors.length > 50) {
      this.errors = this.errors.slice(-50);
    }
  }

  getStatus() {
    return {
      running: this.running,
      emergencyStopped: this.emergencyStopped,
      lastCheck: this.lastCheck,
      lastSettlement: this.lastSettlement,
      totalSettled: this.totalSettled,
      settlementCount: this.settlementCount,
      errorCount: this.errors.length,
      uptime: this.running ? Date.now() - new Date(this.lastCheck).getTime() : 0
    };
  }
}

const state = new SettlementState();
let activeIntervalId = null;

/**
 * The stop latch lives on disk, not only in this process: a stop a restart
 * forgets is no stop at all, and startup runs a cycle immediately. Reading it
 * here also brings this process's in-memory latch up to date.
 */
function emergencyStopState() {
  const latch = readEmergencyStop(process.cwd());
  if (latch.stopped) state.emergencyStopped = true;
  return latch;
}

function emergencyStopMessage(latch) {
  const detail = latch.error
    ? `the latch at ${latch.path} could not be read (${latch.error})`
    : `latched at ${latch.at ?? 'an unknown time'}${latch.reason ? ` (${latch.reason})` : ''}`;
  return `EMERGENCY_STOP: settlement is halted — ${detail}; clear it with --clear-emergency-stop`;
}

/**
 * Write a cycle or rail-batch failure to the settlement finding log.
 *
 * console.error and `state.errors` exist only in this process, and the payout
 * sentinel never reads them: a daemon failing every cycle looked exactly like
 * an idle one. The same append-only log the blocked-settlement findings use
 * now carries a `daemon_error` line, keyed on the daemon rather than a revenue
 * row, so the audit raises SETTLEMENT_DAEMON_ERROR until a cycle completes
 * without one.
 */
function recordSettlementFailure({ phase, rail = null, error }) {
  const message = String(error ?? 'unknown settlement failure');
  const written = recordSettlementDaemonError(process.cwd(), { phase, rail, error: message });
  if (!written.recorded) {
    process.stderr.write(
      `FINDING SETTLEMENT_DAEMON_ERROR [critical] the ${phase} failure could not be written to the ` +
      `settlement log (${written.error ?? written.reason}); console: ${message}\n`
    );
  }
  return message;
}

/** Report a cycle or batch failure to health and to the finding log. */
function reportSettlementFailure(error, meta) {
  state.addError(error);
  return recordSettlementFailure({ ...meta, error: error?.message ?? error });
}

/**
 * What the daemon auto-approved earlier today, and already in this cycle, per
 * currency.
 *
 * Read from the payout claims rather than kept in memory: a restart, a second
 * process and a duplicated queue all have to count against the same day and the
 * same cycle, and a total that lived only in this process would reset with the
 * process it is meant to bound. A claim counts from the moment it is written —
 * before the rail is called — because by then the request may already have
 * left.
 *
 * The cycle total is what makes a restart safe for the per-cycle cap. The cycle
 * id comes from the persisted cycle record (`openSettlementCycle`), and each
 * claim is stamped with it, so a process that joins a cycle in progress spends
 * the budget its predecessor already approved instead of a fresh one. Claims
 * written before the field existed carry no cycle id and cannot be attributed
 * to a cycle; they still count against the day.
 */
function readAutoApprovedTotals(cycleId, day, since) {
  const store = readPayoutClaims(process.cwd());
  if (store.error) {
    // The cycle's claim reconciliation already refuses to pay on an unreadable
    // store; a read that fails here is reported as the cycle failure it is,
    // never as an empty day that approves everything.
    throw new Error(`the auto-approved totals are unknown: the payout claims could not be read (${store.error})`);
  }
  if (claimStoreUnwritable(store)) {
    // A malformed store may be missing the very approvals this budget counts,
    // so reading what parsed would under-count and approve past the cap.
    throw new Error(
      'the auto-approved totals are unknown: the payout claim store is malformed ' +
      `(${claimStoreProblemText(store.integrity)}); ${claimStoreBackupText()}`
    );
  }
  // The counting itself is shared with the audit, which checks the published
  // budget against the same claims; two definitions would let them disagree.
  return claimAutoApprovedTotals(store.claims ?? [], { day, cycleId, since });
}

// ============================================================================
// MAIN SETTLEMENT LOOP
// ============================================================================

export async function startAutoSettlementDaemon() {
  console.log('🚀 Starting Autonomous Settlement Daemon...');
  console.log('📋 Configuration:', JSON.stringify(CONFIG, null, 2));

  // Validate owner directive setup
  try {
    validateOwnerDirectiveSetup();
    console.log('✅ Owner Directive validated');
  } catch (error) {
    console.error('❌ Owner Directive validation failed:', error.message);
    process.exit(1);
  }

  const latch = emergencyStopState();
  if (state.emergencyStopped || latch.stopped) {
    throw new Error(emergencyStopMessage(latch));
  }

  state.running = true;
  console.log('✅ Daemon started - settlements will be processed every', CONFIG.CHECK_INTERVAL_MS / 1000, 'seconds');

  // Initial immediate check
  await performSettlementCycle();

  // Schedule regular checks
  const intervalId = setInterval(async () => {
    if (state.emergencyStopped) {
      clearInterval(intervalId);
      activeIntervalId = null;
      return;
    }
    try {
      await performSettlementCycle();
    } catch (error) {
      console.error('❌ Settlement cycle error:', error);
      reportSettlementFailure(error, { phase: 'interval' });
    }
  }, CONFIG.CHECK_INTERVAL_MS);
  activeIntervalId = intervalId;

  // Graceful shutdown
  process.on('SIGINT', () => {
    console.log('\n🛑 Shutting down settlement daemon...');
    clearInterval(intervalId);
    state.running = false;
    console.log('📊 Final stats:', state.getStatus());
    process.exit(0);
  });

  return intervalId;
}

// How many times a locked cycle record is retried before the cycle fails. The
// claim itself waits `SETTLEMENT_CYCLE_LOCK_TIMEOUT_MS` for the lock, so a
// holder has to be well past that already for these to be used up.
const PAYOUT_RUN_KEY_ATTEMPTS = 3;
const PAYOUT_RUN_KEY_RETRY_MS = 250;

// The claim-store warning is about the host, not the cycle, so it is printed
// once per process instead of on every check.
let payoutClaimStoreWarned = false;

/**
 * Record the cycle's payout-run key, retrying a lock that is still held.
 *
 * The claim reports `record_locked` when it could not take the cycle record's
 * lock within its own wait. Returning that as a refusal would skip the cycle's
 * payouts over a writer that was only mid-write, so the wait is repeated a few
 * times; every other answer (`already_claimed`, `record_unreadable`, …) is
 * final and returned as it came, as is a lock that never frees.
 *
 * `claim` is the seam this retry is tested through. The real
 * `claimSettlementCyclePayouts` takes the record's own lock and holds it for
 * microseconds, and `openSettlementCycle` has already released it by the time
 * the claim runs, so `record_locked` cannot be produced on demand there.
 * Production passes nothing and gets the real claim; a test passes a stub that
 * reports a lock and then frees it. `retryDelayMs: 0` keeps such a test from
 * waiting out the real backoff.
 */
export async function claimSettlementCyclePayoutRun(cycle, {
  claim = options => claimSettlementCyclePayouts(process.cwd(), options),
  retryDelayMs = PAYOUT_RUN_KEY_RETRY_MS
} = {}) {
  let result = null;
  for (let attempt = 1; attempt <= PAYOUT_RUN_KEY_ATTEMPTS; attempt += 1) {
    result = await claim({
      cycleId: cycle.cycle_id,
      epoch: cycle.epoch,
      idempotencyKey: state.cycleId ?? cycle.cycle_id,
      env: process.env
    });
    if (result?.allowed || result?.reason !== 'record_locked') return result;
    if (attempt < PAYOUT_RUN_KEY_ATTEMPTS) {
      console.warn(
        `⚠️ The payout-run key for settlement cycle ${cycle.cycle_id} is locked; ` +
        `retrying (${attempt} of ${PAYOUT_RUN_KEY_ATTEMPTS}) in ${retryDelayMs}ms.`
      );
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }
  return { ...result, attempts: PAYOUT_RUN_KEY_ATTEMPTS };
}

/**
 * Main settlement cycle - runs periodically
 */
export async function performSettlementCycle({
  revenueEntity = null,
  base44: base44Override = null,
  ownerCheck = preExecutionOwnerCheck,
  // The seam the storage-gate test reaches recovery through. Production passes
  // nothing and gets the real reconciliation.
  reconcileClaims = reconcilePayoutClaims,
  dryRun = false,
  // The seam the "completion cannot be written" case is tested through: the
  // real record can only be made unwritable from a test by holding its lock,
  // which `openSettlementCycle` would fail on first. Production passes nothing.
  completeCycle = completeSettlementCycle
} = {}) {
  const latch = emergencyStopState();
  if (state.emergencyStopped || latch.stopped) {
    console.log(`⛔ Emergency stop is latched: no settlement will be attempted. ${emergencyStopMessage(latch)}`);
    return;
  }

  state.markCheck();
  console.log(`\n🔄 [${new Date().toISOString()}] Starting settlement cycle...`);

  let failed = false;
  // Set once this run owns the cycle's payout-run key, so a failed cycle can
  // clear it and the next run that joins the record retries the payouts.
  let payoutRunKeyClaimed = false;
  let payoutRunCycleId = null;
  let payoutRunEpoch = null;

  if (dryRun) {
    console.log('DRY RUN: no claims, exports or payouts will be made.');
    const readyEvents = await fetchReadyForSettlement({ entity: revenueEntity });
    const batches = groupEventsByRail(readyEvents);
    if (readyEvents.length === 0) {
      console.log('No events ready for settlement');
      return;
    }
    console.log(`📦 ${readyEvents.length} event(s) ready for settlement`);
    for (const { rail, currency, events } of batches) {
      console.log(`Rail: ${rail}, currency: ${currency}, events: ${events.length}`);
      for (const event of events) {
        const amount = Number(event.payout_amount ?? event.amount);
        console.log(`  ${event.id}: ${amount.toFixed(2)} ${currency}`);
      }
      const total = events.reduce((sum, event) => sum + Number(event.payout_amount ?? event.amount), 0);
      console.log(`  total: ${total.toFixed(2)} ${currency}`);
    }
    return;
  }

  try {
    // Step 0: A payout the provider returned after it was recorded as paid left
    // its revenue counted as received and the owner unpaid. This runs before
    // claim reconciliation and before the queue is read, so a returned row is
    // back in the queue this cycle and a claim closed by this cycle is read back
    // from the provider on the next one. A provider read that fails changes no
    // row and is reported; it must not stop the batches it says nothing about.
    const returns = await reconcileReturnedPayouts();
    // A provider that cannot answer for an old batch is not a settlement
    // failure: the batch's rows are already where they were recorded, nothing is
    // withheld, and an id the provider will never know would otherwise keep the
    // whole cycle red forever. It is reported and spaced out by the claim's
    // check interval; only a batch that really came back, or a return that could
    // not be applied to the ledger, is a failure.
    for (const message of returns.unreadable) {
      console.error(`⚠️ ${message}`);
      state.addError(new Error(message));
    }
    for (const message of returns.errors) {
      failed = true;
      reportSettlementFailure(new Error(message), { phase: 'returns' });
    }

    // Step 1: Reconcile whatever a previous process left in flight. This runs
    // before any payout is chosen, because a batch claimed by a crashed cycle
    // may already have been sent.
    const claims = await reconcileClaims();
    if (claims.blocked) {
      // The claim store could not be read, so nothing may be paid. Its critical
      // FINDING was already written; this records the refusal where the
      // sentinel reads it too, so the daemon does not look idle while stuck.
      failed = true;
      recordSettlementFailure({ phase: 'claims', error: claims.reason ?? 'payout claims could not be reconciled' });
      return;
    }

    // Step 1a: The claim store is the only record that money may already be in
    // flight, so the daemon must not write one into storage proved to be this
    // instance's alone: a restart would lose the reservation and the next cycle
    // would pay the same rows again. Recovery above still runs first — reading a
    // local store is how a claim left in it is noticed — and an unmeasurable
    // store is used with a warning, because a plain local volume on one
    // long-lived host still survives restarts.
    const claimStoreStorage = assessPayoutClaimStoreStorage({ root: process.cwd() });
    if (claimStoreStorage.warning && !payoutClaimStoreWarned) {
      payoutClaimStoreWarned = true;
      console.warn(`⚠️ ${claimStoreStorage.warning}`);
    }
    if (claimStoreStorage.blocked) {
      failed = true;
      const message =
        `${claimStoreStorage.reason}: the payout claim store at ${claimStoreStorage.path} is ` +
        `${claimStoreStorage.storage} (${claimStoreStorage.filesystem ?? 'unmeasured'}); a claim ` +
        `written there would not survive a restart, so no payout is built or sent this cycle`;
      console.error(`❌ ${message}`);
      process.stderr.write(`FINDING ${claimStoreStorage.reason} [critical] ${message}\n`);
      recordSettlementFailure({ phase: 'claims', error: message });
      return;
    }

    // Step 1b: Periodic reconciliation of the settlements this daemon recorded
    // against the actual provider (PayPal) payout ledger. Drift in amount, item
    // id or status is raised as a FINDING; it never blocks or moves money.
    // Bank-wire settlements are operator-confirmed (manual CSV exports); they
    // are reconciled here only when an imported bank statement/CSV is supplied
    // via BANK_STATEMENT_FILE/SETTLEMENT_BANK_STATEMENT_FILE (or
    // BANK_STATEMENT_CSV/BANK_STATEMENT_CSV_FILE). Otherwise the scope stays
    // PayPal-only and no bank-wire drift finding is raised.
    try {
      const ledgerRecon = await reconcileSettlementLedger();
      for (const message of (ledgerRecon.errors ?? [])) {
        console.error(`⚠️ ${message}`);
        state.addError(new Error(message));
      }
      const bankStatementFile =
        process.env.BANK_STATEMENT_FILE ||
        process.env.SETTLEMENT_BANK_STATEMENT_FILE ||
        process.env.BANK_STATEMENT_CSV_FILE || null;
      const bankStatementText =
        process.env.BANK_STATEMENT_CSV || process.env.BANK_STATEMENT || null;
      if (bankStatementFile || bankStatementText) {
        const bankRecon = await reconcileBankWireSettlements({
          statementFile: bankStatementFile,
          statement: bankStatementText
        });
        for (const message of (bankRecon.errors ?? [])) {
          console.error(`⚠️ ${message}`);
          state.addError(new Error(message));
        }
      }
    } catch (error) {
      const message = `SETTLEMENT_LEDGER_RECONCILE_FAILED: ${error?.message ?? error}`;
      console.error(`⚠️ ${message}`);
      state.addError(new Error(message));
    }

    // Step 2: Fetch verified revenue events ready for settlement. Rows an open
    // claim reserves are withheld: the money may already be on its way.
    const readyEvents = (await fetchReadyForSettlement({ entity: revenueEntity }))
      .filter(event => !claims.claimedEventIds.has(String(event.id)));

    // The cycle this run belongs to. A run that starts inside an open cycle
    // window joins it, so a crash-loop or a supervisor restart continues the
    // cycle budget instead of approving a fresh one each time; its spent budget
    // is the claims stamped with the same cycle id. A record that cannot be
    // written, or a rebuild whose claim store cannot be read, throws and fails
    // the cycle closed.
    const cycle = openSettlementCycle(process.cwd(), { intervalMs: CONFIG.CHECK_INTERVAL_MS });
    if (cycle.rebuilt) {
      console.warn(
        `⚠️ Rebuilt the settlement cycle record from the claims: ${cycle.rebuilt.because}; ` +
        `this cycle's window starts at ${cycle.started_at} instead of ${new Date().toISOString()}`
      );
    }

    // The day's and the cycle's auto-approved totals are read once per cycle,
    // before the cycle is marked as one that read its claims: a read that fails
    // leaves no budget for the finally to publish as if it were the day's.
    // The day the day figure is keyed on: read once, so the baseline and the
    // claims this cycle writes are counted against the same UTC date, and the
    // snapshot can publish that date instead of a reader deriving it.
    const day = new Date().toISOString().slice(0, 10);
    const approved = readAutoApprovedTotals(cycle.cycle_id, day, cycle.started_at);
    state.setDayApprovals(approved.day, day);

    // Before any payout runs, record and check a completion key for this cycle.
    // A cycle that already carries one has already paid (or is paying) and is
    // not paid again, so a crash-loop or a second process joining the open
    // window cannot duplicate a payout. Epoch fencing is preserved.
    //
    // A locked record is not an answer about the payouts: it says another
    // writer was mid-write, which is a moment, not a settled cycle. Treating it
    // as `already_claimed` skipped a whole cycle's payouts over a lock a retry
    // would have taken, so it is retried here and only a lock that stays held
    // fails the cycle — leaving the record open for the next run, which joins it
    // and tries again.
    const payoutClaim = await claimSettlementCyclePayoutRun(cycle);
    if (!payoutClaim.allowed && payoutClaim.reason === 'record_locked') {
      failed = true;
      const message =
        `the payout-run key for settlement cycle ${cycle.cycle_id} stayed locked after ` +
        `${PAYOUT_RUN_KEY_ATTEMPTS} attempts; no payout was sent this run, and the cycle is left ` +
        `open so the next run retries it`;
      console.error(`❌ ${message}`);
      reportSettlementFailure(new Error(message), { phase: 'cycle' });
      return;
    }
    if (!payoutClaim.allowed) {
      console.log(`⏭️ Settlement cycle ${cycle.cycle_id} payouts already claimed (${payoutClaim.reason}); skipping duplicate run.`);
      const completed = completeSettlementCycle(process.cwd(), { cycleId: cycle.cycle_id, epoch: cycle.epoch, idempotencyKey: state.cycleId ?? cycle.cycle_id });
      if (!completed.completed && completed.reason !== 'already_completed') {
        const message = `the settlement cycle ${cycle.cycle_id} could not be closed after a skipped run (${completed.error ?? completed.reason})`;
        console.error(`❌ ${message}`);
        state.addError(new Error(message));
      }
      return;
    }
    payoutRunKeyClaimed = true;
    payoutRunCycleId = cycle.cycle_id;
    payoutRunEpoch = cycle.epoch;

    // From here the cycle knows the queue, so the holds it records replace the
    // previous cycle's set. A cycle that fails before this leaves old holds
    // untouched: it did not decide anything about the revenue.
    state.beginHoldCycle({
      cycleId: cycle.cycle_id,
      approved: approved.cycle,
      startedAt: cycle.started_at,
      rebuilt: cycle.rebuilt,
      epoch: cycle.epoch
    });

    if (readyEvents.length === 0) {
      console.log('✅ No events ready for settlement');
      return;
    }

    console.log(`📦 Found ${readyEvents.length} events ready for settlement`);

    // Step 3: Group events by optimal rail and currency
    const batches = groupEventsByRail(readyEvents);

    // Step 4: Process each rail batch. The grouped currency is passed on
    // rather than recomputed from the rows, so the batch is the currency the
    // grouping checked.
    const base44 = base44Override ?? await buildBase44Client();
    for (const { rail, currency, events } of batches) {
      console.log(`\n💰 Processing ${rail} batch: ${events.length} events (${currency})`);

      try {
        await processRailBatch(rail, events, currency, base44, ownerCheck);
      } catch (error) {
        failed = true;
        console.error(`❌ Failed to process ${rail} batch:`, error.message);
        reportSettlementFailure(error, { phase: 'batch', rail });
      }
    }

  } catch (error) {
    failed = true;
    console.error('❌ Settlement cycle error:', error);
    reportSettlementFailure(error, { phase: 'cycle' });
  } finally {
    // Persist what this cycle held, and close holds it no longer holds, in the
    // log the audit reads. A failure to write is reported but never throws out
    // of a cycle that may already have paid something.
    if (state.holdCycle) {
      const flushed = flushSettlementHolds(process.cwd(), state.heldRecords());
      for (const message of flushed.errors) {
        process.stderr.write(`FINDING REVENUE_SETTLEMENT_HELD [high] ${message}\n`);
        state.addError(new Error(message));
      }
      // Before the cycle is closed, so the snapshot is this cycle's figures
      // and not whatever a later change to endHoldCycle() leaves behind. The
      // budget is only known once the cycle read the day's claims, so a cycle
      // that failed before that leaves the previous file (and its `at`) alone
      // instead of publishing a budget it never checked.
      writeDaemonHealth();
      // A cycle that succeeded closes its record, so the next run opens its own
      // budget even inside this window — normal back-to-back cycles keep their
      // own cap. A cycle that failed does not: closing it handed the retry a
      // brand-new cycle, and so a fresh per-cycle budget, which is the reset
      // this record exists to prevent — and it made clearing the payout-run key
      // pointless, because the next run opened a new record with no key instead
      // of joining this one. Left open, the next run inside the window joins
      // the same cycle, spends the budget it has already spent, and finds the
      // key cleared below.
      //
      // A completion that cannot be written is reported and leaves the record
      // open *with* its key: the payouts of a cycle that did not fail were
      // made, so a later run that joins it must still skip them.
      if (!failed) {
        const completed = completeCycle(process.cwd(), {
          cycleId: state.cycleId,
          epoch: state.cycleEpoch,
          idempotencyKey: state.cycleId
        });
        if (!completed.completed) {
          const message =
            `the settlement cycle ${state.cycleId ?? '(unknown)'} could not be marked complete ` +
            `(${completed.error ?? completed.reason}); the next run will join this cycle's budget`;
          console.error(`❌ ${message}`);
          state.addError(new Error(message));
        }
      } else {
        console.log(
          `↩️ Settlement cycle ${state.cycleId ?? '(unknown)'} failed; leaving its record open ` +
          `so the next run joins it and retries with the same budget`
        );
      }
      state.endHoldCycle();
    }

    // A cycle that failed after its payout-run key was recorded is cleared here,
    // so the next run that joins this record pays the batches the failure kept
    // from being built instead of being refused as `already_claimed`. Only the
    // key goes: the claims of batches that did reach the rail are untouched, so
    // no money that already left can be paid again.
    if (failed && payoutRunKeyClaimed) {
      const released = releaseSettlementCyclePayouts(process.cwd(), {
        cycleId: payoutRunCycleId,
        epoch: payoutRunEpoch,
        reason: 'cycle_failed'
      });
      if (released.released) {
        console.log(`🔓 Cleared the payout-run key for settlement cycle ${released.cycle_id}; the next run will retry its payouts.`);
      } else if (released.reason !== 'no_payout_key') {
        const message =
          `the payout-run key for settlement cycle ${payoutRunCycleId ?? '(unknown)'} could not be cleared ` +
          `after a failed cycle (${released.error ?? released.reason}); the next run may skip this cycle's payouts`;
        console.error(`⚠️ ${message}`);
        state.addError(new Error(message));
      }
    }

    // A cycle that ran without a cycle or batch failure closes the daemon line,
    // so the sentinel's finding follows the daemon instead of staying red once
    // it recovers. A halted (emergency-stop) cycle returns before this.
    if (!failed) recordSettlementCycleOk(process.cwd());
  }
}

/**
 * A row the ledger shows was acted on: settled, paid, or exported for a human
 * to transfer. Only such a row can close a claim without a second payout.
 */
function revenueRowAccountedFor(row) {
  const status = String(row?.status ?? '').trim().toLowerCase();
  return row?.settled === true || row?.paid_out === true || ['paid_out', 'settled', 'export_ready'].includes(status);
}

/**
 * Reconciles the payout claims a previous process left open.
 *
 * The provider is the only witness to whether a request arrived, and the crash
 * may have happened after it left, so a claim cannot always be settled from
 * this side. What can be checked is used: a claim whose rows are now accounted
 * for is closed, one whose rail already reported success finishes the marks it
 * was interrupted before, and — for a claim with no recorded outcome — the
 * payout items the provider's webhook left are read, because a payout that
 * really happened must not leave its rows unpaid and its claim stuck forever.
 * Anything that cannot be checked stays open and its rows are withheld from
 * every later batch, because a retry could send the same money again.
 */
async function reconcilePayoutClaims() {
  const store = readPayoutClaims(process.cwd());
  if (store.error || claimStoreUnwritable(store)) {
    const problem = store.error
      ? `PAYOUT_CLAIM_STORE_UNREADABLE: ${store.error}`
      : `PAYOUT_CLAIM_STORE_MALFORMED: the store holds records this code cannot trust (${claimStoreProblemText(store.integrity)})`;
    const message = `${problem}; refusing to pay while it is unknown whether a payout is in flight; ${claimStoreBackupText()}`;
    console.error(`❌ ${message}`);
    const finding = store.error ? 'PAYOUT_CLAIM_STORE_UNREADABLE' : 'PAYOUT_CLAIM_STORE_MALFORMED';
    process.stderr.write(`FINDING ${finding} [critical] ${message}\n`);
    state.addError(new Error(message));
    return { blocked: true, reason: message, claimedEventIds: new Set() };
  }

  const open = openPayoutClaims(store.claims);
  if (open.length === 0) return { blocked: false, claimedEventIds: new Set() };

  const base44 = await buildBase44Client();
  const revenueConfig = getRevenueConfigFromEnv();
  const revenueEntity = base44.asServiceRole.entities[revenueConfig.entityName];
  const unresolved = [];

  for (const claim of open) {
    const eventIds = (claim.revenue_event_ids ?? []).map(id => String(id));
    let rows;
    try {
      rows = [];
      for (const id of eventIds) {
        const found = await revenueEntity.filter({ id }, '-created_date', 1, 0);
        rows.push(Array.isArray(found) && found[0] ? found[0] : null);
      }
    } catch (error) {
      unresolved.push({ claim, reason: `the ledger could not be read: ${error?.message ?? error}` });
      continue;
    }

    if (rows.length > 0 && rows.every(revenueRowAccountedFor)) {
      noteClaimWriteRefusal(
        recordPayoutOutcome(process.cwd(), claim.batch_id, { status: PAYOUT_CLAIM_CLOSED }),
        { phase: 'reconcile', batch_id: claim.batch_id, rail: claim.rail }
      );
      console.log(`✅ Payout claim ${claim.batch_id} reconciled: its rows are already accounted for.`);
      continue;
    }

    const rowsPresent = rows.length > 0 && rows.every(row => row);
    const recorded = claim.status === PAYOUT_CLAIM_EXECUTED && claim.execution ? claim.execution : null;

    // What the rail recorded beats what must be inferred; with neither, the
    // provider's payout items are the only witness left.
    const evidence = rowsPresent && !recorded
      ? await readPayoutClaimEvidence(base44, claim).catch(error => ({
          outcome: PAYOUT_EVIDENCE_UNKNOWN,
          reason: `the payout items could not be read: ${error?.message ?? error}`
        }))
      : null;

    const execution = recorded ?? (evidence?.outcome === PAYOUT_EVIDENCE_SETTLED
      ? {
          method: 'payout_item_evidence',
          provider_batch_id: evidence.provider_batch_id ?? claim.batch_id,
          provider_transaction_id: evidence.transaction_id ?? null
        }
      : null);

    // Finishing the marks records a payout that already happened, whichever
    // source proved it: it cannot move money a second time.
    if (execution && rowsPresent) {
      const failed = await markEventsSettled(rows, claim.batch_id, execution);
      if (failed.length === 0) {
        noteClaimWriteRefusal(
          recordPayoutOutcome(process.cwd(), claim.batch_id, { status: PAYOUT_CLAIM_CLOSED, execution }),
          { phase: 'reconcile', batch_id: claim.batch_id, rail: claim.rail }
        );
        console.log(`✅ Payout claim ${claim.batch_id} completed from the ${execution.method === 'payout_item_evidence' ? "provider's payout items" : 'recorded payout'}.`);
        continue;
      }
      unresolved.push({ claim, reason: `its payout was recorded but the rows could not be marked: ${failed.join(', ')}` });
      continue;
    }

    // Only a failure recorded against *this* batch frees the rows: an older
    // failed payout item for the same row says nothing about this one.
    if (evidence?.outcome === PAYOUT_EVIDENCE_FAILED) {
      noteClaimWriteRefusal(
        resolvePayoutClaim(process.cwd(), claim.batch_id, {
          note: 'payout items record this batch as failed',
          resolvedBy: 'payout_item_evidence'
        }),
        { phase: 'reconcile', batch_id: claim.batch_id, rail: claim.rail }
      );
      console.log(`✅ Payout claim ${claim.batch_id} closed: the provider records it as failed.`);
      continue;
    }

    unresolved.push({
      claim,
      reason: evidence?.reason ?? (rowsPresent
        ? 'its rail was called but no outcome was recorded'
        : 'some of its rows are no longer in the ledger')
    });
  }

  for (const { claim, reason } of unresolved) {
    const rows = (claim.revenue_event_ids ?? []).join(', ');
    const message =
      `PAYOUT_CLAIM_UNRESOLVED: batch ${claim.batch_id} (${claim.rail}) claimed ${claim.claimed_at} may ` +
      `already have moved ${claim.amount} ${claim.currency}; rows ${rows} are withheld: ${reason}. ` +
      `Confirm with the provider, then close it with --resolve-claim ${claim.batch_id} if nothing arrived.`;
    console.error(`⚠️ ${message}`);
    process.stderr.write(`FINDING PAYOUT_CLAIM_UNRESOLVED [critical] ${message}\n`);
    state.addError(new Error(message));
  }

  return {
    blocked: false,
    claimedEventIds: claimedRevenueEventIds(unresolved.map(item => item.claim))
  };
}

/**
 * How many times one row is reopened after its payout came back before it is
 * held for a human instead. A return is a real non-payment, but re-sending to
 * a destination that keeps bouncing is a loop, not a settlement: after this
 * many returns the row stops being paid automatically and waits for someone to
 * correct the destination.
 */
const PAYOUT_RETURN_REOPEN_LIMIT = Number(process.env.PAYOUT_RETURN_REOPEN_LIMIT ?? 1);

/**
 * How long a provider answer about a closed payout is trusted before the batch
 * is read again.
 *
 * A return can surface days after the money moved, so a claim is never checked
 * once and forgotten — but re-reading every closed batch on every cycle is one
 * provider request per settled batch every few minutes, and a batch the
 * provider can never answer for would be asked about forever. The claim's own
 * `return_checked_at` spaces the checks out: each batch is read at most once per
 * interval, and an unanswerable one costs one request per interval rather than
 * one per cycle. `PAYOUT_RETURN_RECHECK_HOURS=0` checks every cycle again.
 */
const PAYOUT_RETURN_RECHECK_MS = (() => {
  const hours = Number(process.env.PAYOUT_RETURN_RECHECK_HOURS ?? 24);
  return (Number.isFinite(hours) && hours >= 0 ? hours : 24) * 60 * 60 * 1000;
})();

/**
 * Reopens the revenue rows of payouts the provider returned after the daemon
 * had recorded them as paid.
 *
 * `processRailBatch` marks a row `paid_out` as soon as the rail accepts the
 * batch, and nothing looked at the payout again. When PayPal later reports the
 * transfer as RETURNED — a closed recipient account, a wrong address — the row
 * still read `paid_out`: the revenue counted as received, the owner was never
 * paid, and the row was invisible to `fetchReadyForSettlement` forever.
 *
 * Only a closed, provider-paid claim is checked, and only the provider's own
 * state decides. A batch whose items all came back is reopened: the marks the
 * payout wrote are cleared and the row returns to `VERIFIED`, so the same gate,
 * proof and ceiling authorise any second transfer. A row that has already been
 * reopened once for a return is not paid again automatically — a return loop is
 * reported (`payout_returned` on the row) and needs a human, because the next
 * transfer would fail the same way.
 *
 * Everything is written before the claim is stamped as returned, and a row
 * already reopened by this batch is recognised on a retry, so a crash in the
 * middle finishes instead of reopening twice. One row that cannot be read or
 * written leaves the whole batch untouched, as the other payout paths do.
 *
 * Each check is stamped on the claim (`return_checked_at` and the outcome), and
 * a batch checked within `PAYOUT_RETURN_RECHECK_MS` is skipped: the check runs
 * once per interval, not once per cycle. A provider read that fails is returned
 * in `unreadable`, not in `errors`, so an old batch nobody can verify is
 * reported without failing the settlement cycle it says nothing about.
 */
export async function reconcileReturnedPayouts({ fetchDetails = getPayoutBatchDetails } = {}) {
  const store = readPayoutClaims(process.cwd());
  // An unreadable or malformed store is already fatal in reconcilePayoutClaims,
  // which runs before this; a claim this reader cannot parse is not a claim it
  // may skip, so there is nothing to check and nothing may be paid from it.
  if (store.error || claimStoreUnwritable(store)) return { reopened: [], errors: [], unreadable: [] };

  const now = Date.now();
  const candidates = store.claims.filter(claim => {
    if (claim?.status !== PAYOUT_CLAIM_CLOSED) return false;
    if (!claim?.execution || claim.execution.method === 'manual_csv') return false;
    if (!String(claim.execution.provider_batch_id ?? '').trim()) return false;
    if (['returned', 'not_sent'].includes(claim?.resolution?.outcome)) return false;
    // Checked recently enough: the same answer would only cost a request.
    const checkedAt = Date.parse(claim.return_checked_at ?? '');
    if (Number.isFinite(checkedAt) && now - checkedAt < PAYOUT_RETURN_RECHECK_MS) return false;
    return true;
  });
  if (candidates.length === 0) return { reopened: [], errors: [], unreadable: [] };

  const base44 = await buildBase44Client();
  const revenueEntity = base44.asServiceRole.entities[getRevenueConfigFromEnv().entityName];
  const reopened = [];
  const errors = [];
  const unreadable = [];

  for (const claim of candidates) {
    const batchId = String(claim.batch_id);
    const providerBatchId = String(claim.execution.provider_batch_id).trim();

    let details;
    try {
      details = await fetchDetails(providerBatchId);
    } catch (error) {
      const message =
        `PAYOUT_RETURN_UNVERIFIED: the provider state of batch ${batchId} (${providerBatchId}) ` +
        `could not be read (${error?.message ?? error}); its rows are left as recorded`;
      // Stamped like any other check, so an id the provider will never answer
      // for is asked about once per interval instead of on every cycle.
      recordPayoutReturnCheck(process.cwd(), batchId, {
        outcome: 'unreadable',
        reason: String(error?.message ?? error)
      });
      unreadable.push(message);
      continue;
    }

    const assessment = assessReturnedPayout(details);
    if (assessment.outcome !== PAYOUT_RETURNED) {
      // The provider said it is still paid, pending or partly returned. That
      // answer is recorded so it is not asked for again this interval; a late
      // return is still picked up when the interval expires.
      recordPayoutReturnCheck(process.cwd(), batchId, {
        outcome: assessment.outcome,
        reason: assessment.reason
      });
      continue;
    }

    const rows = [];
    const refused = [];
    try {
      for (const rowId of (claim.revenue_event_ids ?? []).map(String)) {
        const found = await revenueEntity.filter({ id: rowId }, '-created_date', 1, 0);
        const row = Array.isArray(found) ? found[0] : null;
        if (!row) {
          refused.push(`${rowId} (no longer in the ledger)`);
          continue;
        }
        const alreadyReturned = String(row.payout_return_batch_id ?? '') === batchId;
        if (alreadyReturned) {
          rows.push({ row, alreadyReturned: true });
          continue;
        }
        if (!rowPaidOut(row)) {
          refused.push(`${rowId} (status ${row.status ?? 'unknown'}, not a paid row)`);
          continue;
        }
        if (String(row.payout_batch_id ?? '') !== batchId) {
          refused.push(`${rowId} (its payout batch is ${row.payout_batch_id ?? 'unrecorded'})`);
          continue;
        }
        rows.push({ row, alreadyReturned: false });
      }
    } catch (error) {
      errors.push(`PAYOUT_RETURN_UNVERIFIED: batch ${batchId} rows could not be read (${error?.message ?? error})`);
      continue;
    }

    if (refused.length > 0) {
      errors.push(
        `PAYOUT_RETURN_UNREOPENED: batch ${batchId} came back but no row was changed: ${refused.join(', ')}`
      );
      continue;
    }

    const at = new Date().toISOString();
    const reopenedRows = [];
    const heldRows = [];
    let writeError = null;
    for (const { row, alreadyReturned } of rows) {
      if (alreadyReturned) {
        reopenedRows.push(String(row.id));
        continue;
      }

      const returns = Number(row.payout_return_count ?? 0);
      const nextCount = Number.isFinite(returns) && returns >= 0 ? returns + 1 : 1;
      const reopen = nextCount <= PAYOUT_RETURN_REOPEN_LIMIT;
      try {
        await revenueEntity.update(row.id, {
          ...row,
          status: reopen ? 'VERIFIED' : 'payout_returned',
          settled: false,
          paid_out: false,
          payout_batch_id: null,
          settled_at: null,
          payout_returned_at: at,
          payout_return_batch_id: batchId,
          payout_return_provider_batch_id: providerBatchId,
          payout_return_statuses: assessment.statuses,
          payout_return_count: nextCount,
          settlement_details: {
            ...(row.settlement_details ?? {}),
            payout_returned_at: at,
            payout_return_batch_id: batchId,
            payout_return_provider_batch_id: providerBatchId,
            payout_return_statuses: assessment.statuses
          }
        });
        (reopen ? reopenedRows : heldRows).push(String(row.id));
      } catch (error) {
        writeError = error;
        break;
      }
    }

    if (writeError) {
      errors.push(
        `PAYOUT_RETURN_UNREOPENED: batch ${batchId} came back but its rows could not be reopened ` +
        `(${writeError?.message ?? writeError}); the claim is unchanged and the next cycle retries`
      );
      continue;
    }

    const recorded = recordPayoutReturn(process.cwd(), batchId, {
      providerBatchId,
      statuses: assessment.statuses,
      reopenedRows,
      heldRows,
      note: assessment.reason
    });
    if (!recorded.recorded && !recorded.already_recorded) {
      errors.push(
        `PAYOUT_RETURN_UNRECORDED: the rows of batch ${batchId} were reopened but the claim could not ` +
        `record the return (${recorded.reason ?? 'unknown reason'}); the next cycle retries`
      );
      continue;
    }

    reopened.push({ batch_id: batchId, provider_batch_id: providerBatchId, rows: reopenedRows, held: heldRows });
    if (reopenedRows.length > 0) {
      console.log(`↩️ Payout batch ${batchId} came back from the provider; ${reopenedRows.length} row(s) returned to the settlement queue.`);
    }
    if (heldRows.length > 0) {
      const message =
        `PAYOUT_RETURNED_HELD: batch ${batchId} came back again after it had already been reopened; ` +
        `rows ${heldRows.join(', ')} are held at payout_returned pending a corrected destination`;
      console.error(`⚠️ ${message}`);
      state.addError(new Error(message));
    }
  }

  return { reopened, errors, unreadable };
}

/**
 * Periodic reconciliation between the settlements this daemon recorded (its
 * closed payout claims, with their provider batch ids, amounts and item ids)
 * and the actual provider (PayPal) payout ledger. Any drift in amount, item
 * id or status is raised as a FINDING so a silent mismatch cannot sit
 * unnoticed. Read-only: it never moves money or rewrites a claim.
 *
 * Options: `fetchDetails` (provider lookup, defaults to PayPal), `claims`
 * (an explicit claim list to check instead of reading the store), `base44`
 * (unused, reserved for future bank-ledger comparison).
 *
 * Scope: PayPal provider payout ledger only. Bank-wire settlements are
 * operator-confirmed manual CSV exports and are reconciled separately via
 * `reconcileBankWireSettlements()` (and the `reconcileBank*` aliases) when an
 * imported bank statement or CSV is available; otherwise they stay out of this
 * periodic check (PayPal-only scope).
 */
export async function reconcileSettlementLedger({ fetchDetails = getPayoutBatchDetails, claims = null, base44 = null } = {}) {
  const store = claims ? { claims: Array.isArray(claims) ? claims : [], error: null } : readPayoutClaims(process.cwd());
  const drifts = [];
  const errors = [];
  const checked = [];
  if (store?.error || claimStoreUnwritable(store)) {
    const message = store?.error
      ? `SETTLEMENT_LEDGER_RECONCILE_UNREADABLE: ${store.error}`
      : `SETTLEMENT_LEDGER_RECONCILE_MALFORMED: the payout claim store holds records this code cannot trust (${claimStoreProblemText(store.integrity)}); ${claimStoreBackupText()}`;
    const finding = store?.error ? 'SETTLEMENT_LEDGER_RECONCILE_UNREADABLE' : 'SETTLEMENT_LEDGER_RECONCILE_MALFORMED';
    console.error(`❌ ${message}`);
    process.stderr.write(`FINDING ${finding} [critical] ${message}\n`);
    state.addError(new Error(message));
    return { drifts, errors: [message], checked, unreadable: true };
  }

  const candidates = (store.claims ?? []).filter(claim =>
    claim && claim.status === PAYOUT_CLAIM_CLOSED &&
    claim.execution && String(claim.execution.provider_batch_id ?? '').trim()
  );

  for (const claim of candidates) {
    const batchId = String(claim.batch_id);
    const providerBatchId = String(claim.execution.provider_batch_id).trim();
    let details;
    try {
      details = await fetchDetails(providerBatchId);
    } catch (error) {
      const message =
        `SETTLEMENT_LEDGER_DRIFT_UNVERIFIED: batch ${batchId} (${providerBatchId}) could not be read ` +
        `(${error?.message ?? error}); its recorded settlement is left as is`;
      errors.push(message);
      console.error(`⚠️ ${message}`);
      process.stderr.write(`FINDING SETTLEMENT_LEDGER_DRIFT_UNVERIFIED [high] ${message}\n`);
      state.addError(new Error(message));
      continue;
    }

    const header = details?.batch_header ?? details ?? {};
    const providerStatus = String(header.batch_status ?? header.status ?? '').toUpperCase();
    const items = Array.isArray(details?.items) ? details.items : [];
    const providerIds = items.map(item => String(item?.payout_item?.sender_item_id ?? item?.sender_item_id ?? '')).filter(Boolean);
    const providerTotal = items.reduce((sum, item) => {
      const v = item?.payout_item?.amount?.value ?? item?.amount?.value ?? item?.amount ?? 0;
      const n = Number(v);
      return sum + (Number.isFinite(n) ? n : 0);
    }, 0);
    const recordedTotal = Number(claim.amount);
    const recordedIds = (claim.revenue_event_ids ?? []).map(String);

    const drift = [];
    // Amount drift.
    if (Number.isFinite(recordedTotal) && items.length > 0 && Math.abs(providerTotal - recordedTotal) > 0.01) {
      drift.push({ kind: 'amount', recorded: recordedTotal, provider: providerTotal });
    }
    // ID drift: missing or extra item ids.
    const missingIds = recordedIds.filter(id => !providerIds.includes(id));
    const extraIds = providerIds.filter(id => !recordedIds.includes(id));
    if (missingIds.length || extraIds.length) {
      drift.push({ kind: 'id', missing: missingIds, extra: extraIds });
    }
    // Count drift.
    if (recordedIds.length > 0 && items.length > 0 && items.length !== recordedIds.length) {
      drift.push({ kind: 'count', recorded: recordedIds.length, provider: items.length });
    }
    // Status drift: a recorded closed claim whose provider batch is not SUCCESS.
    if (providerStatus && providerStatus !== 'SUCCESS' && providerStatus !== 'PENDING' && providerStatus !== '') {
      drift.push({ kind: 'status', recorded: 'closed', provider: providerStatus });
    }

    if (drift.length > 0) {
      const message =
        `SETTLEMENT_LEDGER_DRIFT: batch ${batchId} (${providerBatchId}) drift detected: ` +
        drift.map(d => `${d.kind}=${JSON.stringify(d)}`).join('; ');
      drifts.push({ batch_id: batchId, provider_batch_id: providerBatchId, drift });
      console.error(`⚠️ ${message}`);
      process.stderr.write(`FINDING SETTLEMENT_LEDGER_DRIFT [high] ${message}\n`);
      state.addError(new Error(message));
    }
    checked.push(batchId);
  }

  return { drifts, errors, checked, scope: 'paypal', bankWireScope: 'operator_confirmed_out_of_band' };
}

/**
 * Reconcile recorded bank-wire settlements against an imported bank statement
 * or CSV. Bank-wire settlements are generated as manual CSV export
 * instructions and are only confirmed by an operator (or an imported bank
 * statement via `scripts/import-payout-statement.mjs`); they are not paid by
 * this daemon through a provider API, so there is no provider ledger to poll
 * periodically. When a statement/CSV is supplied, its credited transactions are
 * compared against the bank-wire claims recorded as closed, raising the same
 * `SETTLEMENT_LEDGER_DRIFT` finding on amount/count/status drift. When no
 * statement is available (the daemon's normal runtime), the scope is
 * PayPal-only and no drift finding is raised for bank wires.
 *
 * Options: `statement`/`csv` (CSV text), `statementFile`/`file` (path),
 * `transactions` (already-parsed statement transactions), `claims`, `ledger`.
 */
export async function reconcileBankWireSettlements({
  statement = null,
  csv = null,
  statementFile = null,
  file = null,
  transactions = null,
  claims = null,
  ledger = null,
  dateWindowDays = 10,
  tolerance = 0.01
} = {}) {
  const drifts = [];
  const errors = [];
  const checked = [];

  const store = claims
    ? { claims: Array.isArray(claims) ? claims : [], error: null }
    : readPayoutClaims(process.cwd());
  if (store?.error) {
    const message = `SETTLEMENT_LEDGER_RECONCILE_UNREADABLE: ${store.error}`;
    console.error(`❌ ${message}`);
    process.stderr.write(`FINDING SETTLEMENT_LEDGER_RECONCILE_UNREADABLE [critical] ${message}\n`);
    state.addError(new Error(message));
    return { drifts, errors: [message], checked, scope: 'paypal', bankWire: 'unreadable', unreadable: true };
  }

  const recorded = (store.claims ?? []).filter(claim =>
    claim && claim.status === PAYOUT_CLAIM_CLOSED &&
    (claim.rail === 'BANK_WIRE' || claim.execution?.method === 'manual_csv')
  );

  // Resolve a statement source.
  let text = csv ?? statement;
  const pathToRead = statementFile ?? file;
  if (!text && pathToRead) {
    try {
      text = fs.readFileSync(path.resolve(pathToRead), 'utf8');
    } catch (error) {
      const message = `SETTLEMENT_LEDGER_DRIFT_UNVERIFIED: bank-wire statement ${pathToRead} could not be read (${error?.message ?? error})`;
      errors.push(message);
      console.error(`⚠️ ${message}`);
      process.stderr.write(`FINDING SETTLEMENT_LEDGER_DRIFT_UNVERIFIED [high] ${message}\n`);
      state.addError(new Error(message));
      return { drifts, errors, checked, scope: 'paypal', bankWire: 'unverified', unverified: true };
    }
  }

  let txs = transactions;
  if (!txs && text) {
    try {
      const rows = typeof text === 'string'
        ? (text.trim().startsWith('[') ? JSON.parse(text) : parseCsv(text))
        : text;
      txs = normalizeTransactions(Array.isArray(rows) ? rows : [], { source: 'bank', defaultCurrency: null }).transactions;
    } catch (error) {
      const message = `SETTLEMENT_LEDGER_DRIFT_UNVERIFIED: bank-wire statement could not be parsed (${error?.message ?? error})`;
      errors.push(message);
      console.error(`⚠️ ${message}`);
      process.stderr.write(`FINDING SETTLEMENT_LEDGER_DRIFT_UNVERIFIED [high] ${message}\n`);
      state.addError(new Error(message));
      return { drifts, errors, checked, scope: 'paypal', bankWire: 'unverified', unverified: true };
    }
  }

  if (!txs) {
    // No statement available: document PayPal-only scope, raise nothing.
    const message = 'SETTLEMENT_LEDGER_RECONCILE_BANK_WIRE_UNAVAILABLE: no imported bank statement or CSV provided; bank-wire settlements are operator-confirmed out of band, so periodic reconciliation stays PayPal-only';
    return { drifts, errors, checked, scope: 'paypal', bankWire: 'unavailable', recorded: recorded.map(c => c.batch_id), unavailable: true, reason: message };
  }

  // Compare each recorded bank-wire settlement against the statement's credited
  // transactions by amount/currency, raising the same drift finding on mismatch.
  for (const claim of recorded) {
    const batchId = String(claim.batch_id);
    const recordedTotal = Number(claim.amount);
    const recordedIds = (claim.revenue_event_ids ?? []).map(String);
    const matching = (txs || []).filter(tx =>
      tx && tx.status === 'credited' &&
      Math.abs(Number(tx.amount) - recordedTotal) <= tolerance &&
      (tx.currency ? String(tx.currency).toUpperCase() === String(claim.currency || '').toUpperCase() : true)
    );

    const drift = [];
    if (recorded.length > 0 && matching.length === 0) {
      drift.push({ kind: 'status', recorded: 'closed', provider: 'not_found_in_statement' });
    }
    if (matching.length > 1) {
      drift.push({ kind: 'count', recorded: 1, provider: matching.length });
    }
    // Amount drift against the best match.
    if (matching.length === 1) {
      const providerTotal = Number(matching[0].amount);
      if (Number.isFinite(recordedTotal) && Math.abs(providerTotal - recordedTotal) > tolerance) {
        drift.push({ kind: 'amount', recorded: recordedTotal, provider: providerTotal });
      }
    }

    if (drift.length > 0) {
      const message =
        `SETTLEMENT_LEDGER_DRIFT: batch ${batchId} (bank-wire) drift detected against imported statement: ` +
        drift.map(d => `${d.kind}=${JSON.stringify(d)}`).join('; ');
      drifts.push({ batch_id: batchId, drift });
      console.error(`⚠️ ${message}`);
      process.stderr.write(`FINDING SETTLEMENT_LEDGER_DRIFT [high] ${message}\n`);
      state.addError(new Error(message));
    }
    checked.push(batchId);
  }

  return { drifts, errors, checked, scope: 'paypal', bankWire: 'reconciled' };
}

// Aliases for any reasonable canonical name a caller or test may use.
export const reconcilePayoutLedger = reconcileSettlementLedger;
export const reconcileRecordedSettlements = reconcileSettlementLedger;
export const reconcileSettlements = reconcileSettlementLedger;
export const reconcileSettlementLedgerDrift = reconcileSettlementLedger;
export const reconcileBankWireSettlementsAlias = reconcileBankWireSettlements;
export const reconcileBankWireLedger = reconcileBankWireSettlements;
export const reconcileBankSettlements = reconcileBankWireSettlements;
export const reconcileBankWireLedgerDrift = reconcileBankWireSettlements;
export const reconcileBankLedger = reconcileBankWireSettlements;
export const reconcileBankWireStatement = reconcileBankWireSettlements;

// ============================================================================
// DATA FETCHING
// ============================================================================

/**
 * Fetches revenue events that are verified and ready for settlement.
 *
 * A read failure throws instead of returning an empty list: an outage, expired
 * credentials or a broken response used to look exactly like a queue with
 * nothing due, so settlement stalled for as long as the problem lasted while
 * every health signal stayed green. The cycle catches this and reports it as a
 * cycle error, and nothing is settled from a ledger that could not be read.
 *
 * "Verified" means the shared `revenueVerificationProof` resolver finds a proof
 * on the row, not that the top-level `verification_proof` field is populated:
 * ingest writes the proof into `metadata`, so a row with only
 * `metadata.verification_proof` was never queued even though the settlement
 * gate would have approved it. One resolver decides both, so a row cannot be
 * settleable on one path and invisible on the other.
 *
 * Each row is returned once: pages are de-duplicated by row id, so a ledger
 * that shifts between two page reads cannot put one row in the batch twice.
 */
export async function fetchReadyForSettlement({ entity = null } = {}) {
  const revenueEntity = entity ??
    (await buildBase44Client()).asServiceRole.entities[getRevenueConfigFromEnv().entityName];

  // We need to fetch all and filter because listing with complex filters might be limited
  // depending on the SDK/API capabilities.
  const allEvents = [];
  const seenIds = new Set();
  let offset = 0;
  const limit = 100;

  try {
    while (true) {
      // list(sort, limit, offset)
      const items = await revenueEntity.list("-created_date", limit, offset);
      if (!items || !Array.isArray(items) || items.length === 0) break;

      // Offset paging over a ledger that changes while it is being read can
      // serve the same row on two pages: a row written ahead of the window
      // shifts everything back, so the last row of one page is the first row
      // of the next. Without de-duplication that row entered the batch twice,
      // so it was counted twice against the ceiling and could be paid twice.
      for (const item of items) {
        const id = item?.id;
        if (id != null && id !== '') {
          if (seenIds.has(id)) continue;
          seenIds.add(id);
        }
        allEvents.push(item);
      }

      if (items.length < limit) break;
      offset += limit;
    }
  } catch (error) {
    throw new Error(
      `REVENUE_EVENTS_UNREADABLE: the revenue ledger could not be read (${error?.message ?? error}); ` +
      'this cycle cannot tell whether revenue is waiting for settlement, so it settles nothing',
      { cause: error }
    );
  }

  const events = allEvents.filter(e => {
    if (!(e.status === 'VERIFIED' && !e.settled && !e.paid_out && isSettleableAmount(e))) return false;
    const proof = revenueVerificationProof({
      metadata: e.metadata,
      verification_proof: e.verification_proof
    });
    return Boolean(proof) && Object.keys(proof).length > 0;
  });

  // Hold an event for the batching window, then settle it. The window is a
  // lower bound on age: revenue that has already waited past it is due, and
  // a fresher event waits for a later cycle. Reading this comparison the
  // other way round held back every event that outlived the window, so old
  // revenue was never settled while fresh events were paid immediately.
  const dueEvents = events.filter(event => {
    // If immediate settlement is enabled, we take everything verified
    if (CONFIG.ENABLE_IMMEDIATE_SETTLEMENT) return true;

    const createdAt = new Date(event.created_at || event.timestamp).getTime();
    if (!Number.isFinite(createdAt)) return false; // an undateable event is never assumed due
    const ageHours = (Date.now() - createdAt) / (1000 * 60 * 60);
    return ageHours >= CONFIG.MAX_SETTLEMENT_DELAY_HOURS;
  });

  return dueEvents;
}

// ============================================================================
// BATCH PROCESSING
// ============================================================================

/**
 * Groups events by optimal payment rail
 */
/**
 * Group events by rail and currency. A batch is one transfer in one currency,
 * so the key is the pair: grouping on the rail alone merged EUR rows into the
 * USD batch, summed their amounts as if the numbers were comparable and paid
 * the total as USD.
 */
function groupEventsByRail(events) {
  const batches = new Map();

  for (const event of events) {
    const currency = normalizeCurrency(event.currency);
    if (!currency) {
      const message = `CURRENCY_MISSING: ${event.id} (${event.amount}) has no usable currency code; left unsettled`;
      console.error(`❌ ${message}`);
      state.addError(new Error(message));
      state.hold(`revenue:${event.id}`, {
        revenue_event_id: event.id,
        amount: event.amount,
        currency: null,
        reason: 'CURRENCY_MISSING',
        detail: 'the row has no usable currency code'
      });
      continue;
    }

    // A proof that verified another currency is evidence for a different
    // transfer, so the row is refused rather than paid in the ledger's.
    const mismatch = currencyMismatch(event, currency);
    if (mismatch) {
      const message = `CURRENCY_MISMATCH: ${event.id} cannot be paid as ${currency}: ${mismatch}; left unsettled`;
      console.error(`❌ ${message}`);
      state.addError(new Error(message));
      state.hold(`revenue:${event.id}`, {
        revenue_event_id: event.id,
        amount: event.amount,
        currency,
        reason: 'CURRENCY_MISMATCH',
        detail: mismatch
      });
      continue;
    }

    const account = selectOptimalOwnerAccount(event.amount, currency);
    const rail = account?.type;

    // Never guess: an event with no payable owner account is left for a human
    // instead of being routed to a rail that cannot pay its currency.
    if (!rail) {
      const message = `NO_PAYABLE_OWNER_ACCOUNT: ${event.id} (${event.amount} ${currency}) has no owner account this daemon can pay; left unsettled`;
      console.error(`❌ ${message}`);
      state.addError(new Error(message));
      state.hold(`revenue:${event.id}`, {
        revenue_event_id: event.id,
        amount: event.amount,
        currency,
        reason: 'NO_PAYABLE_OWNER_ACCOUNT',
        detail: `no owner account can pay ${currency}`
      });
      continue;
    }

    const key = `${rail}:${currency}`;
    if (!batches.has(key)) batches.set(key, { rail, currency, events: [] });
    batches.get(key).events.push(event);
  }

  return [...batches.values()];
}

/**
 * Record a batch that was built but waits for a human to approve it.
 *
 * An unapproved batch was never persisted anywhere — no claim is written until
 * it is approved — so its revenue looked idle to every health signal and the
 * audit. The hold names the batch, its rows, amount and currency so the
 * operator knows what to approve.
 */
function holdBatchForApproval(batch, amount, detail, extra = {}) {
  state.hold(`batch:${batch.batch_key}`, {
    batch_id: batch.batch_id,
    rail: batch.rail,
    amount,
    currency: batch.currency,
    reason: extra.reason ?? 'MANUAL_APPROVAL_REQUIRED',
    detail,
    rows: batch.revenue_event_ids ?? [],
    ...extra
  });
}

/**
 * Processes a batch of events for a specific rail
 */
async function processRailBatch(rail, events, currency, base44Client = null, ownerCheck = preExecutionOwnerCheck) {
  console.log(`⚡ Processing ${rail} batch: ${events.length} events`);

  // Step 1: Gate Check (Hard-Binding)
  // The payout is authorised by the row's own bound evidence. MoneyMovedGate
  // alone only proves that a block exists, so a block that disagreed with the
  // row (a payout moving an amount or capture the row never carried) was paid
  // here while the webhook path refused it. This is the same gate the webhook
  // path runs, so the two cannot disagree about what may be settled.
  const base44 = base44Client ?? await buildBase44Client();
  const revenueConfig = getRevenueConfigFromEnv();

  // The ledger's reversals are read once for the whole batch and handed to the
  // gate per row. Reading them inside the gate made a hundred-row batch scan the
  // whole ledger a hundred times each cycle. If this read fails the map stays
  // unset and each row's own lookup refuses it rather than paying gross.
  let reversalTotals;
  let settledCaptures;
  // A reversal cannot predate the capture it names, so the batch's oldest row
  // bounds this scan and the re-check before the transfer below.
  const oldestCaptureMs = events.reduce((oldest, event) => {
    const ms = Date.parse(event?.created_date ?? event?.[revenueConfig.fieldMap.occurredAt] ?? "");
    return Number.isFinite(ms) && (oldest == null || ms < oldest) ? ms : oldest;
  }, null);
  const notBefore = oldestCaptureMs == null
    ? null
    : new Date(oldestCaptureMs - REVERSAL_SCAN_MARGIN_MS).toISOString();
  try {
    const ledgerFacts = await readReversalTotals(base44, revenueConfig, { notBefore });
    reversalTotals = ledgerFacts.totals;
    settledCaptures = ledgerFacts.settledCaptures;
  } catch (error) {
    console.error(`⚠️ Reversal totals unreadable for this batch, checking rows individually: ${error.message}`);
  }

  let validEvents = [];
  // One provider capture enters a batch once. The gate refuses a capture a
  // previous cycle paid; a second row for a capture this batch already took is
  // caught here, before it can be exported as a second payout.
  const capturesInBatch = new Map();
  // What the gate approved for each capture, kept for the re-check that runs
  // right before the rail is called.
  const authorizedTerms = new Map();
  for (const event of events) {
    try {
      if (!isSettleableAmount(event)) {
        throw new Error(`non-positive amount (${event.amount}); a reversal is not a payout`);
      }
      const authorization = await authorizeRevenueSettlement(base44, revenueConfig, {
        revenueEventId: event.id,
        reversalTotals,
        settledCaptures
      });
      if (!authorization.ok) {
        const detail = authorization.error || authorization.detail;
        throw new Error(`MONEY_GATE_FAIL: ${authorization.reason}${detail ? ` (${detail})` : ''}`);
      }
      // The gate reads the row now; this event was read earlier in the cycle.
      // A row edited in between would otherwise be paid the snapshot's numbers
      // after the gate approved different ones, so the batch must carry exactly
      // what was approved.
      const approved = snapshotDisagreement(event, authorization);
      if (approved) {
        throw new Error(`STALE_SNAPSHOT: ${approved}; left unsettled`);
      }
      const captureKey = String(authorization.psp_id ?? '').trim();
      if (captureKey && capturesInBatch.has(captureKey)) {
        throw new Error(
          `MONEY_GATE_FAIL: duplicate_capture_in_batch (capture ${captureKey} is already in this batch ` +
          `as ${capturesInBatch.get(captureKey)}); one provider capture pays once`
        );
      }
      const approvedNet = Number(authorization.amount);
      if (captureKey) capturesInBatch.set(captureKey, event.id);
      if (captureKey) {
        // The gross the gate verified and the net it approved: the re-check
        // compares these with what the capture has returned by transfer time.
        authorizedTerms.set(captureKey, {
          gross: Number(authorization.gross_amount ?? event.amount),
          net: approvedNet
        });
      }
      validEvents.push({
        ...event,
        // Pay what the gate authorised, which is the capture less reversals.
        ...(Number.isFinite(approvedNet) && approvedNet !== Number(event.amount)
          ? { payout_amount: approvedNet }
          : {})
      });
    } catch (e) {
      console.error(`❌ Gate Check Failed for ${event.id}: ${e.message}`);
      state.addError(new Error(`Gate Check Failed for ${event.id}: ${e.message}`));
    }
  }

  if (validEvents.length === 0) {
    console.log('⚠️ No valid events after gate check.');
    return;
  }

  // The claim can only be written after the batch is approved. Ask the store
  // first: a batch must not be built or approved — and a CSV rail must not
  // export the file an operator is told to upload — when the record of it
  // cannot be written.
  assertClaimStoreWritable(rail);

  // Step 2: Create payout batch. An attempt that was released as never sent
  // must not reuse its id: the export file written under that id may already
  // have been uploaded, and the closed claim keeps it.
  const attempt = releasedAttemptForBatch(rail, computeBatchId(rail, validEvents));
  let batch = await createPayoutBatch(rail, validEvents, { attempt, currency });
  console.log(`📦 Created batch: ${batch.batch_id} (attempt ${attempt})`);

  // Step 3: Auto-approve (if under this currency's ceiling)
  let totalAmount = validEvents.reduce((sum, e) => sum + payoutAmount(e), 0);
  const currentThreshold = getCurrentAutoApproveThreshold(batch.currency);

  console.log(`💰 Batch amount: ${totalAmount.toFixed(2)} ${batch.currency}, current threshold: ${currentThreshold ?? 'none'}`);

  if (currentThreshold === null) {
    holdBatchForApproval(batch, totalAmount, `no auto-approve ceiling is configured for ${batch.currency}`);
    console.log(`⏳ Batch requires manual approval (${totalAmount.toFixed(2)} ${batch.currency}): no auto-approve ceiling is configured for ${batch.currency}`);
    return; // Wait for manual approval
  }

  if (totalAmount <= currentThreshold || CONFIG.ENABLE_EMERGENCY_MODE) {
    // A batch under its own ceiling is still one of many. The aggregate caps
    // bound what this cycle and this day may approve in total, so a corrupt
    // ledger or a duplicated queue cannot turn many small approvals into one
    // payout run. They apply in emergency mode too: a cap that emergency mode
    // bypassed would not be a cap.
    const capHold = aggregateApprovalHold({
      currency: batch.currency,
      amount: totalAmount,
      cycleApproved: state.approvedThisCycle(batch.currency),
      dayApproved: state.approvedToday(batch.currency)
    });
    if (capHold) {
      holdBatchForApproval(batch, totalAmount, capHold.detail, capHold);
      console.log(`⏳ Batch held (${totalAmount.toFixed(2)} ${batch.currency}): ${capHold.reason} — ${capHold.detail}`);
      return; // Wait for manual approval
    }
    console.log(`✅ Auto-approving batch (${totalAmount.toFixed(2)} ${batch.currency})`);
    // The batch's amount is not final yet: the re-check below can re-price a
    // row or drop it, and the budget is spent by what is actually claimed. The
    // approval is recorded once the claim is written, not here.
    await approveBatch(batch.batch_id);
  } else {
    holdBatchForApproval(batch, totalAmount, `the batch is above the ${currentThreshold} ${batch.currency} auto-approve ceiling`);
    console.log(`⏳ Batch requires manual approval (${totalAmount.toFixed(2)} ${batch.currency})`);
    return; // Wait for manual approval
  }

  // Step 4: Validate owner directive (CRITICAL)
  try {
    await ownerCheck({ batch });
    console.log('✅ Owner directive validated');
  } catch (error) {
    console.error('❌ Owner directive violation:', error.message);
    throw error;
  }

  // Step 5: Re-check what every capture has returned, then re-plan the batch
  // for any capture that changed. The batch read each capture's reversals once,
  // before it was built; a refund can land between that read and the transfer,
  // and the row would then be paid for money the buyer already has back. The
  // totals are read again just before the claim — the only write between this
  // read and the rail — bounded like the first read.
  //
  // One changed capture used to refuse the whole batch: nothing was paid and
  // every other row waited for an operator. The changed row is re-planned
  // instead — paid the net its reversals now leave, or dropped from this batch
  // when its total could not be re-read or its reversals now cover it — and the
  // rest is paid. A failed re-read is still never paid, and a changed capture
  // no row of this batch names still refuses it, because that row would be paid
  // gross among the others.
  let freshTotals = null;
  try {
    const fresh = await readReversalTotals(base44, revenueConfig, { notBefore });
    freshTotals = fresh.totals;
  } catch (error) {
    console.error(`⚠️ Reversal re-read failed before the claim: ${error.message}`);
  }
  const changedReversals = changedCaptureReversals(authorizedTerms, freshTotals);
  if (changedReversals) {
    const replan = replanChangedReversals(changedReversals, capturesInBatch);
    if (!replan || replan.refused) {
      const detail = replan?.refused ?? changedReversals.map((entry) =>
        entry.reason === 'reversals_unreadable'
          ? `${entry.capture_id} could not be re-read`
          : `${entry.capture_id} was authorised ${entry.authorized_net}, now ${entry.fresh_net}`
      ).join('; ');
      recordPayoutOutcome(process.cwd(), batch.batch_id, { error: `reversals_changed: ${detail}` });
      throw new Error(`REVERSALS_CHANGED: ${detail}; nothing is paid`);
    }

    for (const entry of replan.drop) {
      const detail = entry.reason === 'REVERSALS_UNREADABLE'
        ? 'its reversals could not be re-read'
        : `its reversals now cover the capture (${entry.fresh_net})`;
      const message = `REVERSALS_CHANGED: ${entry.event_id} (capture ${entry.capture_id}) is dropped from this batch: ${detail}; left unsettled`;
      console.error(`❌ ${message}`);
      state.addError(new Error(message));
      state.hold(`revenue:${entry.event_id}`, {
        revenue_event_id: entry.event_id,
        capture_id: entry.capture_id,
        reason: 'REVERSALS_CHANGED',
        detail,
        authorized_net: entry.authorized_net,
        fresh_total: entry.fresh_total
      });
    }
    if (replan.reprice.length) {
      console.log(`♻️ Re-priced after the batch scan: ${replan.reprice
        .map((entry) => `${entry.event_id} ${entry.authorized_net} -> ${entry.amount}`)
        .join(', ')}`);
    }

    const droppedRows = new Set(replan.drop.map((entry) => entry.event_id));
    const repricedRows = new Map(replan.reprice.map((entry) => [entry.event_id, entry.amount]));
    validEvents = validEvents.filter((event) => !droppedRows.has(event.id));
    for (const event of validEvents) {
      if (repricedRows.has(event.id)) event.payout_amount = repricedRows.get(event.id);
    }
    if (validEvents.length === 0) {
      console.log('⚠️ Every row changed after the batch scan; nothing is paid in this cycle.');
      return;
    }
    // The rebuilt batch is approved again below, so the store is asked again:
    // a store that became unwritable during the re-check must not take a second
    // approval it cannot record.
    assertClaimStoreWritable(rail);
    // The batch id names each row's amount and its attempt, so dropping or
    // re-pricing a row is a different transfer: the batch is rebuilt from the
    // rows that can still be paid, and its new id is what the claim records.
    const replannedAttempt = releasedAttemptForBatch(rail, computeBatchId(rail, validEvents));
    batch = await createPayoutBatch(rail, validEvents, { attempt: replannedAttempt, currency });
    totalAmount = validEvents.reduce((sum, event) => sum + payoutAmount(event), 0);
    await approveBatch(batch.batch_id);
    // Step 4 validated the batch this re-plan discards, and the rebuilt one is
    // a different transfer: it is checked against the owner directive again,
    // after approval and before the claim, so a refused destination is never
    // recorded as paid.
    try {
      await ownerCheck({ batch });
      console.log('✅ Owner directive validated after the re-plan');
    } catch (error) {
      console.error('❌ Owner directive violation:', error.message);
      throw error;
    }
    console.log(`📦 Re-planned batch: ${batch.batch_id} (attempt ${replannedAttempt}, ${totalAmount.toFixed(2)} ${batch.currency})`);
  }

  // Step 6: Persist the claim. From here on the provider may hold a payout and
  // a restart must not send it again; this file is the only memory of that, so
  // it is flushed before the rail is called, with the rows and amount this
  // re-check left.
  const claim = claimPayoutBatch(process.cwd(), {
    batch_id: batch.batch_id,
    batch_key: batch.batch_key,
    attempt: batch.batch_attempt,
    rail,
    revenue_event_ids: batch.revenue_event_ids,
    amount: totalAmount,
    currency: batch.currency,
    // The day's aggregate cap counts only what the daemon approved by itself;
    // a transfer a human approved is their decision, not this budget's.
    approval: 'auto',
    // The cycle this approval was made in, so the per-cycle cap can be rebuilt
    // from the store when a restart joins the same cycle.
    cycle_id: state.cycleId ?? undefined
  });
  if (!claim.claimed) {
    noteClaimWriteRefusal(claim, { phase: 'claim', batch_id: batch.batch_id, rail });
    const detail = claim.reason === 'already_claimed'
      ? `batch ${claim.existing?.batch_id ?? batch.batch_id} already claims these rows`
      : (claim.error ?? claim.reason);
    throw new Error(`PAYOUT_CLAIM_REFUSED: ${claim.reason}${detail ? ` (${detail})` : ''}`);
  }

  // The budget is spent by the amount this claim actually covers — after the
  // re-plan — because that is the money about to move. Recording the scanned
  // gross here published an approved total larger than any claim agreed with,
  // so the budget looked spent when it was not. A claim is the record of the
  // approval, so this runs only once the claim exists: a refused claim or a
  // re-plan that drops every row spends nothing.
  state.recordAutoApproval(batch.currency, totalAmount, claim.claim?.claimed_at ?? null);

  // Step 7: Execute settlement
  let executionResult;
  try {
    executionResult = await executeSettlement(rail, batch);
  } catch (error) {
    // The request may have reached the provider before it failed here. The
    // claim stays open with the error, so the next cycle refuses a retry.
    noteClaimWriteRefusal(
      recordPayoutOutcome(process.cwd(), batch.batch_id, { error: String(error?.message ?? error) }),
      { phase: 'execution', batch_id: batch.batch_id, rail }
    );
    throw error;
  }
  noteClaimWriteRefusal(
    recordPayoutOutcome(process.cwd(), batch.batch_id, {
      status: PAYOUT_CLAIM_EXECUTED,
      execution: executionResult
    }),
    { phase: 'execution', batch_id: batch.batch_id, rail }
  );

  // Step 8: Mark events as settled. A claim closes only once every row it paid
  // is marked; a row that could not be updated keeps the claim open, so the
  // next cycle completes the marks instead of paying again.
  const unmarked = await markEventsSettled(validEvents, batch.batch_id, executionResult);
  noteClaimWriteRefusal(
    recordPayoutOutcome(process.cwd(), batch.batch_id, unmarked.length
      ? { status: PAYOUT_CLAIM_EXECUTED, error: `rows left unmarked: ${unmarked.join(', ')}` }
      : { status: PAYOUT_CLAIM_CLOSED, error: null }),
    { phase: 'execution', batch_id: batch.batch_id, rail }
  );

  if (executionResult?.method === 'manual_csv') {
    console.log(`🗂️ Exported ${validEvents.length} events via ${rail}; awaiting the manual transfer`);
  } else {
    state.markSettlement(totalAmount);
    console.log(`✅ Settled ${validEvents.length} events via ${rail}`);
  }
}

// ============================================================================
// PAYOUT EXECUTION
// ============================================================================

/**
 * Creates a payout batch in the ledger.
 *
 * `currency` is the currency the caller grouped for. When it is given it is
 * the batch currency and every row is checked against it, so a row that
 * changed or was misread between grouping and here cannot be re-labelled; a
 * caller that omits it gets the rows' single currency, checked the same way.
 */
async function createPayoutBatch(rail, events, { attempt = 0, currency = null } = {}) {
  // One transfer pays one currency. Summing across currencies would add
  // amounts that are not comparable and then send the total under whichever
  // currency happened to be first in the batch.
  const declared = normalizeCurrency(currency);
  const currencies = [...new Set(events.map(event => normalizeCurrency(event.currency)).filter(Boolean))];
  if (!declared && currencies.length !== 1) {
    throw new Error(
      `MIXED_CURRENCY_BATCH: ${rail} batch carries ${currencies.join(', ') || 'no'} currency; a transfer pays exactly one`
    );
  }
  const batchCurrency = declared || currencies[0];

  // Both records that can name a currency must be the batch currency. Checked
  // here as well as at grouping so a caller that does not come through
  // groupEventsByRail cannot bypass it.
  for (const event of events) {
    const mismatch = currencyMismatch(event, batchCurrency);
    if (mismatch) {
      throw new Error(`CURRENCY_MISMATCH: ${event.id} cannot be paid as ${batchCurrency}: ${mismatch}`);
    }
  }

  const totalAmount = events.reduce((sum, e) => sum + payoutAmount(e), 0);

  const batch = {
    batch_id: computeBatchId(rail, events, { attempt }),
    // The attempt-0 id: the key every attempt of these rows shares, so a
    // released attempt can be counted and the next one numbered.
    batch_key: computeBatchId(rail, events),
    batch_attempt: attempt,
    rail,
    total_amount: totalAmount,
    currency: batchCurrency,
    status: 'pending_approval',
    revenue_event_ids: events.map(e => e.id),
    items: events.map(e => ({
      ...generateOwnerPayoutConfig(payoutAmount(e), batchCurrency),
      sender_item_id: e.id
    })),
    created_at: new Date().toISOString(),
    owner_directive_enforced: true
  };

  // Validate all destinations
  for (const item of batch.items) {
    enforceOwnerDirective({ payout: { beneficiary: item.receiver || item.recipient } });
  }

  console.log(`📝 Created batch object:`, {
    id: batch.batch_id,
    events: batch.revenue_event_ids.length,
    amount: totalAmount,
    currency: batchCurrency
  });

  // NOTE: We don't have a specific PayoutBatch entity in Base44 setup yet based on previous files.
  // We usually store this state in the RevenueEvent itself (payout_batch_id) or a local JSON.
  // For now, we'll return the object and rely on marking events.

  return batch;
}

/**
 * Approves a payout batch
 */
async function approveBatch(batchId) {
  console.log(`✅ Approving batch: ${batchId}`);
  // If we had a PayoutBatch entity, we would update it here.
  return true;
}

/**
 * Executes settlement on the payment rail
 */
async function executeSettlement(rail, batch) {
  // Single choke point for all rails: a stop that lands after approval still
  // refuses to move money.
  if (state.emergencyStopped) {
    throw new Error('EMERGENCY_STOP: settlement halted before execution');
  }
  console.log(`🚀 Executing ${rail} settlement...`);

  switch (rail) {
    case 'PAYPAL':
      return await executePayPalSettlement(batch);

    case 'BANK_WIRE':
      return await executeBankWireSettlement(batch);

    case 'PAYONEER':
      return await executePayoneerSettlement(batch);

    default:
      throw new Error(`Unsupported rail: ${rail}`);
  }
}

/**
 * PayPal Payout execution
 */
async function executePayPalSettlement(batch) {
  console.log('💳 Executing PayPal payout...');

  const items = batch.items.map(item => ({
    recipient_type: item.recipient_type,
    amount: { value: Number(item.amount).toFixed(2), currency: item.currency },
    receiver: item.recipient, // Ensure this matches generateOwnerPayoutConfig output
    note: item.note,
    sender_item_id: item.sender_item_id
  }));

  try {
    const payout = await createPayPalPayoutBatch({
      senderBatchId: batch.batch_id,
      items,
      emailSubject: "Owner Revenue Settlement",
      emailMessage: "Autonomous settlement of verified revenue."
    });

    console.log(`✅ PayPal payout submitted! Batch ID: ${payout.batch_header.payout_batch_id}`);
    return { provider_batch_id: payout.batch_header.payout_batch_id };
  } catch (e) {
    console.error(`❌ PayPal Payout Failed: ${e.message}`);
    throw e;
  }
}

/**
 * Writes a manual payout instruction where the operator expects it, creating
 * the directory. A fresh checkout has no `exports/`, and the Payoneer rail used
 * to throw there — after its payout claim was written, which withheld the rows
 * until an operator intervened.
 */
function writeExportInstruction(filename, content) {
  const exportDir = path.resolve(process.cwd(), 'exports');
  fs.mkdirSync(exportDir, { recursive: true });
  const filePath = path.join(exportDir, filename);
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

/**
 * Bank Wire execution (generates CSV for manual upload)
 */
async function executeBankWireSettlement(batch) {
  console.log('🏦 Generating Bank Wire CSV...');

  const filename = `bank_wire_${batch.batch_id}.csv`;
  const filePath = writeExportInstruction(filename, generateBankWireCSV(batch));

  console.log(`✅ Bank Wire CSV generated: ${filePath}`);

  return { export_filename: filename, method: 'manual_csv' };
}

/**
 * Payoneer execution (generates CSV for manual upload)
 */
async function executePayoneerSettlement(batch) {
  console.log('💼 Generating Payoneer CSV...');

  const filename = `payoneer_${batch.batch_id}.csv`;
  const filePath = writeExportInstruction(filename, generatePayoneerCSV(batch));

  console.log(`✅ Payoneer CSV generated: ${filePath}`);

  return { export_filename: filename, method: 'manual_csv' };
}

// ============================================================================
// CSV GENERATION
// ============================================================================

// The payee column is the destination the selection built for the item, never a
// registry constant: the rail and the payee are then chosen together, and a
// re-identified account cannot be paid at an id the selection did not return.
function generateBankWireCSV(batch) {
  const headers = 'Beneficiary RIB,Amount,Currency,Reference,Date';
  const rows = batch.items.map(item =>
    `${item.recipient},${item.amount},${item.currency},${item.sender_item_id},${new Date().toISOString()}`
  );
  return [headers, ...rows].join('\n');
}

function generatePayoneerCSV(batch) {
  const headers = 'Account ID,Amount,Currency,Description,Reference';
  const rows = batch.items.map(item =>
    `${item.recipient},${item.amount},${item.currency},${item.note},${item.sender_item_id}`
  );
  return [headers, ...rows].join('\n');
}

// ============================================================================
// MANUAL CSV CONFIRMATION
// ============================================================================

/** A row some other step already recorded as paid. */
function rowPaidOut(row) {
  return row?.settled === true || row?.paid_out === true || row?.status === 'paid_out';
}

/**
 * The second half of a manual CSV payout.
 *
 * A CSV batch ends at `export_ready`: the file is an instruction to a human, so
 * the daemon cannot know the transfer happened. Nothing used to move a row past
 * that state, which left exported revenue permanently unconfirmed and its batch
 * unpayable in any record. The operator who uploaded the file says so, and this
 * step records it: the batch's rows become `paid_out`, and the batch is stamped
 * as paid in the claim store.
 *
 * It refuses a batch that is not an export (another method paid it already), an
 * open claim with no recorded CSV execution (its money may still be on its way)
 * and one closed as never sent (there is no payment to record), and it verifies
 * every row before writing any — a row it cannot prove belongs to this batch
 * leaves the ledger untouched.
 *
 * An open claim that did record its CSV export is the state a crash leaves
 * between writing the file and closing the claim. Its rows are still
 * `export_ready` and the file the operator uploaded is on disk, so the
 * confirmation is accepted for that state — otherwise a batch that was really
 * paid could never be recorded as paid.
 */
async function confirmExportedBatch(batchId, { by = 'operator', note = null } = {}) {
  const store = readPayoutClaims(process.cwd());
  if (store.error) throw new Error(`PAYOUT_CLAIM_STORE_UNREADABLE: ${store.error}`);
  if (claimStoreUnwritable(store)) {
    throw new Error(
      `PAYOUT_CLAIM_STORE_MALFORMED: ${claimStoreProblemText(store.integrity)}; ${claimStoreBackupText()}; ` +
      'refusing to confirm a batch from a store this code cannot read cleanly'
    );
  }

  const id = String(batchId ?? '').trim();
  const claim = store.claims.find(record => String(record?.batch_id ?? '') === id);
  if (!claim) throw new Error(`PAYOUT_BATCH_UNKNOWN: no payout claim records batch ${id || '(none given)'}`);
  // An open claim means money may still be on its way, and it stays open until
  // the provider is reconciled — except for the one state a crash leaves: the
  // CSV export was executed and recorded, its file is on disk, but the claim
  // was never closed. There the export is the evidence, and refusing it left a
  // paid batch unpayable in any record.
  const open = openPayoutClaims([claim]).length > 0;
  const exportedButOpen = open &&
    claim.status === PAYOUT_CLAIM_EXECUTED &&
    claim.execution?.method === 'manual_csv';
  if (open && !exportedButOpen) {
    throw new Error(`PAYOUT_BATCH_UNRESOLVED: batch ${id} is still ${claim.status}; close its payout before confirming one`);
  }
  if (exportedButOpen) {
    const exportFile = path.join(
      path.resolve(process.cwd(), 'exports'),
      String(claim.execution?.export_filename ?? '')
    );
    if (!claim.execution?.export_filename || !fs.existsSync(exportFile)) {
      throw new Error(
        `PAYOUT_BATCH_EXPORT_MISSING: batch ${id} recorded an export as ` +
        `${claim.execution?.export_filename ?? 'an unnamed file'}, but ${exportFile} is not there; ` +
        'confirm a payment only against the file that was uploaded'
      );
    }
  }
  if (claim.resolution?.outcome === 'not_sent') {
    throw new Error(`PAYOUT_BATCH_NEVER_SENT: batch ${id} was closed as never sent, so there is no payment to confirm`);
  }
  // Only a CSV rail leaves rows at `export_ready` for a human to pay. A claim
  // another method paid is already settled by the rail that reported it, so an
  // operator's word must not overwrite that provenance.
  if (claim.execution?.method !== 'manual_csv') {
    throw new Error(
      `PAYOUT_BATCH_NOT_EXPORTED: batch ${id} was paid by ${claim.execution?.method ?? 'no recorded method'}, ` +
      'not exported as a CSV; only an exported batch is confirmed by hand'
    );
  }

  const base44 = await buildBase44Client();
  const revenueConfig = getRevenueConfigFromEnv();
  const revenueEntity = base44.asServiceRole.entities[revenueConfig.entityName];

  // Read every row before writing any of them. A batch that cannot be
  // confirmed whole is left whole, so a refusal never leaves a half-marked
  // batch behind for a retry to interpret.
  const rows = [];
  const refused = [];
  for (const rowId of (claim.revenue_event_ids ?? []).map(String)) {
    let row;
    try {
      const found = await revenueEntity.filter({ id: rowId }, '-created_date', 1, 0);
      row = Array.isArray(found) ? found[0] : null;
    } catch (error) {
      refused.push(`${rowId} (the ledger could not be read: ${error?.message ?? error})`);
      continue;
    }

    if (!row) {
      refused.push(`${rowId} (no longer in the ledger)`);
      continue;
    }
    // Ownership comes first: another batch's row is not evidence for this one,
    // even when it is already paid.
    if (String(row.payout_batch_id ?? '') !== id) {
      refused.push(`${rowId} (its payout batch is ${row.payout_batch_id ?? 'unrecorded'})`);
      continue;
    }
    if (!rowPaidOut(row) && row.status !== 'export_ready') {
      refused.push(`${rowId} (status ${row.status ?? 'unknown'}, not exported)`);
      continue;
    }
    rows.push(row);
  }

  if (refused.length > 0) {
    throw new Error(
      `PAYOUT_BATCH_UNCONFIRMED: batch ${id} was not confirmed and no row was marked: ${refused.join(', ')}`
    );
  }

  const confirmed = [];
  const alreadyPaid = [];
  for (const row of rows) {
    if (rowPaidOut(row)) {
      alreadyPaid.push(row.id);
      continue;
    }

    const at = new Date().toISOString();
    try {
      await revenueEntity.update(row.id, {
        ...row,
        status: 'paid_out',
        settled: true,
        paid_out: true,
        settled_at: at,
        confirmed_at: at,
        confirmed_by: by,
        settlement_details: {
          ...(row.settlement_details ?? {}),
          method: row.settlement_details?.method ?? 'manual_csv',
          paid_confirmed_by: by,
          paid_confirmed_at: at,
          ...(note ? { paid_confirmation_note: note } : {})
        }
      });
      confirmed.push(row.id);
    } catch (error) {
      // Some rows are already paid_out and the batch is not recorded as paid;
      // confirming it again skips them and finishes the rest.
      throw new Error(
        `PAYOUT_BATCH_PARTLY_CONFIRMED: batch ${id} marked ${confirmed.join(', ') || 'no row'} paid_out, but ` +
        `${row.id} could not be (${error?.message ?? error}); the batch is not recorded as paid — ` +
        'confirm it again to finish'
      );
    }
  }

  // An open claim still holds its rows. They are paid now, so it is closed with
  // the execution it recorded, which is what makes the confirmation below
  // legal for a claim a crash left open.
  if (open) {
    const closed = recordPayoutOutcome(process.cwd(), id, {
      status: PAYOUT_CLAIM_CLOSED,
      execution: claim.execution
    });
    if (!closed.recorded) {
      throw new Error(
        `PAYOUT_CONFIRMATION_NOT_RECORDED: batch ${id} marked its rows paid_out but the claim could not be closed ` +
        `(${closed.reason ?? 'unknown reason'}); confirm it again to finish`
      );
    }
  }

  const recorded = confirmPayoutBatch(process.cwd(), id, { by, note });
  if (!recorded.confirmed && recorded.reason !== 'already_confirmed') {
    throw new Error(`PAYOUT_CONFIRMATION_NOT_RECORDED: ${recorded.reason}${recorded.error ? ` (${recorded.error})` : ''}`);
  }

  return {
    batch_id: id,
    rail: claim.rail,
    confirmed,
    already_paid: alreadyPaid,
    claim: recorded.claim ?? claim
  };
}

/**
 * Give a never-sent batch's exported rows back to the settlement selector.
 *
 * A CSV row leaves the daemon at `export_ready`, and the selector only takes
 * `VERIFIED` rows that are neither settled, paid nor claimed. Closing a claim
 * alone therefore left its revenue unpayable for good. This clears exactly the
 * marks the export wrote — status, `settled`, `paid_out`, `payout_batch_id`,
 * `exported_at` — and records which batch released the row. The provider proof
 * is left untouched: it is the same money, to be selected again.
 *
 * Every row is checked before any is written, so a batch that cannot be
 * released whole is left whole. A row that is settled or paid_out refuses the
 * release, because closing a claim must never un-pay money the ledger recorded,
 * and so does a row another batch owns.
 *
 * Ordering: the claim is closed first, then the rows are written. Reconciliation
 * only reads open claims, so it can never meet a released row under a claim it
 * still thinks is in flight; and a released row is `VERIFIED` rather than
 * `export_ready` or settled, so `revenueRowAccountedFor` is false for it and no
 * reconciliation can mistake the batch for paid. A release interrupted between
 * the close and the writes is finished by running the same command again: rows
 * already back are counted as payable, not refused.
 *
 * A CSV batch closes its own claim as soon as the file is written, so the state
 * an operator actually resolves is usually closed and awaiting confirmation,
 * not open. Refusing it left a batch everyone knew was never sent permanently
 * unpaid. That state is releasable under the same evidence a confirmation uses:
 * the recorded export must still be on disk, because without it there is no
 * export to release. The not-sent resolution is stamped on that closed claim, so
 * it leaves the awaiting-confirmation queue and can never later be confirmed as
 * paid.
 */
async function resolveExportedBatch(batchId, { by = 'operator', note = null } = {}) {
  const store = readPayoutClaims(process.cwd());
  if (store.error) throw new Error(`PAYOUT_CLAIM_STORE_UNREADABLE: ${store.error}`);
  if (claimStoreUnwritable(store)) {
    throw new Error(
      `PAYOUT_CLAIM_STORE_MALFORMED: ${claimStoreProblemText(store.integrity)}; ${claimStoreBackupText()}; ` +
      'refusing to release a batch from a store this code cannot read cleanly'
    );
  }

  const id = String(batchId ?? '').trim();
  const claim = store.claims.find(record => String(record?.batch_id ?? '') === id);
  if (!claim) throw new Error(`PAYOUT_BATCH_UNKNOWN: no payout claim records batch ${id || '(none given)'}`);
  if (claim.resolution?.outcome === 'paid') {
    throw new Error(`PAYOUT_BATCH_ALREADY_PAID: batch ${id} was confirmed paid; a not-sent resolution cannot un-pay it`);
  }
  const wasOpen = openPayoutClaims([claim]).length > 0;
  // A CSV export closes its claim when the file is written, so "closed with no
  // outcome yet" is the normal state of a batch whose fate nobody has recorded.
  const awaitingConfirmation = !wasOpen &&
    claim.status === PAYOUT_CLAIM_CLOSED &&
    !claim.resolution &&
    claim.execution?.method === 'manual_csv';
  if (!wasOpen && claim.resolution?.outcome !== 'not_sent' && !awaitingConfirmation) {
    throw new Error(`PAYOUT_BATCH_NOT_RELEASABLE: batch ${id} was closed as ${claim.resolution?.outcome ?? 'unknown'}`);
  }
  if (awaitingConfirmation) {
    const exportFile = path.join(
      path.resolve(process.cwd(), 'exports'),
      String(claim.execution?.export_filename ?? '')
    );
    if (!claim.execution?.export_filename || !fs.existsSync(exportFile)) {
      throw new Error(
        `PAYOUT_BATCH_EXPORT_MISSING: batch ${id} recorded an export as ` +
        `${claim.execution?.export_filename ?? 'an unnamed file'}, but ${exportFile} is not there; ` +
        'release a batch only against the export file that was written'
      );
    }
  }

  const base44 = await buildBase44Client();
  const revenueEntity = base44.asServiceRole.entities[getRevenueConfigFromEnv().entityName];

  const rows = [];
  const alreadyPayable = [];
  const refused = [];
  for (const rowId of (claim.revenue_event_ids ?? []).map(String)) {
    let row;
    try {
      const found = await revenueEntity.filter({ id: rowId }, '-created_date', 1, 0);
      row = Array.isArray(found) ? found[0] : null;
    } catch (error) {
      refused.push(`${rowId} (the ledger could not be read: ${error?.message ?? error})`);
      continue;
    }

    if (!row) {
      refused.push(`${rowId} (no longer in the ledger)`);
      continue;
    }
    // A row already back in the queue is the second run of this command, not a
    // failure: a release interrupted after a write has to be finishable.
    if (row.status === 'VERIFIED' && !rowPaidOut(row) && !row.payout_batch_id) {
      alreadyPayable.push(row.id);
      continue;
    }
    if (rowPaidOut(row)) {
      refused.push(`${rowId} (already paid; a not-sent resolution cannot un-pay it)`);
      continue;
    }
    if (String(row.payout_batch_id ?? '') !== id) {
      refused.push(`${rowId} (its payout batch is ${row.payout_batch_id ?? 'unrecorded'})`);
      continue;
    }
    if (row.status !== 'export_ready') {
      refused.push(`${rowId} (status ${row.status ?? 'unknown'}, not an export)`);
      continue;
    }
    rows.push(row);
  }

  if (refused.length > 0) {
    throw new Error(
      `PAYOUT_ROWS_NOT_RELEASED: batch ${id} was not released and no row was changed: ${refused.join(', ')}`
    );
  }

  let closed = claim;
  if (wasOpen || awaitingConfirmation) {
    const resolved = resolvePayoutClaim(process.cwd(), id, {
      note,
      resolvedBy: by,
      ...(awaitingConfirmation ? { fromAwaitingConfirmation: true } : {})
    });
    if (!resolved.resolved) {
      throw new Error(`PAYOUT_CLAIM_NOT_CLOSED: ${resolved.reason}${resolved.error ? ` (${resolved.error})` : ''}`);
    }
    closed = resolved.claim;
  }

  const released = [];
  for (const row of rows) {
    const at = new Date().toISOString();
    try {
      await revenueEntity.update(row.id, {
        ...row,
        status: 'VERIFIED',
        settled: false,
        paid_out: false,
        payout_batch_id: null,
        exported_at: null,
        export_released_at: at,
        export_released_batch_id: id,
        export_release_reason: 'claim closed as never sent',
        settlement_details: {
          ...(row.settlement_details ?? {}),
          export_released_at: at,
          export_released_batch_id: id
        }
      });
      released.push(row.id);
    } catch (error) {
      throw new Error(
        `PAYOUT_ROWS_PARTLY_RELEASED: batch ${id} is closed as never sent and returned ${released.join(', ') || 'no row'} to the queue, ` +
        `but ${row.id} could not be (${error?.message ?? error}); run --resolve-claim ${id} again to finish`
      );
    }
  }

  return {
    batch_id: id,
    released,
    already_payable: alreadyPayable,
    already_closed: !wasOpen,
    was_awaiting_confirmation: awaitingConfirmation,
    claim: closed
  };
}

// ============================================================================
// STATE UPDATES
// ============================================================================

/**
 * Marks events as settled in the ledger
 */
async function markEventsSettled(events, batchId, executionResult) {
  // A CSV is an instruction to a human, not a payment: the row may never be
  // uploaded, and marking it settled would hide money that never left.
  const manualCsv = executionResult?.method === 'manual_csv';
  if (!manualCsv && !executionResult?.provider_batch_id) {
    throw new Error(`SETTLEMENT_UNCONFIRMED: no provider batch id for ${batchId}; events left unsettled`);
  }

  console.log(manualCsv
    ? `📝 Marking ${events.length} events as exported (not settled)`
    : `📝 Marking ${events.length} events as settled`);

  const base44 = await buildBase44Client();
  const revenueConfig = getRevenueConfigFromEnv();
  const revenueEntity = base44.asServiceRole.entities[revenueConfig.entityName];
  const unmarked = [];

  for (const event of events) {
    // `payout_amount` is how this batch was priced, not a column of the ledger:
    // the row keeps the gross capture its reversal rows are netted against.
    const { payout_amount: netAmount, ...row } = event;
    try {
      await revenueEntity.update(row.id, {
        ...row,
        status: manualCsv ? 'export_ready' : 'paid_out',
        settled: manualCsv ? false : true,
        ...(manualCsv
          ? { exported_at: new Date().toISOString() }
          : { settled_at: new Date().toISOString() }),
        payout_batch_id: batchId,
        settlement_details: {
          ...(executionResult ?? {}),
          ...(netAmount !== undefined
            ? { gross_amount: Number(row.amount), net_amount: Number(netAmount) }
            : {})
        }
      });
      console.log(`  ${manualCsv ? 'Exported' : 'Settled'} ${event.id}.`);
    } catch (e) {
      console.error(`  ❌ Failed to update ${event.id}: ${e.message}`);
      unmarked.push(event.id);
    }
  }
  return unmarked;
}

// ============================================================================
// MONITORING & HEALTH
// ============================================================================

/**
 * The auto-approval budget this daemon is working against, per currency.
 *
 * The figures are the ones `aggregateApprovalHold` compares, not a second
 * accounting: `cycle` is what the cycle in progress (or the one that just
 * ended) approved by itself — including what its claims already carried if
 * this process joined the cycle after a restart — `day` is the day's total plus
 * what this process approved whose claim is dated that day, and both caps are
 * the currency's current
 * ones — the same functions the cap calls. `remaining` is never negative: a cap
 * below today's approvals (a lowered setting on a restart) has no room left,
 * and how far a batch would go over is its own amount in the hold line.
 *
 * The currencies are those an owner account is declared to receive, which is
 * the set the daemon can auto-approve at all; one without a ceiling shows
 * cap 0, since it approves none of that currency on its own authority.
 */
function autoApprovalBudget() {
  const currencies = new Set();
  for (const account of Object.values(OWNER_ACCOUNTS)) {
    for (const code of accountCurrencies(account)) currencies.add(code);
  }

  const figure = (currency, kind, approved) => {
    const cap = getAggregateApprovalCap(kind, currency);
    return {
      approved,
      cap,
      // Amounts are decimal money, so a plain subtraction can leave 80.999…;
      // report the room an operator can compare with a batch amount.
      remaining: Number(Math.max(0, cap - approved).toFixed(6))
    };
  };

  return [...currencies].sort().map(currency => ({
    currency,
    cycle: figure(currency, 'cycle', state.approvedThisCycle(currency)),
    day: figure(currency, 'day', state.approvedToday(currency))
  }));
}

/**
 * The last claim-store write this process was refused because the store parsed
 * but is malformed, or null.
 *
 * The writers refuse such a store (`claim_store_malformed`) instead of
 * rewriting it, which stops a payout at the claim step. That refusal otherwise
 * reached only this process's console, so it is kept here for health to publish
 * — an operator or the audit should not have to read stderr to learn that
 * settlement stopped.
 */
let claimWriteRefusal = null;

/**
 * Refuses a rail batch before it is built and approved when its claim could not
 * be written.
 *
 * The claim is written after approval, so an unwritable store used to let the
 * daemon approve a batch — and a CSV rail would have exported the file it
 * instructs an operator to upload — only to fail at the claim and leave that
 * approval with no claim to record it. Nothing about the batch may exist before
 * the store can take the claim: no batch, no approval, no export. A malformed
 * store is also published through `noteClaimWriteRefusal()` so health and the
 * audit see a live refusal instead of only this process's stderr.
 */
function assertClaimStoreWritable(rail) {
  const preflight = preflightPayoutClaimStore(process.cwd());
  if (preflight.writable) return;
  noteClaimWriteRefusal(preflight, { phase: 'preflight', rail });
  const detail = preflight.reason === 'claim_store_malformed'
    ? `it is malformed (${claimStoreProblemText(preflight.integrity)})`
    : preflight.reason === 'claim_store_locked'
      ? 'another writer holds its lock'
      : (preflight.error ?? preflight.reason);
  throw new Error(
    `PAYOUT_CLAIM_STORE_UNWRITABLE: ${rail} batch stopped before it was built or approved; ` +
    `the claim store ${preflight.path} cannot be written: ${detail}` +
    (preflight.reason === 'claim_store_malformed' ? `; ${claimStoreBackupText()}` : '')
  );
}

/**
 * The attempt already released for these rows, or a refusal when the store
 * cannot say.
 *
 * `releasedPayoutAttempts()` returns null for a store that cannot be read and
 * for one that parsed but is malformed. Treating either as "no attempts
 * released" would rebuild attempt 0 and reuse a batch id the store may already
 * hold, so the batch stops here instead.
 */
function releasedAttemptForBatch(rail, baseBatchId) {
  const attempt = releasedPayoutAttempts(process.cwd(), baseBatchId);
  if (attempt !== null) return attempt;
  throw new Error(
    `PAYOUT_CLAIM_STORE_UNWRITABLE: ${rail} batch stopped before it was built or approved; ` +
    'the claim store cannot be read or is malformed, so the attempts already released for these rows are unknown' +
    `; ${claimStoreBackupText()}`
  );
}

/** Records a malformed-store refusal from any claim writer. */
function noteClaimWriteRefusal(result, context = {}) {
  if (result?.reason !== 'claim_store_malformed') return false;
  claimWriteRefusal = {
    at: new Date().toISOString(),
    reason: result.reason,
    phase: context.phase ?? null,
    batch_id: context.batch_id ?? null,
    rail: context.rail ?? null,
    problems: Array.isArray(result.integrity) ? result.integrity : []
  };
  return true;
}

/**
 * The refusal while it is still true, and null once the store is writable
 * again: a repaired store must not leave a permanent finding behind, and a
 * refusal this process remembered says nothing about the store as it is now.
 */
function currentClaimWriteRefusal() {
  if (!claimWriteRefusal) return null;
  const store = readPayoutClaims(process.cwd());
  const malformed = Boolean(store.error) || (Array.isArray(store.integrity) && store.integrity.length > 0);
  if (!malformed) {
    claimWriteRefusal = null;
    return null;
  }
  // The path is part of the refusal: the audit reads it from the snapshot and
  // must not have to guess which store the daemon was refused on.
  return { ...claimWriteRefusal, path: store.path };
}

/**
 * Returns daemon health status
 */
export function getDaemonHealth() {
  // A claim still open is money that may be on its way: it belongs in health,
  // not only in a log line an operator has to be watching.
  const claims = readPayoutClaims(process.cwd());
  return {
    ...state.getStatus(),
    config: CONFIG,
    payout_claims: {
      path: claims.path,
      error: claims.error,
      // A parsed store that is not a valid one: the writers refuse to rewrite
      // it, so this is why a payout stopped at the claim step.
      integrity: Array.isArray(claims.integrity) ? claims.integrity : null,
      writable: !claims.error && !(Array.isArray(claims.integrity) && claims.integrity.length > 0),
      // The last refusal while the store is still unwritable, cleared once it
      // is repaired, so health names a live refusal rather than an old one.
      last_write_refusal: currentClaimWriteRefusal(),
      // Where the store lives, and whether a production host would pay from it.
      // The same assessment the cycle's gate refuses on, so health cannot call
      // a store durable that settlement just refused.
      storage: payoutClaimStoreStorageReport(assessPayoutClaimStoreStorage({ root: process.cwd() })),
      open: openPayoutClaims(claims.claims).map(claim => ({
        batch_id: claim.batch_id,
        rail: claim.rail,
        status: claim.status,
        revenue_event_ids: claim.revenue_event_ids ?? [],
        amount: claim.amount,
        currency: claim.currency,
        claimed_at: claim.claimed_at,
        error: claim.error ?? null
      })),
      // Exported batches nobody has confirmed are the operator's queue: they
      // are paid only once someone says the file was uploaded. The audit ages
      // the same list, so both agree on what is waiting.
      awaiting_confirmation: exportedClaimsAwaitingConfirmation(claims.claims)
        .map(claim => ({
          batch_id: claim.batch_id,
          rail: claim.rail,
          amount: claim.amount,
          currency: claim.currency,
          export_filename: claim.execution?.export_filename ?? null,
          exported_at: claim.closed_at
        }))
    },
    // Revenue this cycle deliberately did not settle: a row with no payable
    // account, a currency the row and its proof disagree about, or a batch
    // waiting for approval. The same set is written to the settlement log, so
    // the audit raises it on a host where nobody reads the daemon's console.
    held_revenue: state.heldRecords().map(record => ({
      key: record.key,
      revenue_event_id: record.revenue_event_id ?? null,
      batch_id: record.batch_id ?? null,
      rail: record.rail ?? null,
      amount: record.amount ?? null,
      currency: record.currency ?? null,
      reason: record.reason ?? null,
      detail: record.detail ?? null,
      rows: record.rows ?? []
    })),
    // What the daemon may still approve by itself, per currency, before the
    // aggregate caps hold a batch. The same figures the cap compares.
    auto_approval_budget: autoApprovalBudget(),
    owner_accounts: Object.keys(OWNER_ACCOUNTS).map(key => ({
      type: key,
      enabled: OWNER_ACCOUNTS[key].enabled,
      priority: OWNER_ACCOUNTS[key].priority
    }))
  };
}

/**
 * Publishes the auto-approval budget to disk at the end of a cycle that read
 * the day's claims, which is when the figures are actually known.
 *
 * The figures only existed in `getDaemonHealth()`, which needs this process, so
 * neither an operator watching a running daemon nor the payout sentinel (which
 * runs on the settlement host, not inside the daemon) could see the budget
 * until a batch was held. This writes the same figures — the same functions and
 * the same caps the hold compares — to `settlementHealthPath()`.
 *
 * `at` is part of the data: the file is only as fresh as the last cycle that
 * got as far as reading the day's claims, and a reader must treat an old one as
 * stale rather than as a clean budget. A snapshot that cannot be written is
 * reported to stderr and to health, and never thrown: a cycle that may already
 * have paid must not fail over its own observability.
 */
function writeDaemonHealth() {
  const file = settlementHealthPath();
  const snapshot = {
    at: new Date().toISOString(),
    pid: process.pid,
    // What the daemon promises a reader: past this, no cycle has refreshed the
    // file, so the budget in it is not the current one. Six check intervals
    // cover a slow batch; the hour floor keeps a tight interval from calling a
    // daemon that is still mid-cycle dead.
    stale_after_ms: Math.max(6 * CONFIG.CHECK_INTERVAL_MS, 60 * 60 * 1000),
    // Which cycle the cycle figures belong to, so the audit can rebuild them
    // from the claims stamped with the same id.
    cycle_id: state.cycleId,
    epoch: state.cycleEpoch,
    fence: state.cycleEpoch,
    fencing_token: state.cycleEpoch,
    fencingToken: state.cycleEpoch,
    generation: state.cycleEpoch,
    cycle_epoch: state.cycleEpoch,
    token: state.cycleEpoch,
    fence_token: state.cycleEpoch,
    // When the cycle's window started: the audit counts the claims written
    // since then, which is how a rebuilt cycle owns its earlier approvals.
    cycle_started_at: state.cycleStartedAt,
    // A record rebuilt from the claims is named here, because the repair is a
    // finding and not something the next cycle's snapshot repeats.
    cycle_rebuilt_at: state.cycleRebuilt?.at ?? null,
    cycle_rebuilt_because: state.cycleRebuilt?.because ?? null,
    // The UTC date the day figures count, so the audit rebuilds them from the
    // same day rather than from this snapshot's `at` (which can fall on the
    // other side of midnight).
    day: state.budgetDay,
    auto_approval_budget: autoApprovalBudget(),
    // Where this cycle measured the claim store to live, so an operator reading
    // the file sees a store that will refuse (or is being paid with a warning)
    // without the daemon's stderr. A cycle the gate blocks publishes nothing at
    // all, so this is the class of the last cycle that got this far; the audit
    // measures the current one itself.
    payout_claim_store: payoutClaimStoreStorageReport(
      assessPayoutClaimStoreStorage({ root: process.cwd() })
    ),
    // A claim write this cycle was refused because the store is malformed, so
    // the audit reports settlement stopped without the daemon's console. Null
    // once the store is writable again, so a repair closes the signal.
    payout_claim_write_refusal: currentClaimWriteRefusal(),
    // A cap this process cannot use is not only a startup line: it is
    // published so the audit raises it where nobody is watching the daemon's
    // console.
    aggregate_approval_cap_issues: aggregateApprovalCapIssues(process.env)
  };
  try {
    writeJsonPlainAtomic(file, snapshot);
  } catch (error) {
    const message =
      `the auto-approval budget could not be written to ${file} ` +
      `(${error?.message ?? error}); a reader of that file sees the previous cycle`;
    console.error(`❌ ${message}`);
    state.addError(new Error(message));
  }
}

/**
 * Emergency stop - halts all settlements
 */
export function emergencyStop({ reason = 'emergencyStop() called', by = 'daemon' } = {}) {
  console.log('🚨 EMERGENCY STOP ACTIVATED');
  state.emergencyStopped = true;
  state.running = false;
  // Persist before anything else can be attempted: the in-memory latch only
  // protects this process, and the restart is the case a stop exists for.
  const latched = latchEmergencyStop(process.cwd(), { reason, by });
  if (!latched.stopped) {
    const message = `the emergency stop could not be persisted (${latched.error}); a restart would clear it`;
    process.stderr.write(`FINDING SETTLEMENT_EMERGENCY_STOP_UNWRITTEN [critical] ${message}\n`);
    state.addError(new Error(message));
  }
  if (activeIntervalId) {
    clearInterval(activeIntervalId);
    activeIntervalId = null;
  }
  CONFIG.ENABLE_IMMEDIATE_SETTLEMENT = false;
  CONFIG.ENABLE_EMERGENCY_MODE = false;
}

/**
 * Records a row as returned in full, so the settlement re-check stops holding it.
 *
 * The re-check before a transfer drops a row whose refunds now cover its
 * capture (`REVERSALS_COVER_CAPTURE`) and leaves it `VERIFIED` for the next
 * cycle, because an unknown or non-positive net is never paid. That state had
 * no exit: the row is never paid — nothing is left to pay — and never leaves
 * the queue, so it is dropped again every cycle, its hold stays open and every
 * audit keeps listing it. The operator who confirms the capture really was
 * returned in full says so here, and the row leaves the queue.
 *
 * It refuses rather than guesses: the row must be one the daemon would pay
 * (`VERIFIED`, unsettled, unclaimed, positive amount), its reversals have to be
 * read from the ledger — a failed read is never "fully returned" — and those
 * reversals have to cover the whole capture. A partly returned row is left to
 * the next cycle, which pays the net its refunds leave. Nothing is written for
 * a row that fails any check, and a row already recorded this way is not
 * rewritten.
 */
export async function writeOffReturnedRow(eventId, { by = 'operator', note = null } = {}) {
  const id = String(eventId ?? '').trim();
  if (!id) throw new Error('ROW_ID_REQUIRED: pass --write-off-row <event_id>');

  const base44 = await buildBase44Client();
  const revenueConfig = getRevenueConfigFromEnv();
  const entity = base44.asServiceRole.entities[revenueConfig.entityName];
  const found = await entity.filter({ id }, '-created_date', 1, 0);
  const row = Array.isArray(found) ? found[0] : null;
  if (!row) throw new Error(`ROW_NOT_FOUND: no revenue row ${id} in the ledger`);

  const current = String(row.status ?? '').trim().toLowerCase();
  if (current === 'refunded' && String(row?.write_off?.reason ?? '') === 'refunds_cover_capture') {
    return { event_id: id, already_written_off: true, status: row.status, written_off_at: row.written_off_at ?? null };
  }

  const status = String(row.status ?? '').trim().toUpperCase();
  const claimed = String(row.payout_batch_id ?? '').trim();
  if (status !== 'VERIFIED' || row.settled === true || rowPaidOut(row) || claimed) {
    const why = status !== 'VERIFIED'
      ? `its status is ${status || 'unknown'}`
      : rowPaidOut(row) ? 'it is already paid' : claimed ? `its payout batch is ${claimed}` : 'it is settled';
    throw new Error(`ROW_NOT_PAYABLE: ${id} cannot be recorded as returned: ${why}`);
  }
  if (!isSettleableAmount(row)) {
    throw new Error(`ROW_NOT_PAYABLE: ${id} has amount ${row.amount}; only a positive revenue row was ever payable`);
  }

  const gross = Number(row.amount);
  const currency = normalizeCurrency(row.currency);
  // The row is payable from the capture its own evidence names, so those are
  // the reversals that have to cover it.
  const captureId = String(
    row?.verification_proof?.psp_id ?? row?.metadata?.paypal_capture_id ?? ''
  ).trim();
  if (!captureId) {
    throw new Error(`ROW_NOT_PAYABLE: ${id} names no capture, so what it has returned cannot be read`);
  }

  // A reversal cannot predate the capture it names, so the read is bounded the
  // way the settlement batch bounds its own.
  const captureMs = Date.parse(row?.created_date ?? row?.[revenueConfig.fieldMap.occurredAt] ?? '');
  const notBefore = Number.isFinite(captureMs)
    ? new Date(captureMs - REVERSAL_SCAN_MARGIN_MS).toISOString()
    : null;
  let returned;
  let returnedCurrencies;
  try {
    const ledgerFacts = await readReversalTotals(base44, revenueConfig, { notBefore });
    const entry = ledgerFacts.totals.get(captureId);
    returned = Number(entry?.total ?? 0);
    returnedCurrencies = [...(entry?.currencies ?? [])];
  } catch (error) {
    throw new Error(
      `REVERSALS_UNREADABLE: what capture ${captureId} has returned could not be read ` +
      `(${error?.message ?? error}); ${id} was left in the queue`
    );
  }

  if (!(returned >= gross)) {
    throw new Error(
      `ROW_NOT_FULLY_RETURNED: capture ${captureId} has returned ${returned} of ${gross} ${currency}; ` +
      `${id} is only partly returned, and the next cycle pays the net its refunds leave`
    );
  }
  if (returnedCurrencies.length > 0 && currency && !returnedCurrencies.includes(currency)) {
    throw new Error(
      `ROW_CURRENCY_MISMATCH: capture ${captureId} returned ${returnedCurrencies.join(', ')} ` +
      `but ${id} is ${currency}; nothing was written`
    );
  }

  const at = new Date().toISOString();
  const writeOff = {
    reason: 'refunds_cover_capture',
    capture_id: captureId,
    returned_amount: returned,
    by,
    at,
    ...(note ? { note } : {})
  };
  try {
    await entity.update(id, {
      ...row,
      status: 'refunded',
      settled: false,
      paid_out: false,
      written_off_at: at,
      written_off_by: by,
      write_off: writeOff,
      settlement_details: {
        ...(row.settlement_details ?? {}),
        written_off: writeOff
      }
    });
  } catch (error) {
    throw new Error(
      `ROW_NOT_WRITTEN: ${id} could not be recorded as returned (${error?.message ?? error})`
    );
  }

  return {
    event_id: id,
    capture_id: captureId,
    amount: gross,
    returned,
    currency,
    status: 'refunded',
    already_written_off: false,
    written_off_at: at
  };
}

/**
 * Manual trigger - forces immediate settlement check
 */
/**
 * Confirms that an exported (manual CSV) batch was paid, marking its rows
 * `paid_out`. The only way an exported row stops being `export_ready`.
 */
export { confirmExportedBatch, createPayoutBatch, readAutoApprovedTotals, reconcilePayoutClaims, resolveExportedBatch };

export async function triggerManualSettlement() {
  const latch = emergencyStopState();
  if (state.emergencyStopped || latch.stopped) {
    console.log('⛔ Manual settlement refused: emergency stop is latched');
    return false;
  }
  console.log('⚡ Manual settlement triggered');
  await performSettlementCycle();
  return true;
}

// ============================================================================
// STARTUP
// ============================================================================

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Every mode starts here, so an unusable aggregate cap is reported before
  // any of them acts on it — including a single cycle or a dry run.
  reportAggregateApprovalCapConfig();

  // `--write-off-row` and `--resolve-claim` below schedule their command and
  // exit from its callback, so the standalone daemon at the bottom of this
  // block must not start beside them. It did: the daemon's first settlement
  // cycle reconciles a claim whose rows look accounted for and closes it, and
  // depending on which write landed first `--resolve-claim` then failed as
  // `claim_already_closed` — the same command succeeding or failing by timing.
  const oneShotCommand = ['--write-off-row', '--resolve-claim', '--claim-store-backup']
    .some(flag => process.argv.includes(flag));

  if (process.argv.includes('--restore') && !process.argv.includes('--claim-store-backup')) {
    console.error('❌ --restore only applies to --claim-store-backup; nothing was changed.');
    process.exit(1);
  }

  if (process.argv.includes('--claim-store-backup')) {
    const diff = comparePayoutClaimStoreBackup(process.cwd());
    console.log(`Payout claim store: ${diff.path}`);
    if (!diff.store_exists) console.log('  (no store)');
    else if (diff.store_error) console.log(`  ❌ cannot be read: ${diff.store_error}`);
    else if (diff.store_integrity?.length) console.log(`  ⚠️ malformed: ${claimStoreProblemText(diff.store_integrity)}`);
    else console.log(`  ${diff.store_claim_count} claim(s)`);
    console.log(`Last-known-good copy: ${diff.backup_path}`);
    if (!diff.backup_exists) console.log('  (no copy)');
    else if (diff.backup_error) console.log(`  ❌ cannot be read: ${diff.backup_error}`);
    else if (diff.backup_integrity?.length) console.log(`  ⚠️ malformed: ${claimStoreProblemText(diff.backup_integrity)}`);
    else console.log(`  ${diff.backup_claim_count} claim(s)`);
    for (const id of diff.only_in_backup) console.log(`- only in the copy: ${id}`);
    for (const id of diff.only_in_store) console.log(`+ only in the store: ${id}`);
    for (const id of diff.changed) console.log(`~ recorded differently: ${id}`);
    if (diff.identical) console.log('✅ The store matches its last-known-good copy.');

    if (!process.argv.includes('--restore')) {
      console.log('Nothing was changed. Run again with --restore to put the copy back.');
      process.exit(0);
    }

    const result = restorePayoutClaimStoreBackup(process.cwd());
    if (result.restored) {
      console.log(
        `✅ Restored ${result.path} from ${result.backup_path}` +
        `${result.replaced_path ? `; the store it replaced was kept at ${result.replaced_path}` : ''}.`
      );
      process.exit(0);
    }
    const refusals = {
      no_backup: 'there is no last-known-good copy to restore',
      backup_unreadable: `the copy cannot be read (${result.error})`,
      backup_malformed: `the copy is malformed (${claimStoreProblemText(result.integrity)})`,
      claim_store_locked: 'another writer holds the claim store lock',
      store_unreadable: `the store cannot be read (${result.error})`,
      already_matches: 'the store already matches its last-known-good copy'
    };
    console.error(`❌ Not restored: ${refusals[result.reason] ?? result.reason}.`);
    process.exit(result.reason === 'already_matches' ? 0 : 1);
  }

  if (process.argv.includes('--clear-emergency-stop')) {
    const result = clearEmergencyStop(process.cwd());
    if (result.cleared) {
      console.log(`✅ Emergency stop cleared (${result.path}); settlement may run again.`);
      process.exit(0);
    }
    console.error(`❌ Nothing to clear: ${result.reason}${result.error ? ` (${result.error})` : ''}`);
    process.exit(result.reason === 'not_stopped' ? 0 : 1);
  }

  if (process.argv.includes('--reopen-daily-cap')) {
    const index = process.argv.indexOf('--reopen-daily-cap');
    const amount = process.argv[index + 1] ?? '';
    const currencyIndex = process.argv.indexOf('--currency');
    const currency = currencyIndex >= 0 ? (process.argv[currencyIndex + 1] ?? 'USD') : 'USD';
    const noteIndex = process.argv.indexOf('--note');
    const note = noteIndex >= 0 ? (process.argv[noteIndex + 1] ?? null) : null;
    let result;
    try {
      result = reopenDailyApprovalCap(Number(amount), { currency, note, by: 'operator' });
      console.log(
        `✅ Daily auto-approval cap reopened for ${result.override.currency} on ${result.override.day}: ` +
        `+${result.override.added_cap} (now ${getAggregateApprovalCap('day', result.override.currency)}). ` +
        `Override recorded at ${result.path}.`
      );
    } catch (error) {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    }
    const latch = emergencyStopState();
    if (state.emergencyStopped || latch.stopped) {
      console.log('⛔ Emergency stop latched; held batches not re-evaluated.');
      process.exit(0);
    }
    try {
      await performSettlementCycle();
      console.log('✅ Held batches re-evaluated.');
      process.exit(0);
    } catch (error) {
      console.error('💥 Cycle failed:', error);
      process.exit(1);
    }
  }

  if (process.argv.includes('--write-off-row')) {
    const index = process.argv.indexOf('--write-off-row');
    const eventId = process.argv[index + 1] ?? '';
    const noteIndex = process.argv.indexOf('--note');
    writeOffReturnedRow(eventId, {
      note: noteIndex >= 0
        ? process.argv[noteIndex + 1] ?? null
        : 'operator confirmed the capture was returned in full'
    }).then(result => {
      if (result.already_written_off) {
        console.log(`✅ Row ${result.event_id} was already recorded as returned in full (${result.status}).`);
        process.exit(0);
      }
      console.log(
        `✅ Row ${result.event_id} (capture ${result.capture_id}) recorded as returned in full: ` +
        `${result.returned} of ${result.amount} ${result.currency} came back, so it is not payable; ` +
        'the hold closes on the next settlement cycle.'
      );
      process.exit(0);
    }).catch(error => {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    });
  }

  if (process.argv.includes('--resolve-claim')) {
    const index = process.argv.indexOf('--resolve-claim');
    const batchId = process.argv[index + 1] ?? '';
    const noteIndex = process.argv.indexOf('--note');
    resolveExportedBatch(batchId, {
      note: noteIndex >= 0 ? process.argv[noteIndex + 1] ?? null : 'operator confirmed the payout never arrived'
    }).then(result => {
      const state = result.was_awaiting_confirmation
        ? 'was closed as an exported batch awaiting confirmation; recorded as never sent'
        : result.already_closed ? 'was already closed as never sent' : 'closed as never sent';
      const released = result.released.length
        ? `${result.released.length} row(s) back in the settlement queue as VERIFIED`
        : 'no row needed releasing';
      const again = result.already_payable.length ? `, ${result.already_payable.length} already back` : '';
      console.log(`✅ Payout claim ${result.batch_id} ${state}; ${released}${again}.`);
      process.exit(0);
    }).catch(error => {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    });
  }

  if (process.argv.includes('--confirm-payout')) {
    const index = process.argv.indexOf('--confirm-payout');
    const batchId = process.argv[index + 1] ?? '';
    const noteIndex = process.argv.indexOf('--note');
    const note = noteIndex >= 0 ? process.argv[noteIndex + 1] ?? null : 'operator confirmed the exported payout was paid';
    confirmExportedBatch(batchId, { note }).then(result => {
      console.log(
        `✅ Batch ${result.batch_id}: ${result.confirmed.length} row(s) marked paid_out` +
        `${result.already_paid.length ? `, ${result.already_paid.length} already paid` : ''}.`
      );
      process.exit(0);
    }).catch(error => {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    });
  } else if (process.argv.includes('--return-payout')) {
    const index = process.argv.indexOf('--return-payout');
    const batchId = process.argv[index + 1] ?? '';
    const noteIndex = process.argv.indexOf('--note');
    applyManualExportReturn({
      batchId,
      by: 'operator',
      note: noteIndex >= 0
        ? process.argv[noteIndex + 1] ?? null
        : 'operator confirmed the manual transfer bounced'
    }).then(result => {
      if (!result.applied) {
        const detail = result.detail ? ` (${result.detail})` : '';
        const message = `Batch ${result.batch_id ?? (batchId || '(none given)')}: ${result.reason}${detail}`;
        // A second run of the same confirmation has nothing left to do.
        if (result.reason === 'already_returned') {
          console.log(`✅ ${message}; its rows were already returned.`);
          process.exit(0);
        }
        console.error(`❌ ${message}`);
        process.exit(1);
      }
      const rows = result.reopened.length
        ? `${result.reopened.length} row(s) back in the settlement queue as VERIFIED`
        : 'no row required reopening';
      const held = result.held.length ? `, ${result.held.length} held at payout_returned` : '';
      console.log(`↩️ Payout batch ${result.batch_id} return recorded; ${rows}${held}.`);
      process.exit(0);
    }).catch(error => {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    });
  } else if (process.argv.includes('--dry-run')) {
    performSettlementCycle({ dryRun: true }).then(() => {
      console.log('✅ Dry run complete.');
      process.exit(0);
    }).catch(error => {
      console.error(`❌ ${error?.message ?? error}`);
      process.exit(1);
    });
  } else if (oneShotCommand) {
    // Handled above; its callback is the only thing left to wait for.
  } else if (process.argv.includes('--once')) {
    const latch = emergencyStopState();
    if (state.emergencyStopped || latch.stopped) {
      console.error(`⛔ ${emergencyStopMessage(latch)}`);
      process.exit(1);
    }
    console.log('🎯 Starting single settlement cycle...');
    performSettlementCycle().then(() => {
      console.log('✅ Single cycle complete.');
      process.exit(0);
    }).catch(error => {
      console.error('💥 Cycle failed:', error);
      process.exit(1);
    });
  } else {
    console.log('🎯 Starting as standalone daemon...');
    startAutoSettlementDaemon().catch(error => {
      console.error('💥 Daemon startup failed:', error);
      process.exit(1);
    });
  }
}

export default {
  startAutoSettlementDaemon,
  performSettlementCycle,
  getDaemonHealth,
  emergencyStop,
  triggerManualSettlement,
  confirmExportedBatch,
  reconcileReturnedPayouts,
  resolveExportedBatch,
  writeOffReturnedRow
};
