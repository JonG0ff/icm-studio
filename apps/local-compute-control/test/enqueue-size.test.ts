import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { enqueueSchema } from '../src/contracts.js';
import { buildApp } from '../src/http.js';

const enqueue = vi.fn().mockResolvedValue({ id: 'synthetic-phase-a-job' });
const app = buildApp({
  queue: {
    enqueue, inspect: vi.fn(), claim: vi.fn(), heartbeat: vi.fn(), complete: vi.fn(), recordDisposition: vi.fn(),
  },
  storage: {
    withVerifiedInputs: vi.fn(async (_inputs, create) => create()),
    presign: vi.fn(), submitterPresign: vi.fn(), verifyOutputs: vi.fn(),
  },
  auth: () => ({ type: 'submitter', id: 'owner-test', role: 'owner' }),
});
afterAll(() => app.close());
beforeEach(() => enqueue.mockClear());

it('accepts 256 KiB of serialized payload but rejects one more UTF-8 byte', async () => {
  const payload = { recipe: 'echo', input: { text: '' } };
  const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(payload));
  payload.input.text = 'é'.repeat(Math.floor(remaining / 2)) + 'a'.repeat(remaining % 2);
  const job = { kind: 'echo', lane: 'api_container', payload };

  expect(enqueueSchema.safeParse(job).success).toBe(true);
  const accepted = await app.inject({ method: 'POST', url: '/api/jobs', payload: job });
  expect(accepted.statusCode).toBe(201);
  expect(enqueue).toHaveBeenCalledOnce();

  payload.input.text += 'a';
  expect(enqueueSchema.safeParse(job).success).toBe(false);
  const rejected = await app.inject({ method: 'POST', url: '/api/jobs', payload: job });
  expect(rejected.statusCode).toBe(400);
  expect(enqueue).toHaveBeenCalledOnce();
});

it.each([
  '{"__proto__":"literal"}',
  '{"items":[{"__proto__":"literal"}]}',
])('rejects recipe input containing a key the parser would discard: %s', async (input) => {
  const body = `{"kind":"echo","lane":"api_container","payload":{"recipe":"echo","input":${input}}}`;
  expect(enqueueSchema.safeParse(JSON.parse(body)).success).toBe(false);
  const response = await app.inject({
    method: 'POST', url: '/api/jobs', headers: { 'content-type': 'application/json' }, payload: body,
  });
  expect(response.statusCode).toBe(400);
  expect(enqueue).not.toHaveBeenCalled();
});
