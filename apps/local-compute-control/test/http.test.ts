import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/http.js';
import { createAuthenticator } from '../src/auth.js';
import { HttpError } from '../src/errors.js';

const jobId = '137a2bf4-b7dc-4bc4-a604-52e1368c7483';
const worker = { id: 'mac-one', name: 'worker-test', lanes: ['api_container' as const] };
const submitterToken = 'a'.repeat(32);
const workerToken = 'b'.repeat(32);
const submitterHeaders = { authorization: `Bearer ${submitterToken}` };
const workerHeaders = { authorization: `Bearer ${workerToken}` };
const sha256 = 'a'.repeat(64);
const output = { objectKey: `compute-jobs/${jobId}/attempt-1/${sha256}/result.json`, sha256, bytes: 1 };

function setup() {
  const queue = {
    enqueue: vi.fn().mockResolvedValue({ id: jobId }),
    inspect: vi.fn().mockResolvedValue({ job: { id: jobId }, artifacts: [] }),
    claim: vi.fn().mockResolvedValue(null),
    heartbeat: vi.fn().mockResolvedValue([]),
    complete: vi.fn().mockResolvedValue({ id: jobId, status: 'completed' }),
    recordDisposition: vi.fn(),
  };
  const storage = { presign: vi.fn().mockResolvedValue({ url: 'https://bucket.example.com/object' }), verifyOutputs: vi.fn(), withVerifiedInputs: vi.fn(async (_inputs, enqueue) => enqueue()), submitterPresign: vi.fn().mockResolvedValue({ url: 'https://bucket.example.com/submitter' }) };
  const auth = createAuthenticator({
    submitters: [
      { id: 'owner-test', role: 'owner', token: submitterToken },
      { id: 'teammate-test', role: 'teammate', token: 'c'.repeat(32) },
    ],
    workers: [{ ...worker, token: workerToken }],
  });
  const app = buildApp({ queue, storage, auth });
  afterAll(() => app.close());
  return { app, queue, storage };
}

describe('control-plane HTTP routes', () => {
  const { app, queue, storage } = setup();
  const routes = [
    ['POST', '/api/jobs'], ['GET', `/api/jobs/${jobId}`], ['POST', '/api/workers/claim'],
    ['POST', '/api/workers/heartbeat'], ['POST', `/api/jobs/${jobId}/complete`], ['POST', '/api/storage/presign'],
  ] as const;

  it('requires server authentication on every endpoint', async () => {
    for (const [method, url] of routes) {
      const result = await app.inject({ method, url, headers: { authorization: 'Bearer invalid' } });
      expect(result.statusCode).toBe(401);
      expect(result.headers['cache-control']).toBe('no-store');
    }
  });

  it('keeps submitter and worker roles separate', async () => {
    for (const [method, url] of routes.filter(([, url]) => url !== '/api/storage/presign')) {
      const headers = url === '/api/jobs' || method === 'GET' ? workerHeaders : submitterHeaders;
      expect((await app.inject({ method, url, headers })).statusCode).toBe(403);
    }
  });

  it('enqueues and inspects jobs, returning 404 for unknown IDs', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/jobs', headers: submitterHeaders,
      payload: { kind: 'echo', lane: 'api_container', payload: { email: 'person-test' } } });
    expect(created.statusCode).toBe(201);
    expect(created.json().id).toBe(jobId);
    expect((await app.inject({ url: `/api/jobs/${jobId}`, headers: submitterHeaders })).json().job.id).toBe(jobId);
    queue.inspect.mockResolvedValueOnce(null);
    expect((await app.inject({ url: `/api/jobs/${jobId}`, headers: submitterHeaders })).statusCode).toBe(404);
  });

  it('validates IDs and bodies and rejects caller-supplied worker identities', async () => {
    expect((await app.inject({ url: '/api/jobs/malformed', headers: submitterHeaders })).statusCode).toBe(400);
    for (const payload of [{ mode: 'idle', workerId: 'another-mac' }, { mode: 'wrong' }]) {
      expect((await app.inject({ method: 'POST', url: '/api/workers/claim', headers: workerHeaders, payload })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: '/api/jobs', headers: submitterHeaders,
      payload: { kind: 'encode', lane: 'native_media', requiresArchiveDrive: false } })).statusCode).toBe(400);
  });

  it('routes claims, heartbeats and completion with the configured worker identity', async () => {
    const claim = await app.inject({ method: 'POST', url: '/api/workers/claim', headers: workerHeaders,
      payload: { mode: 'idle', openLanes: ['api_container'] } });
    expect(claim.json()).toEqual({ job: null });
    expect(queue.claim).toHaveBeenCalledWith(worker, expect.objectContaining({ archiveDriveMounted: false }));
    const heartbeat = await app.inject({ method: 'POST', url: '/api/workers/heartbeat', headers: workerHeaders,
      payload: { mode: 'paused', leases: [{ jobId, attempt: 1 }] } });
    expect(heartbeat.json()).toEqual({ renewedJobIds: [] });
    const complete = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/complete`, headers: workerHeaders,
      payload: { attempt: 1, status: 'completed', outputs: [output] } });
    expect(complete.statusCode).toBe(200);
    expect(storage.verifyOutputs).toHaveBeenCalledWith(worker, jobId, 1, [{ ...output, retention: 'ephemeral' }]);
  });

  it('authenticates submitter PUTs and verifies staged inputs before enqueue', async () => {
    const request = { method: 'POST' as const, url: '/api/storage/presign', headers: submitterHeaders,
      payload: { method: 'PUT', filename: 'source.txt', bytes: 1, sha256 } };
    expect((await app.inject(request)).json()).toEqual({ url: 'https://bucket.example.com/submitter' });
    expect((await app.inject({ ...request, headers: workerHeaders })).statusCode).toBe(400);
    const input = { ...output, objectKey: `compute-inputs/${sha256}/source.txt` };
    storage.withVerifiedInputs.mockRejectedValueOnce(new HttpError(409, 'input_reservation_mismatch'));
    const denied = await app.inject({ method: 'POST', url: '/api/jobs', headers: submitterHeaders,
      payload: { kind: 'echo', lane: 'api_container', inputs: [input] } });
    expect(denied.json()).toEqual({ error: 'input_reservation_mismatch' });
    expect(storage.withVerifiedInputs).toHaveBeenCalledWith([{ ...input, retention: 'ephemeral' }], expect.any(Function));
  });

  it('lets only the owner record approval or publication', async () => {
    const request = { method: 'POST' as const, url: `/api/jobs/${jobId}/disposition`, payload: { disposition: 'approved' } };
    expect((await app.inject(request)).statusCode).toBe(401);
    expect((await app.inject({ ...request, headers: workerHeaders })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers: { authorization: 'Bearer ' + 'c'.repeat(32) } })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers: submitterHeaders, payload: { disposition: 'other' } })).statusCode).toBe(400);
    expect((await app.inject({ ...request, headers: submitterHeaders })).statusCode).toBe(204);
    expect(queue.recordDisposition).toHaveBeenCalledWith(jobId, 'approved');
  });

  it('passes through storage denial and hides unexpected details', async () => {
    const request = { method: 'POST' as const, url: '/api/storage/presign', headers: workerHeaders,
      payload: { method: 'PUT', jobId, attempt: 1, filename: 'result.json', bytes: 1, sha256 } };
    expect((await app.inject(request)).json()).toEqual({ url: 'https://bucket.example.com/object' });
    storage.presign.mockRejectedValueOnce(new HttpError(409, 'bucket_capacity_exceeded'));
    expect((await app.inject(request)).json()).toEqual({ error: 'bucket_capacity_exceeded' });
    storage.presign.mockRejectedValueOnce(new Error('private details'));
    const failure = await app.inject(request);
    expect(failure.statusCode).toBe(500);
    expect(failure.json()).toEqual({ error: 'internal_error' });
    expect((await app.inject({ ...request, payload: { ...request.payload, filename: '../result' } })).statusCode).toBe(400);
  });
});
