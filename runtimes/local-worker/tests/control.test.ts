import { expect, it, vi } from 'vitest';
import { ControlClient, ControlError } from '../src/worker/control.js';

const base = 'https://worker.example.com';
const token = 'a'.repeat(40);
const id = '2d51baf3-b558-449e-b78b-cd267945d29c';
const claim = { mode: 'idle', openLanes: ['api_container'], archiveDriveMounted: false, offpeakProviders: [] } as const;
const json = (body: unknown) => Response.json(body);

it('uses scoped HTTPS requests with fixed routes and refuses redirects', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ job: null }))
    .mockResolvedValueOnce(json({ renewedJobIds: [id] })).mockResolvedValueOnce(json({ id, status: 'completed' }));
  const client = new ControlClient(base, token, fetcher);
  expect(await client.claim(claim)).toBeNull();
  expect(await client.heartbeat({ mode: 'active', leases: [{ jobId: id, attempt: 1 }] })).toEqual([id]);
  await client.complete({ id, attempts: 1 }, { status: 'completed' });
  expect(fetcher).toHaveBeenNthCalledWith(1, new URL(base + '/api/workers/claim'), expect.objectContaining({
    method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(claim),
  }));
  expect(fetcher).toHaveBeenNthCalledWith(3, new URL(base + '/api/jobs/' + id + '/complete'), expect.objectContaining({
    body: JSON.stringify({ attempt: 1, status: 'completed', outputs: [] }),
  }));
});

it('validates returned contracts, sanitizes errors, and refuses unsafe origins', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ job: { lane: 'unknown' } }))
    .mockResolvedValueOnce(new Response('private response', { status: 403 }))
    .mockResolvedValueOnce(new Response('['.repeat(400_000)))
    .mockRejectedValueOnce(new Error('private fetch failure'));
  const client = new ControlClient(base, token, fetcher);
  await expect(client.claim(claim)).rejects.toThrow('invalid_control_response');
  await expect(client.claim(claim)).rejects.toMatchObject({ message: 'control_http_error', status: 403 });
  await expect(client.claim(claim)).rejects.toThrow('invalid_control_response');
  await expect(client.claim(claim)).rejects.toThrow('control_unreachable');
  for (const origin of ['http://worker.example.com', 'https://user@127.0.0.1', base + '/custom', base + '?x=1']) {
    expect(() => new ControlClient(origin, token)).toThrow(ControlError);
  }
  expect(() => new ControlClient(base, 'bad token')).toThrow(ControlError);
});

it('reads job rows with a maximum-size payload plus metadata on claim and completion', async () => {
  const payload = { recipe: 'echo', input: { text: '' } };
  payload.input.text = 'a'.repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(payload)));
  const job = {
    id, lane: 'api_container', status: 'running', attempts: 1, requires_archive_drive: false,
    offpeak_only: false, input_keys_json: [], lease_expires_at: '2026-12-07T00:00:00.000Z', payload_json: payload,
  };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ job }))
    .mockResolvedValueOnce(json({ ...job, status: 'completed', lease_expires_at: null }))
    .mockResolvedValueOnce(json({ renewedJobIds: [id], unexpected: payload }));
  const client = new ControlClient(base, token, fetcher);
  await expect(client.claim(claim)).resolves.toEqual(job);
  await expect(client.complete(job, { status: 'completed' })).resolves.toBeUndefined();
  await expect(client.heartbeat({ mode: 'active', leases: [] })).rejects.toThrow('invalid_control_response');
});

it('requests a lease-scoped presign without sending the worker token to the bucket', async () => {
  const presign = {
    url: 'https://bucket.example.com/path', objectKey: 'compute-inputs/hash/input.txt', expiresIn: 900,
    headers: {}, warning: null,
  };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(presign)).mockResolvedValueOnce(json({ url: 'invalid' }));
  const client = new ControlClient(base, token, fetcher);
  const request = { method: 'GET', objectKey: presign.objectKey } as const;
  const lease = { id, attempts: 1 };
  const signal = new AbortController().signal;
  await expect(client.presign(lease, request, signal)).resolves.toEqual(presign);
  expect(fetcher).toHaveBeenCalledWith(new URL(base + '/api/storage/presign'), expect.objectContaining({
    body: JSON.stringify({ jobId: id, attempt: 1, ...request }),
  }));
  await expect(client.presign(lease, request, signal)).rejects.toThrow('invalid_control_response');
});
