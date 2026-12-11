import { LaneExecutor } from './executor.js';
import { LaneError } from './process.js';
import { watchdogMessage, watchdogResult } from './supervised.js';

if (process.send) {
  const controller = new AbortController();
  process.once('disconnect', () => controller.abort());
  let started = false;
  process.on('message', async (message) => {
    const parsed = watchdogMessage.safeParse(message);
    if (!parsed.success || parsed.data.kind === 'cancel') {
      controller.abort();
      if (!started && process.connected) process.disconnect?.();
      return;
    }
    if (started) return;
    started = true;
    const { job, options, directory } = parsed.data;
    let result;
    try {
      result = { status: await new LaneExecutor(options).run(job, controller.signal, undefined, directory) };
    } catch (error) {
      const candidate = watchdogResult.safeParse({ error: error instanceof LaneError ? error.code : undefined });
      result = candidate.success ? candidate.data : { error: 'lane_watchdog_failed' };
    }
    if (process.connected) {
      process.send?.(result, undefined, undefined, () => {
        if (process.connected) process.disconnect?.();
      });
    }
  });
}
