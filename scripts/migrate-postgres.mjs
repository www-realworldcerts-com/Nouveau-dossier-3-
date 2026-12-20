#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPostgresPool, postgresUrlFromEnv } from '../src/data/postgres-store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(root, 'db', 'migrations');

function migrations() {
  const found = fs.readdirSync(dir)
    .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
    .map((name) => ({
      name,
      version: name.replace(/\.up\.sql$/, ''),
      number: Number(name.match(/^(\d+)/)[1]),
      up: path.join(dir, name)
    }))
    .sort((a, b) => a.number - b.number || a.name.localeCompare(b.name));
  for (let index = 1; index < found.length; index += 1) {
    if (found[index].number === found[index - 1].number) {
      throw new Error(`Duplicate migration number ${found[index].number}: ${found[index - 1].name} and ${found[index].name}`);
    }
  }
  return found;
}

async function main() {
  if (!postgresUrlFromEnv()) {
    console.error('DATABASE_URL is not set.');
    process.exitCode = 1;
    return;
  }
  const ordered = migrations();
  const pool = await openPostgresPool();
  let connection = null;
  let pending = [];
  try {
    connection = await pool.connect();
    await connection.query('BEGIN');
    // Serialise concurrent deploys so two runners cannot apply the same step.
    await connection.query("SELECT pg_advisory_xact_lock(hashtext('schema_migrations'))");
    await connection.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const applied = (await connection.query('SELECT version FROM schema_migrations ORDER BY applied_at')).rows.map((r) => r.version);
    const appliedSet = new Set(applied);
    pending = ordered.filter((m) => !appliedSet.has(m.version));
    for (const migration of pending) {
      await connection.query(fs.readFileSync(migration.up, 'utf8'));
      await connection.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [migration.version]);
    }
    await connection.query('COMMIT');
  } catch (error) {
    try { await connection?.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    connection?.release?.();
    await pool.end();
  }
  for (const migration of pending) console.log(`Applied ${migration.version}.`);
  if (pending.length === 0) console.log('No pending migrations.');
}

main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });
