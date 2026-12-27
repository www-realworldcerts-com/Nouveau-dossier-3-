import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// SMOKE CHECKS ONLY. These tests prove the sandbox credentials and webhook
// ID work and that the PayPal verify-webhook-signature endpoint is reachable.
// They do NOT exercise event mapping, access revocation, or local dedupe.
// Those are covered by test/paypal-webhook-e2e.test.mjs and
// test/paypal-webhook-replay-e2e.test.mjs with a mocked verifier.
//
// Run with: PAYPAL_SANDBOX_E2E=1 plus sandbox credentials. Skipped otherwise.

const sandboxEnabled = process.env.PAYPAL_SANDBOX_E2E === '1';
const clientId = process.env.PAYPAL_SANDBOX_CLIENT_ID || process.env.PAYPAL_CLIENT_ID || '';
const clientSecret = process.env.PAYPAL_SANDBOX_CLIENT_SECRET || process.env.PAYPAL_CLIENT_SECRET || '';
const webhookId = process.env.PAYPAL_SANDBOX_WEBHOOK_ID || process.env.PAYPAL_WEBHOOK_ID || '';
const apiBase = process.env.PAYPAL_SANDBOX_API_BASE_URL || 'https://api-m.sandbox.paypal.com';
const fixturePath = process.env.PAYPAL_SANDBOX_WEBHOOK_FIXTURE || '';

const hasCreds = sandboxEnabled && Boolean(clientId && clientSecret && webhookId);
const run = hasCreds ? test : test.skip;

async function getAccessToken() {
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(`${apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${auth}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  const body = await res.json();
  assert.equal(res.ok, true, `token request failed: ${JSON.stringify(body)}`);
  assert.ok(body.access_token, 'missing access_token');
  return body.access_token;
}

run('smoke: sandbox credentials issue an access token', async () => {
  const token = await getAccessToken();
  assert.ok(token.length > 10);
});

run('smoke: sandbox webhook signature endpoint verifies a captured event', async t => {
  if (!fixturePath) {
    t.skip('PAYPAL_SANDBOX_WEBHOOK_FIXTURE not set');
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const token = await getAccessToken();
  const res = await fetch(`${apiBase}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      auth_algo: fixture.headers?.['paypal-auth-algo'],
      cert_url: fixture.headers?.['paypal-cert-url'],
      transmission_id: fixture.headers?.['paypal-transmission-id'],
      transmission_sig: fixture.headers?.['paypal-transmission-sig'],
      transmission_time: fixture.headers?.['paypal-transmission-time'],
      webhook_id: webhookId,
      webhook_event: fixture.event
    })
  });
  const body = await res.json();
  assert.equal(body.verification_status, 'SUCCESS', JSON.stringify(body));
});
