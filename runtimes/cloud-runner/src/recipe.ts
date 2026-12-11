import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.js';
import { withTimeout } from './control.js';
import { filenameSchema, jobPayload, maxInputBytes, type Artifact, type Completion, type Job } from './contracts.js';
import { openRegular, type BucketTransfer } from './transfer.js';

const maxJobInputBytes = 20_000_000_000;
const usage = z.strictObject({
  model: z.string().min(1), provider: z.string().min(1),
  tokens_in: z.number().int().nonnegative(), tokens_out: z.number().int().nonnegative(),
  cost_usd: z.number().nonnegative().nullable(),
});
// Keep the container result envelope aligned with the execution-layer schema.
const envelope = z.strictObject({
  status: z.enum(['ok', 'needs_judgment', 'failed']), data: z.json(),
  needs_judgment: z.string().trim().min(1).nullable(), evidence: z.array(z.string()),
  usage: z.array(usage).nullable(), error: z.string().trim().min(1).nullable(),
}).refine((result) => result.status !== 'needs_judgment' || result.needs_judgment !== null)
  .refine((result) => result.status !== 'failed' || result.error !== null);

function inputs(job: Job) {
  const keys = new Set(job.input_keys_json);
  const names = new Set(['input.json']);
  if (job.input_artifacts.length !== keys.size || job.input_keys_json.length !== keys.size ||
      job.input_artifacts.reduce((total, artifact) => total + artifact.bytes, 0) > maxJobInputBytes) {
    throw Error('invalid_input_manifest');
  }
  return job.input_artifacts.map((artifact) => {
    const [prefix, digest, name, extra] = artifact.objectKey.split('/');
    if (prefix !== 'compute-inputs' || digest !== artifact.sha256 || extra !== undefined || !name ||
        !filenameSchema.safeParse(name).success || !keys.delete(artifact.objectKey) || names.has(name.toLowerCase())) {
      throw Error('invalid_input_manifest');
    }
    names.add(name.toLowerCase());
    return { artifact, name };
  });
}

async function execute(command: string[], cwd: string, timeoutMs: number, signal: AbortSignal) {
  const [program, ...args] = command;
  if (!program) throw Error('missing_recipe_command');
  await withTimeout(signal, timeoutMs, async (deadline) => {
    deadline.throwIfAborted();
    // Kill the recipe process group on timeout, lease loss and exit. Descendants must not outlive a job.
    const child = spawn(program, args, {
      cwd, detached: true, stdio: 'ignore',
      env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd },
    });
    const kill = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    deadline.addEventListener('abort', kill, { once: true });
    try {
      const [code] = await once(child, 'close');
      deadline.throwIfAborted();
      if (code !== 0) throw Error('recipe_exit_failed');
    } finally {
      deadline.removeEventListener('abort', kill);
      kill();
    }
  });
}

export async function runRecipe(
  config: Pick<Config, 'command' | 'defaults' | 'timeoutMs'>, workspace: string,
  transfer: Pick<BucketTransfer, 'download' | 'upload'>, job: Job, signal: AbortSignal,
): Promise<Completion> {
  const { input, outputs } = jobPayload.parse(job.payload_json);
  const files = inputs(job);
  const inputJson = JSON.stringify({ ...config.defaults, ...input });
  if (Buffer.byteLength(inputJson) > maxInputBytes) throw Error('input_too_large');
  // This runner processes one lease at a time. Reset leftovers from an interrupted drain.
  await rm(workspace, { recursive: true, force: true });
  const inDir = join(workspace, 'in');
  const outDir = join(workspace, 'out');
  const workDir = join(workspace, 'tmp');
  try {
    await mkdir(workspace, { mode: 0o700 });
    await Promise.all([inDir, outDir, workDir].map((path) => mkdir(path, { mode: 0o700 })));
    for (const { artifact, name } of files) await transfer.download(job, artifact, join(inDir, name), signal);
    await writeFile(join(inDir, 'input.json'), inputJson, { flag: 'wx', mode: 0o600 });
    await execute(config.command, workDir, config.timeoutMs, signal);
    signal.throwIfAborted();
    if (!(await lstat(workspace)).isDirectory() || !(await lstat(outDir)).isDirectory()) {
      throw Error('invalid_output_directory');
    }
    const { file, bytes } = await openRegular(join(outDir, 'result.json'), maxInputBytes);
    let result: z.infer<typeof envelope>;
    try {
      const buffer = Buffer.alloc(bytes + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytes !== bytesRead) throw Error('invalid_recipe_result');
      result = envelope.parse(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')));
    } finally {
      await file.close();
    }
    if (result.status === 'failed') throw Error('recipe_result_failed');
    const uploaded: Artifact[] = [];
    for (const output of outputs) uploaded.push(await transfer.upload(job, output, join(outDir, output.filename), signal));
    return { status: result.status === 'needs_judgment' ? 'needs_review' : 'completed', outputs: uploaded };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
