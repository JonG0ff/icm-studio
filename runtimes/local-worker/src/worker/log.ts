import { constants, fstatSync, openSync, closeSync, writeSync, renameSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function createLog(dir: string, maxBytes = 1024 * 1024) {
  await mkdir(dir, { mode: 0o700, recursive: true });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) {
    throw new Error('invalid_log_directory');
  }
  const file = join(dir, 'worker.log');
  const flags = constants.O_NOFOLLOW | constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NONBLOCK;
  return (event: string) => {
    const entry = new Date().toISOString() + ' ' + event + '\n';
    let fd: number | undefined;
    try {
      fd = openSync(file, flags, 0o600);
      const state = fstatSync(fd);
      if (!state.isFile() || state.nlink !== 1 || state.uid !== stat.uid || (state.mode & 0o077)) return;
      if (state.size + Buffer.byteLength(entry) > maxBytes && state.size > 0) {
        renameSync(file, file + '.1');
        closeSync(fd);
        fd = undefined;
        fd = openSync(file, flags | constants.O_EXCL, 0o600);
      }
      writeSync(fd, entry);
    } catch {
      // Logging cannot interrupt lease cleanup. Never print file or job details.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}
