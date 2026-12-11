import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { workerTokenSchema } from '../worker/control.js';
import { completeInference, type CliCommands, type CommandRunner, type Completion } from './invoke.js';

const bodyLimit = 64 * 1024;
const requestSchema = z.strictObject({
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/),
  prompt: z.string().min(1).max(32_000),
  system: z.string().max(16_000).default(''),
  max_tokens: z.number().int().min(1).max(8_192).default(1024),
});

export interface SubscriptionServerOptions {
  host: string;
  port: number;
  token: string;
  commands: CliCommands;
  home: string;
  run?: CommandRunner;
  log?: (event: string) => void;
}

function sameSecret(presented: string, expected: string) {
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

function send(response: ServerResponse, status: number, body: Completion | { ok: false; reason: 'failed' }) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  response.end(payload);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > bodyLimit) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handle(request: IncomingMessage, response: ServerResponse, options: SubscriptionServerOptions) {
  const log = options.log ?? (() => {});
  try {
    if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/complete') {
      send(response, 404, { ok: false, reason: 'failed' });
      return;
    }
    const presented = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (!presented || !sameSecret(presented, options.token)) {
      log('auth_rejected');
      send(response, 401, { ok: false, reason: 'failed' });
      return;
    }
    const parsed = requestSchema.safeParse(JSON.parse(await readBody(request)));
    if (!parsed.success) {
      log('request_rejected');
      send(response, 400, { ok: false, reason: 'failed' });
      return;
    }
    const result = await completeInference({
      model: parsed.data.model, prompt: parsed.data.prompt, system: parsed.data.system, maxTokens: parsed.data.max_tokens,
    }, options.commands, options.run, options.home);
    log(result.ok ? 'completion_ok' : 'completion_' + result.reason);
    send(response, 200, result);
  } catch {
    log('completion_failed');
    if (!response.headersSent) send(response, 400, { ok: false, reason: 'failed' });
    else response.end();
  }
}

export async function startSubscriptionServer(options: SubscriptionServerOptions) {
  if (options.host !== '127.0.0.1' && options.host !== '::1') throw new Error('loopback_only');
  if (!workerTokenSchema.safeParse(options.token).success) throw new Error('invalid_subscription_token');
  const server = createServer((request, response) => { void handle(request, response, options); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listen_failed');
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export function subscriptionOptionsFromEnv(env: NodeJS.ProcessEnv): SubscriptionServerOptions {
  const host = env.ICM_SUBSCRIPTION_HOST ?? '127.0.0.1';
  const port = Number(env.ICM_SUBSCRIPTION_PORT ?? 8765);
  const token = workerTokenSchema.parse(env.ICM_SUBSCRIPTION_TOKEN);
  const home = env.HOME ?? '';
  if (!home.startsWith('/') || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid_subscription_config');
  return {
    host, port, token, home,
    commands: {
      agy: env.ICM_SUBSCRIPTION_AGY,
      claude: env.ICM_SUBSCRIPTION_CLAUDE,
      codex: env.ICM_SUBSCRIPTION_CODEX,
    },
  };
}
