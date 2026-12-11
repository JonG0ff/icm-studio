import { chmod, lstat, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { LaneError } from './process.js';

const internalVolume = process.platform === 'darwin' ? '/System/Volumes/Data' : '/';

async function isInternalPath(path: string, device: number): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && info.dev === device && await realpath(path) === path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    return isInternalPath(dirname(path), device);
  }
}

export async function ensurePrivateInternalDirectory(root: string) {
  if (!isAbsolute(root) || normalize(root) !== root || /[",\u0000-\u001f\u007f]/u.test(root)
    || root === '/Volumes' || root.startsWith('/Volumes/')) throw new LaneError('unsafe_scratch_root');

  try {
    const { dev } = await stat(internalVolume);
    if (await isInternalPath(root, dev)) {
      await mkdir(root, { mode: 0o700, recursive: true });
      const info = await lstat(root);
      if (info.isDirectory()
        && info.uid === process.getuid?.()
        && (info.mode & 0o077) === 0
        && info.dev === dev
        && await realpath(root) === root) return;
    }
  } catch {
    // Treat inaccessible or unverifiable storage the same as an unsafe root.
  }
  throw new LaneError('unsafe_scratch_root');
}

export async function withScratch<T>(root: string, run: (directory: string) => Promise<T>): Promise<T> {
  await ensurePrivateInternalDirectory(root);
  const directory = await mkdtemp(join(root, 'job-'));
  try {
    await mkdir(join(directory, 'tmp'), { mode: 0o700 });
    await mkdir(join(directory, 'in'), { mode: 0o755 });
    const output = join(directory, 'out');
    await mkdir(output, { mode: 0o700 });
    // The non-root container user must be able to write inside the private job directory.
    await chmod(output, 0o777);
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
