import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupervisedLaneExecutor, watchdogMessage } from '../src/lanes/supervised.js';
import { recipesSchema } from '../src/lanes/recipes.js';

const fixture = fileURLToPath(new URL('./lanes-watchdog.fixture.cjs', import.meta.url));
const recipes = recipesSchema.parse({
  echo: { lane: 'api_container', image: `sha256:${'a'.repeat(64)}` },
  quarantine: { lane: 'api_container', image: `sha256:${'b'.repeat(64)}` },
  native: { lane: 'native_media', tool: 'ffmpeg', executable: '/path/ffmpeg', args: [] },
  crash: { lane: 'native_media', tool: 'ffmpeg', executable: '/path/ffmpeg', args: [] },
});
const makeExecutor = () => new SupervisedLaneExecutor({
  scratchRoot: '/tmp/smoke', dockerPath: '/usr/local/bin/docker', recipes,
}, fixture);

afterEach(() => vi.unstubAllEnvs());

describe('lane watchdog', () => {
  it('runs a standalone child and keeps the worker token out of its environment', async () => {
    vi.stubEnv('ICM_WORKER_TOKEN', 'synthetic-test-marker');
    const executor = makeExecutor();
    await expect(executor.run({ lane: 'api_container', recipe: 'echo' }, new AbortController().signal))
      .resolves.toBe('completed');
    await expect(executor.run({ lane: 'api_container', recipe: 'constructor' }, new AbortController().signal))
      .rejects.toThrow('recipe_unavailable');
  });

  it('accepts JSON input in the watchdog protocol and propagates input errors without quarantining Docker', async () => {
    const executor = makeExecutor();
    const job = { lane: 'api_container', recipe: 'echo', input: { nested: { check: true } } } as const;
    expect(watchdogMessage.parse({
      kind: 'run', job, options: { scratchRoot: '/tmp/smoke', dockerPath: '/usr/local/bin/docker', recipes },
    })).toMatchObject({ kind: 'run', job });
    await expect(executor.run(job, new AbortController().signal)).rejects.toMatchObject({ code: 'input_too_large' });
    expect(executor.enabledLanes).toContain('api_container');
  });

  it('propagates abort to the supervised child and waits for its acknowledgement', async () => {
    const executor = makeExecutor();
    const controller = new AbortController();
    const running = executor.run({ lane: 'native_media', recipe: 'native' }, controller.signal);
    controller.abort();
    await expect(running).rejects.toThrow('execution_aborted');
  });

  it('quarantines both Docker lanes when the watchdog cannot verify cleanup', async () => {
    const executor = makeExecutor();
    const signal = new AbortController().signal;
    await expect(executor.run({ lane: 'api_container', recipe: 'quarantine' }, signal)).rejects.toThrow('container_cleanup_failed');
    expect(executor.enabledLanes).toEqual(['native_media']);
    await expect(executor.run({ lane: 'api_container', recipe: 'echo' }, signal)).rejects.toThrow('recipe_unavailable');
  });
});

describe('unexpected watchdog termination', () => {
  it('closes capacity if native media may still occupy the CPU budget', async () => {
    const executor = makeExecutor();
    const signal = new AbortController().signal;
    await expect(executor.run({ lane: 'native_media', recipe: 'crash' }, signal)).rejects.toThrow('lane_watchdog_failed');
    expect(executor.enabledLanes).toEqual([]);
  });
});
