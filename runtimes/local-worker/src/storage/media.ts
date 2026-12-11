import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunStatus } from '../lanes/recipes.js';
import { ensurePrivateInternalDirectory, withScratch } from '../lanes/scratch.js';
import { copyVerified, measureFile } from './files.js';
import { filenameSchema, type Archive, type Artifact, type Lease, type Output } from './manifest.js';
import type { BucketTransfer } from './transfer.js';
import type { Vault } from './vault.js';

const cacheSlotBytes = 1_000_000_000;
const cacheSlots = 20;
const jobInputLimit = 20_000_000_000;

type MediaJob = Lease & {
  requires_archive_drive: boolean;
  input_keys_json: string[];
  input_artifacts?: Artifact[] | undefined;
};

function inputsFor(job: MediaJob) {
  const artifacts = job.input_artifacts ?? [];
  const allowedKeys = new Set(job.input_keys_json);
  const names = new Set(['input.json']);
  if (artifacts.length !== allowedKeys.size || job.input_keys_json.length !== allowedKeys.size ||
    artifacts.reduce((total, artifact) => total + artifact.bytes, 0) > jobInputLimit) throw new Error('invalid_input_manifest');
  return artifacts.map((artifact) => {
    const [prefix, hash, name, extra] = artifact.objectKey.split('/');
    if (prefix !== 'compute-inputs' || hash !== artifact.sha256 || extra !== undefined ||
      !name || !filenameSchema.safeParse(name).success || !allowedKeys.delete(artifact.objectKey) ||
      names.has(name.toLowerCase())) throw new Error('invalid_input_manifest');
    names.add(name.toLowerCase());
    return { artifact, name };
  });
}

async function checkDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('unsafe_artifact_directory');
}

export class JobMedia {
  constructor(private readonly scratch: string, private readonly cache: string, private readonly transfer: BucketTransfer,
    private readonly vault: Pick<Vault, 'verifyMounted' | 'lookup' | 'archive'>) {}

  private async stage(job: MediaJob, artifact: Artifact, tmp: string, destination: string, signal: AbortSignal) {
    const fromVault = await this.vault.lookup(artifact, 'raw', signal) ?? await this.vault.lookup(artifact, 'outputs', signal);
    if (fromVault) {
      await copyVerified(fromVault, tmp, destination, artifact, signal);
      return;
    }
    // Files for archive jobs live on SSD only for active execution.
    if (job.requires_archive_drive || artifact.bytes > cacheSlotBytes) {
      if (job.requires_archive_drive) await this.vault.verifyMounted();
      await this.transfer.download(job, artifact, tmp, destination, signal);
      return;
    }

    await ensurePrivateInternalDirectory(this.cache);
    // A fixed number of atomic slots bounds the cache even when workers run concurrently.
    const slot = Number.parseInt(artifact.sha256.slice(0, 8), 16) % cacheSlots;
    const cached = join(this.cache, String(slot));
    try {
      await copyVerified(cached, tmp, destination, artifact, signal);
      return;
    } catch {
      signal.throwIfAborted();
    }
    await this.transfer.download(job, artifact, tmp, destination, signal);
    await copyVerified(destination, tmp, cached, artifact, signal, 0o600).catch(() => signal.throwIfAborted());
  }

  async run(job: MediaJob, destinations: Output[], signal: AbortSignal, execute: (directory: string) => Promise<RunStatus>) {
    const inputs = inputsFor(job);
    if (job.requires_archive_drive) await this.vault.verifyMounted();
    return withScratch(this.scratch, async (directory) => {
      const tmp = join(directory, 'tmp');
      for (const { artifact, name } of inputs) {
        await this.stage(job, artifact, tmp, join(directory, 'in', name), signal);
      }
      if (job.requires_archive_drive) await this.vault.verifyMounted();
      const status = await execute(directory);
      signal.throwIfAborted();

      const archives: Archive[] = [];
      const outputs: Artifact[] = [];
      if (job.requires_archive_drive) {
        await this.vault.verifyMounted();
        await checkDirectory(join(directory, 'in'));
        for (const { artifact, name } of inputs) {
          const path = await this.vault.archive(join(directory, 'in', name), artifact, 'raw', signal);
          archives.push({ direction: 'input', objectKey: artifact.objectKey, path });
        }
      }
      await checkDirectory(join(directory, 'out'));
      for (const { filename, retention } of destinations) {
        const path = join(directory, 'out', filename);
        const digest = await measureFile(path, signal);
        const archived = job.requires_archive_drive ? await this.vault.archive(path, digest, 'outputs', signal) : undefined;
        const artifact = await this.transfer.upload(job, path, { method: 'PUT', filename, retention, ...digest }, signal);
        outputs.push(artifact);
        if (archived) archives.push({ direction: 'output', objectKey: artifact.objectKey, path: archived });
      }
      return { status, outputs, archives };
    });
  }
}
