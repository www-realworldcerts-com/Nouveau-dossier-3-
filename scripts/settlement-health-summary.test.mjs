import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./settlement-health-summary.mjs', import.meta.url));

function tempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'settlement-summary-'));
}

function healthFile(root) {
    return path.join(root, 'data', 'financial', 'daemon-health.json');
}

function publish(root, snapshot) {
    const file = healthFile(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
    return file;
}

/** Runs the summary the way the payout sentinel does, with only the root set. */
function summary(root) {
    const run = spawnSync(process.execPath, [script], {
        env: { SETTLEMENT_ROOT: root },
        encoding: 'utf8'
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
}

test('the summary prints the snapshot age and the room left per currency', () => {
    const root = tempRoot();
    const file = publish(root, {
        at: new Date(Date.now() - 31 * 60000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [
            { currency: 'USD', cycle: { approved: 0, cap: 100, remaining: 100 }, day: { approved: 100, cap: 100, remaining: 0 } },
            { currency: 'EUR', cycle: { approved: 0, cap: 0, remaining: 0 }, day: { approved: 0, cap: 0, remaining: 0 } },
            { currency: 'GBP', cycle: { approved: 5, cap: 50, remaining: 45 }, day: { approved: 5, cap: 50, remaining: 45 } }
        ]
    });

    const out = summary(root);
    assert.match(out, /### Settlement daemon budget/);
    assert.ok(
        out.includes(`Snapshot \`${file}\`: 31 min old, refreshed at most every 60 min.`),
        out
    );
    assert.match(out, /\| USD \| 100 \| 100 \| \*\*0 — no room\*\* \|/, 'a spent day is visible in the table');
    assert.match(out, /\| EUR \| 0 \| — \| — \|/, 'a currency with no ceiling has no budget to exhaust');
    assert.match(out, /\| GBP \| 5 \| 50 \| 45 \|/);
    assert.doesNotMatch(out, /Stale/);
});

test('a stale or missing snapshot is named, not printed as the current budget', () => {
    const root = tempRoot();
    publish(root, {
        at: new Date(Date.now() - 3 * 3600000).toISOString(),
        pid: 42,
        stale_after_ms: 3600000,
        auto_approval_budget: [
            { currency: 'USD', cycle: { approved: 0, cap: 100, remaining: 100 }, day: { approved: 19, cap: 100, remaining: 81 } }
        ]
    });

    const stale = summary(root);
    assert.match(stale, /3\.0 h old/);
    assert.match(stale, /\*\*Stale:\*\*/);
    assert.match(stale, /last published figures/);

    fs.rmSync(healthFile(root));
    const missing = summary(root);
    assert.match(missing, /\*\*Missing:\*\*/);
    assert.match(missing, /no cycle has published/i);
    assert.doesNotMatch(missing, /\| Currency \|/, 'nothing is tabulated when there is no snapshot');
});
