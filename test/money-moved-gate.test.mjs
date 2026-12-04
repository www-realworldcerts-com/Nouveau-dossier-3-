import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { EvidenceIntegrityChain } from '../src/real/evidence-integrity.mjs';
import { MoneyMovedGate } from '../src/real/money-moved-gate.mjs';
import { verifyPayPalCapture } from '../src/real/psp/paypal-capture-verifier.mjs';
import { ProofValidator } from '../src/real/proof-validator.mjs';
import { RedressEngine } from '../src/resilience/redress.mjs';

// A capture id in the shape PayPal actually issues.
const PAYPAL_CAPTURE = '5O190127TN364715T';

function revenueEvent(overrides = {}) {
    return {
        id: 'rev-1',
        amount: 19,
        currency: 'USD',
        status: 'VERIFIED',
        settled: false,
        verification_proof: {
            type: 'paypal_capture',
            psp_id: PAYPAL_CAPTURE,
            amount: 19,
            currency: 'USD',
            timestamp: new Date().toISOString()
        },
        ...overrides
    };
}

/**
 * These tests exercise the gate's own guards, so the proof validator and the
 * evidence chain are stubbed: each is tested where it lives. `failProof` proves
 * the gate refuses before it ever asks a downstream check.
 */
function stubDownstream(t, { failProof = null, pspOk = true, pspResult = null } = {}) {
    const saved = {
        proof: ProofValidator.assertValid,
        chain: EvidenceIntegrityChain.assertEventBound,
        allowed: RedressEngine.prototype.isSettlementAllowed,
        verifyCapture: MoneyMovedGate.verifyCapture
    };
    ProofValidator.assertValid = async () => {
        if (failProof) throw new Error(failProof);
    };
    EvidenceIntegrityChain.assertEventBound = async () => true;
    RedressEngine.prototype.isSettlementAllowed = () => true;
    MoneyMovedGate.verifyCapture = async () =>
        pspResult ?? (pspOk ? { ok: true } : { ok: false, reason: 'psp_capture_not_confirmed' });
    t.after(() => {
        ProofValidator.assertValid = saved.proof;
        EvidenceIntegrityChain.assertEventBound = saved.chain;
        RedressEngine.prototype.isSettlementAllowed = saved.allowed;
        MoneyMovedGate.verifyCapture = saved.verifyCapture;
    });
}

/**
 * The gate with its downstream checks stubbed but the real capture verifier:
 * these cases are about what happens when PayPal is not configured, so the
 * verifier must not be replaced.
 */
function stubChecksOnly(t) {
    const saved = {
        proof: ProofValidator.assertValid,
        chain: EvidenceIntegrityChain.assertEventBound,
        allowed: RedressEngine.prototype.isSettlementAllowed,
        verifyCapture: MoneyMovedGate.verifyCapture
    };
    ProofValidator.assertValid = async () => true;
    EvidenceIntegrityChain.assertEventBound = async () => true;
    RedressEngine.prototype.isSettlementAllowed = () => true;
    MoneyMovedGate.verifyCapture = saved.verifyCapture;
    t.after(() => {
        ProofValidator.assertValid = saved.proof;
        EvidenceIntegrityChain.assertEventBound = saved.chain;
        RedressEngine.prototype.isSettlementAllowed = saved.allowed;
        MoneyMovedGate.verifyCapture = saved.verifyCapture;
    });
}

/** Set (or with undefined, unset) env vars for one test and restore them after. */
function withEnv(t, values) {
    const saved = new Map();
    for (const [key, value] of Object.entries(values)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    t.after(() => {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
}

test('missing PayPal credentials refuse the capture instead of passing it', async t => {
    withEnv(t, {
        PAYPAL_CLIENT_ID: undefined,
        PAYPAL_CLIENT_SECRET: undefined,
        MONEY_GATE_ALLOW_UNVERIFIED_PSP: undefined
    });
    stubChecksOnly(t);
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent()),
        /MONEY_GATE_FAIL: psp_verification_unavailable \(PayPal credentials are not configured: paypal_client_id_missing/
    );
});

test('an acknowledged skip is allowed but recorded and reported, never silent', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'money-gate-skip-'));
    const log = path.join(dir, 'settlement-blocks.ndjson');
    withEnv(t, {
        PAYPAL_CLIENT_ID: undefined,
        PAYPAL_CLIENT_SECRET: undefined,
        MONEY_GATE_ALLOW_UNVERIFIED_PSP: '1',
        SETTLEMENT_BLOCK_LOG: log
    });
    stubChecksOnly(t);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent()), true);

    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 1, 'the skip is written where the audit reads it');
    assert.equal(lines[0].outcome, 'psp_unverified');
    assert.equal(lines[0].revenue_event_id, 'rev-1');
    assert.equal(lines[0].psp_transaction_id, PAYPAL_CAPTURE);
    assert.equal(lines[0].reason, 'psp_not_configured');
    assert.match(lines[0].detail, /MONEY_GATE_ALLOW_UNVERIFIED_PSP/);
});

test('a self-generated proof object is refused by the gate itself', async t => {
    stubDownstream(t, { failProof: 'the proof validator must not be reached' });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({
            amount: 100,
            verification_proof: {
                type: 'autonomous_execution',
                psp_id: 'PROOF_1767462283250',
                amount: 100,
                currency: 'USD'
            }
        })),
        /MONEY_GATE_FAIL: proof_not_provider_backed \(self_issued_proof: PROOF_1767462283250\)/
    );
});

test('a system id cannot pass as a provider transaction id', async t => {
    stubDownstream(t, { failProof: 'the proof validator must not be reached' });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({
            verification_proof: {
                type: 'psp_transaction_id',
                psp_id: 'PROOF_1767462283250',
                amount: 19,
                currency: 'USD'
            }
        })),
        /proof_not_provider_backed \(self_issued_proof/
    );
});

test('an id that is not a provider receipt shape is refused', async t => {
    stubDownstream(t, { failProof: 'the proof validator must not be reached' });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({
            verification_proof: {
                type: 'psp_transaction_id',
                psp_id: 'LOCAL-0001',
                amount: 19,
                currency: 'USD'
            }
        })),
        /proof_not_provider_backed \(psp_id_not_provider_transaction: LOCAL-0001\)/
    );
});

test('a self-generated proof carried in metadata is refused too', async t => {
    stubDownstream(t, { failProof: 'the proof validator must not be reached' });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({
            verification_proof: undefined,
            metadata: {
                verification_proof: {
                    type: 'autonomous_execution',
                    psp_id: 'PROOF_1767462283250',
                    amount: 19,
                    currency: 'USD'
                }
            }
        })),
        /proof_not_provider_backed \(self_issued_proof/
    );
});

test('an already-settled event cannot be settled again', async t => {
    stubDownstream(t);
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({ settled: true })),
        /MONEY_GATE_FAIL: already_settled/
    );
});

test('a status that does not claim money moved is refused', async t => {
    stubDownstream(t);
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent({ status: 'pending_verification' })),
        /MONEY_GATE_FAIL: invalid_status \(pending_verification\)/
    );
});

test('a provider-backed event with a moved status passes', async t => {
    stubDownstream(t);
    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent()), true);
    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent({ status: 'settled' })), true);
    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent({ status: 'paid_out' })), true);
});

test('a capture the provider does not confirm is refused before money moves', async t => {
    stubDownstream(t, { pspOk: false, pspResult: { ok: false, reason: 'capture_not_found (HTTP 404)' } });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent()),
        /MONEY_GATE_FAIL: psp_capture_not_confirmed: capture_not_found \(HTTP 404\)/
    );
});

test('a capture whose provider amount disagrees is refused', async t => {
    stubDownstream(t, { pspResult: { ok: false, reason: 'amount_mismatch', amount: 42, currency: 'USD' } });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent()),
        /MONEY_GATE_FAIL: psp_capture_not_confirmed: amount_mismatch \(provider: 42 USD\)/
    );
});

/**
 * A ledger holding one reversal row for the capture (or none, with
 * `amount: null`). The capture row itself is not needed: only the refunded
 * total is compared.
 */
function ledgerWithRefund(t, { captureId = PAYPAL_CAPTURE, amount = 19, currency = 'USD' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'money-gate-ledger-'));
    if (amount != null) fs.writeFileSync(
        path.join(dir, 'reversal_refund-1.json'),
        JSON.stringify({
            data: {
                event_id: 'rev-reversal-1',
                amount: -amount,
                currency,
                status: 'refunded',
                reversal_of: captureId,
                metadata: { paypal_refund_id: 'REFUND-1' }
            }
        })
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** A PayPal capture response carrying the given refunded amount (or none). */
function paypalCapture({ status = 'COMPLETED', refunded = null } = {}) {
    const json = {
        status,
        amount: { value: '19.00', currency_code: 'USD' },
        seller_receivable_breakdown: {}
    };
    if (refunded != null) {
        json.seller_receivable_breakdown.total_refunded_amount = {
            value: String(refunded),
            currency_code: 'USD'
        };
    }
    return { ok: true, status: 200, json: async () => json };
}

/** Call the verifier against PayPal's response, without contacting PayPal. */
function verifyCaptureResponse(response, overrides = {}) {
    return verifyPayPalCapture(PAYPAL_CAPTURE, {
        amount: 19,
        currency: 'USD',
        env: { PAYPAL_CLIENT_ID: 'client-id', PAYPAL_CLIENT_SECRET: 'secret' },
        getAccessToken: async () => 'token',
        fetchImpl: async () => response,
        ...overrides
    });
}

const CREDENTIALS = { PAYPAL_CLIENT_ID: 'client-id', PAYPAL_CLIENT_SECRET: 'secret' };

test('a hung PayPal call is abandoned on the timeout, not left to stall the gate', async () => {
    const started = Date.now();
    await assert.rejects(
        verifyCaptureResponse(undefined, {
            env: { ...CREDENTIALS, PAYPAL_HTTP_TIMEOUT_MS: '1000', PAYPAL_HTTP_RETRY_ATTEMPTS: '1' },
            // A provider that never answers: only the request's own abort
            // signal can end this promise.
            fetchImpl: (url, options) => new Promise((resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(new Error('aborted')));
            })
        }),
        /paypal_capture_unreachable/
    );
    assert.ok(Date.now() - started < 5000, 'the call is bounded by the timeout');
});

test('a transient provider failure is retried before the capture is refused', async () => {
    let calls = 0;
    const result = await verifyCaptureResponse(undefined, {
        env: {
            ...CREDENTIALS,
            PAYPAL_HTTP_RETRY_ATTEMPTS: '2',
            PAYPAL_HTTP_RETRY_BASE_DELAY_MS: '50'
        },
        fetchImpl: async () => {
            calls += 1;
            if (calls === 1) return { ok: false, status: 503, headers: { get: () => null } };
            return paypalCapture();
        }
    });
    assert.equal(result.ok, true);
    assert.equal(calls, 2, 'the retry is what made the capture answer');
});

test('a provider that keeps failing is refused once the retries are used up', async () => {
    let calls = 0;
    await assert.rejects(
        verifyCaptureResponse(undefined, {
            env: {
                ...CREDENTIALS,
                PAYPAL_HTTP_RETRY_ATTEMPTS: '2',
                PAYPAL_HTTP_RETRY_BASE_DELAY_MS: '50'
            },
            fetchImpl: async () => {
                calls += 1;
                return { ok: false, status: 503, headers: { get: () => null } };
            }
        }),
        /paypal_capture_unreachable: HTTP 503/
    );
    assert.equal(calls, 2, 'the attempts are bounded, not retried forever');
});

test('the verifier reports the refund PayPal records for a capture', async () => {
    const result = await verifyCaptureResponse(paypalCapture({ refunded: 7 }));
    assert.equal(result.ok, true);
    assert.equal(result.refunded_amount, 7, 'a COMPLETED capture still reports its refund');
});

test('a capture PayPal says it refunded is refunded in full', async () => {
    const result = await verifyCaptureResponse(paypalCapture({ status: 'REFUNDED' }));
    assert.equal(result.ok, true);
    assert.equal(result.refunded_amount, 19);
});

test('a partial refund with no amount is refused rather than guessed', async () => {
    const result = await verifyCaptureResponse(paypalCapture({ status: 'PARTIALLY_REFUNDED' }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'refund_amount_missing');
});

test('a refund in another currency is refused', async () => {
    const response = paypalCapture({ refunded: 7 });
    const json = await response.json();
    json.seller_receivable_breakdown.total_refunded_amount.currency_code = 'EUR';
    const result = await verifyCaptureResponse({ ...response, json: async () => json });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'refund_currency_mismatch');
});

test('a refunded capture the ledger has not recorded is refused', async t => {
    stubDownstream(t, {
        pspResult: { ok: true, amount: 19, currency: 'USD', refunded_amount: 19, status: 'COMPLETED' }
    });
    const dir = ledgerWithRefund(t, { amount: null });
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent(), { reversalDir: dir }),
        /MONEY_GATE_FAIL: psp_refund_mismatch \(provider: 19 USD, ledger: 0 USD; capture 5O190127TN364715T\)/
    );
});

test('a refund the ledger already records is not a disagreement', async t => {
    stubDownstream(t, {
        pspResult: { ok: true, amount: 19, currency: 'USD', refunded_amount: 19, status: 'COMPLETED' }
    });
    const dir = ledgerWithRefund(t);
    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent(), { reversalDir: dir }), true);
});

test('a refund the provider never sent is refused before money moves', async t => {
    stubDownstream(t, {
        pspResult: { ok: true, amount: 19, currency: 'USD', refunded_amount: 0, status: 'COMPLETED' }
    });
    const dir = ledgerWithRefund(t);
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent(), { reversalDir: dir }),
        /MONEY_GATE_FAIL: psp_refund_mismatch \(provider: 0 USD, ledger: 19 USD; capture 5O190127TN364715T\)/
    );
});

test('a capture the provider confirms is allowed through the gate', async t => {
    stubDownstream(t, { pspResult: { ok: true, amount: 19, currency: 'USD', status: 'COMPLETED' } });
    assert.equal(await MoneyMovedGate.assertMoneyMoved(revenueEvent()), true);
});

test('a provider that cannot be reached refuses rather than passing', async t => {
    stubDownstream(t);
    MoneyMovedGate.verifyCapture = async () => { throw new Error('network_down'); };
    await assert.rejects(
        MoneyMovedGate.assertMoneyMoved(revenueEvent()),
        /MONEY_GATE_FAIL: psp_capture_unreachable \(network_down\)/
    );
});
