import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdtemp, open, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { SSD_FREE_FLOOR_BYTES } from '../governor/disk.js';
import { maxObjectBytes } from './manifest.js';

type Digest = { bytes: number; sha256: string };

export async function openRegular(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxObjectBytes) throw new Error('invalid_artifact_file');
    return { file, bytes: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function measureFile(path: string, signal: AbortSignal): Promise<Digest> {
  const { file, bytes } = await openRegular(path);
  const stream = file.createReadStream({ autoClose: false, signal });
  try {
    const hash = createHash('sha256');
    let actual = 0;
    for await (const chunk of stream) {
      actual += chunk.length;
      if (actual > bytes) throw new Error('artifact_size_mismatch');
      hash.update(chunk);
    }
    if (actual !== bytes) throw new Error('artifact_size_mismatch');
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    stream.destroy();
    await file.close();
  }
}

export async function assertScratchSpace(path: string, bytes: number) {
  const { bavail, bsize } = await statfs(path);
  if (bavail * bsize - bytes < SSD_FREE_FLOOR_BYTES) throw new Error('insufficient_scratch_space');
}

export async function stageVerified(
  source: Readable, tmp: string, destination: string, expected: Digest, signal: AbortSignal, mode = 0o644,
) {
  let directory: string | undefined;
  try {
    signal.throwIfAborted();
    await assertScratchSpace(tmp, expected.bytes);
    directory = await mkdtemp(join(tmp, 'artifact-'));
    const path = join(directory, 'body');
    const file = await open(path, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of source as AsyncIterable<Buffer>) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > expected.bytes) throw new Error('artifact_size_mismatch');
        hash.update(chunk);
        for (let written = 0; written < chunk.length;) {
          signal.throwIfAborted();
          const { bytesWritten } = await file.write(chunk, written, chunk.length - written);
          if (!bytesWritten) throw new Error('artifact_write_failed');
          written += bytesWritten;
        }
      }
      if (bytes !== expected.bytes) throw new Error('artifact_size_mismatch');
      if (hash.digest('hex') !== expected.sha256) throw new Error('artifact_checksum_mismatch');
      await file.sync();
    } finally {
      await file.close();
    }
    await chmod(path, mode);
    signal.throwIfAborted();
    await rename(path, destination);
  } finally {
    source.destroy();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function copyVerified(path: string, tmp: string, destination: string, expected: Digest, signal: AbortSignal, mode?: number) {
  const { file, bytes } = await openRegular(path);
  try {
    if (bytes !== expected.bytes) throw new Error('artifact_size_mismatch');
    await stageVerified(file.createReadStream({ autoClose: false, signal }), tmp, destination, expected, signal, mode);
  } finally {
    await file.close();
  }
}
