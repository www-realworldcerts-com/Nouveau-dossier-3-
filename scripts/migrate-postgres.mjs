#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPostgresPool, postgresUrlFromEnv } from '../src/data/postgres-store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(root, 'db', 'migrations');

function migrations() {
  return fs.readdirSync(dir)
    .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
    .map((name) => ({
      version: name.replace(/\.up\.sql$/, ''),
      number: Number(name.match(/^(\d+)/)[1]),
      up: path.join(dir, name),
      down: path.join(dir, name.replace(/\.up\.sql$/, '.down.sql'))
    }))
    .sort((a, b) => a.number - b.number);
}

async function main() {
  if (!postgresUrlFromEnv()) {
    console.error('DATABASE_URL is not set.');
    process.exitCode = 1;
    return;
  }
  const pool = await openPostgresPool();
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);

    const applied = (await pool.query('SELECT version FROM schema_migrations ORDER BY applied_at')).rows.map((r) => r.version);
    const appliedSet = new Set(applied);
    const ordered = migrations();

    const pending = ordered.filter((m) => !appliedSet.has(m.version));
    for (const migration of pending) {
      await pool.query(fs.readFileSync(migration.up, 'utf8'));
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [migration.version]);
      console.log(`Applied ${migration.version}.`);
    }
    if (pending.length === 0) console.log('No pending migrations.');
  } finally {
    await pool.end();
  }
}

main().catch((error) => { console.error(error?.message ?? error); process.exitCode = 1; });