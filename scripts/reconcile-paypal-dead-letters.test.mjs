import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./reconcile-paypal-dead-letters.mjs', import.meta.url));

test('reconcile script prints help and exits 0', () => {
    const run = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Reconcile PayPal refunds and disputes/);
    assert.match(run.stdout, /--lookback-days/);
    assert.match(run.stdout, /--json/);
});
