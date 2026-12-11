import { basename, dirname, join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import type { Lane } from '../governor/interface.js';
import { runContainer } from './container.js';
import { runNative } from './native-media.js';
import { checkAbort, LaneError, runProcess, type ProcessRunner } from './process.js';
import { type LaneJob, type Recipes, type RunStatus } from './recipes.js';
import { withScratch } from './scratch.js';

export interface ExecutorOptions {
  readonly scratchRoot: string;
  readonly dockerPath: string;
  readonly recipes: Recipes;
  readonly command?: ProcessRunner;
}

export class LaneExecutor {
  readonly enabledLanes: readonly Lane[];

  constructor(private readonly options: ExecutorOptions) {
    this.enabledLanes = [...new Set(Object.values(options.recipes).map((recipe) => recipe.lane))];
  }

  async run(job: LaneJob, signal: AbortSignal, cpus?: number, prepared?: string): Promise<RunStatus> {
    checkAbort(signal);
    const { recipes, scratchRoot, dockerPath, command = runProcess } = this.options;
    const recipe = Object.hasOwn(recipes, job.recipe) ? recipes[job.recipe] : undefined;
    if (!recipe || recipe.lane !== job.lane) throw new LaneError('recipe_unavailable');

    if (recipe.lane === 'native_media' && job.input !== undefined) throw new LaneError('input_not_supported');

    const run = (directory: string) => recipe.lane === 'native_media'
      ? runNative(recipe, directory, signal, command)
      : runContainer({ recipe, input: job.input, directory, dockerPath, command, signal, cpus });
    if (!prepared) return withScratch(scratchRoot, run);

    const info = await lstat(prepared);
    if (dirname(prepared) !== scratchRoot || !/^job-[a-zA-Z0-9]{6}$/.test(basename(prepared)) ||
      !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 ||
      await realpath(prepared) !== join(scratchRoot, basename(prepared))) throw new LaneError('unsafe_scratch_root');
    return run(prepared);
  }
}
