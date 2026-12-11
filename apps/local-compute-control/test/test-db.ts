import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { migrate } from '../src/migrate.js';

export function postgresTestDatabase() {
  const schema = `phase1_test_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool | undefined;
  let pool: Pool | undefined;
  let schemaCreated = false;

  beforeAll(async () => {
    const connectionString = process.env.TEST_DATABASE_URL;
    if (!connectionString) {
      throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database for the integration suite');
    }
    admin = new Pool({ connectionString, connectionTimeoutMillis: 3000 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    pool = new Pool({
      connectionString,
      options: `-c search_path=${schema} -c lock_timeout=1500`,
      connectionTimeoutMillis: 3000,
    });
    await migrate(pool);
  });

  afterAll(async () => {
    try {
      await pool?.end();
      if (schemaCreated) await admin?.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin?.end();
    }
  });

  return {
    get pool(): Pool {
      if (!pool) throw new Error('Access the integration database from a test or test hook');
      return pool;
    },
  };
}
