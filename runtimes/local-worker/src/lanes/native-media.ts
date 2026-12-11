import { dirname, join } from 'node:path';
import { checkAbort, LaneError, type ProcessRunner } from './process.js';
import type { NativeRecipe, RunStatus } from './recipes.js';

const path = [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');

export async function runNative(
  recipe: NativeRecipe, directory: string, signal: AbortSignal, command: ProcessRunner,
): Promise<RunStatus> {
  checkAbort(signal);
  try {
    await command('/usr/sbin/taskpolicy', ['-b', recipe.executable, ...recipe.args], {
      cwd: directory,
      env: { HOME: directory, TMPDIR: join(directory, 'tmp'), PATH: path },
      timeoutMs: recipe.timeoutMs,
      signal,
      captureStdout: false,
    });
  } catch (error) {
    if (error instanceof LaneError && error.code === 'process_timeout') throw error;
    checkAbort(signal);
    throw new LaneError('native_media_failed');
  }
  checkAbort(signal);
  return recipe.status;
}
