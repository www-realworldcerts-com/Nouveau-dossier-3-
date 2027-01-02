#!/usr/bin/env node
// Prove that every migration applies, in order, on an empty database.
// Creates a throwaway database on the server named by DATABASE_URL, runs
// scripts/migrate-postgres.mjs against it, checks the recorded versions and
// the stuck, requeue and audit columns, then drops the throwaway database.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.resolve(root, 'db', 'migrations');
const migrateScript = path.join(root, 'scripts', 'migrate-postgres.mjs');

function expectedVersions() {
  return fs.readdirSync(migrationsDir)
    .filter((name) => /^\d+_.*\.up\.sql$/.test(name))
    .map((name) => ({
      version: name.replace(/\.up\.sql$/, ''),
      number: Number(name.match(/^(\d+)/)[1])
    }))
    .sort((a, b) => a.number - b.number)
    .map((item) => item.version);
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
  const baseUrl = new URL(process.env.DATABASE_URL);
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  const name = `migration_order_check_${process.pid}`;
  const targetUrl = new URL(baseUrl);
  targetUrl.pathname = `/${name}`;

  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  let created = false;
  let target = null;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;

    const run = spawnSync(process.execPath, [migrateScript], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: targetUrl.toString() },
      encoding: 'utf8'
    });
    if (run.error) throw run.error;
    if (run.status !== 0) {
      throw new Error(`db:migrate failed on an empty database (exit ${run.status}): ${run.stderr || run.stdout}`);
    }

    target = new pg.Client({ connectionString: targetUrl.toString() });
    await target.connect();
    const expected = expectedVersions().sort();
    const rows = (await target.query(
      'SELECT version FROM schema_migrations ORDER BY version'
    )).rows.map((row) => row.version);
    if (rows.join('\n') !== expected.join('\n')) {
      throw new Error(`applied migrations do not match the files: expected ${expected.join(', ')}, got ${rows.join(', ')}`);
    }
    const requiredColumns = [
      'requeue_count', 'requeue_reason', 'requeued_at', 'requeued_by',
      'resolved_by', 'resolved_reason', 'stuck_at', 'stuck_reason'
    ];
    const columns = (await target.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'paypal_webhook_dead_letters'
          AND column_name = ANY($1::text[])`,
      [requiredColumns]
    )).rows.map((row) => row.column_name).sort();
    if (columns.join(', ') !== requiredColumns.join(', ')) {
      throw new Error(`migrations 015, 016 and 018 did not add the dead-letter columns (found: ${columns.join(', ') || 'none'})`);
    }
    console.log(`Applied ${rows.length} migrations in order on an empty database.`);
  } finally {
    if (target) await target.end().catch(() => {});
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error?.message ?? error);
  process.exitCode = 1;
});
