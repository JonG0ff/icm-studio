import { basename, isAbsolute, normalize } from 'node:path';
import { z } from 'zod';
import type { Lane } from '../governor/interface.js';

export const CONTAINER_INPUT_LIMIT = 256 * 1024;
export const laneInputSchema = z.record(z.string(), z.json());
export type LaneJob = { lane: Lane; recipe: string; input?: z.infer<typeof laneInputSchema> };

const token = z.string().max(4096).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)
  && !/(?:^|[/\\=:])\.\.(?:[/\\]|$)/u.test(value));
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name));
const shared = {
  timeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000),
  idleOnly: z.boolean().default(false),
};
const image = z.string().max(255).regex(/^(?:sha256:[0-9a-f]{64}|[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64})$/);
const assetMount = z.strictObject({
  source: token.refine((file) => isAbsolute(file) && normalize(file) === file && !file.includes(',')),
  target: z.string().regex(/^\/assets\/[a-z0-9][a-z0-9._/-]{0,200}$/)
    .refine((target) => target.split('/').every((part) => part !== '.' && part !== '..')),
});
const sealed = {
  ...shared, image, input: laneInputSchema.default({}),
  network: z.boolean().default(false), mounts: z.array(assetMount).max(8).default([]),
};
const native = z.strictObject({
  lane: z.literal('native_media'),
  tool: z.enum(['ffmpeg', 'remotion', 'whisper']),
  executable: token.refine((file) => isAbsolute(file) && normalize(file) === file),
  args: z.array(token).max(100),
  status: z.enum(['completed', 'needs_review']).default('completed'),
  ...shared,
}).refine(({ executable, tool }) => basename(executable) === tool);

export const recipesSchema = z.unknown()
  .refine((value) => value === null || typeof value !== 'object' || !Object.hasOwn(value, '__proto__'))
  .pipe(z.record(slug, z.discriminatedUnion('lane', [
    z.strictObject({ lane: z.literal('api_container'), ...sealed }),
    z.strictObject({ lane: z.literal('browser_container'), ...sealed }),
    native,
  ])));

export type Recipes = z.infer<typeof recipesSchema>;
export type ContainerRecipe = Extract<Recipes[string], { lane: 'api_container' | 'browser_container' }>;
export type NativeRecipe = Extract<Recipes[string], { lane: 'native_media' }>;
export type RunStatus = 'completed' | 'needs_review';
