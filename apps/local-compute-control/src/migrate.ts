import { readFile, readdir } from 'node:fs/promises';
import type { Pool } from 'pg';
import { transaction } from './db.js';

export async function migrate(pool: Pool) {
  const directory = new URL('../migrations/', import.meta.url);
  const files = (await readdir(directory)).filter((name) => /^\d{4}_[a-z_]+\.sql$/.test(name)).sort();
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(7605300101)');
    await client.query(`CREATE TABLE IF NOT EXISTS compute_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ name: string }>('SELECT name FROM compute_migrations');
    const names = new Set(applied.rows.map(({ name }) => name));
    for (const file of files) {
      if (names.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), 'utf8'));
      await client.query('INSERT INTO compute_migrations (name) VALUES ($1)', [file]);
    }
  });
}
