import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { claimSchema, enqueueSchema, workerSchema } from '../src/contracts.js';
import { buildApp } from '../src/http.js';
import { Queue } from '../src/queue.js';
import { postgresTestDatabase } from './test-db.js';

const ownerToken = 'a'.repeat(32);
const serviceToken = 'b'.repeat(32);
const teammateToken = 'c'.repeat(32);
const macToken = 'd'.repeat(32);
const cloudToken = 'e'.repeat(32);
const kind = 'placement-fixture';
const mac = { id: 'test-mac', name: 'Fixture Mac', lanes: ['api_container' as const] };
const cloud = {
  id: 'test-runner', name: 'Fixture runner', lanes: ['api_container' as const], tier: 'cloud' as const,
  kinds: [kind], wakeUrl: 'http://runner.railway.internal:8080/wake',
};
const runtimeEnv = {
  DATABASE_URL: 'postgresql://database.example.com/fixtures',
  LOCAL_COMPUTE_SUBMITTERS_JSON: JSON.stringify([
    { id: 'owner-test', role: 'owner', token: ownerToken },
    { id: 'service-test', role: 'service', token: serviceToken },
    { id: 'teammate-test', role: 'teammate', token: teammateToken },
  ]),
  LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{ ...mac, token: macToken }, { ...cloud, token: cloudToken }]),
  ENDPOINT: 'https://storage.example.com',
  BUCKET: 'placement-fixture',
  REGION: 'auto',
  ACCESS_KEY_ID: 'fixture-access',
  SECRET_ACCESS_KEY: 'fixture-secret',
};
const headers = (token: string) => ({ authorization: `Bearer ${token}` });
const claim = claimSchema.parse({ mode: 'active', openLanes: mac.lanes });

describe('placement runtime configuration', () => {
  it('requires the checked-in policy and keeps it empty', () => {
    const { resolvePlacement, cloudWorkers } = loadConfig(runtimeEnv);
    expect(cloudWorkers.map(({ id }) => id)).toEqual([cloud.id]);
    expect(resolvePlacement(kind, 'api_container')).toEqual({ mode: 'local' });
    expect(resolvePlacement('constructor', 'api_container')).toEqual({ mode: 'local' });
    expect(resolvePlacement(kind, 'api_container', { mode: 'railway' })).toEqual({ mode: 'railway' });
  });

  it('uses configured policy entries, with queued-job overrides taking precedence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'placement-policy-test-'));
    const path = join(dir, 'placement-policy.json');
    const file = pathToFileURL(path);
    try {
      await writeFile(path, JSON.stringify({ [kind]: { mode: 'local_first' }, 'second-fixture': { mode: 'local' } }));
      const { resolvePlacement } = loadConfig(runtimeEnv, file);
      expect(resolvePlacement(kind, 'api_container')).toEqual({ mode: 'local_first', fallbackAfterSeconds: 300 });
      expect(resolvePlacement('second-fixture', 'api_container')).toEqual({ mode: 'local' });
      expect(resolvePlacement(kind, 'api_container', { mode: 'local' })).toEqual({ mode: 'local' });
      expect(() => loadConfig({ ...runtimeEnv, LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{ ...mac, token: macToken }]) }, file)).toThrow(kind);
      await writeFile(path, JSON.stringify({ [kind]: { mode: 'local_first', fallbackAfterSeconds: 29 } }));
      expect(() => loadConfig(runtimeEnv, file)).toThrow(kind);
      await writeFile(path, JSON.stringify({ 'Bad Kind': { mode: 'local' } }));
      expect(() => loadConfig(runtimeEnv, file)).toThrow('Bad Kind');
      await writeFile(path, '{"__proto__":{"mode":"local"}}');
      expect(() => loadConfig(runtimeEnv, file)).toThrow('__proto__');
      await writeFile(path, 'null');
      expect(() => loadConfig(runtimeEnv, file)).toThrow('placement-policy.json');
      await writeFile(path, '[]');
      expect(() => loadConfig(runtimeEnv, file)).toThrow('placement-policy.json');
      await writeFile(path, '{');
      expect(() => loadConfig(runtimeEnv, file)).toThrow('placement-policy.json');
      expect(() => loadConfig(runtimeEnv, pathToFileURL(join(dir, 'missing.json')))).toThrow('placement-policy.json');
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('validates placement bounds and forbids grace on other modes', () => {
    const job = { kind, lane: 'api_container' };
    for (const placement of [
      { mode: 'local_first', fallbackAfterSeconds: 29 },
      { mode: 'local_first', fallbackAfterSeconds: 86_401 },
      { mode: 'local_first', fallbackAfterSeconds: 30.5 },
      { mode: 'local', fallbackAfterSeconds: 30 },
      { mode: 'railway', fallbackAfterSeconds: 30 },
      { mode: 'other' },
    ]) expect(enqueueSchema.safeParse({ ...job, placement }).success).toBe(false);
    for (const fallbackAfterSeconds of [30, 86_400]) {
      expect(enqueueSchema.parse({ ...job, placement: { mode: 'local_first', fallbackAfterSeconds } }).placement)
        .toEqual({ mode: 'local_first', fallbackAfterSeconds });
    }
  });

  it('defaults legacy workers to local and enforces cloud-only configuration and safe wake URLs', () => {
    expect(workerSchema.parse(mac)).toMatchObject({ tier: 'local' });
    expect(workerSchema.parse(cloud)).toMatchObject(cloud);
    for (const worker of [
      { ...mac, kinds: [kind] },
      { ...mac, wakeUrl: cloud.wakeUrl },
      { ...cloud, kinds: [] },
      { ...cloud, kinds: undefined },
      { ...cloud, wakeUrl: undefined },
    ]) {
      expect(workerSchema.safeParse(worker).success).toBe(false);
      expect(() => loadConfig({ ...runtimeEnv, LOCAL_COMPUTE_WORKERS_JSON: JSON.stringify([{ ...worker, token: cloudToken }]) }))
        .toThrow('LOCAL_COMPUTE_WORKERS_JSON');
    }
    for (const wakeUrl of [
      'ftp://runner.example.com/wake',
      'http://runner.example.com/wake?',
      'http://runner.example.com/wake#',
      'http://user@127.0.0.1/wake',
      'http://@runner.example.com/wake',
      'http://runner.example.com/?id=x',
      'http://runner.example.com/wake#fragment',
      'http://runner.example.com/wake',
      'http://runner.railway.internal.example.com/wake',
      'http://10.0.0.5:8080/wake',
    ]) expect(workerSchema.safeParse({ ...cloud, wakeUrl }).success).toBe(false);
    for (const wakeUrl of [
      'https://runner.example.com/wake',
      'http://runner.railway.internal:8080/wake',
      'http://127.0.0.1:8080/wake',
      'http://localhost:8080/wake',
      'http://[::1]:8080/wake',
    ]) expect(workerSchema.safeParse({ ...cloud, wakeUrl }).success).toBe(true);
    const authenticated = loadConfig(runtimeEnv).authenticate(headers(cloudToken).authorization);
    expect(authenticated).toEqual({
      type: 'worker', worker: { id: cloud.id, name: cloud.name, lanes: cloud.lanes, tier: 'cloud', kinds: cloud.kinds },
    });
  });
});

describe('placement in PostgreSQL', () => {
  const db = postgresTestDatabase();
  let queue: Queue;
  let app: ReturnType<typeof buildApp>;
  const storage = {
    withVerifiedInputs: vi.fn(async (_inputs, enqueue) => enqueue()),
    verifyOutputs: vi.fn(),
    presign: vi.fn(),
    submitterPresign: vi.fn(),
  };
  const enqueue = (placement?: object, overrides: object = {}) => queue.enqueue(enqueueSchema.parse({
    kind, lane: 'api_container', placement, ...overrides,
  }));

  beforeAll(() => {
    const config = loadConfig(runtimeEnv);
    queue = new Queue(db.pool, config.offpeakPolicy, config.resolvePlacement);
    app = buildApp({ queue, auth: config.authenticate, storage });
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM compute_artifacts; DELETE FROM compute_jobs; DELETE FROM compute_workers');
    storage.withVerifiedInputs.mockClear();
  });
  afterAll(async () => app?.close());

  it('preserves defaults and enforces placement constraints in the database', async () => {
    const { rows: [oldShape] } = await db.pool.query(`
      INSERT INTO compute_jobs (kind, lane) VALUES ('placement-fixture', 'api_container')
      RETURNING placement_mode, fallback_after_seconds
    `);
    expect(oldShape).toEqual({ placement_mode: 'local', fallback_after_seconds: null });
    for (const [lane, mode, grace] of [
      ['api_container', 'unknown', null],
      ['api_container', 'local_first', 29],
      ['api_container', 'local_first', 86_401],
      ['api_container', 'railway', 30],
      ['native_media', 'railway', null],
    ]) {
      await expect(db.pool.query(`
        INSERT INTO compute_jobs (kind, lane, placement_mode, fallback_after_seconds)
        VALUES ('placement-fixture', $1, $2, $3)
      `, [lane, mode, grace])).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('keeps local work on Mac, railway work on the runner, and filters the runner by kind', async () => {
    const local = await enqueue();
    const railway = await enqueue({ mode: 'railway' }, { priority: 10 });
    const localOther = await enqueue({ mode: 'local' }, { kind: 'other-fixture' });
    const mismatched = { ...cloud, id: 'other-runner', kinds: ['other-fixture'] };
    await expect(queue.claim(mismatched, claim)).resolves.toBeNull();
    await expect(queue.claim(mac, claim)).resolves.toMatchObject({ id: local.id, placement_mode: 'local' });
    await expect(queue.claim(mac, claim)).resolves.toMatchObject({ id: localOther.id });
    await expect(queue.claim(mac, claim)).resolves.toBeNull();
    await expect(queue.claim(cloud, claim)).resolves.toMatchObject({ id: railway.id, placement_mode: 'railway' });
    await expect(queue.claim(cloud, claim)).resolves.toBeNull();
    const { rows } = await db.pool.query('SELECT capabilities_json FROM compute_workers WHERE id = $1', [cloud.id]);
    expect(rows[0].capabilities_json).toEqual({ lanes: cloud.lanes, tier: 'cloud', kinds: cloud.kinds });
  });

  it('gives a ready Mac the local_first grace window then opens the job to cloud', async () => {
    await queue.heartbeat(mac, { mode: 'idle', leases: [] });
    const oldest = await enqueue({ mode: 'local_first', fallbackAfterSeconds: 30 }, { priority: 10 });
    await expect(queue.claim(cloud, claim)).resolves.toBeNull();
    const newest = await enqueue({ mode: 'local_first' });
    await db.pool.query("UPDATE compute_jobs SET created_at = now() - interval '31 seconds' WHERE id = $1", [oldest.id]);
    await expect(queue.claim(cloud, claim)).resolves.toMatchObject({ id: oldest.id, fallback_after_seconds: 30 });
    await expect(queue.claim(cloud, claim)).resolves.toBeNull();
    await expect(queue.claim(mac, claim)).resolves.toMatchObject({ id: newest.id, fallback_after_seconds: 300 });
  });

  it.each(['stale', 'paused', 'wrong-lane', 'disabled', 'no-mac'] as const)(
    'allows early cloud fallback when the only Mac is %s',
    async (scenario) => {
      if (scenario !== 'no-mac') {
        await queue.heartbeat(scenario === 'wrong-lane' ? { ...mac, lanes: ['browser_container'] } : mac, {
          mode: scenario === 'paused' ? 'paused' : 'active', leases: [],
        });
      }
      if (scenario === 'stale') await db.pool.query("UPDATE compute_workers SET last_seen_at = now() - interval '61 seconds'");
      if (scenario === 'disabled') await db.pool.query("UPDATE compute_workers SET status = 'disabled'");
      const queued = await enqueue({ mode: 'local_first' });
      await expect(queue.claim(cloud, claim)).resolves.toMatchObject({ id: queued.id });
    },
  );

  it('keeps the original creation time across lease expiry and retry', async () => {
    const initial = await enqueue({ mode: 'local_first', fallbackAfterSeconds: 30 });
    await expect(queue.claim(mac, claim)).resolves.toMatchObject({ id: initial.id, attempts: 1 });
    const { rows: [{ created_at }] } = await db.pool.query(`
      UPDATE compute_jobs SET created_at = now() - interval '31 seconds',
        lease_expires_at = now() - interval '1 second' WHERE id = $1 RETURNING created_at
    `, [initial.id]);
    await expect(queue.sweep()).resolves.toMatchObject({ requeued: 1 });
    await expect(queue.claim(cloud, claim)).resolves.toMatchObject({ id: initial.id, attempts: 2, created_at });
  });

  it('still enforces lane, archive and off-peak gates for cloud workers', async () => {
    await enqueue({ mode: 'local_first' }, { lane: 'browser_container' });
    await enqueue({ mode: 'local_first' }, { requiresArchiveDrive: true });
    await enqueue({ mode: 'railway' }, { offpeakOnly: true, offpeakProvider: 'unconfigured' });
    await expect(queue.claim(cloud, claim)).resolves.toBeNull();
    await expect(queue.claim(cloud, { ...claim, archiveDriveMounted: true })).resolves.toBeNull();
  });

  it('never wakes or hands idle-only jobs to cloud runners, only to an idle Mac', async () => {
    // With no Mac online, both jobs would otherwise be open to the runner.
    await enqueue({ mode: 'railway' }, { idleOnly: true, priority: 10 });
    const job = await enqueue({ mode: 'local_first' }, { idleOnly: true });
    await expect(queue.wakeableKinds([cloud])).resolves.toEqual([]);
    await expect(queue.claim(cloud, { ...claim, mode: 'idle' })).resolves.toBeNull();
    await expect(queue.claim(mac, claim)).resolves.toBeNull();
    await expect(queue.claim(mac, { ...claim, mode: 'idle' })).resolves.toMatchObject({ id: job.id, idle_only: true });
  });

  it.each([
    [{ lane: 'browser_container' }, 'no_cloud_runner'],
    [{ requiresArchiveDrive: true }, 'placement_lane_conflict'],
  ])('rejects railway jobs with no possible claimant (%j)', async (overrides, error) => {
    const response = await app.inject({
      method: 'POST', url: '/api/jobs', headers: headers(ownerToken),
      payload: { kind, lane: 'api_container', placement: { mode: 'railway' }, ...overrides },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error });
    const { rowCount } = await db.pool.query('SELECT id FROM compute_jobs');
    expect(rowCount).toBe(0);
  });

  it('authorizes owner and service overrides, rejects teammate overrides, and returns persisted placement', async () => {
    const post = (token: string, placement?: unknown, overrides = {}) => app.inject({
      method: 'POST', url: '/api/jobs', headers: headers(token),
      payload: { kind, lane: 'api_container', placement, ...overrides },
    });
    for (const placement of [{ mode: 'local' }, { mode: 'unknown' }, null]) {
      const response = await post(teammateToken, placement);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: 'placement_override_forbidden' });
    }
    expect(storage.withVerifiedInputs).not.toHaveBeenCalled();

    const owner = await post(ownerToken, { mode: 'local_first', fallbackAfterSeconds: 42 });
    expect(owner.statusCode).toBe(201);
    expect(owner.json()).toMatchObject({ placement_mode: 'local_first', fallback_after_seconds: 42 });
    const service = await post(serviceToken, { mode: 'railway' });
    expect(service.statusCode).toBe(201);
    expect(service.json()).toMatchObject({ placement_mode: 'railway', fallback_after_seconds: null });
    expect((await post(teammateToken)).statusCode).toBe(201);
    const lookedUp = await app.inject({ url: `/api/jobs/${owner.json().id}`, headers: headers(teammateToken) });
    expect(lookedUp.json().job).toMatchObject({ placement_mode: 'local_first', fallback_after_seconds: 42 });

    const media = await post(ownerToken, { mode: 'railway' }, { lane: 'native_media' });
    expect(media.statusCode).toBe(422);
    expect(media.json()).toEqual({ error: 'placement_lane_conflict' });
    const unknown = await post(serviceToken, { mode: 'railway' }, { kind: 'unregistered-fixture' });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json()).toEqual({ error: 'no_cloud_runner' });
  });
});
