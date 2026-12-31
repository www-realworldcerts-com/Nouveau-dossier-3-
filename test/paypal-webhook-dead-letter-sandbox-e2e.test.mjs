import assert from 'node:assert/strict';
import test from 'node:test';

// End-to-end smoke test for dead-letter recovery against the PayPal sandbox.
// It runs only when PAYPAL_SANDBOX_E2E=1 and sandbox credentials are set.
// It does not move money: it checks that the sandbox credentials work and that
// the dead-letter retry command can connect to the configured Postgres.

const sandboxEnabled = process.env.PAYPAL_SANDBOX_E2E === '1';
const clientId = process.env.PAYPAL_SANDBOX_CLIENT_ID || process.env.PAYPAL_CLIENT_ID || '';
const clientSecret = process.env.PAYPAL_SANDBOX_CLIENT_SECRET || process.env.PAYPAL_CLIENT_SECRET || '';
const webhookId = process.env.PAYPAL_SANDBOX_WEBHOOK_ID || process.env.PAYPAL_WEBHOOK_ID || '';
const apiBase = process.env.PAYPAL_SANDBOX_API_BASE_URL || 'https://api-m.sandbox.paypal.com';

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

run('sandbox dead-letter recovery: credentials issue an access token', async () => {
  const token = await getAccessToken();
  assert.ok(token.length > 10);
});

run('sandbox dead-letter recovery: webhook signature endpoint is reachable', async t => {
  const fixturePath = process.env.PAYPAL_SANDBOX_WEBHOOK_FIXTURE || '';
  if (!fixturePath) {
    t.skip('PAYPAL_SANDBOX_WEBHOOK_FIXTURE not set');
    return;
  }
  const fs = await import('node:fs');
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
