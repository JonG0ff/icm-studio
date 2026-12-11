export function startSweeper(sweep: () => Promise<unknown>, reportError: () => void, intervalMs = 30_000) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void>;
  const run = () => {
    const startedAt = performance.now();
    inFlight = sweep().catch(reportError).then(() => {
      if (!stopped) {
        const remainingMs = intervalMs - (performance.now() - startedAt);
        timer = setTimeout(run, Math.max(0, Math.ceil(remainingMs)));
      }
    });
  };
  run();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}
