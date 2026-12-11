import { createHash } from 'node:crypto';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it } from 'vitest';
import { claimSchema, enqueueSchema, presignSchema, type Worker } from '../src/contracts.js';
import { Queue } from '../src/queue.js';
import { S3Bucket } from '../src/s3.js';
import { Storage } from '../src/storage.js';
import { postgresTestDatabase } from './test-db.js';

const worker: Worker = { id: 'worker-one', name: 'worker-test', lanes: ['api_container'] };
const data = 'synthetic bytes';
const hash = createHash('sha256').update(data).digest('hex');
const bytes = Buffer.byteLength(data);
const endpoint = process.env.TEST_S3_ENDPOINT;


function s3Client() {
  if (!endpoint || new URL(endpoint).hostname !== '127.0.0.1') {
    throw new Error('TEST_S3_ENDPOINT must point to the local loopback S3 fixture');
  }
  return new S3Client({
    endpoint, region: 'us-east-1', forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: 'phase1-fixture', secretAccessKey: 'phase1-fixture-only' },
  });
}

describe('storage', () => {
  const db = postgresTestDatabase();
  let s3: S3Client;
  let bucket: S3Bucket;
  let bucketName: string;
  let bucketNumber = 0;

  beforeEach(async () => {
    bucketName = `phase-one-${process.pid}-${Date.now()}-${bucketNumber++}`;
    await db.pool.query('DELETE FROM compute_upload_reservations');
    s3 = s3Client();
    bucket = new S3Bucket(s3, bucketName);
    await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
  });

  async function start(inputs: unknown[] = []) {
    const queue = new Queue(db.pool);
    const job = await queue.enqueue(enqueueSchema.parse({ kind: 'echo', lane: 'api_container', inputs }));
    const claim = await queue.claim(worker, claimSchema.parse({ mode: 'idle', openLanes: worker.lanes }));
    expect(claim?.id).toBe(job.id);
    return job.id;
  }

  it('proves a direct PUT and GET and verifies a reserved manifest', async () => {
    const inputKey = `compute-inputs/${hash}/original.txt`;
    const storage = new Storage(db.pool, bucket, { enabled: true, softBytes: 20, maxBytes: 100 });
    const input = { objectKey: inputKey, sha256: hash, bytes, retention: 'ephemeral' as const };
    await expect(storage.verifyInputs([input])).rejects.toMatchObject({ code: 'input_reservation_mismatch' });
    const signedInput = await storage.submitterPresign({ method: 'PUT', filename: 'original.txt', bytes, sha256: hash, retention: 'ephemeral' });
    expect(signedInput.objectKey).toBe(inputKey);
    expect((await fetch(signedInput.url, { method: 'PUT', headers: signedInput.headers, body: data })).ok).toBe(true);
    await storage.verifyInputs([input]);
    const jobId = await start([input]);
    const request = presignSchema.parse({ jobId, attempt: 1, method: 'PUT', sha256: hash, bytes, filename: 'result.txt' });
    const signed = await storage.presign(worker, request);
    expect(signed.warning).toBe('bucket_soft_limit');
    expect(new URL(signed.url).origin).toBe(endpoint);
    expect(new URL(signed.url).searchParams.get('X-Amz-Expires')).toBe('900');
    expect(new URL(signed.url).searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining(['host', 'content-length', 'x-amz-checksum-sha256', 'if-none-match']),
    );
    const descriptor = { objectKey: signed.objectKey, bytes, sha256: hash, retention: 'ephemeral' as const };
    await expect(storage.verifyOutputs(worker, jobId, 1, [descriptor])).rejects.toMatchObject({ statusCode: 409 });
    const wrongSize = await fetch(signed.url, { method: 'PUT', headers: { ...signed.headers, 'content-length': '1' }, body: 'x' });
    expect(wrongSize.ok).toBe(false);
    const wrongHash = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: 'x'.repeat(bytes) });
    expect(wrongHash.ok).toBe(false);
    const uploaded = await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: data });
    expect(uploaded.ok, await uploaded.text()).toBe(true);
    await expect(storage.verifyOutputs(worker, jobId, 1, [descriptor])).resolves.toBeUndefined();
    await expect(storage.verifyOutputs(worker, jobId, 1, [{ ...descriptor, bytes: 1 }])).rejects.toMatchObject({ statusCode: 409 });
    const retry = await storage.presign(worker, request);
    expect(retry.objectKey).toBe(signed.objectKey);
    expect((await fetch(retry.url, { method: 'PUT', headers: retry.headers, body: data })).status).toBe(412);
    const get = presignSchema.parse({ jobId, attempt: 1, method: 'GET', objectKey: inputKey });
    const source = await storage.presign(worker, get);
    expect(await (await fetch(source.url)).text()).toBe(data);
    await expect(storage.presign({ ...worker, id: 'another-worker' }, get)).rejects.toMatchObject({ statusCode: 409 });
    await expect(storage.presign(worker, { ...get, method: 'GET', objectKey: 'compute-inputs/unlisted.txt' })).rejects.toMatchObject({ statusCode: 403 });
    const download = { method: 'GET' as const, jobId, objectKey: signed.objectKey };
    await expect(storage.submitterPresign(download)).rejects.toMatchObject({ statusCode: 404 });
    await new Queue(db.pool).complete(worker, jobId, { attempt: 1, status: 'completed', metrics: {}, outputs: [descriptor] });
    const result = await storage.submitterPresign(download);
    expect(await (await fetch(result.url)).text()).toBe(data);
  });

  it('blocks disabled writes and uses a single ceiling across competing requests', async () => {
    const jobId = await start();
    const request = { jobId, attempt: 1, method: 'PUT' as const, sha256: hash, bytes, retention: 'ephemeral' as const };
    const disabled = new Storage(db.pool, bucket, { enabled: false, softBytes: 0, maxBytes: 100 });
    await expect(disabled.presign(worker, { ...request, filename: 'disabled.txt' })).rejects.toMatchObject({ statusCode: 403 });
    await s3.send(new PutObjectCommand({ Bucket: bucketName, Key: 'existing.txt', Body: data }));
    const cap = new Storage(db.pool, bucket, { enabled: true, softBytes: 1, maxBytes: 2 * bytes });
    const competing = await Promise.allSettled([
      cap.presign(worker, { ...request, filename: 'one.txt' }),
      cap.submitterPresign({ method: 'PUT', filename: 'two.txt', bytes, sha256: hash, retention: 'ephemeral' }),
    ]);
    expect(competing.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(competing.filter(({ status }) => status === 'rejected')).toMatchObject([
      { reason: { statusCode: 409, code: 'bucket_capacity_exceeded' } },
    ]);
    await expect(cap.presign(worker, { ...request, attempt: 2, filename: 'new.txt' })).rejects.toMatchObject({ statusCode: 409 });
  });
});
