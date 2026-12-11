import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';

export const archiveKind = z.enum(['raw', 'outputs']);
export const archiveArtifact = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(0).max(5_000_000_000),
});
export const archiveRequest = z.strictObject({
  dev: z.number().int().nonnegative(),
  ino: z.number().int().nonnegative(),
  kind: archiveKind,
  artifact: archiveArtifact,
  source: z.string().refine(isAbsolute),
});
type ArchiveRequest = z.infer<typeof archiveRequest>;
type Artifact = z.infer<typeof archiveArtifact>;
type ArchiveKind = z.infer<typeof archiveKind>;

export const vaultFolder = 'icm-vault';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export async function checkVaultDir(path: string, dev: number) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.dev !== dev) throw new Error('archive_drive_unavailable');
  return info;
}

async function* readChunks(file: FileHandle, signal: AbortSignal) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  while (true) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
  }
}

export async function verifyVaultFile(path: string, artifact: Artifact, signal: AbortSignal, dev?: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== artifact.bytes || (dev !== undefined && dev !== info.dev)) {
      throw new Error('archive_file_mismatch');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of readChunks(file, signal)) {
      bytes += chunk.length;
      if (bytes > artifact.bytes) throw new Error('archive_file_mismatch');
      hash.update(chunk);
    }
    if (bytes !== artifact.bytes || hash.digest('hex') !== artifact.sha256) throw new Error('archive_hash_mismatch');
  } finally {
    await file.close();
  }
}

async function makeVaultDir(path: string, dev: number) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await checkVaultDir(path, dev);
}

async function copyVaultFile(source: string, target: string, artifact: Artifact, dev: number, signal: AbortSignal) {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile() || info.size !== artifact.bytes) throw new Error('archive_file_mismatch');
    const output = await open(target, 'wx', 0o600);
    try {
      if ((await output.stat()).dev !== dev) throw new Error('archive_drive_unavailable');
      let copied = 0;
      for await (const chunk of readChunks(input, signal)) {
        copied += chunk.length;
        if (copied > artifact.bytes) throw new Error('archive_file_mismatch');
        for (let written = 0; written < chunk.length;) {
          signal.throwIfAborted();
          const { bytesWritten } = await output.write(chunk, written, chunk.length - written);
          if (bytesWritten === 0) throw new Error('archive_write_failed');
          written += bytesWritten;
        }
      }
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

export function archivePath(root: string, kind: ArchiveKind, hash: string) {
  return join(root, vaultFolder, kind, hash);
}

// In the writer process root is ".", so path resolution stays on the cwd vnode
// even when the mount name is detached or points to an internal SSD directory.
export async function writePinnedArchive(root: string, request: ArchiveRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  const { dev, ino, artifact, kind, source } = request;
  const identity = await checkVaultDir(root, dev);
  const sentinel = await lstat(join(root, '.icm-studio-vault'));
  if (identity.ino !== ino || !sentinel.isFile() || sentinel.dev !== dev) throw new Error('archive_drive_unavailable');
  await makeVaultDir(join(root, vaultFolder), dev);
  const directory = join(root, vaultFolder, kind);
  await makeVaultDir(directory, dev);
  const destination = archivePath(root, kind, artifact.sha256);
  try {
    await verifyVaultFile(destination, artifact, signal, dev);
    return;
  } catch (error) {
    if (!missing(error)) throw error;
  }

  const temporary = join(directory, '.partial-' + randomUUID());
  try {
    await copyVaultFile(source, temporary, artifact, dev, signal);
    await verifyVaultFile(temporary, artifact, signal, dev);
    signal.throwIfAborted();
    // Concurrent writers for the same key have both verified the same bytes.
    await rename(temporary, destination);
  } finally {
    await unlink(temporary).catch((error) => {
      if (!missing(error)) throw error;
    });
  }
}
