import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const loadConfig = vi.fn();
  const execute = vi.fn();
  const close = vi.fn();
  const stop = vi.fn().mockResolvedValue(undefined);
  const runner = vi.fn(function () { return { stop }; });
  const server = vi.fn();
  return { loadConfig, execute, close, stop, runner, server };
});

vi.mock('../src/config.js', () => ({ loadConfig: mocks.loadConfig }));
vi.mock('../src/server.js', () => ({ createServer: mocks.server }));
vi.mock('../src/runner.js', () => ({ Runner: mocks.runner }));
vi.mock('../src/recipe.js', () => ({ runRecipe: mocks.execute }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

it('wires the recipe, logs safe events, and closes server and drain on shutdown', async () => {
  const actions = new EventEmitter();
  const config = {
    port: 8080, controlUrl: 'https://control.example.com', workerToken: 'fixture-' + 'x'.repeat(32),
    lane: 'api_container',
  };
  const activeListeners = new Set(process.listeners('SIGTERM'));
  mocks.loadConfig.mockReturnValue(config);
  const listen = vi.fn(() => queueMicrotask(() => { actions.emit('listening'); }));
  mocks.server.mockReturnValue(Object.assign(actions, { listen, close: mocks.close }));
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../src/main.js');
  expect(listen).toHaveBeenCalledWith(8080);
  expect(info).toHaveBeenCalledWith('Cloud runner is listening');
  const handler = process.listeners('SIGTERM').find((candidate) => !activeListeners.has(candidate));
  expect(handler).toBeDefined();
  try {
    const [, deps] = mocks.runner.mock.calls[0] as unknown as [string, {
      execute: (job: object, signal: AbortSignal) => void;
      log: (message: string) => void;
    }];
    const job = { id: 'job' };
    const signal = new AbortController().signal;
    deps.execute(job, signal);
    deps.log('claim_failed');
    expect(mocks.execute).toHaveBeenCalledWith(config, '/var/lib/icm-studio-runner/job', expect.anything(), job, signal);
    expect(error).toHaveBeenCalledWith('claim_failed');
  } finally {
    handler?.('SIGTERM');
  }
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(process.listeners('SIGTERM')).toHaveLength(activeListeners.size);
});

it('does not leak configuration or port exception details at startup', async () => {
  const exitCode = process.exitCode;
  mocks.loadConfig.mockImplementationOnce(() => { throw Error('sensitive string'); });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await import('../src/main.js');
    expect(process.exitCode).toBe(1);
    expect(error.mock.calls).toEqual([['Cloud runner failed to start. Check its runtime configuration and port.']]);
  } finally {
    process.exitCode = exitCode;
  }
});
