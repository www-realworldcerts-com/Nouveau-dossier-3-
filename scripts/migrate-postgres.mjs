#!/usr/bin/env node
/**
 * Apply db/schema.sql to the database named by DATABASE_URL.
 *
 * Safe to run more than once: every statement is IF NOT EXISTS.
 *
 * Usage:
 *   DATABASE_URL=postgres://... node scripts/migrate-postgres.mjs
 */
import { createPostgresPool, postgresUrlFromEnv, readSchemaSql } from '../src/data/postgres-store.mjs';

async function main() {
    if (!postgresUrlFromEnv()) {
        process.stderr.write('DATABASE_URL is not set. Save it as a project secret, then run this again.\n');
        process.exitCode = 1;
        return;
    }
    const pool = await createPostgresPool();
    try {
        await pool.query(readSchemaSql());
        process.stdout.write(`${JSON.stringify({ ok: true, applied: 'db/schema.sql' })}\n`);
    } finally {
        await pool.end();
    }
}

main().catch((error) => {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = 1;
});
