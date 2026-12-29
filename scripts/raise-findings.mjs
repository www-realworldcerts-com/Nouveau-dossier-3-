#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runSilentFailureAudit } from '../src/resilience/silent-failure.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
    const tokens = [...argv];
    const flags = {};
    const positional = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (token.startsWith('--')) {
            const key = token.slice(2);
            const next = tokens[i + 1];
            if (next === undefined || next.startsWith('--')) flags[key] = true;
            else { flags[key] = next; i += 1; }
        } else positional.push(token);
    }
    return { flags, positional };
}

function resolveRepo(flags) {
    if (flags.repo) {
        const value = String(flags.repo);
        if (value.includes('/')) return value;
        if (flags.owner) return `${flags.owner}/${value}`;
        return value;
    }
    if (flags.owner && flags['repo-name']) return `${flags.owner}/${flags['repo-name']}`;
    return process.env.GITHUB_REPOSITORY || process.env.GITHUB_REPO || '';
}

function apiBase(flags) {
    return flags['api-base'] || process.env.GITHUB_API_BASE_URL || process.env.GITHUB_API_URL || 'https://api.github.com';
}

function token() {
    return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PAT || '';
}

function rootDir(flags) {
    return flags.root ? path.resolve(flags.root) : process.cwd();
}

async function gh(method, url, body) {
    const headers = { Accept: 'application/vnd.github+json' };
    const t = token();
    if (t) headers.Authorization = `Bearer ${t}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
    if (!res.ok) {
        throw new Error(`GitHub API ${method} ${url} failed: ${res.status} ${text}`.trim());
    }
    return json;
}

function buildBody(finding) {
    return [
        `Code: ${finding.code}`,
        `Title: ${finding.title || finding.code}`,
        `Severity: ${finding.severity}`,
        `Domain: ${finding.domain}`,
        `SLA (hours): ${finding.sla_hours}`,
        `SLA deadline: ${finding.sla_deadline}`,
        '',
        'Detail:',
        finding.detail,
        '',
        'Containment:',
        finding.containment,
        '',
        'Obligation:',
        finding.obligation,
        '',
        'Owner action:',
        finding.owner_action,
        '',
        'Remedy:',
        finding.remedy,
        '',
        'Mitigation:',
        finding.mitigation,
        '',
        'Verification:',
        finding.verification,
        '',
        `First seen: ${finding.first_seen}`,
        `Silent hours: ${finding.silent_hours}`,
        `Occurrences: ${finding.occurrences}`
    ].join('\n');
}

function findingTitle(code) {
    return `[finding] ${code}`;
}

async function main() {
    const { flags } = parseArgs(process.argv.slice(2));
    const dryRun = Boolean(flags['dry-run']);
    const json = Boolean(flags.json);
    const root = rootDir(flags);
    const repo = resolveRepo(flags);
    const base = apiBase(flags).replace(/\/+$/, '');

    if (!repo) {
        console.error('missing --repo (or GITHUB_REPOSITORY)');
        process.exit(1);
    }

    const audit = await runSilentFailureAudit({ root, write: false });
    const findings = Array.isArray(audit.findings) ? audit.findings : [];
    const findingCodes = new Set(findings.map(f => f.code));
    const byCode = new Map(findings.map(f => [f.code, f]));

    const listUrl = `${base}/repos/${repo}/issues?state=all&per_page=100`;
    const listed = await gh('GET', listUrl);
    const existingIssues = Array.isArray(listed) ? listed : [];
    const existingByCode = new Map();
    for (const issue of existingIssues) {
        if (issue && issue.pull_request) continue;
        const title = String(issue.title || '');
        if (!title.startsWith('[finding] ')) continue;
        const code = title.slice('[finding] '.length).trim();
        if (code) existingByCode.set(code, issue);
    }

    const created = [];
    const updated = [];
    const closed = [];
    const unchanged = [];
    const actions = [];

    for (const finding of findings) {
        const code = finding.code;
        const title = findingTitle(code);
        const body = buildBody(finding);
        const existing = existingByCode.get(code);
        if (!existing) {
            if (dryRun) {
                created.push({ title, dry_run: true });
                actions.push({ action: 'create', code });
            } else {
                const issue = await gh('POST', `${base}/repos/${repo}/issues`, { title, body });
                created.push(issue);
                actions.push({ action: 'create', code, number: issue?.number });
            }
        } else {
            const needsUpdate = existing.title !== title
                || existing.body !== body
                || existing.state !== 'open';
            if (needsUpdate) {
                if (dryRun) {
                    updated.push({ number: existing.number, title: existing.title });
                    actions.push({ action: 'update', code, number: existing.number });
                } else {
                    const issue = await gh('PATCH', `${base}/repos/${repo}/issues/${existing.number}`, {
                        title,
                        body,
                        state: 'open'
                    });
                    updated.push(issue);
                    actions.push({ action: 'update', code, number: existing.number });
                }
            } else {
                unchanged.push(existing);
            }
        }
    }

    for (const [code, issue] of existingByCode) {
        if (findingCodes.has(code)) continue;
        if (issue.state === 'closed') { unchanged.push(issue); continue; }
        if (dryRun) {
            closed.push({ number: issue.number, title: issue.title });
            actions.push({ action: 'close', code, number: issue.number });
        } else {
            const patched = await gh('PATCH', `${base}/repos/${repo}/issues/${issue.number}`, { state: 'closed' });
            closed.push(patched);
            actions.push({ action: 'close', code, number: issue.number });
        }
    }

    const result = {
        ok: true,
        dry_run: dryRun,
        root,
        repo,
        api_base: base,
        findings: [...findingCodes],
        created,
        updated,
        closed,
        unchanged,
        actions,
        created_count: created.length,
        updated_count: updated.length,
        closed_count: closed.length,
        unchanged_count: unchanged.length
    };

    if (json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        console.log(`raise-findings: ${findings.length} finding(s) in ${root}`);
        console.log(`  created: ${created.length}, updated: ${updated.length}, closed: ${closed.length}, unchanged: ${unchanged.length}`);
        for (const action of actions) {
            console.log(`  ${action.action}: ${action.code}${action.number ? ` (#${action.number})` : ''}`);
        }
    }
}

main().catch(error => {
    console.error(error?.stack || error?.message || String(error));
    process.exit(1);
});
