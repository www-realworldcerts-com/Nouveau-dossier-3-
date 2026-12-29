import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForFile(file, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const check = () => {
            if (fs.existsSync(file)) return resolve();
            if (Date.now() >= deadline) return reject(new Error(`timed out waiting for ${file}`));
            setTimeout(check, 100);
        };
        check();
    });
}

test('the npm start supervisor runs the dead letter retry after the first tick, then stops cleanly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-supervisor-'));
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });

    fs.writeFileSync(
        path.join(root, 'scripts', 'swarm-tick.mjs'),
        'import fs from "node:fs";\nfs.writeFileSync("data/tick.ran", new Date().toISOString());\nprocess.exit(0);\n'
    );
    fs.writeFileSync(
        path.join(root, 'scripts', 'retry-paypal-webhook-dead-letters.mjs'),
        'import fs from "node:fs";\nfs.writeFileSync("data/dead-letter-retry.ran", new Date().toISOString());\nprocess.exit(0);\n'
    );

    const env = {
        ...process.env,
        SWARM_LOOP_ROOT: root,
        SWARM_TICK_AUDIT: 'false',
        SWARM_LOOP_INTERVAL_MS: '60000'
    };

    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'auto-restart-loop.js')], {
        cwd: REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'ignore']
    });

    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });

    let exitCode = null;
    let exited = false;
    child.on('close', code => { exitCode = code ?? null; exited = true; });

    try {
        const lockFile = path.join(root, 'data', 'swarm-loop.lock');
        await waitForFile(lockFile, 15000);

        const retryMarker = path.join(root, 'data', 'dead-letter-retry.ran');
        await waitForFile(retryMarker, 30000);
        assert.ok(fs.existsSync(path.join(root, 'data', 'tick.ran')), 'the tick must have run before the dead letter retry');

        const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
        assert.ok(Number.isFinite(pid), 'the lock file must contain the supervisor pid');

        try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }

        const stopDeadline = Date.now() + 15000;
        while (!exited && Date.now() < stopDeadline) {
            await sleep(100);
        }
        assert.ok(exited, `supervisor did not stop cleanly\\nstdout:\\n${stdout}`);
        assert.equal(exitCode, 0, `expected clean exit 0, got ${exitCode}\\nstdout:\\n${stdout}`);
        assert.ok(!fs.existsSync(lockFile), 'the lock file must be released on stop');
    } finally {
        if (!exited) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
        fs.rmSync(root, { recursive: true, force: true });
    }
});