import { afterEach, expect, it, vi } from 'vitest';
import { startSweeper } from '../src/sweeper.js';

afterEach(() => vi.useRealTimers());

it('sweeps on startup, waits for in-flight work and stops future runs', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const sweep = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const stop = startSweeper(sweep, vi.fn(), 50);
  expect(sweep).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(sweep).toHaveBeenCalledTimes(1);
  const stopped = stop();
  finish();
  await stopped;
  await vi.advanceTimersByTimeAsync(200);
  expect(sweep).toHaveBeenCalledTimes(1);
});

it('recovers from errors and continues scheduling until stopped', async () => {
  vi.useFakeTimers();
  const sweep = vi.fn().mockRejectedValueOnce(new Error('synthetic failure')).mockResolvedValue(undefined);
  const report = vi.fn();
  const stop = startSweeper(sweep, report, 50);
  await vi.advanceTimersByTimeAsync(110);
  expect(report).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledTimes(3);
  await stop();
});

it('keeps the sweep interval measured from start when wake requests take five seconds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const sweep = vi.fn().mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 5000)));
  const stop = startSweeper(sweep, vi.fn());

  await vi.advanceTimersByTimeAsync(29_999);
  expect(sweep).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sweep).toHaveBeenCalledTimes(2);
  const stopped = stop();
  await vi.advanceTimersByTimeAsync(35_000);
  await stopped;
  expect(sweep).toHaveBeenCalledTimes(2);
});
