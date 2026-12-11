import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { createAuthenticator } from '../../../apps/local-compute-control/src/auth.js';
import { buildApp } from '../../../apps/local-compute-control/src/http.js';
import { Queue } from '../../../apps/local-compute-control/src/queue.js';
import { S3Bucket } from '../../../apps/local-compute-control/src/s3.js';
import { Storage } from '../../../apps/local-compute-control/src/storage.js';
import { postgresTestDatabase } from '../../../apps/local-compute-control/test/test-db.js';

const exec = promisify(execFile);
const docker = (args: string[], environment = process.env) => exec(
  process.env.TEST_DOCKER ?? 'docker', args, { env: environment, timeout: 30_000 },
);
const workerToken = 'runner-fixture-' + randomUUID();
const ownerToken = 'owner-fixture-' + randomUUID();

function fixtureUrl(name: string, protocols: string[]) {
  const value = process.env[name];
  const url = value && new URL(value);
  if (!url || url.hostname !== '127.0.0.1' || !protocols.includes(url.protocol) || url.search || url.hash) {
    throw Error(name + ' must point to a disposable loopback fixture');
  }
  return url.href;
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address !== 'object') throw Error('Cannot allocate fixture port');
  return address.port;
}

async function until<T>(check: () => Promise<T | undefined>) {
  for (let tries = 0; tries < 80; tries++) {
    const value = await check();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw Error('Local Echo fixture timed out');
}

describe('disposable control plane and packaged Echo', () => {
  beforeAll(() => { fixtureUrl('TEST_DATABASE_URL', ['postgres:', 'postgresql:']); });
  const db = postgresTestDatabase();

  it('wakes, claims, downloads, runs Echo, uploads, completes and stops claiming', async () => {
    const image = process.env.TEST_RUNNER_IMAGE;
    if (!image) throw Error('Build the local Echo runner image and set TEST_RUNNER_IMAGE');
    const port = await freePort();
    const runnerUrl = 'http://127.0.0.1:' + port;
    const bucketName = 'placement-echo-' + randomUUID();
    const containerName = bucketName;
    const s3 = new S3Client({
      endpoint: fixtureUrl('TEST_S3_ENDPOINT', ['http:', 'https:']), region: 'us-east-1', forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'phase1-fixture', secretAccessKey: 'phase1-fixture-only' },
    });
    const worker = {
      id: 'runner-echo', name: 'Echo fixture', tier: 'cloud' as const,
      token: workerToken, wakeUrl: runnerUrl + '/wake',
      kinds: ['echo'], lanes: ['api_container' as const],
    };
    const queue = new Queue(db.pool, {}, (kind, _lane, override) => {
      if (kind !== 'echo' || override?.mode !== 'railway') throw Error('Expected synthetic Echo placement');
      return { mode: 'railway' };
    });
    const storage = new Storage(db.pool, new S3Bucket(s3, bucketName), {
      enabled: true, softBytes: 1_000_000, maxBytes: 10_000_000,
    });
    const app = buildApp({
      queue, storage, auth: createAuthenticator({
        submitters: [{ id: 'local-owner', role: 'owner', token: ownerToken }],
        workers: [worker],
      }),
    });
    let claims = 0;
    const workerPresigns: string[] = [];
    app.addHook('preHandler', async (request) => {
      if (request.url === '/api/workers/claim') claims++;
      if (request.url === '/api/storage/presign' && request.headers.authorization === 'Bearer ' + workerToken) {
        workerPresigns.push(String((request.body as { method: string }).method));
      }
    });
    let started = false;
    let bucketCreated = false;
    try {
      await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
      bucketCreated = true;
      const controlUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      const ownerRequest = (path: string, doc?: unknown) => fetch(controlUrl + path, {
        method: doc ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
        body: doc ? JSON.stringify(doc) : undefined,
      });
      const input = 'synthetic input file';
      const hash = createHash('sha256').update(input).digest('hex');
      const descriptor = { bytes: input.length, sha256: hash, retention: 'ephemeral' };
      const sign = await ownerRequest('/api/storage/presign', { ...descriptor, method: 'PUT', filename: 'example.txt' });
      expect(sign.status).toBe(200);
      const { url, objectKey, headers } = await sign.json();
      expect((await fetch(url, { method: 'PUT', headers, body: input })).ok).toBe(true);
      const queued = await ownerRequest('/api/jobs', {
        kind: 'echo', lane: 'api_container', placement: { mode: 'railway' },
        inputs: [{ ...descriptor, objectKey }],
        payload: { recipe: 'echo', input: { sample: 'overridden' }, outputs: [{ filename: 'result.json' }] },
      });
      expect(queued.status).toBe(201);
      const { id } = await queued.json();
      await docker([
        'run', '--detach', '--rm', '--pull', 'never', '--network', 'host', '--name', containerName,
        '-e', 'WORKER_TOKEN', '-e', 'CONTROL_URL', '-e', 'RECIPE_COMMAND', '-e', 'RECIPE_DEFAULTS_JSON', '-e', 'PORT',
        image,
      ], {
        ...process.env, WORKER_TOKEN: workerToken, CONTROL_URL: controlUrl, PORT: String(port),
        RECIPE_COMMAND: '["python","/app/entry.py"]',
        RECIPE_DEFAULTS_JSON: '{"sample":"default","carried":true}',
      });
      started = true;
      await until(async () => fetch(runnerUrl + '/health').then((response) => response.ok || undefined).catch(() => undefined));
      const wake = (token: string) => fetch(runnerUrl + '/wake', {
        method: 'POST', headers: { authorization: 'Bearer ' + token },
      });
      expect((await wake(ownerToken)).status).toBe(401);
      expect(claims).toBe(0);
      expect((await wake(workerToken)).status).toBe(202);
      const info = await until(async () => {
        const inspection = await ownerRequest('/api/jobs/' + id);
        expect(inspection.status).toBe(200);
        const state = await inspection.json();
        if (state.job.status === 'failed') throw Error('Echo fixture failed: ' + state.job.error_summary);
        return state.job.status === 'completed' && claims === 2 ? state : undefined;
      });
      expect(info.job).toMatchObject({ status: 'completed', attempts: 1, worker_id: worker.id });
      const output = info.artifacts.find((artifact: { direction: string }) => artifact.direction === 'output');
      expect(output.object_key).toMatch(/\/result.json$/);
      const signed = await ownerRequest('/api/storage/presign', { method: 'GET', jobId: id, objectKey: output.object_key });
      expect(signed.status).toBe(200);
      const download = await fetch((await signed.json()).url);
      const result = await download.text();
      expect(createHash('sha256').update(result).digest('hex')).toBe(output.sha256);
      expect(JSON.parse(result)).toMatchObject({
        status: 'ok', data: { echo: { sample: 'overridden', carried: true } },
      });
      await sleep(300);
      expect(claims).toBe(2);
      expect(workerPresigns).toEqual(['GET', 'PUT']);
    } finally {
      try {
        if (started) await docker(['stop', '-t', '2', containerName]);
      } finally {
        try {
          await app.close();
        } finally {
          await removeBucket();
        }
      }
    }

    async function removeBucket() {
      try {
        if (bucketCreated) {
          const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket: bucketName }));
          if (Contents.length) await s3.send(new DeleteObjectsCommand({
            Bucket: bucketName, Delete: { Objects: Contents.map(({ Key }) => ({ Key })) },
          }));
          await s3.send(new DeleteBucketCommand({ Bucket: bucketName }));
        }
      } finally {
        s3.destroy();
      }
    }
  }, 30_000);
});
