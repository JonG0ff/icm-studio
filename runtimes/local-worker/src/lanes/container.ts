import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { checkAbort, LaneError, type ProcessRunner } from './process.js';
import { CONTAINER_INPUT_LIMIT, type ContainerRecipe, type LaneJob, type RunStatus } from './recipes.js';

const limits = {
  api_container: { memory: '512m', cpus: 1, pids: 128 },
  browser_container: { memory: '1g', cpus: 1.5, pids: 256 },
} as const;

const timeoutMs = 15_000;
const resultLimit = 256 * 1024;

const usage = z.strictObject({
  model: z.string().min(1),
  provider: z.string().min(1),
  tokens_in: z.number().int().nonnegative(),
  tokens_out: z.number().int().nonnegative(),
  cost_usd: z.number().nonnegative().nullable(),
});

// Keep the same envelope contract as runtimes/execution-layer/src/runs/schema.ts.
const envelope = z.strictObject({
  status: z.enum(['ok', 'needs_judgment', 'failed']),
  data: z.json(),
  needs_judgment: z.string().trim().min(1).nullable(),
  evidence: z.array(z.string()),
  usage: z.array(usage).nullable(),
  error: z.string().trim().min(1).nullable(),
}).refine((result) => result.status !== 'needs_judgment' || result.needs_judgment !== null)
  .refine((result) => result.status !== 'failed' || result.error !== null);

async function readResult(directory: string): Promise<RunStatus> {
  let status: z.infer<typeof envelope>['status'];
  try {
    const file = await open(join(directory, 'out', 'result.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > resultLimit) throw new LaneError('invalid_container_result');
      const buffer = Buffer.alloc(resultLimit + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== info.size) throw new LaneError('invalid_container_result');
      status = envelope.parse(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))).status;
    } finally {
      await file.close();
    }
  } catch {
    throw new LaneError('invalid_container_result');
  }
  if (status === 'failed') throw new LaneError('container_failed');
  return status === 'needs_judgment' ? 'needs_review' : 'completed';
}

function createArgs(recipe: ContainerRecipe, name: string, directory: string, cpuCap: number) {
  const { memory, cpus, pids } = limits[recipe.lane];
  const assets = recipe.mounts.flatMap((mount) => [
    '--mount', `type=bind,source=${mount.source},target=${mount.target},readonly`,
  ]);
  return [
    'create', '--name', name, '--label', 'icm-studio.local-worker=true', '--pull', 'never',
    '--user', 'nobody', '--read-only', '--tmpfs', '/tmp',
    '--network', recipe.network ? 'bridge' : 'none', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--log-driver', 'none',
    '--memory', memory, '--cpus', String(Math.min(cpus, cpuCap)), '--pids-limit', String(pids),
    '--mount', `type=bind,source=${join(directory, 'in')},target=/in,readonly`,
    '--mount', `type=bind,source=${join(directory, 'out')},target=/out`,
    ...assets,
    recipe.image,
  ];
}

interface ContainerOptions {
  readonly recipe: ContainerRecipe;
  readonly input?: LaneJob['input'];
  readonly directory: string;
  readonly dockerPath: string;
  readonly command: ProcessRunner;
  readonly signal: AbortSignal;
  readonly cpus?: number | undefined;
}

export async function runContainer({
  recipe, input, directory, dockerPath, command, signal, cpus = limits[recipe.lane].cpus,
}: ContainerOptions): Promise<RunStatus> {
  checkAbort(signal);
  const inputJson = JSON.stringify({ ...recipe.input, ...input });
  if (Buffer.byteLength(inputJson) > CONTAINER_INPUT_LIMIT) throw new LaneError('input_too_large');

  const name = `icm-studio-worker-${randomUUID()}`;
  const env = { HOME: homedir(), PATH: '/usr/bin:/bin' };
  const docker = (args: string[], timeout: number, abort?: AbortSignal) => command(
    dockerPath, ['--context', 'orbstack', ...args], { cwd: directory, env, timeoutMs: timeout, signal: abort },
  );
  await writeFile(join(directory, 'in', 'input.json'), inputJson, { mode: 0o644, flag: 'wx' });
  try {
    // Creation and start are bounded but allowed to return before an abort removes the container.
    await docker(createArgs(recipe, name, directory, cpus), timeoutMs);
    checkAbort(signal);
    await docker(['start', name], timeoutMs);
    checkAbort(signal);
    if ((await docker(['wait', name], recipe.timeoutMs, signal)).trim() !== '0') throw new LaneError('container_failed');
  } finally {
    try {
      await docker(['rm', '--force', '--volumes', name], timeoutMs);
    } catch {
      // The create request may have failed before making a container. Confirm absence.
      const result = await docker(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'], timeoutMs)
        .catch(() => name);
      if (result.trim()) throw new LaneError('container_cleanup_failed');
    }
  }
  checkAbort(signal);
  return readResult(directory);
}
