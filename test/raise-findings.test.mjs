import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

import { runNode } from "../scripts/lib/run-node.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/raise-findings.mjs", import.meta.url));

function makeRoot() {
    const dir = mkdtempSync(path.join(tmpdir(), "raise-findings-"));
    mkdirSync(path.join(dir, "data", "resilience"), { recursive: true });
    const rec = {
        key: "rev-held-1",
        outcome: "held",
        reason: "NO_PAYABLE_OWNER_ACCOUNT",
        revenue_event_id: "rev-held-1",
        amount: 19,
        currency: "EUR",
        detail: "no owner account can pay EUR",
        at: new Date().toISOString()
    };
    writeFileSync(
        path.join(dir, "data", "resilience", "settlement-blocks.ndjson"),
        JSON.stringify(rec) + "\n"
    );
    writeFileSync(
        path.join(dir, "data", "swarm-heartbeat.json"),
        JSON.stringify({ at: new Date().toISOString(), status: "ok", ok: true })
    );
    return dir;
}

function clearRoot(dir) {
    rmSync(path.join(dir, "data", "resilience", "settlement-blocks.ndjson"), { force: true });
}

function startGitHub() {
    const issues = [];
    let nextNumber = 1;
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            const pathname = req.url.split("?")[0];
            const match = pathname.match(/\/repos\/[^/]+\/[^/]+\/issues(?:\/(\d+))?$/);
            if (req.method === "GET" && match && !match[1]) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(issues));
                return;
            }
            if (req.method === "POST" && match && !match[1]) {
                const parsed = body ? JSON.parse(body) : {};
                const issue = {
                    number: nextNumber++,
                    title: parsed.title,
                    body: parsed.body,
                    state: "open",
                    html_url: `http://example.test/issues/${nextNumber - 1}`
                };
                issues.push(issue);
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify(issue));
                return;
            }
            if (req.method === "PATCH" && match && match[1]) {
                const num = Number(match[1]);
                const idx = issues.findIndex((issue) => issue.number === num);
                if (idx >= 0) {
                    const parsed = body ? JSON.parse(body) : {};
                    issues[idx] = { ...issues[idx], ...parsed };
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify(issues[idx]));
                    return;
                }
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "not found" }));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({
                url: `http://127.0.0.1:${server.address().port}`,
                issues,
                close: () => new Promise((r) => server.close(r))
            });
        });
    });
}

describe("raise-findings.mjs", () => {
    it("creates one issue per finding on the first run", async () => {
        const gh = await startGitHub();
        const root = makeRoot();
        try {
            const run = await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--json"],
                process.env
            );
            assert.equal(run.code, 0, run.stderr);
            assert.equal(gh.issues.length, 1, run.stderr);
            assert.equal(run.json.created_count, 1, run.stdout);
            assert.equal(gh.issues[0].title, "[finding] REVENUE_SETTLEMENT_HELD");
            assert.match(gh.issues[0].body, /NO_PAYABLE_OWNER_ACCOUNT/);
            assert.match(gh.issues[0].body, /Owner action:/);
            assert.match(gh.issues[0].body, /Remedy:/);
            assert.match(gh.issues[0].body, /SLA/);
        } finally {
            await gh.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("does not create a duplicate on the second run", async () => {
        const gh = await startGitHub();
        const root = makeRoot();
        try {
            await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--json"],
                process.env
            );
            const run2 = await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--json"],
                process.env
            );
            assert.equal(run2.code, 0, run2.stderr);
            assert.equal(gh.issues.length, 1, "no duplicate issue created");
            assert.equal(run2.json.created_count, 0, run2.stdout);
        } finally {
            await gh.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("closes the issue when the finding is gone", async () => {
        const gh = await startGitHub();
        const root = makeRoot();
        try {
            await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--json"],
                process.env
            );
            clearRoot(root);
            const run3 = await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--json"],
                process.env
            );
            assert.equal(run3.code, 0, run3.stderr);
            assert.equal(run3.json.closed_count, 1, run3.stdout);
            assert.equal(gh.issues[0].state, "closed");
        } finally {
            await gh.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("dry run creates no issues", async () => {
        const gh = await startGitHub();
        const root = makeRoot();
        try {
            const run = await runNode(
                SCRIPT,
                ["--root", root, "--repo", "owner/repo", "--api-base", gh.url, "--dry-run", "--json"],
                process.env
            );
            assert.equal(run.code, 0, run.stderr);
            assert.equal(gh.issues.length, 0, "dry run must not mutate");
            assert.equal(run.json.dry_run, true);
        } finally {
            await gh.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
});
