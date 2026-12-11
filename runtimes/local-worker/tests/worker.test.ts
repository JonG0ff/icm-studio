import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema } from '../src/config.js';
import { availableLanes, DEFAULT_EMPTY_POLL_MS, Worker } from '../src/worker/scheduler.js';
import type { GovernorSnapshot, Lane } from '../src/governor/interface.js';
import { LaneError } from '../src/lanes/process.js';
import type { ClaimedJob } from '../src/worker/control.js';

const ids = [
  '2d51baf3-b558-449e-b78b-cd267945d29c',
  '286571db-764e-4719-a21d-27383656f1ac',
];
const lanes: Lane[] = ['api_container', 'browser_container', 'native_media'];
const healthy: GovernorSnapshot = {
  mode: 'idle', archiveDriveMounted: true, containerReady: true, throttled: false, thermalPolicy: 'normal', hardPaused: false,
  power: 'ac', thermalState: 'normal', cpuSpeedLimit: 100, idleSeconds: 900,
  battery: { temperatureC: 30, chargePercent: 80, cycleCount: 200, maxCapacityMah: 5_000 },
  memoryPressure: 'normal', memoryFreePercent: 70, ssdFreeBytes: 150_000_000_000, pauseReasons: [],
};
function job(lane: Lane, id = ids[0]!): ClaimedJob {
  return {
    id, lane, attempts: 1, lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
    requires_archive_drive: lane === 'native_media', input_keys_json: [],
    payload_json: { recipe: 'smoke' }, offpeak_only: false, idle_only: false, status: 'running',
  };
}

type SetupExtra = { emptyPollMs?: number; idleOnlyRecipes?: string[]; subscriptionProviders?: string[] };
function setup(snapshot = healthy, entries: ClaimedJob[] = [], extra: SetupExtra | number = {}) {
  const options = typeof extra === 'number' ? { emptyPollMs: extra } : extra;
  const sample = vi.fn(async () => snapshot);
  const claim = vi.fn(async (_request: unknown) => entries.shift() ?? null);
  const heartbeat = vi.fn(async (_request: unknown) => ids);
  const complete = vi.fn(async (_job: ClaimedJob, _body: unknown) => {});
  const run = vi.fn(async (_job: unknown, _signal: AbortSignal) => 'completed' as const);
  const log = vi.fn();
  const release = vi.fn();
  const awake = vi.fn(async () => release);
  const worker = new Worker({ governor: { sample }, control: { claim, heartbeat, complete },
    executor: { enabledLanes: lanes, run }, awake, log, cores: 12, ...options });
  return { worker, sample, claim, heartbeat, complete, run, awake, release, log };
}

afterEach(() => vi.useRealTimers());

describe('slot budgets', () => {
  it('observes each cap, OrbStack and archive health, cooldown, and the host CPU ceiling', () => {
    const active = { ...healthy, mode: 'active' } as const;
    expect(availableLanes(active, lanes, ['api_container', 'api_container', 'api_container', 'browser_container'], 16, true))
      .toEqual([]);
    expect(availableLanes(healthy, lanes, Array<Lane>(7).fill('api_container'), 12, false))
      .toEqual([]);
    expect(availableLanes({ ...healthy, containerReady: false }, lanes, [], 12, true))
      .toEqual(['native_media']);
    expect(availableLanes({ ...healthy, archiveDriveMounted: false }, lanes, [], 12, true))
      .toEqual(['api_container', 'browser_container']);
  });

  it('admits only one lightweight API job while warm and no jobs while paused', () => {
    const warm = { ...healthy, throttled: true };
    expect(availableLanes(warm, lanes, [], 12, true)).toEqual(['api_container']);
    expect(availableLanes(warm, lanes, ['browser_container'], 12, true)).toEqual([]);
    expect(availableLanes({ ...healthy, mode: 'paused' }, lanes, [], 12, true)).toEqual([]);
  });
});

describe('worker', () => {
  it('rechecks host before every claim and completes only the leased attempt', async () => {
    const task = job('api_container');
    const ctx = setup(healthy, [task]);
    expect(await ctx.worker.poll()).toBe(15_000);
    expect(ctx.sample).toHaveBeenCalledTimes(3);
    expect(ctx.claim).toHaveBeenCalledWith({ mode: 'idle', openLanes: lanes, archiveDriveMounted: true, offpeakProviders: [] }, expect.any(AbortSignal));
    expect(ctx.complete).toHaveBeenCalledWith(task, { status: 'completed' }, expect.any(AbortSignal));
    expect(ctx.release).toHaveBeenCalledOnce();
  });

  it('forwards a JSON job input record to the container executor', async () => {
    const input = { field: [0, null, { option: true }] };
    const task = { ...job('api_container'), payload_json: { recipe: 'smoke', input } };
    const ctx = setup(healthy, [task]);
    await ctx.worker.poll();
    expect(ctx.run).toHaveBeenCalledWith({ lane: 'api_container', recipe: 'smoke', input }, expect.any(AbortSignal));
    expect(ctx.complete).toHaveBeenCalledWith(task, { status: 'completed' }, expect.any(AbortSignal));
  });

  it('rejects native input before waking or requesting any artifacts', async () => {
    const task = { ...job('native_media'), input_keys_json: ['artifact'], payload_json: { recipe: 'smoke', input: {} } };
    const ctx = setup(healthy, [task]);
    await ctx.worker.poll();
    expect(ctx.awake).not.toHaveBeenCalled();
    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.complete).toHaveBeenCalledWith(task, { status: 'failed', errorSummary: 'input_not_supported' }, expect.any(AbortSignal));
  });

  it('reports an oversized container input with the lane error code', async () => {
    const task = job('api_container');
    const ctx = setup(healthy, [task]);
    ctx.run.mockRejectedValueOnce(new LaneError('input_too_large'));
    await ctx.worker.poll();
    expect(ctx.complete).toHaveBeenCalledWith(task, { status: 'failed', errorSummary: 'input_too_large' }, expect.any(AbortSignal));
  });

  it('uses the configured empty queue delay', async () => {
    const config = configSchema.parse({ controlUrl: 'https://worker.example.com', recipes: {}, emptyPollMs: 7_500 });
    const ctx = setup(healthy, [], config.emptyPollMs);
    expect(await ctx.worker.poll()).toBe(7_500);
    expect(ctx.claim).toHaveBeenCalledOnce();
  });

  it('defaults the empty queue delay to its own 15-second constant', async () => {
    expect(DEFAULT_EMPTY_POLL_MS).toBe(15_000);
    expect(await setup(healthy, []).worker.poll()).toBe(DEFAULT_EMPTY_POLL_MS);
  });

  it.each([4_999, 60_001, 7_500.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an empty queue delay of %s when the worker is built', (emptyPollMs) => {
      expect(() => setup(healthy, [], emptyPollMs)).toThrow();
    });

  it('keeps the error backoff and never claims while paused', async () => {
    const ctx = setup({ ...healthy, mode: 'paused' }, [], 7_500);
    expect(await ctx.worker.poll()).toBe(15_000);
    expect(ctx.claim).not.toHaveBeenCalled();
    ctx.sample.mockResolvedValueOnce(healthy);
    ctx.claim.mockRejectedValueOnce(new Error('redact me'));
    expect(await ctx.worker.poll()).toBe(60_000);
    expect(ctx.log).toHaveBeenCalledWith('claim_failed');
  });

  it.each([false, true])('enforces native cooldown after a run (failure = %s)', async (failed) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const ctx = setup(healthy, [job('native_media')]);
    if (failed) ctx.run.mockRejectedValueOnce(new Error('media failed'));
    await ctx.worker.poll();
    ctx.claim.mockClear();
    await ctx.worker.poll();
    expect(ctx.claim.mock.calls[0]?.[0]).toMatchObject({ openLanes: ['api_container', 'browser_container'] });
    vi.setSystemTime(Date.now() + 3600_000);
    ctx.claim.mockClear();
    await ctx.worker.poll();
    expect(ctx.claim.mock.calls[0]?.[0]).toMatchObject({ openLanes: ['api_container', 'browser_container'] });
    await vi.advanceTimersByTimeAsync(60_000);
    ctx.claim.mockClear();
    await ctx.worker.poll();
    expect(ctx.claim.mock.calls[0]?.[0]).toMatchObject({ openLanes: lanes });
  });

  it('rejects transfers and jobs outside the advertised claim filter', async () => {
    const input = { ...job('api_container'), input_keys_json: ['obj'] };
    const archive = { ...job('api_container', ids[1]), requires_archive_drive: true };
    const ctx = setup({ ...healthy, archiveDriveMounted: false }, [input, archive]);
    await ctx.worker.poll();
    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.complete).toHaveBeenCalledWith(input, { status: 'failed', errorSummary: 'media_unavailable' }, expect.any(AbortSignal));
    expect(ctx.complete).toHaveBeenCalledWith(archive, { status: 'failed', errorSummary: 'claim_not_eligible' }, expect.any(AbortSignal));
  });

  it('executes an off-peak claim only with the control plane authorization', async () => {
    const authorized = { ...job('api_container'), offpeak_only: true, offpeak_authorized: true };
    const unauthorized = { ...job('api_container', ids[1]), offpeak_only: true };
    const ctx = setup(healthy, [authorized, unauthorized]);
    await ctx.worker.poll();
    expect(ctx.run).toHaveBeenCalledOnce();
    expect(ctx.complete).toHaveBeenCalledWith(authorized, { status: 'completed' }, expect.any(AbortSignal));
    expect(ctx.complete).toHaveBeenCalledWith(unauthorized, { status: 'failed', errorSummary: 'claim_not_eligible' }, expect.any(AbortSignal));
  });

  it('heartbeats in-flight work, aborts omitted leases and never completes them', async () => {
    const task = job('api_container');
    const ctx = setup(healthy, [task]);
    ctx.run.mockImplementationOnce(async (_job, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 'completed';
    });
    await ctx.worker.poll();
    ctx.heartbeat.mockResolvedValueOnce([]);
    await ctx.worker.heartbeat();
    expect(ctx.heartbeat).toHaveBeenCalledWith({ mode: 'idle', leases: [{ jobId: task.id, attempt: 1 }] });
    await ctx.worker.stop();
    expect(ctx.complete).not.toHaveBeenCalled();
    expect(ctx.release).toHaveBeenCalledOnce();
  });

  it('leaves idle-only work for lease recovery while the Mac is active', async () => {
    const active = { ...healthy, mode: 'active' } as const;
    const tagged = { ...job('api_container'), idle_only: true };
    const recipeHeld = { ...job('api_container', ids[1]), payload_json: { recipe: 'scan' } };
    const taggedRun = setup(active, [tagged]);
    expect(await taggedRun.worker.poll()).toBe(15_000);
    expect(taggedRun.run).not.toHaveBeenCalled();
    expect(taggedRun.complete).not.toHaveBeenCalled();

    const recipeRun = setup(active, [recipeHeld], { idleOnlyRecipes: ['scan'] });
    expect(await recipeRun.worker.poll()).toBe(15_000);
    expect(recipeRun.run).not.toHaveBeenCalled();

    const idle = setup(healthy, [recipeHeld], { idleOnlyRecipes: ['scan'], subscriptionProviders: ['google-ai-pro'] });
    expect(await idle.worker.poll()).toBe(DEFAULT_EMPTY_POLL_MS);
    expect(idle.claim).toHaveBeenCalledWith(expect.objectContaining({ offpeakProviders: ['google-ai-pro'] }), expect.any(AbortSignal));
    expect(idle.run).toHaveBeenCalledOnce();
  });

  it('holds a claimed job for recovery if the host becomes unsafe during the claim', async () => {
    const ctx = setup(healthy, [job('native_media')]);
    ctx.sample.mockResolvedValueOnce(healthy).mockResolvedValueOnce({ ...healthy, archiveDriveMounted: false });
    expect(await ctx.worker.poll()).toBe(15_000);
    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.complete).not.toHaveBeenCalled();
  });

  it('cancels in-flight work after a hard thermal sample', async () => {
    const ctx = setup(healthy, [job('api_container')]);
    const canceled = vi.fn();
    ctx.run.mockImplementationOnce(async (_job, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { canceled(); resolve(); }, { once: true }));
      return 'completed';
    });
    await ctx.worker.poll();
    ctx.sample.mockResolvedValueOnce({ ...healthy, mode: 'paused', hardPaused: true, thermalPolicy: 'hard' });
    await ctx.worker.monitor();
    expect(canceled).toHaveBeenCalledOnce();
    await ctx.worker.stop();
    expect(ctx.complete).not.toHaveBeenCalled();
  });

  it('extends only an acknowledged lease past its original deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const ctx = setup(healthy, [job('api_container')]);
    const canceled = vi.fn();
    ctx.run.mockImplementationOnce(async (_job, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { canceled(); resolve(); }, { once: true }));
      return 'completed';
    });
    await ctx.worker.poll();
    await vi.advanceTimersByTimeAsync(30_000);
    await ctx.worker.heartbeat();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(canceled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(canceled).toHaveBeenCalledOnce();
    expect(ctx.complete).not.toHaveBeenCalled();
  });

  it('abandons an unrenewed lease locally after control-plane failure', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const ctx = setup(healthy, [job('api_container')]);
    const canceled = vi.fn();
    ctx.run.mockImplementationOnce(async (_job, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => { canceled(); resolve(); }, { once: true }));
      return 'completed';
    });
    await ctx.worker.poll();
    ctx.heartbeat.mockRejectedValueOnce(new Error('network'));
    await ctx.worker.heartbeat();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(canceled).toHaveBeenCalledOnce();
    expect(ctx.complete).not.toHaveBeenCalled();
  });
});
