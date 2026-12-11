import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimSchema } from '../src/contracts.js';
import { offpeakPolicySchema } from '../src/policy/offpeak.js';
import { Queue } from '../src/queue.js';
import { wakeRunners } from '../src/wake.js';
import { postgresTestDatabase } from './test-db.js';

const api: 'api_container' = 'api_container';
const runner = {
  id: 'fixture-runner', name: 'Fixture runner', tier: 'cloud' as const, lanes: [api],
  kinds: ['fixture-cloud', 'fixture-fallback'],
  wakeUrl: 'http://runner.railway.internal:8080/wake', token: 'a'.repeat(32),
};
const otherRunner = {
  ...runner, id: 'other-fixture-runner', kinds: ['fixture-other'],
  wakeUrl: 'https://other.example.com/wake', token: 'b'.repeat(32),
};
const mac = { id: 'fixture-mac', name: 'Fixture Mac', lanes: [api] };
const cloudClaim = claimSchema.parse({ mode: 'active', openLanes: [api] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cloud wake eligibility', () => {
  const db = postgresTestDatabase();

  beforeEach(async () => {
    await db.pool.query('DELETE FROM compute_provider_claims; DELETE FROM compute_jobs; DELETE FROM compute_workers');
  });

  it('matches cloud claims and sends only one POST per eligible worker', async () => {
    const queue = new Queue(db.pool, offpeakPolicySchema.parse({
      'fixture-quota': { billing_mode: 'subscription_quota', max_concurrent: 1, max_calls: 2, rolling_window_seconds: 60 },
    }));
    await db.pool.query(`
      INSERT INTO compute_jobs (kind, lane, placement_mode, fallback_after_seconds, requires_archive_drive,
        offpeak_provider, offpeak_only, provider_calls, priority)
      VALUES
        ('fixture-cloud', 'api_container', 'local', NULL, false, NULL, false, 1, 90),
        ('fixture-other', 'api_container', 'local', NULL, false, NULL, false, 1, 90),
        ('fixture-cloud', 'api_container', 'railway', NULL, true, NULL, false, 1, 90),
        ('fixture-cloud', 'browser_container', 'railway', NULL, false, NULL, false, 1, 90),
        ('fixture-cloud', 'api_container', 'railway', NULL, false, 'fixture-unconfigured', true, 1, 90),
        ('fixture-fallback', 'api_container', 'local_first', 30, false, NULL, false, 1, 90),
        ('fixture-cloud', 'api_container', 'railway', NULL, false, 'fixture-quota', false, 2, 10),
        ('fixture-cloud', 'api_container', 'railway', NULL, false, 'fixture-quota', false, 2, 5)
    `);
    await queue.heartbeat(mac, { mode: 'active', leases: [] });
    const disabledRunner = { ...runner, id: 'disabled-fixture-runner' };
    await queue.heartbeat(disabledRunner, { mode: 'active', leases: [] });
    await db.pool.query("UPDATE compute_workers SET status = 'disabled' WHERE id = $1", [disabledRunner.id]);
    const workers = [runner, otherRunner, disabledRunner];

    await expect(queue.wakeableKinds([])).resolves.toEqual([]);
    await expect(queue.wakeableKinds(workers)).resolves.toEqual([{ workerId: runner.id, kind: 'fixture-cloud' }]);
    await expect(queue.claim(otherRunner, cloudClaim)).resolves.toBeNull();
    await expect(queue.claim(disabledRunner, cloudClaim)).rejects.toMatchObject({ statusCode: 403 });
    await expect(queue.claim(runner, cloudClaim)).resolves.toMatchObject({
      kind: 'fixture-cloud', priority: 10, offpeak_provider: 'fixture-quota',
    });
    await expect(queue.wakeableKinds(workers)).resolves.toEqual([]);
    await expect(queue.claim(runner, cloudClaim)).resolves.toBeNull();

    await db.pool.query(`UPDATE compute_jobs SET created_at = now() - interval '31 seconds'
      WHERE placement_mode = 'local_first'`);
    await db.pool.query(`UPDATE compute_provider_claims SET finished_at = now() - interval '61 seconds'`);
    await db.pool.query(`UPDATE compute_jobs SET status = 'completed', lease_expires_at = NULL WHERE status = 'running'`);
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const report = vi.fn();
    const matches = await queue.wakeableKinds(workers);
    expect(matches).toEqual([
      { workerId: runner.id, kind: 'fixture-cloud' },
      { workerId: runner.id, kind: 'fixture-fallback' },
    ]);
    await wakeRunners(workers, matches, report);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(runner.wakeUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runner.token}` },
      redirect: 'manual',
      signal: expect.any(AbortSignal),
    });
    expect(report).not.toHaveBeenCalled();
    await expect(queue.claim(runner, cloudClaim)).resolves.toMatchObject({ kind: 'fixture-fallback' });
    await expect(queue.claim(runner, cloudClaim)).resolves.toMatchObject({ kind: 'fixture-cloud', priority: 5 });
    await expect(queue.claim(runner, cloudClaim)).resolves.toBeNull();
    await expect(queue.wakeableKinds(workers)).resolves.toEqual([]);
  });

  it('does not wake a runner that still holds a live lease, then wakes it once the lease ends', async () => {
    const queue = new Queue(db.pool);
    await db.pool.query(`
      INSERT INTO compute_jobs (kind, lane, placement_mode, priority)
      VALUES ('fixture-cloud', 'api_container', 'railway', 10), ('fixture-cloud', 'api_container', 'railway', 5)
    `);
    const held = await queue.claim(runner, cloudClaim);
    expect(held).toMatchObject({ priority: 10 });

    await expect(queue.wakeableKinds([runner])).resolves.toEqual([]);
    await db.pool.query("UPDATE compute_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [held!.id]);
    await expect(queue.wakeableKinds([runner])).resolves.toEqual([{ workerId: runner.id, kind: 'fixture-cloud' }]);
    await db.pool.query("UPDATE compute_jobs SET status = 'completed', lease_expires_at = NULL WHERE id = $1", [held!.id]);
    await expect(queue.wakeableKinds([runner])).resolves.toEqual([{ workerId: runner.id, kind: 'fixture-cloud' }]);
  });

  it('discovers a freshly requeued fallback job when the Mac is paused', async () => {
    const queue = new Queue(db.pool);
    const { rows: [job] } = await db.pool.query<{ id: string }>(`
      INSERT INTO compute_jobs (kind, lane, placement_mode, fallback_after_seconds)
      VALUES ('fixture-fallback', 'api_container', 'local_first', 300) RETURNING id
    `);
    await queue.claim(mac, cloudClaim);
    await db.pool.query("UPDATE compute_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [job!.id]);
    await queue.heartbeat(mac, { mode: 'paused', leases: [] });

    await expect(queue.wakeableKinds([runner])).resolves.toEqual([]);
    await expect(queue.sweep()).resolves.toEqual({ requeued: 1, failed: 0 });
    await expect(queue.wakeableKinds([runner])).resolves.toEqual([{ workerId: runner.id, kind: 'fixture-fallback' }]);
    await expect(queue.claim(runner, cloudClaim)).resolves.toMatchObject({ id: job!.id, attempts: 2 });
  });
});

it('swallows wake timeouts and HTTP failures, reporting only worker IDs and statuses', async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const body = new ReadableStream();
  const cancel = vi.spyOn(body, 'cancel').mockRejectedValueOnce(new Error('fixture stream already closed'));
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async (_url, options) => {
      return new Promise((_, reject) => {
        options!.signal!.addEventListener('abort', () => reject(new Error(`details ${runner.token} ${runner.wakeUrl}`)));
      });
    })
    .mockResolvedValueOnce(new Response(body, { status: 307 }));
  vi.stubGlobal('fetch', fetch);
  const report = vi.fn();

  const sending = wakeRunners([runner, otherRunner], [
    { workerId: runner.id, kind: 'fixture-cloud' },
    { workerId: otherRunner.id, kind: 'fixture-other' },
  ], report);
  controller.abort();
  await expect(sending).resolves.toBeUndefined();

  expect(timeout.mock.calls).toEqual([[5000], [5000]]);
  expect(report.mock.calls).toEqual(expect.arrayContaining([[runner.id, null], [otherRunner.id, 307]]));
  expect(report).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
  expect(JSON.stringify(report.mock.calls)).not.toContain(runner.token);
  expect(JSON.stringify(report.mock.calls)).not.toContain(runner.wakeUrl);
});
