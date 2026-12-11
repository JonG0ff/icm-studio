import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { cloudWorkerSchema, localWorkerSchema, type Worker } from './contracts.js';

const token = z.string().regex(/^[A-Za-z0-9_~.+/=-]{32,256}$/);
const role = z.enum(['owner', 'teammate', 'service']);
export const submittersSchema = z.array(z.strictObject({ id: z.string().min(1).max(120), role, token })).min(1).max(64);
export const workersSchema = z.array(z.discriminatedUnion('tier', [
  localWorkerSchema.extend({ token }),
  cloudWorkerSchema.extend({ token }),
])).min(1).max(64);

type AuthConfig = { submitters: z.infer<typeof submittersSchema>; workers: z.input<typeof workersSchema> };
export type Principal = { type: 'submitter'; id: string; role: z.infer<typeof role> } | { type: 'worker'; worker: Worker };
const digest = (value: string) => createHash('sha256').update(value).digest();

export function createAuthenticator(config: AuthConfig) {
  const tokens = [...config.submitters, ...config.workers].map((entry) => entry.token);
  if (new Set(tokens).size !== tokens.length ||
      new Set(config.submitters.map(({ id }) => id)).size !== config.submitters.length ||
      new Set(config.workers.map(({ id }) => id)).size !== config.workers.length) {
    throw new Error('Configured credential tokens and principal IDs must be unique');
  }
  const entries: { hash: Buffer; principal: Principal }[] = [
    ...config.submitters.map(({ token, id, role }) => ({ hash: digest(token), principal: { type: 'submitter' as const, id, role } })),
    ...config.workers.map(({ token, id, name, lanes, ...options }) => {
      const worker: Worker = options.tier === 'cloud'
        ? { id, name, lanes, tier: options.tier, kinds: options.kinds }
        : { id, name, lanes };
      return { hash: digest(token), principal: { type: 'worker' as const, worker } };
    }),
  ];
  return (authorization?: string) => {
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_~.+/=-]{32,256})$/i)?.[1];
    if (!bearer) return null;
    const candidate = digest(bearer);
    let identity: Principal | null = null;
    for (const entry of entries) {
      if (timingSafeEqual(candidate, entry.hash)) identity = entry.principal;
    }
    return identity;
  };
}
