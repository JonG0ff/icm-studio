import type { Pool, PoolClient } from 'pg';
import type { Artifact, Presign, SubmitterPresign, Worker } from './contracts.js';
import { transaction } from './db.js';
import { HttpError } from './errors.js';
import { requireActiveLease } from './queue.js';
import type { S3Bucket } from './s3.js';

interface BucketPolicy { enabled: boolean; softBytes: number; maxBytes: number }
interface Reservation { object_key: string; bytes: string; sha256: string; retention: Artifact['retention'] }
interface Lease { jobId: string; attempt: number; worker: Worker }

export class Storage {
  constructor(private readonly pool: Pool, private readonly bucket: S3Bucket, private readonly policy: BucketPolicy) {}

  presign(worker: Worker, request: Presign) {
    if (request.method === 'GET') {
      return transaction(this.pool, async (client) => {
        const job = await requireActiveLease(client, worker, request.jobId, request.attempt, false);
        if (!job.input_keys_json.includes(request.objectKey)) throw new HttpError(403, 'input_key_not_allowed');
        return this.bucket.get(request.objectKey);
      });
    }
    const { jobId, attempt, filename, sha256, bytes, retention } = request;
    const objectKey = `compute-jobs/${jobId}/attempt-${attempt}/${sha256}/${filename}`;
    return this.upload({ objectKey, sha256, bytes, retention }, { jobId, attempt, worker });
  }

  async submitterPresign(request: SubmitterPresign) {
    if (request.method === 'GET') {
      const { rowCount } = await this.pool.query(`
        SELECT 1 FROM compute_artifacts WHERE job_id = $1 AND object_key = $2
          AND direction = 'output' AND deleted_at IS NULL
      `, [request.jobId, request.objectKey]);
      if (!rowCount) throw new HttpError(404, 'output_artifact_not_found');
      return this.bucket.get(request.objectKey);
    }
    const { filename, sha256, bytes, retention } = request;
    return this.upload({ objectKey: `compute-inputs/${sha256}/${filename}`, sha256, bytes, retention });
  }

  private async upload(artifact: Artifact, lease?: Lease) {
    if (!this.policy.enabled) throw new HttpError(403, 'bucket_writes_disabled');
    return transaction(this.pool, async (client) => {
      // Keep inventory and reservations in one serialized section across service replicas.
      await client.query('SELECT pg_advisory_xact_lock(7605300102)');
      if (lease) await requireActiveLease(client, lease.worker, lease.jobId, lease.attempt, false);
      const warning = await this.reserve(client, artifact, lease);
      const signed = await this.bucket.put(artifact, warning);
      await client.query(
        'UPDATE compute_upload_reservations SET last_signed_at = clock_timestamp() WHERE object_key = $1',
        [artifact.objectKey],
      );
      return signed;
    });
  }

  private async reserve(client: PoolClient, artifact: Artifact, lease?: Lease) {
    const { rows } = await client.query<Reservation>(
      'SELECT object_key, bytes, sha256, retention FROM compute_upload_reservations',
    );
    const reservations = new Map(rows.map((row) => [row.object_key, row]));
    const existing = reservations.get(artifact.objectKey);
    if (existing && !matches(existing, artifact)) throw new HttpError(409, 'upload_reservation_mismatch');
    if (lease && !existing) {
      const { rows: [result] } = await client.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM compute_upload_reservations WHERE job_id = $1 AND attempt = $2
      `, [lease.jobId, lease.attempt]);
      if (result!.count >= 100) throw new HttpError(409, 'attempt_output_limit');
    }
    let total = BigInt(existing ? 0 : artifact.bytes);
    for (const row of rows) total += BigInt(row.bytes);
    const hardLimit = BigInt(this.policy.maxBytes);
    if (total > hardLimit) throw new HttpError(409, 'bucket_capacity_exceeded');

    for await (const object of this.bucket.objects()) {
      const reserved = Number(reservations.get(object.key)?.bytes ?? 0);
      // Count an object and its outstanding reservation once, using the larger value.
      total += BigInt(Math.max(0, object.bytes - reserved));
      if (total > hardLimit) throw new HttpError(409, 'bucket_capacity_exceeded');
    }
    // Inventory can take several seconds. Recheck the lease and lock it through signing and commit.
    if (lease) await requireActiveLease(client, lease.worker, lease.jobId, lease.attempt, true);
    if (!existing) {
      await client.query(`
        INSERT INTO compute_upload_reservations (object_key, job_id, attempt, sha256, bytes, retention)
        VALUES ($1,$2,$3,$4,$5,$6)
      `, [artifact.objectKey, lease?.jobId ?? null, lease?.attempt ?? null, artifact.sha256, artifact.bytes, artifact.retention]);
    }
    return total >= BigInt(this.policy.softBytes) ? 'bucket_soft_limit' : null;
  }

  async withVerifiedInputs<T>(inputs: Artifact[], enqueue: (client?: PoolClient) => Promise<T>): Promise<T> {
    if (!inputs.length) return enqueue();
    return transaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock_shared(7605300102)');
      await this.verifyArtifacts(inputs, undefined, client);
      return enqueue(client);
    });
  }

  verifyInputs(inputs: Artifact[]) {
    return this.verifyArtifacts(inputs);
  }

  verifyOutputs(worker: Worker, jobId: string, attempt: number, outputs: Artifact[]) {
    return this.verifyArtifacts(outputs, { jobId, attempt, worker });
  }

  private async verifyArtifacts(artifacts: Artifact[], lease?: Lease, lockedClient?: PoolClient) {
    if (artifacts.length === 0) return;
    const verifyReservations = async (client: PoolClient) => {
      if (lease) await requireActiveLease(client, lease.worker, lease.jobId, lease.attempt, false);
      const { rows } = await client.query<Reservation>(`
        SELECT object_key, bytes, sha256, retention FROM compute_upload_reservations
        WHERE job_id IS NOT DISTINCT FROM $1 AND attempt IS NOT DISTINCT FROM $2 AND object_key = ANY($3::text[])
      `, [lease?.jobId ?? null, lease?.attempt ?? null, artifacts.map(({ objectKey }) => objectKey)]);
      const reservations = new Map(rows.map((row) => [row.object_key, row]));
      for (const artifact of artifacts) {
        const reservation = reservations.get(artifact.objectKey);
        if (!reservation || !matches(reservation, artifact)) {
          throw new HttpError(409, lease ? 'output_reservation_mismatch' : 'input_reservation_mismatch');
        }
      }
    };
    if (lockedClient) await verifyReservations(lockedClient);
    else await transaction(this.pool, verifyReservations);
    // Bound concurrent HEAD traffic per request. Completion checks the lease again after storage I/O.
    for (let start = 0; start < artifacts.length; start += 8) {
      await Promise.all(artifacts.slice(start, start + 8).map((artifact) => this.bucket.verify(artifact)));
    }
  }
}

function matches(row: Reservation, artifact: Artifact) {
  return Number(row.bytes) === artifact.bytes && row.sha256 === artifact.sha256 && row.retention === artifact.retention;
}
