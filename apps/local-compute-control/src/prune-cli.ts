import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { z } from 'zod';
import { loadConfig } from './config.js';
import { pruneEphemeral } from './prune.js';
import { S3Bucket } from './s3.js';

const ttlSchema = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(3650)).optional();

export function pruneSettings(args: string[], source: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: {
      apply: { type: 'boolean', default: false },
      'ttl-days': { type: 'string' },
    },
  });
  const ttlDays = ttlSchema.parse(values['ttl-days']);
  const config = loadConfig(source);
  if (values.apply && config.policy.enabled) throw new Error('Disable bucket writes and drain in-flight uploads before applying prune');
  return { config, apply: values.apply, ttlDays };
}

async function main(args: string[]) {
  let settings: ReturnType<typeof pruneSettings>;
  try {
    settings = pruneSettings(args, process.env);
  } catch {
    console.error('Prune configuration invalid. Use [--apply] [--ttl-days 1..3650]. Disable bucket writes before applying.');
    process.exitCode = 1;
    return;
  }
  const { config, apply, ttlDays } = settings;
  const pool = new Pool({
    connectionString: config.databaseUrl, connectionTimeoutMillis: 5000, statement_timeout: 15_000, lock_timeout: 10_000,
  });
  const s3 = apply ? new S3Client({ ...config.s3, maxAttempts: 2 }) : undefined;
  try {
    const result = await pruneEphemeral(pool, ttlDays, s3 ? new S3Bucket(s3, config.bucket) : undefined);
    console.info(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...result }));
  } finally {
    s3?.destroy();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).catch(() => {
    console.error('Prune failed. Check the database, bucket configuration, and runtime permissions.');
    process.exitCode = 1;
  });
}
