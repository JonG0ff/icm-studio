import { z } from 'zod';
import { placementSchema } from './policy/placement.js';
import { slug } from './slug.js';

export { slug } from './slug.js';

export const MAX_JOB_PAYLOAD_BYTES = 256 * 1024;

export const lanes = z.enum(['api_container', 'browser_container', 'native_media']);
export const mode = z.enum(['active', 'idle', 'paused']);
export const jobId = z.uuid().transform((value) => value.toLowerCase());
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const filename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/);
const objectKey = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,319}$/)
  .refine((key) => key.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
const bytes = z.number().int().min(0).max(5_000_000_000);
const retention = z.enum(['ephemeral', 'retained']).default('ephemeral');

export const artifactSchema = z.strictObject({ objectKey, sha256, bytes, retention });

function hasDiscardedInputKey(input: unknown) {
  const pending = [input];
  const visited = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' || visited.has(value)) continue;
    if (Object.hasOwn(value, '__proto__')) return true;
    visited.add(value);
    for (const member of Object.values(value)) pending.push(member);
  }
  return false;
}

const jobPayloadSchema = z.preprocess((value, ctx) => {
  // Zod drops this key while parsing JSON records. Validate recipe input first.
  if (value !== null && typeof value === 'object' && 'input' in value && hasDiscardedInputKey(value.input)) {
    ctx.addIssue({ code: 'custom', path: ['input'], message: 'recipe input cannot contain __proto__ keys' });
  }
  return value;
}, z.record(z.string(), z.json())
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= MAX_JOB_PAYLOAD_BYTES, 'payload exceeds 256 KiB'));

export const enqueueSchema = z.strictObject({
  kind: slug,
  lane: lanes,
  requiresArchiveDrive: z.boolean().optional(),
  priority: z.number().int().min(-1000).max(1000).default(0),
  offpeakOnly: z.boolean().default(false),
  idleOnly: z.boolean().default(false),
  offpeakProvider: slug.optional(),
  providerCalls: z.number().int().min(1).max(100_000).default(1),
  payload: jobPayloadSchema.default({}),
  inputs: z.array(artifactSchema).max(100).default([]),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  placement: placementSchema.optional(),
}).superRefine((job, ctx) => {
  if (job.lane === 'native_media' && job.requiresArchiveDrive === false) {
    ctx.addIssue({ code: 'custom', path: ['requiresArchiveDrive'], message: 'native media requires the archive drive' });
  }
  if ((job.offpeakOnly || job.providerCalls !== 1) && !job.offpeakProvider) {
    ctx.addIssue({ code: 'custom', path: ['offpeakProvider'], message: 'off-peak jobs and multi-call budgets require a provider' });
  }
  if (job.inputs.some((input) => {
    const [prefix, hash, name, extra] = input.objectKey.split('/');
    return prefix !== 'compute-inputs' || hash !== input.sha256 || !filename.safeParse(name).success || extra !== undefined;
  })) ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'expected a content-addressed input key' });
  if (new Set(job.inputs.map((input) => input.objectKey)).size !== job.inputs.length) {
    ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'duplicate input keys' });
  }
});

export const claimSchema = z.strictObject({
  mode,
  openLanes: z.array(lanes).max(3).default([]),
  archiveDriveMounted: z.boolean().default(false),
  offpeakProviders: z.array(slug).max(32).default([]),
});

const attempt = z.number().int().min(1).max(10);
export const heartbeatSchema = z.strictObject({
  mode,
  leases: z.array(z.strictObject({ jobId, attempt })).max(64).default([]),
}).refine(({ leases }) => new Set(leases.map((lease) => lease.jobId)).size === leases.length);

export const completeSchema = z.strictObject({
  attempt,
  status: z.enum(['completed', 'needs_review', 'failed']),
  outputs: z.array(artifactSchema).max(100).default([]),
  archives: z.array(z.strictObject({
    objectKey, direction: z.enum(['input', 'output']), path: z.string().min(1).max(1024)
      .refine((path) => /^\/(?:[^/\x00-\x1f]+\/)+icm-vault\/(?:raw|outputs)\/[0-9a-f]{64}$/.test(path) &&
        path.split('/').every((part) => part !== '.' && part !== '..')),
  })).max(200).optional(),
  metrics: z.record(z.string().max(80), z.json()).default({}),
  errorSummary: z.string().trim().min(1).max(1000).optional(),
}).refine(({ outputs }) => new Set(outputs.map((output) => output.objectKey)).size === outputs.length);

const storageLease = { jobId, attempt };
const upload = { method: z.literal('PUT'), filename, bytes, sha256, retention };
export const presignSchema = z.discriminatedUnion('method', [
  z.strictObject({ ...storageLease, method: z.literal('GET'), objectKey }),
  z.strictObject({ ...storageLease, ...upload }),
]);

export const submitterPresignSchema = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('GET'), jobId, objectKey }),
  z.strictObject(upload),
]);

const workerIdentity = { id: slug, name: z.string().min(1).max(120), lanes: z.array(lanes).min(1).max(3) };
export const localWorkerSchema = z.strictObject({ ...workerIdentity, tier: z.literal('local').default('local') });
// Plain HTTP would send the worker bearer in cleartext, so allow it only on
// Railway's private network and loopback.
const PLAIN_HTTP_HOSTS = /^(?:[a-z0-9-]+\.railway\.internal|localhost|127\.0\.0\.1|\[::1\])$/i;
const wakeUrl = z.url({ protocol: /^https?$/ }).refine(
  (value) => /^https?:\/\/[^\s@/?#\\]+(?:\/[^?#]*)?$/i.test(value),
  'expected an HTTP(S) URL with no credentials, query or fragment',
).refine(
  (value) => { const url = new URL(value); return url.protocol === 'https:' || PLAIN_HTTP_HOSTS.test(url.hostname); },
  'expected HTTPS unless the host is *.railway.internal or loopback',
);
export const cloudWorkerSchema = z.strictObject({
  ...workerIdentity, tier: z.literal('cloud'), kinds: z.array(slug).min(1), wakeUrl,
});
export const workerSchema = z.discriminatedUnion('tier', [localWorkerSchema, cloudWorkerSchema]);
export type Worker = z.input<typeof localWorkerSchema> | Omit<z.infer<typeof cloudWorkerSchema>, 'wakeUrl'>;
export type Artifact = z.infer<typeof artifactSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type Enqueue = z.infer<typeof enqueueSchema>;
export type Heartbeat = z.infer<typeof heartbeatSchema>;
export type Completion = z.infer<typeof completeSchema>;
export type Presign = z.infer<typeof presignSchema>;
export type SubmitterPresign = z.infer<typeof submitterPresignSchema>;
