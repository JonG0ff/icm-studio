import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { z } from 'zod';
import { overnightWindowSchema } from './governor/idle.js';
import { bucketOriginSchema } from './storage/manifest.js';
import { recipesSchema } from './lanes/recipes.js';
import { workerTokenSchema } from './worker/control.js';
import { emptyPollMsSchema } from './worker/poll.js';

const absolute = z.string().refine(isAbsolute);
const hostFields = {
  archiveMount: absolute.default('/Volumes/ARCHIVE'),
  dockerPath: absolute.default('/usr/local/bin/docker'),
  overnight: overnightWindowSchema.optional(),
  autoStartOrbStack: z.boolean().default(false),
  batteryTemperatureUnit: z.enum(['centi-celsius', 'deci-kelvin']).default('centi-celsius'),
};
const providerSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
export const configSchema = z.strictObject({
  ...hostFields,
  controlUrl: z.string(),
  emptyPollMs: emptyPollMsSchema,
  bucketOrigin: bucketOriginSchema.optional(),
  subscriptionProviders: z.array(providerSlug).max(32).default([]),
  recipes: recipesSchema,
}).refine(({ controlUrl, bucketOrigin }) => !bucketOrigin || URL.parse(controlUrl)?.origin !== new URL(bucketOrigin).origin,
  { message: 'Bucket origin must differ from the control plane' });
const doctorConfig = z.object(hostFields);
const root = () => join(homedir(), '.icm-studio', 'worker');

export function paths() {
  return { scratch: join(root(), 'scratch'), logs: join(root(), 'logs'), cache: join(root(), 'cache') };
}

const CONFIG_LIMIT = 256 * 1024;
async function readPrivateConfig(path: string): Promise<unknown> {
  if (!isAbsolute(path)) throw new Error('invalid_config_path');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 ||
      (info.mode & 0o077) !== 0 || info.size > CONFIG_LIMIT) throw new Error('unsafe_config_file');
    const buffer = Buffer.alloc(CONFIG_LIMIT + 1);
    const { bytesRead } = await fd.read(buffer);
    if (bytesRead !== info.size) throw new Error('config_changed');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await fd.close();
  }
}

export async function readConfig(doctor: true): Promise<z.infer<typeof doctorConfig>>;
export async function readConfig(doctor: false): Promise<z.infer<typeof configSchema>>;
export async function readConfig(doctor: boolean) {
  const path = process.env.ICM_WORKER_CONFIG ?? join(root(), 'config.json');
  let raw: unknown;
  try {
    raw = await readPrivateConfig(path);
  } catch (error) {
    if (!doctor || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('worker_config_unavailable');
    raw = {};
  }
  return doctor ? doctorConfig.parse(raw) : configSchema.parse(raw);
}

const keychain = (file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  const child = spawn(file, args, { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
  const output: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new Error('keychain_timeout'));
  }, 5_000);
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 1024) child.kill('SIGKILL');
    else output.push(chunk);
  });
  child.once('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    if (code === 0 && size <= 1024) resolve(Buffer.concat(output).toString('utf8'));
    else reject(new Error('keychain_failed'));
  });
});

export async function readToken(provided = process.env.ICM_WORKER_TOKEN, query = keychain): Promise<string> {
  try {
    return workerTokenSchema.parse(provided ?? (await query('/usr/bin/security',
      ['find-generic-password', '-a', 'local-worker', '-s', 'com.icmstudio.local-worker', '-w'])).trim());
  } catch {
    throw new Error('worker_token_unavailable');
  }
}
