import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { createAuthenticator, submittersSchema, workersSchema } from './auth.js';
import { offpeakPolicySchema, type OffpeakPolicy } from './policy/offpeak.js';
import { createPlacementResolver, loadPlacementPolicy } from './policy/placement.js';

const flag = z.enum(['true', 'false']).default('false').transform((value) => value === 'true');
const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive());
const envSchema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  PORT: integer.pipe(z.number().max(65535)).optional(),
  ENDPOINT: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value);
    return url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash;
  }),
  BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  REGION: z.string().min(1),
  ACCESS_KEY_ID: z.string().min(1),
  SECRET_ACCESS_KEY: z.string().min(1),
  LOCAL_COMPUTE_SUBMITTERS_JSON: z.string().min(1),
  LOCAL_COMPUTE_WORKERS_JSON: z.string().min(1),
  LOCAL_COMPUTE_ENABLE_BUCKET_WRITES: flag,
  LOCAL_COMPUTE_BUCKET_PATH_STYLE: flag,
  SOFT_BUCKET_BYTES: integer.optional(),
  LOCAL_COMPUTE_OFFPEAK_POLICY_FILE: z.string().refine(isAbsolute).optional(),
  LOCAL_COMPUTE_OFFPEAK_POLICY_JSON: z.string().min(1).optional(),
  MAX_BUCKET_BYTES: integer.optional(),
});

function parseJson<T>(name: string, text: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new Error(`Invalid ${name}`);
  }
}

export function loadConfig(source: NodeJS.ProcessEnv, placementFile?: URL) {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment variables: ${result.error.issues.map((issue) => issue.path[0]).join(', ')}`);
  }
  const env = result.data;
  const maxBytes = env.MAX_BUCKET_BYTES ?? 100_000_000_000;
  const softBytes = env.SOFT_BUCKET_BYTES ?? Math.min(50_000_000_000, maxBytes);
  if (softBytes > maxBytes) throw new Error('SOFT_BUCKET_BYTES must not exceed MAX_BUCKET_BYTES');
  const auth = {
    submitters: parseJson('LOCAL_COMPUTE_SUBMITTERS_JSON', env.LOCAL_COMPUTE_SUBMITTERS_JSON, submittersSchema),
    workers: parseJson('LOCAL_COMPUTE_WORKERS_JSON', env.LOCAL_COMPUTE_WORKERS_JSON, workersSchema),
  };
  const policyFile = env.LOCAL_COMPUTE_OFFPEAK_POLICY_FILE;
  const policyJson = env.LOCAL_COMPUTE_OFFPEAK_POLICY_JSON;
  if (policyFile && policyJson) throw new Error('Set one off-peak policy source');
  let offpeakPolicy: OffpeakPolicy = {};
  if (policyFile) {
    try {
      offpeakPolicy = offpeakPolicySchema.parse(JSON.parse(readFileSync(policyFile, 'utf8')));
    } catch {
      throw new Error('Invalid LOCAL_COMPUTE_OFFPEAK_POLICY_FILE');
    }
  } else if (policyJson) {
    offpeakPolicy = parseJson('LOCAL_COMPUTE_OFFPEAK_POLICY_JSON', policyJson, offpeakPolicySchema);
  }
  const cloudWorkers = auth.workers.filter((worker) => worker.tier === 'cloud');
  const resolvePlacement = createPlacementResolver(loadPlacementPolicy(placementFile), cloudWorkers);
  return {
    offpeakPolicy,
    cloudWorkers,
    resolvePlacement,
    databaseUrl: env.DATABASE_URL,
    port: env.PORT ?? 8080,
    bucket: env.BUCKET,
    policy: { enabled: env.LOCAL_COMPUTE_ENABLE_BUCKET_WRITES, softBytes, maxBytes },
    authenticate: createAuthenticator(auth),
    s3: {
      endpoint: env.ENDPOINT,
      region: env.REGION,
      forcePathStyle: env.LOCAL_COMPUTE_BUCKET_PATH_STYLE,
      credentials: { accessKeyId: env.ACCESS_KEY_ID, secretAccessKey: env.SECRET_ACCESS_KEY },
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
    },
  };
}
