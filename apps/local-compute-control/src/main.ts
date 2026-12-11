import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { buildApp } from './http.js';
import { migrate } from './migrate.js';
import { PlacementPolicyError } from './policy/placement.js';
import { Queue } from './queue.js';
import { S3Bucket } from './s3.js';
import { Storage } from './storage.js';
import { startSweeper } from './sweeper.js';
import { wakeRunners } from './wake.js';

async function main() {
  const config = loadConfig(process.env);
  const database = { connectionString: config.databaseUrl, connectionTimeoutMillis: 5000, statement_timeout: 15_000 };
  const pool = new Pool(database);
  // Inventory runs under a cross-instance lock. Its waiters must not take queue or heartbeat connections.
  const storagePool = new Pool({ ...database, max: 2, lock_timeout: 10_000 });
  const s3 = new S3Client({ ...config.s3, maxAttempts: 2 });
  const queue = new Queue(pool, config.offpeakPolicy, config.resolvePlacement);
  const bucket = new S3Bucket(s3, config.bucket);
  const storage = new Storage(storagePool, bucket, config.policy);
  const app = buildApp({ queue, storage, auth: config.authenticate });
  for (const connectionPool of [pool, storagePool]) {
    connectionPool.on('error', () => console.error('Local compute control database connection failed'));
  }
  try {
    await migrate(pool);
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (error) {
    await Promise.all([pool.end(), storagePool.end()]);
    s3.destroy();
    throw error;
  }
  console.info('Local compute control is listening');

  const stop = startSweeper(async () => {
    const swept = await queue.sweep();
    try {
      const kinds = await queue.wakeableKinds(config.cloudWorkers);
      await wakeRunners(config.cloudWorkers, kinds, (workerId, status) => {
        console.error('Local compute cloud wake failed', { workerId, status });
      });
    } catch {
      console.error('Local compute cloud wake discovery failed');
    }
    return swept;
  }, () => console.error('Local compute control lease sweep failed'));
  const shutdown = async () => {
    try {
      await Promise.all([app.close(), stop()]);
    } finally {
      await Promise.all([pool.end(), storagePool.end()]);
      s3.destroy();
    }
  };
  const onSignal = () => {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    void shutdown().catch(() => {
      console.error('Local compute control shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}

void main().catch((error) => {
  console.error(error instanceof PlacementPolicyError ? error.message :
    'Local compute control failed to start. Check runtime variables and database connectivity.');
  process.exitCode = 1;
});
