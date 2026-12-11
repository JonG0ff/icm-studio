import { z } from 'zod';

export const laneSchema = z.enum(['api_container', 'browser_container']);
export const inputSchema = z.record(z.string(), z.json());
export const filenameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/);
export const maxArtifactBytes = 5_000_000_000;
export const maxInputBytes = 256 * 1024;
const retention = z.enum(['ephemeral', 'retained']);
const objectKey = z.string().min(1).max(320);
const artifact = z.strictObject({
  objectKey, bytes: z.number().int().min(0).max(maxArtifactBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), retention,
});
const id = z.uuid();
export const claimResponse = z.object({
  job: z.object({
    id, attempts: z.number().int().min(1).max(10), lease_expires_at: z.iso.datetime({ offset: true }),
    lane: laneSchema, requires_archive_drive: z.boolean(), offpeak_only: z.boolean(), offpeak_authorized: z.boolean(),
    input_keys_json: z.array(objectKey).max(100), input_artifacts: z.array(artifact).max(100),
    payload_json: z.unknown(),
  }).nullable(),
});
export const heartbeatResponse = z.object({ renewedJobIds: z.array(id) });
export const completeResponse = z.object({ id });
export const presignResponse = z.object({
  url: z.url(), objectKey, expiresIn: z.literal(900),
  headers: z.record(z.string(), z.string()), warning: z.enum(['bucket_soft_limit']).nullable(),
});
export const jobPayload = z.strictObject({
  recipe: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/).optional(),
  input: inputSchema.optional(),
  outputs: z.array(z.strictObject({ filename: filenameSchema, retention: retention.default('ephemeral') })).max(100)
    .refine((outputs) => new Set(outputs.map(({ filename }) => filename.toLowerCase())).size === outputs.length)
    .default([]),
});

export type Job = NonNullable<z.infer<typeof claimResponse>['job']>;
export type Artifact = z.infer<typeof artifact>;
export type Output = z.infer<typeof jobPayload>['outputs'][number];
export type Presign = z.infer<typeof presignResponse>;
export type Lane = z.infer<typeof laneSchema>;
export type Lease = Pick<Job, 'id' | 'attempts'>;
export type Completion =
  | { status: 'completed' | 'needs_review'; outputs: Artifact[] }
  | { status: 'failed'; errorSummary: string };
