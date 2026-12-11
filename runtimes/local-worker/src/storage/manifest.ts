import { z } from 'zod';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const filenameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/);
const retention = z.enum(['ephemeral', 'retained']);
const objectKey = z.string().min(1).max(320);
export const maxObjectBytes = 5_000_000_000;
export const artifactSchema = z.strictObject({
  objectKey, sha256, bytes: z.number().int().min(0).max(maxObjectBytes), retention,
});
export const outputSchema = z.strictObject({ filename: filenameSchema, retention: retention.default('ephemeral') });
export const outputsSchema = z.array(outputSchema).max(100)
  .refine((files) => new Set(files.map(({ filename }) => filename.toLowerCase())).size === files.length);
export const presignSchema = z.object({
  url: z.string().url(), objectKey, expiresIn: z.literal(900), headers: z.record(z.string(), z.string()),
  warning: z.enum(['bucket_soft_limit']).nullable(),
});
export type Artifact = z.infer<typeof artifactSchema>;
export type Output = z.infer<typeof outputSchema>;
export type Presign = z.infer<typeof presignSchema>;
export type Archive = { objectKey: string; direction: 'input' | 'output'; path: string };
export type Lease = { id: string; attempts: number };

export const bucketOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && url.href === url.origin + '/';
});
