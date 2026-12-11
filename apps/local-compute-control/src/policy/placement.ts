import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { lanes } from '../contracts.js';
import { HttpError } from '../errors.js';
import { slug } from '../slug.js';

export const placementSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('local') }),
  z.strictObject({ mode: z.literal('local_first'), fallbackAfterSeconds: z.number().int().min(30).max(86_400).default(300) }),
  z.strictObject({ mode: z.literal('railway') }),
]);
const placementPolicySchema = z.preprocess((value, ctx) => {
  // Zod skips __proto__ when parsing records. Check the original keys first.
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      if (!slug.safeParse(key).success) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'expected a job kind slug' });
      }
    }
  }
  return value;
}, z.record(z.string(), placementSchema));

export type Placement = z.infer<typeof placementSchema>;
type PlacementPolicy = z.infer<typeof placementPolicySchema>;
type Lane = z.infer<typeof lanes>;
type CloudWorker = { kinds: readonly string[]; lanes: readonly Lane[] };

export class PlacementPolicyError extends Error {}

export function loadPlacementPolicy(file = new URL('../../config/placement-policy.json', import.meta.url)) {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new PlacementPolicyError('Could not read or parse config/placement-policy.json');
  }
  const result = placementPolicySchema.safeParse(json);
  if (!result.success) {
    const key = result.error.issues[0]?.path[0];
    const detail = typeof key === 'string' ? ` for kind ${JSON.stringify(key)}` : '';
    throw new PlacementPolicyError(`Invalid config/placement-policy.json${detail}`);
  }
  return result.data;
}

export function createPlacementResolver(policy: PlacementPolicy = {}, cloudWorkers: readonly CloudWorker[] = []) {
  const cloudKinds = new Set(cloudWorkers.flatMap(({ kinds }) => kinds));
  for (const [kind, { mode }] of Object.entries(policy)) {
    if (mode !== 'local' && !cloudKinds.has(kind)) {
      throw new PlacementPolicyError(`No cloud runner configured for placement kind ${JSON.stringify(kind)}`);
    }
  }

  return function resolvePlacement(
    kind: string, lane: Lane, override?: Placement, requiresArchiveDrive = false,
  ): Placement {
    const placement = override ?? (Object.hasOwn(policy, kind) ? policy[kind]! : { mode: 'local' });
    if (placement.mode === 'local') return placement;

    if (lane === 'native_media' || (placement.mode === 'railway' && requiresArchiveDrive)) {
      throw new HttpError(422, 'placement_lane_conflict');
    }
    const hasRunner = placement.mode === 'railway'
      ? cloudWorkers.some((worker) => worker.kinds.includes(kind) && worker.lanes.includes(lane))
      : cloudKinds.has(kind);
    if (!hasRunner) throw new HttpError(422, 'no_cloud_runner');

    return placement;
  };
}

export type PlacementResolver = ReturnType<typeof createPlacementResolver>;
