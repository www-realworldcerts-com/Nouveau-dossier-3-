#!/usr/bin/env node
// Start a throwaway PostgreSQL 16 server for the real-Postgres webhook tests.
// Usage:
//   PG_BIN=/path/to/postgresql/16/bin node scripts/local-postgres.mjs start
//   DATABASE_URL=... node scripts/local-postgres.mjs test
//   node scripts/local-postgres.mjs stop
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.PGDATA || path.join(os.tmpdir(), 'realworldcerts-pg16');
const port = process.env.PGPORT || '55433';
const database = process.env.PGDATABASE || 'webhook_test';
const user = process.env.PGUSER || 'postgres';
const logFile = path.join(os.tmpdir(), `realworldcerts-pg16-${port}.log`);
const databaseUrl = `postgres://${user}@127.0.0.1:${port}/${database}`;

function findBinDir() {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const fromConfig = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  if (fromConfig.status === 0 && fromConfig.stdout.trim()) return fromConfig.stdout.trim();
  return '';
}

const binDir = findBinDir();

function bin(name) {
  return binDir ? path.join(binDir, name) : name;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function mustRun(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`${path.basename(command)} failed${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

function pgArgs() {
  return ['-h', '127.0.0.1', '-p', port, '-U', user];
}

function isRunning() {
  if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) return false;
  const result = run(bin('pg_ctl'), ['-D', dataDir, 'status']);
  return result.status === 0;
}

function checkVersion() {
  const result = mustRun(bin('psql'), [...pgArgs(), '-d', 'postgres', '-tAc', 'SHOW server_version_num']);
  const version = Number(result.stdout.trim());
  if (Math.trunc(version / 10000) !== 16) {
    throw new Error(`expected PostgreSQL 16, got server_version_num ${version}. Set PG_BIN to PostgreSQL 16 binaries.`);
  }
  const server = mustRun(bin('psql'), [...pgArgs(), '-d', 'postgres', '-tAc', 'SHOW server_version']);
  console.log(`PostgreSQL ${server.stdout.trim()}`);
}

function ensureDatabase() {
  const exists = mustRun(bin('psql'), [...pgArgs(), '-d', 'postgres', '-tAc', `SELECT 1 FROM pg_database WHERE datname = '${database}'`]);
  if (exists.stdout.trim() === '1') return;
  mustRun(bin('createdb'), [...pgArgs(), database]);
}

function migrate() {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'migrate-postgres.mjs')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: databaseUrl }
  });
  if (result.status !== 0) throw new Error('migrations failed');
}

function start() {
  if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
    const probe = spawnSync(bin('initdb'), ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) {
      throw new Error('PostgreSQL binaries not found. Install PostgreSQL 16 or set PG_BIN to its bin directory.');
    }
    fs.mkdirSync(dataDir, { recursive: true });
    mustRun(bin('initdb'), ['-D', dataDir, '-U', user, '-A', 'trust', '--encoding=UTF8', '--no-locale']);
  }
  if (!isRunning()) {
    mustRun(bin('pg_ctl'), ['-D', dataDir, '-l', logFile, '-o', `-p ${port} -h 127.0.0.1`, '-w', 'start']);
  }
  checkVersion();
  ensureDatabase();
  migrate();
  console.log('Local Postgres is ready.');
  console.log(`DATABASE_URL=${databaseUrl}`);
  console.log(`Run the proof: DATABASE_URL=${databaseUrl} npm run test:webhook-claims`);
}

function stop() {
  if (!isRunning()) {
    console.log('Local Postgres is not running.');
    return;
  }
  mustRun(bin('pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop']);
  console.log('Local Postgres stopped.');
}

function status() {
  console.log(isRunning() ? `Local Postgres is running. DATABASE_URL=${databaseUrl}` : 'Local Postgres is not running.');
}

const action = process.argv[2] || 'start';
try {
  if (action === 'start') start();
  else if (action === 'stop') stop();
  else if (action === 'status') status();
  else if (action === 'test') {
    start();
    const result = spawnSync('npm', ['run', 'test:webhook-claims'], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_URL: databaseUrl }
    });
    if (result.status !== 0) process.exitCode = result.status;
  } else {
    console.error('Usage: node scripts/local-postgres.mjs [start|stop|status|test]');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error?.message ?? error);
  process.exitCode = 1;
}
