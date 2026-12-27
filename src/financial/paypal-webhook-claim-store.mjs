import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getPostgresClient } from '../data/postgres-store.mjs';
import {
  fulfillmentQueueFile,
  usesPostgresFulfillmentQueue
} from '../real/fulfillment/PostgresFulfillmentQueue.mjs';

export function fileWebhookEventStore(queueFile) {
  const eventsFile = `${queueFile}.webhook-events.json`;
  const claimsDir = `${queueFile}.webhook-events.claims`;
  const read = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const claimFileFor = (eventId) => path.join(
    claimsDir,
    `${crypto.createHash('sha256').update(eventId).digest('hex')}.claim`
  );
  const readClaim = (claimFile) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };
  const finishClaim = (claimed, id) => {
    if (!claimed) return null;
    const savedAfterClaim = read()[id];
    if (savedAfterClaim && typeof savedAfterClaim === 'object') {
      const claimFile = claimFileFor(id);
      if (readClaim(claimFile)?.owner === claimed.owner) {
        try {
          fs.unlinkSync(claimFile);
        } catch {
          // A leftover claim file is harmless because the saved outcome wins.
        }
      }
      return { claimed: false, saved: savedAfterClaim };
    }
    return claimed;
  };
  return {
    async claim(eventId) {
      const saved = read()[eventId];
      if (saved && typeof saved === 'object') return { claimed: false, saved };
      fs.mkdirSync(claimsDir, { recursive: true });
      const leaseMs = webhookClaimLeaseMs();
      const tryClaim = () => {
        const owner = crypto.randomUUID();
        const claimedAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + leaseMs).toISOString();
        const claimFile = claimFileFor(eventId);
        try {
          fs.writeFileSync(
            claimFile,
            JSON.stringify({ event_id: eventId, owner, claimed_at: claimedAt, expires_at: expiresAt }),
            { flag: 'wx' }
          );
          return { claimed: true, owner };
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          return null;
        }
      };
      let claimed = finishClaim(tryClaim(), eventId);
      if (claimed) {
        return claimed;
      }
      const existingClaim = readClaim(claimFileFor(eventId));
      const claimedAtMs = Date.parse(existingClaim?.claimed_at || '');
      // Match the Postgres reclaim rule: a claim is reusable only after its
      // lease has fully elapsed (recorded_at + lease < now, strict).
      const expiryMs = Number.isFinite(claimedAtMs) ? claimedAtMs + leaseMs : NaN;
      if (Number.isFinite(expiryMs) && Date.now() > expiryMs) {
        try {
          fs.unlinkSync(claimFileFor(eventId));
        } catch {
          // Another request may have reclaimed or completed it first.
        }
        claimed = finishClaim(tryClaim(), eventId);
        if (claimed) {
          return claimed;
        }
      }
      return { claimed: false, saved: { outcome: 'PROCESSING' } };
    },
    async get(eventId) {
      const saved = read()[eventId];
      return saved && typeof saved === 'object' ? saved : null;
    },
    async complete(eventId, owner, outcome, aliases = []) {
      const claimFile = claimFileFor(eventId);
      if (readClaim(claimFile)?.owner !== owner) return false;
      const events = read();
      const savedOutcome = { outcome: String(outcome ?? 'UNKNOWN'), recorded_at: new Date().toISOString() };
      events[eventId] = savedOutcome;
      for (const alias of aliases || []) {
        const key = String(alias ?? '').trim();
        if (key && key !== eventId) events[key] = { ...savedOutcome };
      }
      fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
      fs.writeFileSync(eventsFile, `${JSON.stringify(events, null, 2)}\n`);
      if (readClaim(claimFile)?.owner === owner) {
        try {
          fs.unlinkSync(claimFile);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      return true;
    },
    async release(eventId, owner) {
      const claimFile = claimFileFor(eventId);
      if (readClaim(claimFile)?.owner !== owner) return false;
      try {
        fs.unlinkSync(claimFile);
      } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
      return true;
    }
  };
}

export function postgresWebhookEventStore(pg) {
  async function loadSaved(eventId) {
    const result = await pg.query(
      'SELECT outcome FROM paypal_webhook_events WHERE event_id = $1',
      [eventId]
    );
    const row = result?.rows?.[0];
    return row ? { outcome: row.outcome ?? null } : null;
  }
  return {
    async get(eventId) {
      return loadSaved(eventId);
    },
    async claim(eventId) {
      const owner = crypto.randomUUID();
      const leaseMs = webhookClaimLeaseMs();
      const result = await pg.query(
        `INSERT INTO paypal_webhook_events (event_id, outcome, claim_owner, recorded_at)
         VALUES ($1, 'PROCESSING', $2, now())
         ON CONFLICT (event_id) DO UPDATE
            SET claim_owner = EXCLUDED.claim_owner,
                recorded_at = now()
          WHERE paypal_webhook_events.outcome = 'PROCESSING'
            AND paypal_webhook_events.recorded_at < now() - ($3::bigint * interval '1 millisecond')
         RETURNING event_id`,
        [eventId, owner, leaseMs]
      );
      if (result?.rows?.length) return { claimed: true, owner };
      let saved = null;
      try {
        saved = await loadSaved(eventId);
      } catch {
        // The event exists, so a failed outcome read must not let this request act.
      }
      if (saved) return { claimed: false, saved };
      return { claimed: false, saved: { outcome: 'PROCESSING' } };
    },
    async complete(eventId, owner, outcome, aliases = []) {
      const savedOutcome = String(outcome ?? 'UNKNOWN');
      const result = await pg.query(
        `UPDATE paypal_webhook_events
            SET outcome = $2, recorded_at = now(), claim_owner = NULL
          WHERE event_id = $1 AND outcome = 'PROCESSING'
            AND (claim_owner = $3 OR claim_owner IS NULL)
          RETURNING event_id`,
        [eventId, savedOutcome, owner]
      );
      if ((result?.rowCount ?? result?.rows?.length ?? 0) === 0) return false;
      const keys = [...new Set((aliases || []).map((alias) => String(alias ?? '').trim()).filter((key) => key && key !== eventId))];
      for (const key of keys) {
        await pg.query(
          `INSERT INTO paypal_webhook_events (event_id, outcome, recorded_at)
           VALUES ($1, $2, now())
           ON CONFLICT (event_id) DO UPDATE
              SET outcome = EXCLUDED.outcome,
                  recorded_at = EXCLUDED.recorded_at`,
          [key, savedOutcome]
        );
      }
      return true;
    },
    async release(eventId, owner) {
      const result = await pg.query(
        `DELETE FROM paypal_webhook_events
          WHERE event_id = $1 AND outcome = 'PROCESSING'
            AND (claim_owner = $2 OR claim_owner IS NULL)
          RETURNING event_id`,
        [eventId, owner]
      );
      return (result?.rowCount ?? result?.rows?.length ?? 0) > 0;
    }
  };
}

export async function openWebhookEventStore({ env = process.env, client = null, queueFile = null } = {}) {
  try {
    const pg = client || await getPostgresClient(env);
    if (pg) return postgresWebhookEventStore(pg);
  } catch {
    // A saved-event check must not stop a refund or dispute revocation.
  }
  const file = queueFile || (!usesPostgresFulfillmentQueue(env) ? fulfillmentQueueFile(env) : null);
  return file ? fileWebhookEventStore(file) : null;
}

/** Saved outcome for one webhook event key, or null when none is saved. */
export async function getSavedWebhookEventOutcome(eventId, {
  env = process.env,
  client = null,
  queueFile = null
} = {}) {
  const key = String(eventId ?? '').trim();
  if (!key) return null;
  const store = await openWebhookEventStore({ env, client, queueFile });
  if (!store) return null;
  const saved = await store.get(key);
  return saved?.outcome ? String(saved.outcome) : null;
}

const DEFAULT_STUCK_PROCESSING_MS = 15 * 60 * 1000;

function webhookClaimLeaseMs(env = process.env) {
  const ms = Number(env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_STUCK_PROCESSING_MS;
}

/**
 * List PayPal webhook claims that stayed in PROCESSING longer than the stuck
 * threshold, from Postgres or the local file claim store.
 */
export async function listStuckPayPalWebhookEvents({
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date()
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const configuredMs = Number(env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS);
  const thresholdMs = Number.isFinite(configuredMs) && configuredMs > 0
    ? configuredMs
    : DEFAULT_STUCK_PROCESSING_MS;
  const useFile = Boolean(queueFile) || !usesPostgresFulfillmentQueue(env);
  if (useFile) {
    const file = queueFile ? path.resolve(queueFile) : fulfillmentQueueFile(env);
    const claimsDir = `${file}.webhook-events.claims`;
    let names = [];
    try {
      names = fs.readdirSync(claimsDir).filter((name) => name.endsWith('.claim'));
    } catch {
      return [];
    }
    const stuck = [];
    for (const name of names) {
      const claimFile = path.join(claimsDir, name);
      let claim = null;
      try {
        claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
      } catch {
        continue;
      }
      const claimedMs = Date.parse(claim?.claimed_at || '');
      const stampMs = Number.isFinite(claimedMs) ? claimedMs : fs.statSync(claimFile).mtimeMs;
      if (at.getTime() - stampMs < thresholdMs) continue;
      stuck.push({
        event_id: String(claim?.event_id ?? '').trim() || name.replace(/\.claim$/, ''),
        recorded_at: new Date(stampMs).toISOString()
      });
    }
    return stuck.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  }
  const pg = client || await getPostgresClient(env);
  if (!pg) return [];
  const result = await pg.query(
    `SELECT event_id, recorded_at, now() AS state_now
       FROM paypal_webhook_events
      WHERE outcome = 'PROCESSING'
      ORDER BY recorded_at ASC`
  );
  const stuck = [];
  for (const row of result?.rows ?? []) {
    const recordedMs = Date.parse(row.recorded_at);
    const clockMs = Date.parse(row.state_now) || at.getTime();
    if (!Number.isFinite(recordedMs) || clockMs - recordedMs < thresholdMs) continue;
    stuck.push({
      event_id: String(row.event_id),
      recorded_at: new Date(recordedMs).toISOString()
    });
  }
  return stuck;
}

/**
 * Reclaim PayPal webhook claims that stayed in PROCESSING past the lease, so a
 * retry can act without a manual row or file deletion. Only expired claims are
 * touched; a live claim is left alone.
 */
export async function reclaimExpiredPayPalWebhookClaims({
  env = process.env,
  client = null,
  queueFile = null,
  now = new Date()
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const configuredMs = Number(env.PAYPAL_WEBHOOK_STUCK_PROCESSING_MS);
  const thresholdMs = Number.isFinite(configuredMs) && configuredMs > 0
    ? configuredMs
    : 15 * 60 * 1000;
  const useFile = Boolean(queueFile) || !usesPostgresFulfillmentQueue(env);
  if (useFile) {
    const file = queueFile ? path.resolve(queueFile) : fulfillmentQueueFile(env);
    const claimsDir = `${file}.webhook-events.claims`;
    let names = [];
    try {
      names = fs.readdirSync(claimsDir).filter((name) => name.endsWith('.claim'));
    } catch {
      return [];
    }
    const reclaimed = [];
    for (const name of names) {
      const claimFile = path.join(claimsDir, name);
      let claim = null;
      try {
        claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
      } catch {
        continue;
      }
      const claimedMs = Date.parse(claim?.claimed_at || '');
      const stampMs = Number.isFinite(claimedMs) ? claimedMs : NaN;
      if (!Number.isFinite(stampMs) || at.getTime() - stampMs < thresholdMs) continue;
      try {
        fs.unlinkSync(claimFile);
      } catch {
        continue;
      }
      reclaimed.push({
        event_id: String(claim?.event_id ?? '').trim() || name.replace(/\.claim$/, ''),
        recorded_at: new Date(stampMs).toISOString()
      });
    }
    return reclaimed.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  }
  const pg = client || await getPostgresClient(env);
  if (!pg) return [];
  const result = await pg.query(
    `DELETE FROM paypal_webhook_events
       WHERE outcome = 'PROCESSING'
         AND recorded_at < now() - ($1::bigint * interval '1 millisecond')
     RETURNING event_id, recorded_at`,
    [thresholdMs]
  );
  const reclaimed = [];
  for (const row of result?.rows ?? []) {
    const recordedMs = Date.parse(row.recorded_at);
    reclaimed.push({
      event_id: String(row.event_id),
      recorded_at: Number.isFinite(recordedMs) ? new Date(recordedMs).toISOString() : String(row.recorded_at)
    });
  }
  return reclaimed.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
}
