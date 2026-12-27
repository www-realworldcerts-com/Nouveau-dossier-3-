import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fileWebhookEventStore } from '../src/financial/paypal-webhook-claim-store.mjs';

function tempQueueFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-claim-file-'));
  return path.join(dir, 'fulfillment_queue.log');
}

test('file store claim returns claimed on first call', async () => {
  const queueFile = tempQueueFile();
  const store = fileWebhookEventStore(queueFile);
  const result = await store.claim('refund:REF-1');
  assert.equal(result.claimed, true);
  assert.ok(result.owner);
});

test('file store claim returns saved outcome after complete', async () => {
  const queueFile = tempQueueFile();
  const store = fileWebhookEventStore(queueFile);
  const claim = await store.claim('refund:REF-2');
  assert.equal(claim.claimed, true);
  const ok = await store.complete('refund:REF-2', claim.owner, 'REVOKED');
  assert.equal(ok, true);
  const second = await store.claim('refund:REF-2');
  assert.equal(second.claimed, false);
  assert.equal(second.saved.outcome, 'REVOKED');
});

test('file store release frees an uncompleted claim', async () => {
  const queueFile = tempQueueFile();
  const store = fileWebhookEventStore(queueFile);
  const claim = await store.claim('refund:REF-3');
  assert.equal(claim.claimed, true);
  const released = await store.release('refund:REF-3', claim.owner);
  assert.equal(released, true);
  const again = await store.claim('refund:REF-3');
  assert.equal(again.claimed, true);
});

test('file store reclaims an expired claim', async () => {
  const queueFile = tempQueueFile();
  const claimsDir = `${queueFile}.webhook-events.claims`;
  fs.mkdirSync(claimsDir, { recursive: true });
  const crypto = await import('node:crypto');
  const claimFile = path.join(claimsDir, `${crypto.createHash('sha256').update('refund:REF-4').digest('hex')}.claim`);
  fs.writeFileSync(claimFile, JSON.stringify({
    event_id: 'refund:REF-4',
    owner: 'old-owner',
    claimed_at: new Date(Date.now() - 100000).toISOString(),
    expires_at: new Date(Date.now() - 99999).toISOString()
  }));
  const store = fileWebhookEventStore(queueFile);
  const previous = process.env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS;
  process.env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS = '1';
  try {
    const result = await store.claim('refund:REF-4');
    assert.equal(result.claimed, true);
  } finally {
    process.env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS = previous;
  }
});

test('file store complete writes aliases', async () => {
  const queueFile = tempQueueFile();
  const store = fileWebhookEventStore(queueFile);
  const claim = await store.claim('refund:REF-5');
  const ok = await store.complete('refund:REF-5', claim.owner, 'REVOKED', ['order:ORD-5']);
  assert.equal(ok, true);
  const saved = await store.get('order:ORD-5');
  assert.equal(saved.outcome, 'REVOKED');
});
