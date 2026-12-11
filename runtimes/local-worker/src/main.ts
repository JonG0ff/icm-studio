import { availableParallelism } from 'node:os';
import { paths, readConfig, readToken } from './config.js';
import { runDoctor } from './doctor.js';
import { MacGovernor } from './governor/mac.js';
import { SupervisedLaneExecutor } from './lanes/supervised.js';
import { JobMedia } from './storage/media.js';
import { BucketTransfer } from './storage/transfer.js';
import { Vault } from './storage/vault.js';
import { makeAwake } from './worker/awake.js';
import { ControlClient } from './worker/control.js';
import { createLog } from './worker/log.js';
import { Worker } from './worker/scheduler.js';
import { serve } from './worker/service.js';

async function main(command?: string): Promise<number> {
  if (process.platform !== 'darwin') throw new Error('macos_required');
  if (command === 'doctor') {
    const config = await readConfig(true);
    return runDoctor(new MacGovernor({ ...config, autoStartOrbStack: false }));
  }
  if (command !== undefined) throw new Error('invalid_command');

  const { scratch, logs, cache } = paths();
  const log = await createLog(logs);
  try {
    return await runWorker(scratch, cache, log);
  } catch (error) {
    log('startup_failed');
    throw error;
  }
}

async function runWorker(scratch: string, cache: string, log: (event: string) => void): Promise<number> {
  const config = await readConfig(false);
  const executor = new SupervisedLaneExecutor({ scratchRoot: scratch, dockerPath: config.dockerPath, recipes: config.recipes });
  if (!executor.enabledLanes.length) throw new Error('empty_recipes');
  const control = new ControlClient(config.controlUrl, await readToken());
  const media = new JobMedia(scratch, cache, new BucketTransfer(control, config.bucketOrigin, log), new Vault(config.archiveMount));
  const idleOnlyRecipes = Object.entries(config.recipes).flatMap(([name, recipe]) => recipe.idleOnly ? [name] : []);
  const worker = new Worker({ governor: new MacGovernor(config), control, executor, media,
    awake: makeAwake(), log, cores: availableParallelism(), emptyPollMs: config.emptyPollMs, idleOnlyRecipes,
    subscriptionProviders: config.subscriptionProviders });
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  try {
    log('worker_started');
    await serve(worker, stop.signal);
    return 0;
  } finally {
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
    log('worker_stopped');
  }
}

try {
  process.exitCode = await main(process.argv[2]);
} catch {
  console.error('Local worker startup failed. Check the Mac, worker configuration, and Keychain.');
  process.exitCode = 1;
}
