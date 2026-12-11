import { DeleteObjectCommand, HeadObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { Queue } from '../src/queue.js';
import { enqueueSchema } from '../src/contracts.js';
import { pruneEphemeral } from '../src/prune.js';
import { S3Bucket } from '../src/s3.js';
import { postgresTestDatabase } from './test-db.js';

const hash = 'f'.repeat(64);

describe('ephemeral prune', () => {
  const db = postgresTestDatabase();

  async function reserve(name: string, options: { key?: string; retention?: string; fresh?: boolean; ttl?: boolean } = {}) {
    const key = options.key ?? `compute-inputs/${hash}/${name}`;
    const date = options.fresh ? 'now()' : options.ttl ? "now() - interval '7 days'" : "now() - interval '2 hours'";
    await db.pool.query(`
      INSERT INTO compute_upload_reservations (object_key, sha256, bytes, retention, last_signed_at)
      VALUES ($1, $2, 3, $3, ${date})
    `, [key, hash, options.retention ?? 'ephemeral']);
    return key;
  }

  async function reference(key: string, status: string, options: { archived?: boolean; approved?: boolean; retention?: string; ttl?: boolean } = {}) {
    const { rows: [job] } = await db.pool.query<{ id: string }>(`
      INSERT INTO compute_jobs (kind, lane, status, lease_expires_at, worker_id, approved_at, updated_at) VALUES (
        'test', 'api_container', $1, NULL, NULL, CASE WHEN $2 THEN now() END,
        CASE WHEN $3 THEN now() - interval '7 days' ELSE now() END
      ) RETURNING id
    `, [status, !!options.approved, !!options.ttl]);
    await db.pool.query(`
      INSERT INTO compute_artifacts (job_id, direction, object_key, sha256, bytes, retention, archived_local_path, archive_verified_at)
      VALUES ($1, 'input', $2, $3, 3, $4, CASE WHEN $5 THEN '/vault/test' END, CASE WHEN $5 THEN now() END)
    `, [job!.id, key, hash, options.retention ?? 'ephemeral', !!options.archived]);
    return job!.id;
  }

  it('dry runs, marks only eligible objects, and skips retained, shared, fresh, and unverified objects', async () => {
    const approved = await reserve('approved.txt');
    const published = await reserve('published.txt');
    const shared = await reserve('shared.txt');
    const retained = await reserve('retained.txt', { retention: 'retained' });
    const fresh = await reserve('fresh.txt', { fresh: true });
    const unverified = await reserve('unverified.txt');
    const waiting = await reserve('waiting.txt');
    const expired = await reserve('expired.txt', { ttl: true });
    const oldReview = await reserve('old-review.txt', { ttl: true });
    // Input reservations cannot represent library keys. Simulate a legacy invalid reservation explicitly.
    const { rows: [job] } = await db.pool.query<{ id: string }>("INSERT INTO compute_jobs (kind, lane) VALUES ('test', 'api_container') RETURNING id");
    const outside = 'compute-jobs/library/raw.mp4';
    await db.pool.query(`
      INSERT INTO compute_upload_reservations (object_key, job_id, attempt, sha256, bytes, retention, last_signed_at)
      VALUES ($1, $2, 1, $3, 3, 'ephemeral', now() - interval '2 hours')
    `, [outside, job!.id, hash]);

    for (const key of [approved, shared, retained, fresh, outside]) {
      await reference(key, 'completed', { approved: true, archived: true });
    }
    const publishedJob = await reference(published, 'completed', { archived: true });
    const queue = new Queue(db.pool);
    await queue.recordDisposition(publishedJob, 'published');
    await queue.recordDisposition(publishedJob, 'published');
    await reference(shared, 'queued', { ttl: true });
    await reference(unverified, 'completed', { approved: true });
    await reference(waiting, 'completed', { archived: true });
    await reference(expired, 'failed', { ttl: true });
    await reference(oldReview, 'needs_review', { ttl: true });

    const deleteVerified = vi.fn();
    const bucket = { deleteVerified };
    await expect(pruneEphemeral(db.pool, undefined)).resolves.toEqual({ eligible: 2, pruned: 0 });
    expect(deleteVerified).not.toHaveBeenCalled();
    await expect(pruneEphemeral(db.pool, undefined, bucket)).resolves.toEqual({ eligible: 2, pruned: 2 });
    expect(deleteVerified.mock.calls.map(([artifact]) => artifact.objectKey)).toEqual([approved, published]);
    const { rows } = await db.pool.query<{ object_key: string }>('SELECT object_key FROM compute_artifacts WHERE deleted_at IS NOT NULL ORDER BY object_key');
    expect(rows.map((row) => row.object_key)).toEqual([approved, published]);
    expect((await db.pool.query('SELECT 1 FROM compute_upload_reservations WHERE object_key = ANY($1)', [[approved, published]])).rowCount).toBe(0);
    await expect(pruneEphemeral(db.pool, 3, bucket)).resolves.toEqual({ eligible: 1, pruned: 1 });
    expect(deleteVerified).toHaveBeenLastCalledWith({ objectKey: expired, sha256: hash, bytes: 3, retention: 'ephemeral' });
    await expect(pruneEphemeral(db.pool, 3, bucket)).resolves.toEqual({ eligible: 0, pruned: 0 });
  });

  it('keeps metadata when S3 reports failure and rejects disposition for an incomplete job', async () => {
    const key = await reserve('failed-delete.txt');
    const jobId = await reference(key, 'completed', { approved: true, archived: true });
    const queued = await new Queue(db.pool).enqueue(enqueueSchema.parse({ kind: 'test', lane: 'api_container' }));
    await expect(new Queue(db.pool).recordDisposition(queued.id, 'approved')).rejects.toMatchObject({ code: 'job_not_completed' });
    await expect(pruneEphemeral(db.pool, undefined, {
      deleteVerified: vi.fn().mockRejectedValue(new Error('simulated access failure')),
    })).rejects.toThrow('simulated access failure');
    const { rows: [artifact] } = await db.pool.query('SELECT deleted_at FROM compute_artifacts WHERE job_id = $1', [jobId]);
    expect(artifact!.deleted_at).toBeNull();
    expect((await db.pool.query('SELECT 1 FROM compute_upload_reservations WHERE object_key = $1', [key])).rowCount).toBe(1);
    await db.pool.query('UPDATE compute_upload_reservations SET last_signed_at = now() WHERE object_key = $1', [key]);
  });

  it('rechecks shared references after obtaining the lock', async () => {
    const key = await reserve('race.txt');
    await reference(key, 'completed', { approved: true, archived: true });
    const deleteVerified = vi.fn();
    const connection = await db.pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT pg_advisory_xact_lock_shared(7605300102)');
      const spy = vi.spyOn(db.pool, 'query');
      const result = pruneEphemeral(db.pool, undefined, { deleteVerified });
      await vi.waitFor(async () => {
        expect(spy.mock.results).toHaveLength(1);
        await expect(spy.mock.results[0]!.value).resolves.toMatchObject({ rowCount: 1 });
      });
      spy.mockRestore();
      await reference(key, 'queued');
      await connection.query('COMMIT');
      await expect(result).resolves.toEqual({ eligible: 1, pruned: 0 });
      expect(deleteVerified).not.toHaveBeenCalled();
    } finally {
      connection.release();
    }
  });
});

describe('verified conditional bucket deletion', () => {
  const artifact = { objectKey: `compute-inputs/${hash}/synthetic.txt`, sha256: hash, bytes: 3, retention: 'ephemeral' as const };
  const metadata = { ContentLength: 3, ChecksumSHA256: Buffer.from(hash, 'hex').toString('base64'), ETag: '"fixture"' };

  function fixture() {
    const send = vi.fn<(command: HeadObjectCommand | DeleteObjectCommand) => Promise<unknown>>()
      .mockRejectedValue(new Error('unexpected command'));
    const s3 = { send } as unknown as S3Client;
    return { send, bucket: new S3Bucket(s3, 'fixture') };
  }

  it('sends a delete command conditionally on the checksum-verified ETag', async () => {
    const { send, bucket } = fixture();
    send.mockResolvedValueOnce(metadata).mockResolvedValueOnce({});
    await bucket.deleteVerified(artifact);
    const [head, remove] = send.mock.calls.map(([command]) => command);
    expect(head).toBeInstanceOf(HeadObjectCommand);
    expect(remove).toBeInstanceOf(DeleteObjectCommand);
    expect(remove).toMatchObject({ input: { Bucket: 'fixture', Key: artifact.objectKey, IfMatch: '"fixture"' } });
  });

  it('treats an already absent object as a retry, skips changed objects, and fails closed without an ETag', async () => {
    const { send, bucket } = fixture();
    send.mockRejectedValueOnce(new S3ServiceException({
      name: 'NotFound', $fault: 'client', $metadata: { httpStatusCode: 404 },
    }));
    await expect(bucket.deleteVerified(artifact)).resolves.toBeUndefined();
    send.mockResolvedValueOnce({ ...metadata, ContentLength: 4 });
    await expect(bucket.deleteVerified(artifact)).rejects.toMatchObject({ code: 'artifact_metadata_mismatch' });
    send.mockResolvedValueOnce({ ...metadata, ETag: undefined });
    await expect(bucket.deleteVerified(artifact)).rejects.toMatchObject({ code: 'artifact_etag_unavailable' });
    expect(send.mock.calls.every(([command]) => command instanceof HeadObjectCommand)).toBe(true);
  });
});
