import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeAwake } from '../src/worker/awake.js';
import { configSchema, readConfig, readToken } from '../src/config.js';
import { createLog } from '../src/worker/log.js';
import { serve } from '../src/worker/service.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const token = 'a'.repeat(40);

it('defaults to OrbStack and the observed mount, validates options, and keeps auth out of config', () => {
  expect(configSchema.parse({ controlUrl: 'https://worker.example.com', recipes: {} })).toMatchObject({
    archiveMount: '/Volumes/ARCHIVE', dockerPath: '/usr/local/bin/docker', autoStartOrbStack: false, emptyPollMs: 15_000,
  });
  expect(() => configSchema.parse({ controlUrl: 'x', recipes: {}, dockerPath: 'docker' })).toThrow();
  expect(() => configSchema.parse({ controlUrl: 'x', recipes: {}, token })).toThrow();
});

it('bounds the empty queue polling delay to whole milliseconds between 5 and 60 seconds', () => {
  const config = { controlUrl: 'https://worker.example.com', recipes: {} };
  for (const emptyPollMs of [5_000, 60_000]) {
    expect(configSchema.parse({ ...config, emptyPollMs }).emptyPollMs).toBe(emptyPollMs);
  }
  for (const emptyPollMs of [4_999, 60_001, 7_500.5, '7500', Number.NaN, null]) {
    expect(configSchema.safeParse({ ...config, emptyPollMs }).success).toBe(false);
  }
});

it('loads only a bounded owner-private regular config file', async () => {
  const path = await mkdtemp(join(tmpdir(), 'local-worker-config-'));
  dirs.push(path);
  const target = join(path, 'config.json');
  const value = { controlUrl: 'https://worker.example.com', recipes: {} };
  vi.stubEnv('ICM_WORKER_CONFIG', target);
  await expect(readConfig(true)).resolves.toMatchObject({ archiveMount: '/Volumes/ARCHIVE' });
  await expect(readConfig(false)).rejects.toThrow('worker_config_unavailable');
  await writeFile(target, JSON.stringify(value), { mode: 0o600 });
  await expect(readConfig(false)).resolves.toMatchObject(value);
  await chmod(target, 0o666);
  await expect(readConfig(false)).rejects.toThrow('worker_config_unavailable');
  await chmod(target, 0o600);
  await writeFile(target, ' '.repeat(300_000));
  await expect(readConfig(false)).rejects.toThrow('worker_config_unavailable');
  await symlink(target, join(path, 'linked.json'));
  vi.stubEnv('ICM_WORKER_CONFIG', join(path, 'linked.json'));
  await expect(readConfig(false)).rejects.toThrow('worker_config_unavailable');
});

it('reads an explicit token or fetches a scoped value from Keychain with fixed argv', async () => {
  const query = vi.fn(async () => token + '\n');
  expect(await readToken(token, query)).toBe(token);
  expect(query).not.toHaveBeenCalled();
  expect(await readToken(undefined, query)).toBe(token);
  expect(query).toHaveBeenCalledWith('/usr/bin/security', [
    'find-generic-password', '-a', 'local-worker', '-s', 'com.icmstudio.local-worker', '-w',
  ]);
  await expect(readToken('short', query)).rejects.toThrow('worker_token_unavailable');
  query.mockRejectedValueOnce(new Error('sensitive'));
  await expect(readToken(undefined, query)).rejects.toThrow('worker_token_unavailable');
});

it('holds caffeinate across concurrent jobs and releases it after the last job', async () => {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), exitCode: null, signalCode: null });
  const launch = vi.fn(() => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const acquire = makeAwake(launch);
  const [first, second] = await Promise.all([acquire(), acquire()]);
  expect(launch).toHaveBeenCalledOnce();
  first();
  first();
  expect(child.kill).not.toHaveBeenCalled();
  second();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('lets a failed sleep assertion be retried', async () => {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), exitCode: null, signalCode: null });
  const launch = vi.fn(() => {
    queueMicrotask(() => child.emit('error', new Error('private')));
    return child;
  });
  const acquire = makeAwake(launch);
  await expect(acquire()).rejects.toThrow('caffeinate_unavailable');
  await expect(acquire()).rejects.toThrow('caffeinate_unavailable');
  expect(launch).toHaveBeenCalledTimes(2);
});

it('rotates bounded logs and does not write through symlinks', async () => {
  const path = await mkdtemp(join(tmpdir(), 'local-worker-log-'));
  dirs.push(path);
  const log = await createLog(path, 80);
  log('one');
  log('two');
  log('three');
  expect(await readFile(join(path, 'worker.log'), 'utf8')).toContain('three');
  expect(await readFile(join(path, 'worker.log.1'), 'utf8')).toContain('one');
  await rm(join(path, 'worker.log'));
  const target = join(path, 'sentinel');
  await writeFile(target, 'unchanged');
  await symlink(target, join(path, 'worker.log'));
  log('safe');
  expect(await readFile(target, 'utf8')).toBe('unchanged');
});

it('checks active work separately from queue backoff and heartbeats until it stops', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const worker = {
    poll: vi.fn(async () => 60_000),
    monitor: vi.fn(async () => {}),
    heartbeat: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const abort = new AbortController();
  const running = serve(worker, abort.signal);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(worker.poll).toHaveBeenCalledOnce();
  expect(worker.monitor).toHaveBeenCalledTimes(3);
  expect(worker.heartbeat).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(worker.poll).toHaveBeenCalledTimes(2);
  abort.abort();
  await running;
  expect(worker.stop).toHaveBeenCalled();
});
