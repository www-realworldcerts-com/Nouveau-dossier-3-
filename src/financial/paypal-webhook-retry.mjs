import { getPostgresClient } from '../data/postgres-store.mjs';
import { processPayPalRevocationEvent } from './access-revocation.mjs';
import { postgresWebhookDeadLetterStore } from './paypal-webhook-dead-letter.mjs';

/**
 * Outcomes that mean a dead-lettered revocation no longer needs a retry: the
 * revocation worked, the support alert was sent, or another request already
 * finished the event.
 */
const SETTLED_REASONS = new Set(['REVOKED', 'PARTIAL_REFUND']);

function isSettled(result) {
  if (!result) return false;
  if (result.deduped === true && result.reason === 'ALREADY_PROCESSED') return true;
  if (result.alert?.ok === true) return true;
  return SETTLED_REASONS.has(String(result.reason ?? ''));
}

/**
 * Re-run pending dead letter events. Each event goes through the normal
 * webhook handler, so the claim, queue write, support alert and dedupe rules
 * are the same as a PayPal replay.
 */
export async function retryPaypalWebhookDeadLetters({
  env = process.env,
  client = null,
  limit = 10,
  now = new Date(),
  fetchImpl = globalThis.fetch
} = {}) {
  const pg = client || await getPostgresClient(env);
  if (!pg) throw new Error('Dead letter retry needs Postgres: set DATABASE_URL.');
  const store = postgresWebhookDeadLetterStore(pg);
  const pending = await store.listPending({ limit });
  const resolved = [];
  const stillPending = [];

  for (const row of pending) {
    const key = row.dead_letter_key;
    let result;
    try {
      result = await processPayPalRevocationEvent(row.payload, {
        env,
        client: pg,
        now,
        fetchImpl
      });
    } catch (error) {
      const failure = { reason: 'RETRY_FAILED', error: String(error?.message ?? error).slice(0, 300) };
      try {
        await store.noteFailure(key, failure);
      } catch {
        // The row stays pending; the next run tries again.
      }
      stillPending.push({ dead_letter_key: key, reason: failure.reason, error: failure.error });
      continue;
    }

    if (isSettled(result)) {
      await store.resolve(key, result.reason);
      resolved.push({
        dead_letter_key: key,
        reason: result.reason,
        ...(result.deduped ? { deduped: true } : {})
      });
    } else {
      // The handler recorded the new attempt when the alert also failed.
      stillPending.push({ dead_letter_key: key, reason: result.reason, error: result.error ?? null });
    }
  }

  return {
    at: new Date(now).toISOString(),
    pending: pending.length,
    resolved,
    still_pending: stillPending
  };
}
