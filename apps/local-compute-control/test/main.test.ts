import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  policyFile: undefined as URL | undefined,
  cloudWorkers: [] as object[],
  end: vi.fn(),
  on: vi.fn(),
  query: vi.fn(),
  migrate: vi.fn(),
  listen: vi.fn(),
  close: vi.fn(),
  stopSweeper: vi.fn(),
  startSweeper: vi.fn(),
}));

vi.mock('pg', () => ({
  Pool: class {
    end = fixtures.end;
    on = fixtures.on;
    query = fixtures.query;
  },
}));
vi.mock('../src/http.js', () => ({
  buildApp: () => ({ listen: fixtures.listen, close: fixtures.close }),
}));
vi.mock('../src/migrate.js', () => ({ migrate: fixtures.migrate }));
vi.mock('../src/sweeper.js', () => ({ startSweeper: fixtures.startSweeper }));
vi.mock('../src/config.js', async (importOriginal) => {
  const { loadConfig } = await importOriginal<typeof import('../src/config.js')>();
  return {
    loadConfig: () => loadConfig({
      DATABASE_URL: 'postgresql://database.example.com/fixture',
      LOCAL_COMPUTE_SUBMITTERS_JSON: JSON.stringify([{ id: 'fixture-owner', role: 'owner', token: 'a'.repeat(32) }]),
      LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{
        id: 'fixture-mac', name: 'Fixture Mac', lanes: ['api_container'], token: 'b'.repeat(32),
      }, ...fixtures.cloudWorkers]),
      ENDPOINT: 'https://storage.example.com',
      BUCKET: 'placement-fixture',
      REGION: 'auto',
      ACCESS_KEY_ID: 'fixture-access',
      SECRET_ACCESS_KEY: 'fixture-secret',
    }, fixtures.policyFile),
  };
});

const exitCode = process.exitCode;
const signals = ['SIGINT', 'SIGTERM'] as const;
const originalListeners = signals.map((signal) => process.listeners(signal));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fixtures.policyFile = undefined;
  fixtures.cloudWorkers = [];
  fixtures.query.mockResolvedValue({ rows: [] });
  fixtures.startSweeper.mockReturnValue(fixtures.stopSweeper);
});

afterEach(() => {
  for (const [index, signal] of signals.entries()) {
    for (const listener of process.listeners(signal)) {
      if (!originalListeners[index]!.includes(listener)) process.removeListener(signal, listener);
    }
  }
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('names the invalid policy kind and stops before opening the database or listener', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'placement-startup-'));
  try {
    const file = join(directory, 'placement-policy.json');
    await writeFile(file, JSON.stringify({ 'fixture-bad-kind': { mode: 'local_first', fallbackAfterSeconds: 29 } }));
    fixtures.policyFile = pathToFileURL(file);

    await import('../src/main.js');
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fixture-bad-kind')));
    expect(process.exitCode).toBe(1);
    expect(fixtures.on).not.toHaveBeenCalled();
    expect(fixtures.migrate).not.toHaveBeenCalled();
    expect(fixtures.listen).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('migrates and starts before scheduling, then closes the service on SIGTERM', async () => {
  await import('../src/main.js');
  await vi.waitFor(() => expect(fixtures.startSweeper).toHaveBeenCalledOnce());
  expect(fixtures.migrate).toHaveBeenCalledBefore(fixtures.listen);
  expect(fixtures.listen).toHaveBeenCalledBefore(fixtures.startSweeper);
  const [sweep, reportSweepError] = fixtures.startSweeper.mock.calls[0]!;
  await expect(sweep()).resolves.toEqual({ requeued: 0, failed: 0 });
  reportSweepError();
  expect(console.error).toHaveBeenCalledWith('Local compute control lease sweep failed');
  const [event, reportDatabaseError] = fixtures.on.mock.calls[0]!;
  expect(event).toBe('error');
  reportDatabaseError();
  expect(console.error).toHaveBeenCalledWith('Local compute control database connection failed');

  const shutdown = process.listeners('SIGTERM').find((listener) => !originalListeners[1]!.includes(listener));
  expect(shutdown).toBeDefined();
  shutdown?.('SIGTERM');
  await vi.waitFor(() => expect(fixtures.end).toHaveBeenCalledTimes(2));
  expect(fixtures.close).toHaveBeenCalledOnce();
  expect(fixtures.stopSweeper).toHaveBeenCalledOnce();
});

it('closes both pools when shutdown fails', async () => {
  fixtures.close.mockRejectedValueOnce(new Error('fixture shutdown details'));
  await import('../src/main.js');
  await vi.waitFor(() => expect(fixtures.startSweeper).toHaveBeenCalledOnce());

  const shutdown = process.listeners('SIGTERM').find((listener) => !originalListeners[1]!.includes(listener));
  expect(shutdown).toBeDefined();
  shutdown?.('SIGTERM');
  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('Local compute control shutdown failed'));
  expect(fixtures.end).toHaveBeenCalledTimes(2);
  expect(process.exitCode).toBe(1);
});

it('closes both pools and redacts a migration failure', async () => {
  fixtures.migrate.mockRejectedValueOnce(new Error('fixture migration details'));

  await import('../src/main.js');
  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(
    'Local compute control failed to start. Check runtime variables and database connectivity.',
  ));
  expect(console.error).toHaveBeenCalledTimes(1);
  expect(fixtures.end).toHaveBeenCalledTimes(2);
  expect(fixtures.listen).not.toHaveBeenCalled();
});

it('wakes a matching runner after the lease sweep and keeps the sweep result', async () => {
  const runner = {
    id: 'fixture-runner', name: 'Fixture runner', tier: 'cloud', lanes: ['api_container'],
    kinds: ['fixture-job'], wakeUrl: 'https://runner.example.com/wake', token: 'c'.repeat(32),
  };
  fixtures.cloudWorkers = [runner];
  const { Queue } = await import('../src/queue.js');
  const wakeableKinds = vi.spyOn(Queue.prototype, 'wakeableKinds')
    .mockResolvedValueOnce([{ workerId: runner.id, kind: 'fixture-job' }])
    .mockRejectedValueOnce(new Error(`internal discovery error ${runner.token}`));
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);

  await import('../src/main.js');
  await vi.waitFor(() => expect(fixtures.startSweeper).toHaveBeenCalledOnce());
  const [sweep] = fixtures.startSweeper.mock.calls[0]!;
  await expect(sweep()).resolves.toEqual({ requeued: 0, failed: 0 });
  expect(fixtures.query).toHaveBeenCalledBefore(wakeableKinds);
  expect(wakeableKinds).toHaveBeenCalledBefore(fetch);
  expect(console.error).toHaveBeenCalledWith('Local compute cloud wake failed', {
    workerId: runner.id, status: 503,
  });
  await expect(sweep()).resolves.toEqual({ requeued: 0, failed: 0 });
  expect(console.error).toHaveBeenCalledWith('Local compute cloud wake discovery failed');
  expect(fetch).toHaveBeenCalledTimes(1);
});
