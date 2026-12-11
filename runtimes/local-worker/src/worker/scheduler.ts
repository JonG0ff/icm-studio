import { z } from 'zod';
import { LaneError } from '../lanes/process.js';
import { laneInputSchema, type LaneJob } from '../lanes/recipes.js';
import { outputsSchema } from '../storage/manifest.js';
import type { JobMedia } from '../storage/media.js';
import type { GovernorSnapshot, HostGovernor, Lane, Mode } from '../governor/interface.js';
import { ControlError } from './control.js';
import type { ClaimedJob, Completion, ControlClient } from './control.js';
import { emptyPollMsSchema } from './poll.js';
export { DEFAULT_EMPTY_POLL_MS } from './poll.js';

// Wait after a claim that ran a job or found no open lane. Separate from the empty-queue delay.
export const POLL_MS = 15_000;
const CLAIM_ERROR_BACKOFF_MS = 60_000;
export const HEARTBEAT_MS = 30_000;
const LEASE_MS = 90_000;
const LEASE_MARGIN_MS = 5_000;
const NATIVE_COOLDOWN_MS = 60_000;
const LANES = ['api_container', 'browser_container', 'native_media'] as const;
const CAPS = {
  active: { api_container: 3, browser_container: 1, native_media: 1 },
  idle: { api_container: 8, browser_container: 3, native_media: 1 },
} as const;
const payloadSchema = z.strictObject({
  recipe: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/), outputs: outputsSchema.default([]),
  input: laneInputSchema.optional(),
});

export function availableLanes(
  host: GovernorSnapshot, enabled: readonly Lane[], running: readonly Lane[], cores: number, nativeReady: boolean,
): Lane[] {
  if (host.mode === 'paused') return [];
  const budget = Math.max(1, Math.floor(cores * 0.65));
  const cpu = { api_container: 1, browser_container: 1.5, native_media: budget };
  const reserved = running.reduce((sum, lane) => sum + cpu[lane], 0);
  const caps = CAPS[host.mode];
  return LANES.filter((lane) =>
    enabled.includes(lane) && reserved + cpu[lane] <= budget &&
    running.filter((active) => active === lane).length < caps[lane] &&
    (!host.throttled || (lane === 'api_container' && running.length === 0)) &&
    (lane === 'native_media' ? host.archiveDriveMounted && nativeReady : host.containerReady));
}

const now = () => ({ wall: Date.now(), elapsed: performance.now() });
type Clock = ReturnType<typeof now>;

interface Work {
  job: ClaimedJob;
  abort: AbortController;
  deadline: Clock;
  timer?: NodeJS.Timeout;
  done?: Promise<void>;
}
type Log = (event: string) => void;
interface Dependencies {
  governor: HostGovernor;
  control: Pick<ControlClient, 'claim' | 'heartbeat' | 'complete'>;
  media?: Pick<JobMedia, 'run'>;
  executor: {
    enabledLanes: readonly Lane[];
    run(job: LaneJob, signal: AbortSignal, directory?: string): Promise<'completed' | 'needs_review'>;
  };
  awake: () => Promise<() => void>;
  log: Log;
  cores: number;
  emptyPollMs?: number;
  idleOnlyRecipes?: readonly string[];
  subscriptionProviders?: readonly string[];
}

export class Worker {
  private readonly running = new Map<string, Work>();
  private readonly stopping = new AbortController();
  private lastNativeEnd = -Infinity;
  private mode: Mode = 'paused';
  private readonly emptyPollMs: number;

  constructor(private readonly deps: Dependencies) {
    this.emptyPollMs = emptyPollMsSchema.parse(deps.emptyPollMs);
  }

  private arm(work: Work, requestedAt: Clock, expiresAt = Infinity) {
    clearTimeout(work.timer);
    const budget = LEASE_MS - LEASE_MARGIN_MS;
    work.deadline = {
      wall: Math.min(requestedAt.wall + budget, expiresAt - LEASE_MARGIN_MS),
      elapsed: requestedAt.elapsed + budget,
    };
    const clock = now();
    const remaining = Math.min(work.deadline.wall - clock.wall, work.deadline.elapsed - clock.elapsed);
    work.timer = setTimeout(() => work.abort.abort(), Math.max(0, remaining));
  }

  private expireDue() {
    const clock = now();
    for (const { deadline, abort } of this.running.values()) {
      if (deadline.wall <= clock.wall || deadline.elapsed <= clock.elapsed) abort.abort();
    }
  }

  private async sample() {
    const host = await this.deps.governor.sample();
    this.mode = host.mode;
    for (const work of this.running.values()) {
      if (host.hardPaused || (!host.archiveDriveMounted && work.job.requires_archive_drive)) {
        work.abort.abort();
      }
    }
    return host;
  }

  private open(host: GovernorSnapshot) {
    const running = [...this.running.values()].map(({ job }) => job.lane);
    return availableLanes(host, this.deps.executor.enabledLanes, running, this.deps.cores,
      performance.now() - this.lastNativeEnd >= NATIVE_COOLDOWN_MS);
  }

  async monitor(): Promise<void> {
    this.expireDue();
    if (!this.running.size) return;
    try {
      await this.sample();
    } catch {
      this.mode = 'paused';
      for (const work of this.running.values()) work.abort.abort();
      this.deps.log('host_monitor_failed');
    }
  }

  async poll(): Promise<number> {
    try {
      // Bound even a queue full of jobs that fail immediately.
      for (let claims = 0; claims < 12 && !this.stopping.signal.aborted; claims++) {
        this.expireDue();
        const host = await this.sample();
        const openLanes = this.open(host);
        if (!openLanes.length || this.stopping.signal.aborted) return POLL_MS;

        const claimAt = now();
        const job = await this.deps.control.claim({
          mode: host.mode, openLanes, archiveDriveMounted: host.archiveDriveMounted,
          offpeakProviders: this.deps.subscriptionProviders ?? [],
        }, this.stopping.signal);
        if (!job) return this.emptyPollMs;
        if (this.stopping.signal.aborted) return POLL_MS;
        if (this.running.has(job.id)) continue;

        const fresh = await this.sample();
        if (this.stopping.signal.aborted) return POLL_MS;
        const eligible = openLanes.includes(job.lane) &&
          (!job.requires_archive_drive || host.archiveDriveMounted) && (!job.offpeak_only || job.offpeak_authorized === true);
        // If the host changed after an eligible claim, leave it for lease recovery.
        if (eligible && (!this.open(fresh).includes(job.lane) ||
          (job.requires_archive_drive && !fresh.archiveDriveMounted))) return POLL_MS;
        const parsed = payloadSchema.safeParse(job.payload_json);
        const idleJob = job.idle_only || (parsed.success && (this.deps.idleOnlyRecipes?.includes(parsed.data.recipe) ?? false));
        if (eligible && idleJob && (host.mode !== 'idle' || fresh.mode !== 'idle')) return POLL_MS;
        this.start(job, claimAt, eligible);
      }
      return POLL_MS;
    } catch {
      this.mode = 'paused';
      this.deps.log('claim_failed');
      return CLAIM_ERROR_BACKOFF_MS;
    }
  }

  private start(job: ClaimedJob, requestedAt: Clock, eligible: boolean) {
    const work: Work = { job, abort: new AbortController(), deadline: requestedAt };
    this.arm(work, requestedAt, Date.parse(job.lease_expires_at));
    this.running.set(job.id, work);
    work.done = this.execute(work, eligible).finally(() => {
      clearTimeout(work.timer);
      this.running.delete(job.id);
    });
  }

  private async execute(work: Work, eligible: boolean) {
    const { job, abort } = work;
    let result: Completion;
    this.expireDue();
    if (abort.signal.aborted) return;
    if (!eligible) result = { status: 'failed', errorSummary: 'claim_not_eligible' };
    else result = await this.run(job, abort.signal);

    this.expireDue();
    if (abort.signal.aborted) return;
    try {
      await this.deps.control.complete(job, result, abort.signal);
    } catch {
      this.deps.log('completion_failed');
    }
  }

  private async run(job: ClaimedJob, signal: AbortSignal): Promise<Completion> {
    const parsed = payloadSchema.safeParse(job.payload_json);
    if (!parsed.success) return { status: 'failed', errorSummary: 'invalid_job_payload' };
    const { recipe, input, outputs } = parsed.data;
    if (job.lane === 'native_media' && input !== undefined) {
      return { status: 'failed', errorSummary: 'input_not_supported' };
    }
    if (!this.deps.media && (job.input_keys_json.length || outputs.length)) {
      return { status: 'failed', errorSummary: 'media_unavailable' };
    }
    let release: (() => void) | undefined;
    try {
      release = await this.deps.awake();
      signal.throwIfAborted();
      const laneJob = { lane: job.lane, recipe, input };
      if (this.deps.media) {
        return await this.deps.media.run(job, outputs, signal,
          (directory) => this.deps.executor.run(laneJob, signal, directory));
      }
      return { status: await this.deps.executor.run(laneJob, signal) };
    } catch (error) {
      const errorSummary = error instanceof LaneError && error.code === 'input_too_large'
        ? error.code : 'lane_execution_failed';
      return { status: 'failed', errorSummary };
    } finally {
      if (job.lane === 'native_media') this.lastNativeEnd = performance.now();
      release?.();
    }
  }

  async heartbeat(): Promise<void> {
    this.expireDue();
    const pending = [...this.running.values()].filter(({ abort }) => !abort.signal.aborted);
    const sentAt = now();
    try {
      const renewed = await this.deps.control.heartbeat({ mode: this.mode,
        leases: pending.map(({ job }) => ({ jobId: job.id, attempt: job.attempts })) });
      this.expireDue();
      for (const work of pending) {
        if (work.abort.signal.aborted || this.running.get(work.job.id) !== work) continue;
        if (renewed.includes(work.job.id)) this.arm(work, sentAt);
        else work.abort.abort();
      }
    } catch (error) {
      if (error instanceof ControlError && (error.status === 401 || error.status === 403)) {
        for (const work of pending) work.abort.abort();
      }
      this.deps.log('heartbeat_failed');
    }
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    const pending = [...this.running.values()];
    for (const work of pending) work.abort.abort();
    await Promise.all(pending.map(({ done }) => done));
  }
}
