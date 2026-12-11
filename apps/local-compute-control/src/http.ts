import Fastify, { type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Principal } from './auth.js';
import { MAX_JOB_PAYLOAD_BYTES, claimSchema, completeSchema, enqueueSchema, heartbeatSchema, jobId, presignSchema, submitterPresignSchema } from './contracts.js';
import { HttpError } from './errors.js';
import type { Queue } from './queue.js';
import type { Storage } from './storage.js';

declare module 'fastify' {
  interface FastifyContextConfig { localComputeRole?: Principal['type'] | 'either' }
  interface FastifyRequest { computePrincipal: Principal | null }
}

const BODY_LIMIT = 128 * 1024;
const submitter = { config: { localComputeRole: 'submitter' as const } };
const worker = { config: { localComputeRole: 'worker' as const } };
const jobParams = z.object({ id: jobId });

function authenticatedWorker(request: FastifyRequest) {
  const principal = request.computePrincipal;
  if (principal?.type !== 'worker') throw new HttpError(403, 'forbidden');
  return principal.worker;
}

interface Dependencies {
  queue: Pick<Queue, 'enqueue' | 'inspect' | 'claim' | 'heartbeat' | 'complete' | 'recordDisposition'>;
  storage: Pick<Storage, 'presign' | 'submitterPresign' | 'withVerifiedInputs' | 'verifyOutputs'>;
  auth: (authorization?: string) => Principal | null;
}

export function buildApp({ queue, storage, auth }: Dependencies) {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT, requestTimeout: 30_000 });
  app.decorateRequest('computePrincipal', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const role = request.routeOptions.config.localComputeRole;
    if (!role) return;
    const principal = auth(request.headers.authorization);
    if (!principal) {
      reply.header('www-authenticate', 'Bearer');
      throw new HttpError(401, 'unauthorized');
    }
    if (role !== 'either' && principal.type !== role) throw new HttpError(403, 'forbidden');
    request.computePrincipal = principal;
  });

  app.addHook('preValidation', async (request) => {
    if (request.method !== 'POST' || request.routeOptions.url !== '/api/jobs') return;
    const principal = request.computePrincipal;
    if (principal?.type === 'submitter' && principal.role === 'teammate' &&
        typeof request.body === 'object' && request.body !== null && Object.hasOwn(request.body, 'placement')) {
      throw new HttpError(403, 'placement_override_forbidden');
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.code });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_request' });
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: 'invalid_request' });
    // Provider and database errors can carry sensitive query details or credentials.
    console.error('Local compute control request failed');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.post('/api/jobs', { ...submitter, bodyLimit: BODY_LIMIT + MAX_JOB_PAYLOAD_BYTES }, async (request, reply) => {
    const input = enqueueSchema.parse(request.body);
    const job = await storage.withVerifiedInputs(input.inputs, (client) => queue.enqueue(input, client));
    return reply.code(201).send(job);
  });
  app.get('/api/jobs/:id', submitter, async (request) => {
    const job = await queue.inspect(jobParams.parse(request.params).id);
    if (!job) throw new HttpError(404, 'job_not_found');
    return job;
  });
  app.post('/api/jobs/:id/disposition', submitter, async (request, reply) => {
    const principal = request.computePrincipal;
    if (principal?.type !== 'submitter' || principal.role !== 'owner') throw new HttpError(403, 'forbidden');
    const { id } = jobParams.parse(request.params);
    const { disposition } = z.strictObject({ disposition: z.enum(['approved', 'published']) }).parse(request.body);
    await queue.recordDisposition(id, disposition);
    return reply.code(204).send();
  });
  app.post('/api/workers/claim', worker, async (request) => ({
    job: await queue.claim(authenticatedWorker(request), claimSchema.parse(request.body)),
  }));
  app.post('/api/workers/heartbeat', worker, async (request) => ({
    renewedJobIds: await queue.heartbeat(authenticatedWorker(request), heartbeatSchema.parse(request.body)),
  }));
  app.post('/api/jobs/:id/complete', worker, async (request) => {
    const { id } = jobParams.parse(request.params);
    const result = completeSchema.parse(request.body);
    const identity = authenticatedWorker(request);
    await storage.verifyOutputs(identity, id, result.attempt, result.outputs);
    return queue.complete(identity, id, result);
  });
  app.post('/api/storage/presign', { config: { localComputeRole: 'either' } }, async (request) => {
    const identity = request.computePrincipal;
    if (identity?.type === 'submitter') return storage.submitterPresign(submitterPresignSchema.parse(request.body));
    return storage.presign(authenticatedWorker(request), presignSchema.parse(request.body));
  });
  return app;
}
