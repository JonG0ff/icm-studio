import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claimSchema, completeSchema, enqueueSchema } from '../src/contracts.js';
import { migrate } from '../src/migrate.js';
import { offpeakPolicySchema } from '../src/policy/offpeak.js';
import { Queue } from '../src/queue.js';
import { postgresTestDatabase } from './test-db.js';

const worker = {
  id: 'worker-alpha',
  name: 'alpha-test',
  lanes: ['api_container', 'browser_container', 'native_media'] as Array<
    'api_container' | 'browser_container' | 'native_media'
  >,
};
const otherWorker = { ...worker, id: 'worker-beta', name: 'beta-test' };
const claim = (overrides = {}) => claimSchema.parse({
  mode: 'active',
  openLanes: worker.lanes,
  ...overrides,
});
const enqueue = (overrides = {}) => enqueueSchema.parse({
  kind: 'synthetic-render',
  lane: 'api_container',
  payload: { contact: 'fixture-test' },
  ...overrides,
});
const finish = (attempt: number, overrides = {}) => completeSchema.parse({
  attempt,
  status: 'completed',
  outputs: [],
  metrics: { durationMs: 120 },
  ...overrides,
});

describe('PostgreSQL queue', () => {
  const db = postgresTestDatabase();
  let pool: Pool;
  let queue: Queue;

  beforeAll(() => {
    pool = db.pool;
    queue = new Queue(pool, offpeakPolicySchema.parse({
      'fixture-ai': { billing_mode: 'metered_offpeak', timezone: 'UTC', windows: [{ start: '00:00', end: '24:00' }] },
      'fixture-subscription': { billing_mode: 'subscription_quota', max_concurrent: 1, max_calls: 3, rolling_window_seconds: 1800 },
    }));
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM compute_provider_claims; DELETE FROM compute_artifacts; DELETE FROM compute_jobs; DELETE FROM compute_workers');
  });

  it('persists the payload and defaults native media jobs to requiring the archive drive', async () => {
    const submitted = await queue.enqueue(enqueue({ lane: 'native_media' }));
    const inspected = await queue.inspect(submitted.id);

    expect(inspected).toMatchObject({
      job: {
        id: submitted.id,
        status: 'queued',
        lane: 'native_media',
        requires_archive_drive: true,
        attempts: 0,
        payload_json: { contact: 'fixture-test' },
      },
      artifacts: [],
    });
    await expect(queue.inspect(randomUUID())).resolves.toBeNull();
  });

  it('applies lane-dependent archive defaults and protects the native media rule in PostgreSQL', async () => {
    const result = await pool.query(`
      INSERT INTO compute_jobs (kind, lane)
      VALUES ('native-fixture', 'native_media'), ('api-fixture', 'api_container')
      RETURNING lane, requires_archive_drive
    `);
    expect(result.rows).toEqual([
      { lane: 'native_media', requires_archive_drive: true },
      { lane: 'api_container', requires_archive_drive: false },
    ]);
    await expect(pool.query(`
      INSERT INTO compute_jobs (kind, lane, requires_archive_drive)
      VALUES ('invalid-native-fixture', 'native_media', false)
    `)).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps idle-only jobs queued until the worker reports idle mode', async () => {
    const background = await queue.enqueue(enqueue({ idleOnly: true, priority: 100 }));
    const ordinary = await queue.enqueue(enqueue({ priority: 1 }));
    await expect(queue.claim(worker, claim({ mode: 'active' }))).resolves.toMatchObject({ id: ordinary.id });
    await expect(queue.inspect(background.id)).resolves.toMatchObject({ job: { status: 'queued', idle_only: true } });
    await expect(queue.claim(worker, claim({ mode: 'idle' }))).resolves.toMatchObject({ id: background.id });
  });

  it('claims by priority within registered lanes, archive availability, and eligible providers', async () => {
    const native = await queue.enqueue(enqueue({ lane: 'native_media', priority: 40 }));
    const provider = await queue.enqueue(enqueue({ offpeakOnly: true, offpeakProvider: 'fixture-ai', priority: 30 }));
    const unknown = await queue.enqueue(enqueue({ offpeakOnly: true, offpeakProvider: 'unknown-ai', priority: 50 }));
    const archive = await queue.enqueue(enqueue({ requiresArchiveDrive: true, priority: 35 }));
    const browser = await queue.enqueue(enqueue({ lane: 'browser_container', priority: 10 }));
    const ordinary = await queue.enqueue(enqueue());
    const apiWorker = { ...worker, lanes: worker.lanes.slice(0, 1) };

    await expect(queue.claim(worker, claim({ mode: 'paused' }))).resolves.toBeNull();
    await expect(queue.claim(worker, claim({ offpeakProviders: ['unknown-ai'] })))
      .resolves.toMatchObject({ id: provider.id, offpeak_authorized: true });
    await expect(queue.claim(worker, claim())).resolves.toMatchObject({ id: browser.id });
    await expect(queue.claim(apiWorker, claim({ archiveDriveMounted: true, offpeakProviders: ['other-ai'] })))
      .resolves.toMatchObject({ id: archive.id });
    await expect(queue.claim(apiWorker, claim())).resolves.toMatchObject({ id: ordinary.id });
    await expect(queue.inspect(unknown.id)).resolves.toMatchObject({ job: { status: 'queued' } });
    await expect(queue.claim(worker, claim({ archiveDriveMounted: true })))
      .resolves.toMatchObject({ id: native.id });
    await expect(queue.claim(worker, claim())).resolves.toBeNull();
  });

  it('enforces subscription concurrency and rolling call budgets across workers and retries', async () => {
    const subscription = { offpeakProvider: 'fixture-subscription', providerCalls: 2 };
    const batch = await queue.enqueue(enqueue({ ...subscription, offpeakOnly: true, priority: 2 }));
    const extra = await queue.enqueue(enqueue(subscription));
    const claims = await Promise.all([queue.claim(worker, claim()), queue.claim(otherWorker, claim())]);
    expect(claims.filter(Boolean)).toEqual([expect.objectContaining({ id: batch.id, offpeak_authorized: true })]);

    await pool.query("UPDATE compute_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [batch.id]);
    await queue.sweep();
    await expect(queue.claim(otherWorker, claim())).resolves.toBeNull();
    await pool.query("UPDATE compute_provider_claims SET finished_at = now() - interval '31 minutes'");
    await expect(queue.claim(otherWorker, claim())).resolves.toMatchObject({ id: batch.id, attempts: 2 });
    await queue.complete(otherWorker, batch.id, finish(2));
    // Completion frees the concurrency slot. The retried job's two calls still occupy the rolling budget.
    await expect(queue.claim(worker, claim())).resolves.toBeNull();
    const single = await queue.enqueue(enqueue({ ...subscription, providerCalls: 1 }));
    await expect(queue.claim(worker, claim())).resolves.toMatchObject({ id: single.id });
    await expect(queue.inspect(extra.id)).resolves.toMatchObject({ job: { status: 'queued' } });
  });

  it('skips a locked row, leases one job per claimant, and never claims the same row twice', async () => {
    const locked = await queue.enqueue(enqueue({ priority: 80 }));
    const free = await queue.enqueue(enqueue({ priority: 70 }));
    const lockingClient = await pool.connect();
    try {
      await lockingClient.query('BEGIN');
      await lockingClient.query('SELECT id FROM compute_jobs WHERE id = $1 FOR UPDATE', [locked.id]);
      const results = await Promise.all([queue.claim(worker, claim()), queue.claim(otherWorker, claim())]);
      expect(results.filter(Boolean)).toEqual([expect.objectContaining({ id: free.id, attempts: 1 })]);
    } finally {
      await lockingClient.query('ROLLBACK');
      lockingClient.release();
    }

    const results = await Promise.all([queue.claim(worker, claim()), queue.claim(otherWorker, claim())]);
    expect(results.filter(Boolean)).toEqual([expect.objectContaining({ id: locked.id, attempts: 1 })]);
  });

  it('renews only the authenticated worker’s current live attempt for 90 seconds', async () => {
    const submitted = await queue.enqueue(enqueue({ maxAttempts: 2 }));
    const leased = await queue.claim(worker, claim());
    expect(leased).toMatchObject({ id: submitted.id, status: 'running', worker_id: worker.id, attempts: 1 });
    const jobId = submitted.id;
    await pool.query("UPDATE compute_jobs SET lease_expires_at = now() + interval '30 seconds' WHERE id = $1", [jobId]);

    await expect(queue.heartbeat(otherWorker, { mode: 'idle', leases: [{ jobId, attempt: 1 }] }))
      .resolves.toEqual([]);
    await expect(queue.heartbeat(worker, { mode: 'idle', leases: [{ jobId, attempt: 2 }] }))
      .resolves.toEqual([]);
    await expect(queue.heartbeat(worker, { mode: 'idle', leases: [{ jobId, attempt: 1 }] }))
      .resolves.toEqual([jobId]);

    const lease = await pool.query(
      'SELECT extract(epoch FROM (lease_expires_at - now()))::int AS seconds FROM compute_jobs WHERE id = $1',
      [jobId],
    );
    expect(lease.rows[0].seconds).toBeGreaterThanOrEqual(89);
    expect(lease.rows[0].seconds).toBeLessThanOrEqual(90);
    const persistedWorker = await pool.query('SELECT mode FROM compute_workers WHERE id = $1', [worker.id]);
    expect(persistedWorker.rows[0].mode).toBe('idle');
  });

  it('denies additional claims and lease actions after the worker is disabled', async () => {
    const submitted = await queue.enqueue(enqueue());
    await queue.claim(worker, claim());
    await pool.query("UPDATE compute_workers SET status = 'disabled' WHERE id = $1", [worker.id]);

    await expect(queue.claim(worker, claim())).rejects.toMatchObject({ statusCode: 403 });
    await expect(queue.heartbeat(worker, { mode: 'active', leases: [{ jobId: submitted.id, attempt: 1 }] }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(queue.complete(worker, submitted.id, finish(1))).rejects.toMatchObject({ statusCode: 409 });
    await expect(queue.inspect(submitted.id)).resolves.toMatchObject({ job: { status: 'running' } });
  });

  it('sweeps expired leases, fences stale attempts, and leaves the current lease alone', async () => {
    const expired = await queue.enqueue(enqueue({ maxAttempts: 2, priority: 30 }));
    const exhausted = await queue.enqueue(enqueue({ maxAttempts: 1, priority: 20 }));
    const running = await queue.enqueue(enqueue({ priority: 10 }));
    for (const job of [expired, exhausted, running]) {
      await expect(queue.claim(worker, claim())).resolves.toMatchObject({ id: job.id });
    }
    await pool.query(
      "UPDATE compute_jobs SET lease_expires_at = now() - interval '1 second' WHERE id IN ($1, $2)",
      [expired.id, exhausted.id],
    );
    await expect(queue.heartbeat(worker, { mode: 'active', leases: [{ jobId: expired.id, attempt: 1 }] }))
      .resolves.toEqual([]);
    await expect(queue.complete(worker, expired.id, finish(1))).rejects.toMatchObject({ statusCode: 409 });

    await expect(queue.sweep()).resolves.toEqual({ requeued: 1, failed: 1 });
    await expect(queue.sweep()).resolves.toEqual({ requeued: 0, failed: 0 });
    await expect(queue.inspect(exhausted.id)).resolves.toMatchObject({
      job: { status: 'failed', attempts: 1, error_summary: 'lease_expired_max_attempts', lease_expires_at: null },
    });
    await expect(queue.inspect(running.id)).resolves.toMatchObject({ job: { status: 'running' } });
    await expect(queue.claim(worker, claim())).resolves.toMatchObject({ id: expired.id, attempts: 2 });
    await expect(queue.complete(worker, expired.id, finish(1))).rejects.toMatchObject({ statusCode: 409 });
    await expect(queue.complete(otherWorker, expired.id, finish(2))).rejects.toMatchObject({ statusCode: 409 });
    await expect(queue.complete(worker, expired.id, finish(2, { status: 'needs_review' })))
      .resolves.toMatchObject({ status: 'needs_review', lease_expires_at: null });
  });

  it('records a worker-reported failure and prevents a second completion', async () => {
    const submitted = await queue.enqueue(enqueue());
    await queue.claim(worker, claim());
    await expect(queue.complete(worker, submitted.id, finish(1, {
      status: 'failed',
      errorSummary: 'synthetic renderer exited unsuccessfully',
    }))).resolves.toMatchObject({
      status: 'failed',
      lease_expires_at: null,
      error_summary: 'synthetic renderer exited unsuccessfully',
    });
    await expect(queue.complete(worker, submitted.id, finish(1))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('persists input and output manifests with hashes, byte counts, retention, and metrics', async () => {
    await migrate(pool);
    const inputHash = 'a'.repeat(64);
    const inputKey = `compute-inputs/${inputHash}/fixture.txt`;
    const submitted = await queue.enqueue(enqueue({
      inputs: [{ objectKey: inputKey, sha256: inputHash, bytes: 12, retention: 'retained' }],
    }));
    await expect(queue.claim(worker, claim())).resolves.toMatchObject({
      input_artifacts: [{ objectKey: inputKey, sha256: inputHash, bytes: 12, retention: 'retained' }],
    });
    const outputHash = 'b'.repeat(64);
    const outputKey = `compute-jobs/${submitted.id}/attempt-1/${outputHash}/render.txt`;

    await expect(queue.complete(worker, submitted.id, finish(1, {
      outputs: [{ objectKey: outputKey, sha256: outputHash, bytes: 21 }],
    }))).resolves.toMatchObject({ status: 'completed', lease_expires_at: null });

    await expect(queue.inspect(submitted.id)).resolves.toMatchObject({
      job: {
        input_keys_json: [inputKey],
        output_keys_json: [outputKey],
        metrics_json: { durationMs: 120 },
      },
      artifacts: expect.arrayContaining([
        expect.objectContaining({ direction: 'input', object_key: inputKey, sha256: inputHash, retention: 'retained' }),
        expect.objectContaining({ direction: 'output', object_key: outputKey, sha256: outputHash, retention: 'ephemeral' }),
      ]),
    });
    const manifests = await pool.query(
      'SELECT object_key, bytes::int FROM compute_artifacts WHERE job_id = $1 ORDER BY direction',
      [submitted.id],
    );
    expect(manifests.rows).toEqual([
      { object_key: inputKey, bytes: 12 },
      { object_key: outputKey, bytes: 21 },
    ]);
  });
});
