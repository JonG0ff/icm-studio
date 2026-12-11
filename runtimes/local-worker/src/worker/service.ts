import { HEARTBEAT_MS, POLL_MS, type Worker } from './scheduler.js';

type ServiceWorker = Pick<Worker, 'poll' | 'monitor' | 'heartbeat' | 'stop'>;

async function wait(ms: number, signal: AbortSignal) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function pollLoop(worker: ServiceWorker, signal: AbortSignal) {
  let nextClaim = 0;
  while (!signal.aborted) {
    if (performance.now() >= nextClaim) nextClaim = performance.now() + await worker.poll();
    else await worker.monitor();
    await wait(Math.min(POLL_MS, Math.max(0, nextClaim - performance.now())), signal);
  }
}

async function heartbeatLoop(worker: ServiceWorker, signal: AbortSignal) {
  while (!signal.aborted) {
    const started = performance.now();
    await worker.heartbeat();
    await wait(Math.max(0, started + HEARTBEAT_MS - performance.now()), signal);
  }
}

export async function serve(worker: ServiceWorker, signal: AbortSignal) {
  let stopping: Promise<void> | undefined;
  const stop = () => { stopping ??= worker.stop(); };
  const internal = new AbortController();
  const combined = AbortSignal.any([signal, internal.signal]);
  combined.addEventListener('abort', stop, { once: true });
  const loops = [pollLoop(worker, combined), heartbeatLoop(worker, combined)];
  try {
    await Promise.all(loops);
  } finally {
    internal.abort();
    combined.removeEventListener('abort', stop);
    stop();
    await stopping;
    await Promise.allSettled(loops);
  }
}
