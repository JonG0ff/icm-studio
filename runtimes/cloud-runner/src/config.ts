import { z } from 'zod';
import { inputSchema, laneSchema, maxInputBytes } from './contracts.js';

export function isLoopback(url: URL) {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
}

const origin = z.url({ protocol: /^https?$/ }).transform((value) => new URL(value)).refine((url) =>
  url.href === url.origin + '/' &&
  (url.protocol === 'https:' || isLoopback(url) || url.hostname.endsWith('.railway.internal')),
).transform((url) => url.origin);
const json = (value: string, context: z.RefinementCtx): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    context.addIssue({ code: 'custom', message: 'expected JSON' });
    return z.NEVER;
  }
};
const schema = z.object({
  CONTROL_URL: origin,
  WORKER_TOKEN: z.string().regex(/^[A-Za-z0-9_~.+/=-]{32,256}$/),
  RECIPE_COMMAND: z.string().transform(json).pipe(z.array(z.string().refine((part) => !part.includes('\0')))
    .refine(([program]) => Boolean(program), 'expected a command executable')),
  RECIPE_DEFAULTS_JSON: z.string().max(maxInputBytes).prefault('{}').transform(json).pipe(inputSchema),
  RUNNER_LANE: laneSchema.default('api_container'),
  RECIPE_TIMEOUT_MS: z.coerce.number().int().min(1).max(3_600_000).default(300_000),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
}).transform((value) => ({
  controlUrl: value.CONTROL_URL, workerToken: value.WORKER_TOKEN, command: value.RECIPE_COMMAND,
  defaults: value.RECIPE_DEFAULTS_JSON, lane: value.RUNNER_LANE, timeoutMs: value.RECIPE_TIMEOUT_MS, port: value.PORT,
}));

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = new Set(parsed.error.issues.map(({ path }) => String(path[0])));
    throw Error('Invalid runner configuration (' + [...fields].join(', ') + ')');
  }
  return parsed.data;
}
