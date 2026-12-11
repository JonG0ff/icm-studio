import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Worker } from '../src/worker/scheduler.js';

const { readConfig, log, serve, doctor } = vi.hoisted(() => ({
  readConfig: vi.fn(),
  log: vi.fn(),
  serve: vi.fn<(worker: Worker, signal: AbortSignal) => Promise<void>>(),
  doctor: vi.fn(async () => 0),
}));

vi.mock('../src/config.js', async (original) => ({
  ...await original<typeof import('../src/config.js')>(),
  readConfig,
  readToken: async () => 'a'.repeat(40),
}));
vi.mock('../src/doctor.js', () => ({ runDoctor: doctor }));
vi.mock('../src/governor/mac.js', () => ({
  MacGovernor: class {
    async sample() {
      return { mode: 'active', containerReady: true, archiveDriveMounted: false };
    }
  },
}));
vi.mock('../src/worker/log.js', () => ({ createLog: async () => log }));
vi.mock('../src/worker/service.js', () => ({ serve }));

const argv = process.argv;
const exitCode = process.exitCode;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  readConfig.mockResolvedValue({
    controlUrl: 'https://worker.example.com',
    recipes: { example: { lane: 'api_container' } },
    emptyPollMs: 7_500,
  });
  process.argv = ['node', 'main'];
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('starts the worker with the empty queue delay from config', async () => {
  const fetcher = vi.fn(async () => Response.json({ job: null }));
  vi.stubGlobal('fetch', fetcher);
  const listen = vi.spyOn(process, 'once');
  let delay: number | undefined;
  let stopped = false;
  serve.mockImplementationOnce(async (worker, signal) => {
    delay = await worker.poll();
    const terminate = listen.mock.calls.find(([name]) => name === 'SIGTERM')?.[1];
    terminate?.();
    stopped = signal.aborted;
  });

  await import('../src/main.js');

  expect(readConfig).toHaveBeenCalledWith(false);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(delay).toBe(7_500);
  expect(stopped).toBe(true);
  expect(log.mock.calls).toEqual([['worker_started'], ['worker_stopped']]);
  expect(process.exitCode).toBe(0);
});

it('runs doctor without starting the worker', async () => {
  process.argv.push('doctor');
  await import('../src/main.js');

  expect(readConfig).toHaveBeenCalledWith(true);
  expect(doctor).toHaveBeenCalledOnce();
  expect(serve).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it('reports startup failure when no recipes enable a lane', async () => {
  readConfig.mockResolvedValueOnce({ recipes: {} });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../src/main.js');

  expect(log).toHaveBeenCalledWith('startup_failed');
  expect(serve).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('rejects an unknown command without starting the worker', async () => {
  process.argv.push('unknown');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../src/main.js');

  expect(readConfig).not.toHaveBeenCalled();
  expect(serve).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
