import type { ControlClient } from './control.js';
import type { Completion, Job, Lane } from './contracts.js';

const heartbeatMs = 30_000;
const leaseMarginMs = 5_000;
const leaseBudgetMs = 90_000 - leaseMarginMs;

interface Dependencies extends Pick<ControlClient, 'claim' | 'heartbeat' | 'complete'> {
  execute: (job: Job, signal: AbortSignal) => Promise<Completion>;
  log: (event: string) => void;
}

export class Runner {
  private active?: Promise<void>;
  private readonly stopping = new AbortController();

  constructor(private readonly lane: Lane, private readonly deps: Dependencies) {}

  wake() {
    if (this.active || this.stopping.signal.aborted) return;
    this.active = this.drain().catch(() => this.deps.log('claim_failed')).finally(() => { this.active = undefined; });
  }

  async idle() {
    await this.active;
  }

  async stop() {
    this.stopping.abort();
    await this.idle();
  }

  private async drain() {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      const started = performance.now();
      const job = await this.deps.claim(this.lane, signal);
      if (!job || signal.aborted) return;
      await this.run(job, started);
    }
  }

  private async run(job: Job, started: number) {
    const remaining = Math.min(leaseBudgetMs - (performance.now() - started),
      Date.parse(job.lease_expires_at) - Date.now() - leaseMarginMs);
    if (remaining <= 0) return;

    const lease = new AbortController();
    const signal = AbortSignal.any([lease.signal, this.stopping.signal]);
    const arm = (ms: number) => setTimeout(() => lease.abort(), Math.max(0, ms));
    let deadline = performance.now() + remaining;
    let expiry = arm(remaining);
    const expired = () => {
      if (performance.now() >= deadline) lease.abort();
      return signal.aborted;
    };
    let pulse: Promise<void> | undefined;
    const renew = async () => {
      const sentAt = performance.now();
      try {
        const renewed = await this.deps.heartbeat(job, signal);
        if (expired()) return;
        if (!renewed) lease.abort();
        else {
          clearTimeout(expiry);
          deadline = sentAt + leaseBudgetMs;
          expiry = arm(deadline - performance.now());
        }
      } catch {
        if (!signal.aborted) this.deps.log('heartbeat_failed');
        lease.abort();
      }
    };
    const heartbeat = setInterval(() => {
      if (pulse || expired()) return;
      pulse = renew().finally(() => { pulse = undefined; });
    }, heartbeatMs);

    try {
      let result: Completion;
      if (job.lane !== this.lane || job.requires_archive_drive || (job.offpeak_only && !job.offpeak_authorized)) {
        result = { status: 'failed', errorSummary: 'claim_not_eligible' };
      } else {
        result = await this.deps.execute(job, signal).catch(() => ({
          status: 'failed', errorSummary: 'recipe_execution_failed',
        }));
      }
      if (expired()) return;
      await this.deps.complete(job, result, signal);
    } catch {
      if (!signal.aborted) this.deps.log('completion_failed');
    } finally {
      clearTimeout(expiry);
      clearInterval(heartbeat);
      lease.abort();
      await pulse;
    }
  }
}
