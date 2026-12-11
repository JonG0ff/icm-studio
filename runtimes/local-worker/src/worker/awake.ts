import { spawn } from 'node:child_process';

type Launch = () => {
  once(event: 'spawn' | 'exit', listener: () => void): unknown;
  on(event: 'error', listener: () => void): unknown;
  kill(signal: 'SIGTERM'): unknown;
};

export function makeAwake(launch: Launch = () => spawn(
  '/usr/bin/caffeinate', ['-is', '-w', String(process.pid)],
  { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' }, shell: false },
)): () => Promise<() => void> {
  let current: { ready: Promise<void>; child: ReturnType<Launch>; users: number } | undefined;
  return async () => {
    if (!current) {
      const child = launch();
      const ready = new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.on('error', () => reject(new Error('caffeinate_unavailable')));
      });
      const handle = { ready, child, users: 0 };
      current = handle;
      child.once('exit', () => { if (current === handle) current = undefined; });
    }

    const handle = current;
    handle.users++;
    try {
      await handle.ready;
    } catch (error) {
      if (current === handle) current = undefined;
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--handle.users === 0 && current === handle) {
        current = undefined;
        handle.child.kill('SIGTERM');
      }
    };
  };
}
