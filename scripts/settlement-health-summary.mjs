#!/usr/bin/env node
/**
 * The daemon's published auto-approval budget, as a job summary.
 *
 * The exhausted-day finding is medium and the payout sentinel fails only at
 * high, so a currency with no room left would never fail a run. This prints the
 * snapshot's age and the room left per currency into $GITHUB_STEP_SUMMARY,
 * where an operator sees it without reading the audit log.
 *
 * Read-only, and it never fails the job: a missing, unreadable or stale
 * snapshot is named here, and the audit (`scripts/silent-failure.mjs audit`)
 * owns the verdict and the exit code. Both read the snapshot through
 * `settlementHealthSummary()`, so the summary cannot call a budget current that
 * the audit reports as stale.
 *
 * Root: `--root <dir>`, else `SETTLEMENT_ROOT`, else the working directory.
 */

import {
    readSettlementHealth,
    settlementHealthSummary
} from '../src/financial/payout-claims.mjs';

const rootArg = process.argv.indexOf('--root');
const root = (rootArg >= 0 ? process.argv[rootArg + 1] : null)
    || process.env.SETTLEMENT_ROOT
    || process.cwd();

const amount = value => (Number.isFinite(value) ? String(value) : '?');
const minutes = ms => `${Math.round(ms / 60000)} min`;
const duration = ms => (ms < 2 * 60 * 60 * 1000 ? minutes(ms) : `${(ms / 3600000).toFixed(1)} h`);

const health = settlementHealthSummary(readSettlementHealth(root));
const lines = ['### Settlement daemon budget', ''];

if (health.status === 'missing') {
    lines.push(`**Missing:** no snapshot at \`${health.path}\`. No cycle has published what the daemon may approve.`);
} else if (health.status === 'unreadable') {
    lines.push(`**Unreadable:** \`${health.path}\` (${health.reason}). The published budget cannot be trusted.`);
} else if (health.status === 'future') {
    lines.push(`Snapshot \`${health.path}\`: dated ${minutes(-health.age_ms)} in the future. Its age cannot be trusted.`);
} else if (health.status === 'undated') {
    lines.push(`Snapshot \`${health.path}\`: does not say when it was taken. Its figures cannot be dated.`);
} else {
    lines.push(`Snapshot \`${health.path}\`: ${duration(health.age_ms)} old, refreshed at most every ${minutes(health.stale_after_ms)}.`);
    if (health.status === 'stale') {
        lines.push('', '**Stale:** no cycle has refreshed it within that window. These are the last published figures, not the current budget.');
    }
}

if (health.status !== 'missing' && health.status !== 'unreadable') {
    if (!health.currencies.length) {
        lines.push('', 'No owner account declares a currency, so the daemon approves none of its own.');
    } else {
        lines.push('', '| Currency | Approved today | Day cap | Remaining today |', '| --- | --- | --- | --- |');
        for (const entry of health.currencies) {
            const capped = entry.day.cap > 0;
            const remaining = !capped
                ? '—'
                : (entry.day.remaining <= 0 ? '**0 — no room**' : amount(entry.day.remaining));
            lines.push(`| ${entry.currency ?? '?'} | ${amount(entry.day.approved)} | ${capped ? amount(entry.day.cap) : '—'} | ${remaining} |`);
        }
    }
}

console.log(lines.join('\n'));
