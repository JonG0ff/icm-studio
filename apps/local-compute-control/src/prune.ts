import type { Pool } from 'pg';
import { artifactSchema } from './contracts.js';
import { transaction } from './db.js';
import { PRESIGN_SECONDS, type S3Bucket } from './s3.js';

const BATCH_SIZE = 100;
// An expired URL can still have a PUT in progress. The operator must also drain transfers before applying.
const MIN_SIGNING_AGE_SECONDS = PRESIGN_SECONDS + 3600;
const ephemeralKeyPattern = '^(compute-inputs|compute-jobs/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/attempt-([1-9]|10))/[0-9a-f]{64}/[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$';

interface Candidate {
  object_key: string;
  sha256: string;
  bytes: string;
  retention: 'ephemeral';
}

const eligible = `
  SELECT r.object_key, r.sha256, r.bytes, r.retention
  FROM compute_upload_reservations r
  WHERE r.retention = 'ephemeral' AND r.object_key ~ $1
    AND (
      (r.job_id IS NULL AND r.attempt IS NULL AND r.object_key LIKE 'compute-inputs/' || r.sha256 || '/%')
      OR
      (r.job_id IS NOT NULL AND r.attempt IS NOT NULL AND
        r.object_key LIKE 'compute-jobs/' || r.job_id || '/attempt-' || r.attempt || '/' || r.sha256 || '/%')
    )
    AND r.last_signed_at <= clock_timestamp() - make_interval(secs => $2)
    AND ($4::text IS NULL OR r.object_key = $4)
    AND EXISTS (
      SELECT 1 FROM compute_artifacts a WHERE a.object_key = r.object_key AND a.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1
      FROM compute_artifacts a JOIN compute_jobs j ON j.id = a.job_id
      WHERE a.object_key = r.object_key AND a.deleted_at IS NULL
        AND (
          a.retention <> 'ephemeral' OR a.sha256 <> r.sha256 OR a.bytes <> r.bytes
          OR NOT (
            (j.status = 'completed' AND (j.approved_at IS NOT NULL OR j.published_at IS NOT NULL)
              AND a.archived_local_path IS NOT NULL AND a.archive_verified_at IS NOT NULL)
            OR
            (j.status IN ('completed', 'failed', 'canceled') AND $3::integer IS NOT NULL
              AND greatest(j.updated_at, r.last_signed_at) <= clock_timestamp() - make_interval(days => $3))
          )
        )
    )
  ORDER BY r.last_signed_at, r.object_key
  LIMIT $5
`;

export async function pruneEphemeral(pool: Pool, ttlDays: number | undefined, bucket?: Pick<S3Bucket, 'deleteVerified'>) {
  const params = [ephemeralKeyPattern, MIN_SIGNING_AGE_SECONDS, ttlDays ?? null] as const;
  const candidates = await pool.query<Candidate>(eligible, [...params, null, BATCH_SIZE]);
  let pruned = 0;
  if (!bucket) return { eligible: candidates.rows.length, pruned };

  for (const candidate of candidates.rows) {
    const deleted = await transaction(pool, async (client) => {
      // Serialize with enqueue and presign. Recheck eligibility after waiting for the lock.
      await client.query('SELECT pg_advisory_xact_lock(7605300102)');
      const { rows: [current] } = await client.query<Candidate>(eligible, [...params, candidate.object_key, 1]);
      if (!current) return false;
      const artifact = artifactSchema.parse({
        objectKey: current.object_key, sha256: current.sha256, bytes: Number(current.bytes), retention: current.retention,
      });
      await bucket.deleteVerified(artifact);
      await client.query('UPDATE compute_artifacts SET deleted_at = clock_timestamp() WHERE object_key = $1 AND deleted_at IS NULL',
        [artifact.objectKey]);
      await client.query('DELETE FROM compute_upload_reservations WHERE object_key = $1', [artifact.objectKey]);
      return true;
    });
    if (deleted) pruned++;
  }
  return { eligible: candidates.rows.length, pruned };
}
