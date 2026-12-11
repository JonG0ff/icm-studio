import { once } from 'node:events';
import { loadConfig } from './config.js';
import { ControlClient } from './control.js';
import { runRecipe } from './recipe.js';
import { Runner } from './runner.js';
import { createServer } from './server.js';
import { BucketTransfer } from './transfer.js';

try {
  const config = loadConfig(process.env);
  const control = new ControlClient(config.controlUrl, config.workerToken);
  const transfer = new BucketTransfer(control);
  const runner = new Runner(config.lane, {
    claim: control.claim.bind(control),
    heartbeat: control.heartbeat.bind(control),
    complete: control.complete.bind(control),
    execute: (job, signal) => runRecipe(config, '/var/lib/icm-studio-runner/job', transfer, job, signal),
    log: (event) => console.error(event),
  });
  const server = createServer(config.workerToken, runner);
  server.listen(config.port);
  await once(server, 'listening');
  console.info('Cloud runner is listening');

  const shutdown = () => {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    server.close();
    void runner.stop();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch {
  console.error('Cloud runner failed to start. Check its runtime configuration and port.');
  process.exitCode = 1;
}
