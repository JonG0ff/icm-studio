import { spawn } from 'node:child_process';

interface ProcessOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly captureStdout?: boolean;
}

export type ProcessRunner = (file: string, args: string[], options: ProcessOptions) => Promise<string>;

export class LaneError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw new LaneError('execution_aborted');
}

function killGroup(pid: number | undefined): string | undefined {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') return code ?? 'unknown';
  }
}

const outputLimit = 64 * 1024;

export const runProcess: ProcessRunner = async (file, args, { cwd, env, timeoutMs, signal, captureStdout = true }) => {
  if (signal) checkAbort(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd, env, detached: true, stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'ignore'],
    });
    const output: Buffer[] = [];
    let size = 0;
    let failure: LaneError | undefined;
    let terminationRetry: NodeJS.Timeout | undefined;

    function interrupt(code: string) {
      if (failure) return;
      failure = new LaneError(code);
      const signalError = killGroup(child.pid);
      // macOS can report EPERM before the exiting group leader has been reaped.
      if (signalError === 'EPERM' && process.platform === 'darwin') {
        terminationRetry = setTimeout(confirmTermination, 25);
      } else if (signalError) {
        failCleanup();
      }
    }

    function confirmTermination() {
      clearTimeout(terminationRetry);
      if (killGroup(child.pid)) failCleanup();
    }

    function failCleanup() {
      release();
      child.stdout?.destroy();
      child.unref();
      reject(new LaneError('lane_watchdog_failed'));
    }

    const abort = () => interrupt('execution_aborted');
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => interrupt('process_timeout'), timeoutMs);
    const release = () => {
      clearTimeout(timer);
      clearTimeout(terminationRetry);
      signal?.removeEventListener('abort', abort);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > outputLimit) {
        interrupt('process_output_limit');
        return;
      }
      output.push(chunk);
    });
    // Descendants may still hold stdout open after the process group leader exits.
    child.once('exit', confirmTermination);
    child.once('error', () => {
      release();
      reject(new LaneError('process_failed'));
    });
    child.once('close', (code) => {
      release();
      if (failure) reject(failure);
      else if (code !== 0) reject(new LaneError('process_failed'));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
  });
};
