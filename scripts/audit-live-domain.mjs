#!/usr/bin/env node
/**
 * Read-only probe of the live storefront domain.
 *
 * Checks the three things the money-first audit asserts by hand:
 *   - the routed checkout paths (/buy, /buy/success, /buy/cancel) answer;
 *   - /data/store-prices.json parses and carries prices;
 *   - the readiness verdict (money_readiness) is present and what it says.
 *
 * Nothing here creates an order, moves money or writes to the deployment.
 * It only GETs. The result is written to a dated JSON file so the audit's
 * central claim ("the live domain does not serve the checkout") is checked by
 * the repository instead of by hand.
 *
 *   node scripts/audit-live-domain.mjs [--base <url>] [--server <url>] [--out <file>] [--timeout <ms>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASE = 'https://www.realworldcerts.com';
export const PROBED_PATHS = ['/', '/buy', '/buy/success', '/buy/cancel', '/data/store-prices.json'];

function args(argv) {
    const out = {};
    for (let i = 2; i < argv.length; i += 1) {
        const arg = argv[i];
        if (!arg.startsWith('--')) continue;
        const key = arg.slice(2);
        const value = argv[i + 1];
        if (!value || value.startsWith('--')) out[key] = true;
        else { out[key] = value; i += 1; }
    }
    return out;
}

function trimBase(value) {
    return String(value || '').trim().replace(/\/+$/, '');
}

async function fetchText(fetchImpl, url, timeoutMs) {
    const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'RealWorldCertsLiveDomainAudit/1.0' }
    });
    const text = await response.text();
    return { status: response.status, ok: response.ok, contentType: response.headers.get('content-type'), text };
}

export async function probeLiveDomain({ base = DEFAULT_BASE, serverBase = null, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
    const trimmedBase = trimBase(base);
    const server = trimBase(serverBase || base);
    const results = {};
    let pricePayload = null;

    for (const route of PROBED_PATHS) {
        const url = trimmedBase + route;
        try {
            const { status, ok, contentType, text } = await fetchText(fetchImpl, url, timeoutMs);
            const row = { url, status, ok, contentType, bytes: text.length };
            if (route === '/data/store-prices.json') {
                try {
                    const parsed = JSON.parse(text);
                    const prices = parsed?.prices && typeof parsed.prices === 'object' ? parsed.prices : {};
                    const slugs = Object.keys(prices);
                    pricePayload = {
                        ok: true,
                        currency: parsed?.currency || null,
                        course_count: slugs.length,
                        sample: slugs.length ? { slug: slugs[0], price: prices[slugs[0]] } : null
                    };
                } catch (error) {
                    pricePayload = { ok: false, error: error?.message ?? String(error), preview: text.slice(0, 200) };
                }
                row.price_payload = pricePayload;
            }
            results[route] = row;
        } catch (error) {
            results[route] = { url, ok: false, error: error?.message ?? String(error) };
        }
    }

    let readiness = { present: false };
    try {
        const { status, ok, text } = await fetchText(fetchImpl, server + '/health', timeoutMs);
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* not json */ }
        const candidate = parsed?.money_readiness || parsed?.health?.money_readiness || parsed?.readiness?.money_readiness;
        if (candidate && typeof candidate === 'object') {
            readiness = { present: true, status, ...candidate };
        } else {
            readiness = { present: false, status, ok, body_preview: text.slice(0, 300) };
        }
    } catch (error) {
        readiness = { present: false, error: error?.message ?? String(error) };
    }

    const buyOk = results['/buy']?.ok === true && results['/buy']?.status === 200;
    const pricesOk = pricePayload?.ok === true && (pricePayload.course_count || 0) > 0;
    const readinessOk = readiness.present === true;
    const verdict = (buyOk && pricesOk)
        ? (readinessOk ? 'live_and_ready' : 'live_checkout_unverified_readiness')
        : (buyOk ? 'live_partial' : 'not_deployed');

    return {
        audited_at: new Date().toISOString(),
        base: trimmedBase,
        server,
        paths: results,
        price_payload: pricePayload,
        readiness,
        verdict
    };
}

async function main() {
    const cli = args(process.argv);
    const base = trimBase(cli.base || process.env.STOREFRONT_URL || DEFAULT_BASE);
    const server = cli.server ? trimBase(cli.server) : (process.env.SERVER_URL ? trimBase(process.env.SERVER_URL) : null);
    const timeoutMs = Math.max(1000, Number(cli.timeout || 20000));
    const report = await probeLiveDomain({ base, serverBase: server, timeoutMs });

    const date = report.audited_at.slice(0, 10);
    const defaultOut = path.join('audits', `live-domain-${date}.json`);
    const out = cli.out ? path.resolve(cli.out) : path.resolve(defaultOut);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');

    console.log(JSON.stringify({
        audited_at: report.audited_at,
        base: report.base,
        verdict: report.verdict,
        buy_status: report.paths['/buy']?.status ?? null,
        price_courses: report.price_payload?.course_count ?? 0,
        readiness_present: report.readiness.present,
        can_take_paid_order: report.readiness.can_take_paid_order ?? null,
        out
    }, null, 2));
}

const isDirect = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
    main().catch(error => {
        console.error(error?.stack || error?.message || String(error));
        process.exit(1);
    });
}
