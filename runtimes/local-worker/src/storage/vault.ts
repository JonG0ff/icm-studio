import { fork } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { verifyArchiveMount } from '../governor/disk.js';
import {
  archiveArtifact, archiveKind, archivePath, type archiveRequest, checkVaultDir, vaultFolder, verifyVaultFile,
} from './vault-files.js';

type Artifact = z.infer<typeof archiveArtifact>;
type ArchiveKind = z.infer<typeof archiveKind>;
type ArchiveRequest = z.infer<typeof archiveRequest>;
const vaultWriter = fileURLToPath(new URL('./vault-writer.js', import.meta.url));

async function runWriter(entry: string, mount: string, request: ArchiveRequest, signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    // A subprocess gives each copy its own cwd without changing process-wide state in the worker.
    const child = fork(entry, [], {
      cwd: mount, execArgv: [], env: { PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let verified = false;
    const send = (message: ArchiveRequest | 'cancel') => {
      if (child.connected) child.send(message, (error) => {
        if (error && child.connected) child.disconnect();
      });
    };
    const cancel = () => send('cancel');
    signal.addEventListener('abort', cancel, { once: true });
    child.on('message', (message) => { verified ||= message === 'verified'; });
    child.once('error', () => {
      if (child.connected) child.disconnect();
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel);
      if (code === 0 && verified && !signal.aborted) resolve();
      else reject(new Error('archive_verification_failed'));
    });
    send(request);
    if (signal.aborted) cancel();
  });
}

export class Vault {
  constructor(
    private readonly mount: string,
    private readonly verifyMount = verifyArchiveMount,
    private readonly writer = vaultWriter,
  ) {}

  private async identity() {
    if (!isAbsolute(this.mount) || normalize(this.mount) !== this.mount) throw new Error('archive_drive_unavailable');
    try {
      const first = await lstat(this.mount);
      if (!await this.verifyMount(this.mount, lstat)) throw new Error();
      const current = await checkVaultDir(this.mount, first.dev);
      if (first.ino !== current.ino) throw new Error();
      return { dev: first.dev, ino: first.ino };
    } catch {
      throw new Error('archive_drive_unavailable');
    }
  }

  async verifyMounted(): Promise<void> {
    await this.identity();
  }

  private async confirmIdentity(identity: { dev: number; ino: number }) {
    const current = await this.identity();
    if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error('archive_drive_unavailable');
  }

  async lookup(artifact: Artifact, kind: ArchiveKind, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    const expected = archiveArtifact.parse(artifact);
    const directory = archiveKind.parse(kind);
    try {
      const identity = await this.identity();
      const path = archivePath(this.mount, directory, expected.sha256);
      await checkVaultDir(join(this.mount, vaultFolder), identity.dev);
      await checkVaultDir(join(this.mount, vaultFolder, directory), identity.dev);
      await verifyVaultFile(path, expected, signal, identity.dev);
      await this.confirmIdentity(identity);
      signal.throwIfAborted();
      return path;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }

  async archive(source: string, artifact: Artifact, kind: ArchiveKind, signal: AbortSignal): Promise<string> {
    if (!isAbsolute(source)) throw new Error('archive_source_invalid');
    const expected = archiveArtifact.parse(artifact);
    const directory = archiveKind.parse(kind);
    const identity = await this.identity();
    await runWriter(this.writer, this.mount, { ...identity, source, artifact: expected, kind: directory }, signal);
    await this.confirmIdentity(identity);
    signal.throwIfAborted();
    return archivePath(this.mount, directory, expected.sha256);
  }
}
