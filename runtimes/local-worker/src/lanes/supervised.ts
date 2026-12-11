import { fork } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Lane } from '../governor/interface.js';
import type { ExecutorOptions } from './executor.js';
import { checkAbort, LaneError } from './process.js';
import { laneInputSchema, recipesSchema, type LaneJob, type RunStatus } from './recipes.js';

const watchdogFile = fileURLToPath(new URL('./watchdog.js', import.meta.url));
const lanes = z.enum(['api_container', 'browser_container', 'native_media']);
const errors = z.enum([
  'execution_aborted', 'process_failed', 'process_timeout', 'process_output_limit', 'unsafe_scratch_root',
  'recipe_unavailable', 'container_failed', 'container_cleanup_failed', 'invalid_container_result', 'native_media_failed',
  'input_not_supported', 'input_too_large', 'lane_watchdog_failed',
]);
export const watchdogResult = z.union([
  z.strictObject({ status: z.enum(['completed', 'needs_review']) }),
  z.strictObject({ error: errors }),
]);
export const watchdogMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cancel') }),
  z.strictObject({
    kind: z.literal('run'),
    job: z.strictObject({ lane: lanes, recipe: z.string(), input: laneInputSchema.optional() }),
    directory: z.string().optional(),
    options: z.strictObject({ scratchRoot: z.string(), dockerPath: z.string(), recipes: recipesSchema }),
  }),
]);

export class SupervisedLaneExecutor {
  private readonly configuredLanes: Lane[];
  private dockerQuarantined = false;
  private nativeQuarantined = false;

  constructor(
    private readonly options: Omit<ExecutorOptions, 'command'>,
    private readonly watchdog = watchdogFile,
  ) {
    this.configuredLanes = [...new Set(Object.values(options.recipes).map((recipe) => recipe.lane))];
  }

  get enabledLanes(): readonly Lane[] {
    if (this.nativeQuarantined) return [];
    return this.dockerQuarantined ? this.configuredLanes.filter((lane) => lane === 'native_media') : this.configuredLanes;
  }

  async run(job: LaneJob, signal: AbortSignal, directory?: string): Promise<RunStatus> {
    checkAbort(signal);
    const { scratchRoot, dockerPath, recipes } = this.options;
    const recipe = Object.hasOwn(recipes, job.recipe) ? recipes[job.recipe] : undefined;
    if (!recipe || recipe.lane !== job.lane || !this.enabledLanes.includes(job.lane)) throw new LaneError('recipe_unavailable');

    const outcome = await new Promise<z.infer<typeof watchdogResult>>((resolve) => {
      const child = fork(this.watchdog, [], {
        detached: true,
        execArgv: [],
        env: { HOME: homedir(), PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let answer: z.infer<typeof watchdogResult> | undefined;
      const send = (message: z.infer<typeof watchdogMessage>) => {
        if (!child.connected) return;
        child.send(message, (error) => {
          if (error && child.connected) child.disconnect();
        });
      };
      const cancel = () => send({ kind: 'cancel' });
      signal.addEventListener('abort', cancel, { once: true });
      child.on('message', (message) => {
        const parsed = watchdogResult.safeParse(message);
        if (parsed.success) answer = parsed.data;
      });
      child.once('error', () => {
        if (child.connected) child.disconnect();
      });
      child.once('close', (code) => {
        signal.removeEventListener('abort', cancel);
        resolve((code === 0 && answer) || { error: 'lane_watchdog_failed' });
      });
      send({ kind: 'run', job, directory, options: { scratchRoot, dockerPath, recipes: { [job.recipe]: recipe } } });
    });
    if ('error' in outcome) {
      if (outcome.error === 'lane_watchdog_failed' && job.lane === 'native_media') {
        // Native media reserves the entire CPU budget. An untracked run leaves no safe capacity.
        this.nativeQuarantined = true;
      } else if (outcome.error === 'container_cleanup_failed' || outcome.error === 'lane_watchdog_failed') {
        this.dockerQuarantined = true;
      }
      throw new LaneError(outcome.error);
    }
    checkAbort(signal);
    return outcome.status;
  }
}
