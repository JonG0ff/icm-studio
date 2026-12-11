import type { Pool, PoolClient } from 'pg';
import type { Artifact, Claim, Completion, Enqueue, Heartbeat, Worker } from './contracts.js';
import { transaction } from './db.js';
import { HttpError } from './errors.js';
import { claimAdmissions, recordProviderClaim } from './policy/claims.js';
import type { OffpeakPolicy } from './policy/offpeak.js';
import { createPlacementResolver, type Placement, type PlacementResolver } from './policy/placement.js';

type CloudWorker = Extract<Worker, { tier: 'cloud' }>;
export type WakeableKind = { workerId: string; kind: string };

type JobStatus = 'queued' | 'running' | 'completed' | 'needs_review' | 'failed' | 'canceled';
interface Job {
  id: string;
  kind: string;
  lane: Enqueue['lane'];
  requires_archive_drive: boolean;
  status: JobStatus;
  priority: number;
  placement_mode: Placement['mode'];
  fallback_after_seconds: number | null;
  offpeak_only: boolean;
  offpeak_provider: string | null;
  provider_calls: number;
  payload_json: Enqueue['payload'];
  input_keys_json: string[];
  output_keys_json: string[];
  metrics_json: Completion['metrics'];
  worker_id: string | null;
  lease_expires_at: Date | null;
  attempts: number;
  max_attempts: number;
  error_summary: string | null;
  created_at: Date;
  updated_at: Date;
}

async function touchWorker(client: PoolClient, worker: Worker, mode: Claim['mode']) {
  const result = await client.query(`
    INSERT INTO compute_workers (id, name, capabilities_json, mode) VALUES ($1, $2, $3, $4)
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, capabilities_json = EXCLUDED.capabilities_json,
      mode = EXCLUDED.mode, last_seen_at = clock_timestamp()
    WHERE compute_workers.status = 'online'
  `, [worker.id, worker.name, JSON.stringify({
    lanes: worker.lanes, tier: worker.tier ?? 'local', kinds: worker.tier === 'cloud' ? worker.kinds : [],
  }), mode]);
  if (!result.rowCount) throw new HttpError(403, 'worker_disabled');
}

async function saveArtifacts(client: PoolClient, jobId: string, direction: 'input' | 'output', artifacts: Artifact[]) {
  await client.query(`
    INSERT INTO compute_artifacts (job_id, direction, object_key, sha256, bytes, retention)
    SELECT $1, $2, "objectKey", sha256, bytes, retention
    FROM jsonb_to_recordset($3::jsonb) AS a("objectKey" text, sha256 text, bytes bigint, retention text)
  `, [jobId, direction, JSON.stringify(artifacts)]);
}

async function saveArchives(client: PoolClient, job: Job, result: Completion) {
  const archives = result.archives ?? [];
  if (!job.requires_archive_drive || result.status === 'failed') {
    if (archives.length) throw new HttpError(409, 'unexpected_archive_manifest');
    return;
  }
  if (archives.length !== job.input_keys_json.length + result.outputs.length) {
    throw new HttpError(409, 'archive_manifest_incomplete');
  }
  if (archives.length === 0) return;
  const unique = new Set(archives.map(({ direction, objectKey }) => direction + ':' + objectKey));
  if (unique.size !== archives.length) throw new HttpError(409, 'invalid_archive_manifest');
  const { rowCount } = await client.query(`
    UPDATE compute_artifacts a SET archived_local_path = m.path, archive_verified_at = clock_timestamp()
    FROM jsonb_to_recordset($2::jsonb) m("objectKey" text, direction text, path text)
    WHERE a.job_id = $1 AND a.object_key = m."objectKey" AND a.direction = m.direction AND a.deleted_at IS NULL
      AND right(m.path, length('/icm-vault/') + 64 + length(CASE WHEN a.direction = 'input' THEN 'raw/' ELSE 'outputs/' END)) =
        '/icm-vault/' || CASE WHEN a.direction = 'input' THEN 'raw/' ELSE 'outputs/' END || a.sha256
  `, [job.id, JSON.stringify(archives)]);
  if (rowCount !== archives.length) throw new HttpError(409, 'invalid_archive_manifest');
}

export async function requireActiveLease(client: PoolClient, worker: Worker, jobId: string, attempt: number, lock: boolean) {
  // Lock before checking the wall clock. A request may wait behind an entire previous transaction.
  if (lock) {
    const locked = await client.query(`SELECT id FROM compute_jobs WHERE id = $1 AND worker_id = $2 AND attempts = $3
      AND status = 'running' FOR UPDATE`, [jobId, worker.id, attempt]);
    if (!locked.rowCount) throw new HttpError(409, 'lease_inactive');
  }
  const { rows: [job] } = await client.query<Job>(`
    SELECT j.* FROM compute_jobs j JOIN compute_workers w ON w.id = j.worker_id
    WHERE j.id = $1 AND j.worker_id = $2 AND j.attempts = $3 AND j.status = 'running'
      AND j.lease_expires_at > clock_timestamp() AND w.status = 'online'
  `, [jobId, worker.id, attempt]);
  if (!job) throw new HttpError(409, 'lease_inactive');
  return job;
}

const queuedClaimPredicate = `
  j.status = 'queued' AND j.attempts < j.max_attempts AND j.lane = ANY(scope.lanes)
  AND (NOT j.requires_archive_drive OR scope.archive_mounted)
  -- Idle-only jobs wait for a local worker whose owner is away; cloud runners never take them.
  AND (NOT j.idle_only OR (scope.tier = 'local' AND scope.mode = 'idle'))
  AND (j.offpeak_provider IS NULL OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS p(provider text, offpeak boolean, remaining_calls int)
    WHERE p.provider = j.offpeak_provider AND (NOT j.offpeak_only OR p.offpeak)
      AND (p.remaining_calls IS NULL OR j.provider_calls <= p.remaining_calls)
  ))
  AND (
    (scope.tier = 'local' AND j.placement_mode IN ('local', 'local_first'))
    OR (scope.tier = 'cloud' AND j.kind = ANY(scope.kinds) AND (
      j.placement_mode = 'railway'
      OR (j.placement_mode = 'local_first' AND (
        j.created_at <= statement_timestamp() - make_interval(secs => j.fallback_after_seconds)
        OR NOT EXISTS (
          SELECT 1 FROM compute_workers w
          WHERE w.status = 'online' AND w.capabilities_json->>'tier' = 'local' AND w.mode <> 'paused'
            AND w.last_seen_at > statement_timestamp() - interval '60 seconds'
            AND (w.capabilities_json->'lanes') ? j.lane
        )
      ))
    ))
  )
`;

export class Queue {
  constructor(
    private readonly pool: Pool,
    private readonly offpeakPolicy: OffpeakPolicy = {},
    private readonly resolvePlacement: PlacementResolver = createPlacementResolver(),
  ) {}

  enqueue(input: Enqueue, verifiedClient?: PoolClient) {
    const insert = async (client: PoolClient) => {
      const placement = this.resolvePlacement(input.kind, input.lane, input.placement, input.requiresArchiveDrive);
      const { rows: [job] } = await client.query<Job>(`
        INSERT INTO compute_jobs (kind, lane, requires_archive_drive, priority, offpeak_only,
          offpeak_provider, payload_json, input_keys_json, max_attempts, provider_calls, placement_mode, fallback_after_seconds,
          idle_only)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *
      `, [input.kind, input.lane, input.requiresArchiveDrive ?? null, input.priority, input.offpeakOnly,
        input.offpeakProvider ?? null, JSON.stringify(input.payload), JSON.stringify(input.inputs.map(({ objectKey }) => objectKey)),
        input.maxAttempts, input.providerCalls, placement.mode,
        placement.mode === 'local_first' ? placement.fallbackAfterSeconds : null, input.idleOnly]);
      await saveArtifacts(client, job!.id, 'input', input.inputs);
      return job!;
    };
    return verifiedClient ? insert(verifiedClient) : transaction(this.pool, insert);
  }

  async recordDisposition(id: string, disposition: 'approved' | 'published') {
    const result = await this.pool.query(`
      UPDATE compute_jobs SET
        approved_at = CASE WHEN $2 = 'approved' THEN coalesce(approved_at, clock_timestamp()) ELSE approved_at END,
        published_at = CASE WHEN $2 = 'published' THEN coalesce(published_at, clock_timestamp()) ELSE published_at END
      WHERE id = $1 AND status = 'completed'
    `, [id, disposition]);
    if (!result.rowCount) throw new HttpError(409, 'job_not_completed');
  }

  async inspect(id: string) {
    const { rows: [record] } = await this.pool.query<{ job: Omit<Job, 'created_at' | 'updated_at' | 'lease_expires_at'> & {
      created_at: string; updated_at: string; lease_expires_at: string | null;
    }; artifacts: unknown[] }>(`
      SELECT to_jsonb(j) AS job, coalesce((
        SELECT jsonb_agg(a ORDER BY a.direction, a.object_key) FROM compute_artifacts a WHERE a.job_id = j.id
      ), '[]'::jsonb) AS artifacts FROM compute_jobs j WHERE j.id = $1
    `, [id]);
    return record ?? null;
  }

  claim(worker: Worker, request: Claim) {
    return transaction(this.pool, async (client) => {
      await touchWorker(client, worker, request.mode);
      const open = request.openLanes.filter((lane) => worker.lanes.includes(lane));
      if (request.mode === 'paused' || !open.length) return null;
      const admissions = await claimAdmissions(client, this.offpeakPolicy);
      const cloud = worker.tier === 'cloud';
      const { rows: [job] } = await client.query<Job & { input_artifacts: Artifact[]; offpeak_authorized: boolean }>(`
        WITH eligible AS (
          SELECT j.id FROM compute_jobs j
          CROSS JOIN (VALUES ($2::text[], $3::boolean, $4::text, $5::text[], $7::text))
            AS scope(lanes, archive_mounted, tier, kinds, mode)
          WHERE ${queuedClaimPredicate}
          ORDER BY j.priority DESC, j.created_at, j.id
          LIMIT 1 FOR UPDATE OF j SKIP LOCKED
        )
        UPDATE compute_jobs j SET status = 'running', worker_id = $6,
          lease_expires_at = clock_timestamp() + interval '90 seconds', attempts = attempts + 1,
          error_summary = NULL, updated_at = clock_timestamp()
        FROM eligible WHERE j.id = eligible.id RETURNING j.*, j.offpeak_only AS offpeak_authorized, coalesce((
          SELECT jsonb_agg(jsonb_build_object('objectKey', a.object_key, 'sha256', a.sha256,
            'bytes', a.bytes, 'retention', a.retention) ORDER BY a.object_key)
          FROM compute_artifacts a WHERE a.job_id = j.id AND a.direction = 'input' AND a.deleted_at IS NULL
        ), '[]'::jsonb) AS input_artifacts
      `, [
        JSON.stringify(admissions), open, !cloud && request.archiveDriveMounted, worker.tier ?? 'local',
        cloud ? worker.kinds : [], worker.id, request.mode,
      ]);
      if (job) await recordProviderClaim(client, job);
      return job ?? null;
    });
  }

  wakeableKinds(workers: readonly CloudWorker[]): Promise<WakeableKind[]> {
    if (!workers.length) return Promise.resolve([]);
    const scopes = workers.map(({ id, lanes, kinds }) => ({
      worker_id: id, lanes, kinds, tier: 'cloud', archive_mounted: false,
    }));
    return transaction(this.pool, async (client) => {
      const admissions = await claimAdmissions(client, this.offpeakPolicy);
      const { rows } = await client.query<WakeableKind>(`
        SELECT DISTINCT scope.worker_id AS "workerId", j.kind
        FROM jsonb_to_recordset($2::jsonb)
          AS scope(worker_id text, lanes text[], kinds text[], tier text, archive_mounted boolean, mode text)
        JOIN compute_jobs j ON ${queuedClaimPredicate}
        WHERE NOT EXISTS (
          SELECT 1 FROM compute_workers w WHERE w.id = scope.worker_id AND w.status <> 'online'
        )
        -- A runner holding a live lease is mid-drain and claims again when it finishes.
        AND NOT EXISTS (
          SELECT 1 FROM compute_jobs r WHERE r.worker_id = scope.worker_id
            AND r.status = 'running' AND r.lease_expires_at > clock_timestamp()
        )
        ORDER BY "workerId", j.kind
      `, [JSON.stringify(admissions), JSON.stringify(scopes)]);
      return rows;
    });
  }

  heartbeat(worker: Worker, request: Heartbeat) {
    return transaction(this.pool, async (client) => {
      await touchWorker(client, worker, request.mode);
      const ids = request.leases.map(({ jobId }) => jobId);
      const attempts = request.leases.map(({ attempt }) => attempt);
      await client.query(`
        SELECT id FROM compute_jobs WHERE id = ANY($1::uuid[]) AND worker_id = $2 ORDER BY id FOR UPDATE
      `, [ids, worker.id]);
      const { rows } = await client.query<{ id: string }>(`
        UPDATE compute_jobs j SET lease_expires_at = clock_timestamp() + interval '90 seconds', updated_at = clock_timestamp()
        FROM unnest($1::uuid[], $2::integer[]) AS leases(id, attempt)
        WHERE j.id = leases.id AND j.attempts = leases.attempt AND j.worker_id = $3
          AND j.status = 'running' AND j.lease_expires_at > clock_timestamp()
        RETURNING j.id
      `, [ids, attempts, worker.id]);
      return rows.map(({ id }) => id);
    });
  }

  complete(worker: Worker, id: string, result: Completion) {
    return transaction(this.pool, async (client) => {
      const lease = await requireActiveLease(client, worker, id, result.attempt, true);
      const { rows: [job] } = await client.query<Job>(`
        UPDATE compute_jobs SET status = $2, lease_expires_at = NULL,
          output_keys_json = $3, metrics_json = $4, error_summary = $5, updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *
      `, [id, result.status, JSON.stringify(result.outputs.map(({ objectKey }) => objectKey)),
        JSON.stringify(result.metrics), result.errorSummary ?? null]);
      await saveArtifacts(client, id, 'output', result.outputs);
      await saveArchives(client, lease, result);
      if (lease.offpeak_provider !== null) {
        await client.query(`
          UPDATE compute_provider_claims SET finished_at = clock_timestamp()
          WHERE job_id = $1 AND attempt = $2
        `, [id, result.attempt]);
      }
      return job!;
    });
  }

  async sweep() {
    const { rows } = await this.pool.query<{ status: JobStatus }>(`
      WITH expired AS (
        SELECT id FROM compute_jobs WHERE status = 'running' AND lease_expires_at < now()
        ORDER BY lease_expires_at, id LIMIT 256 FOR UPDATE SKIP LOCKED
      ), changed AS (
        UPDATE compute_jobs j SET
          status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
          error_summary = CASE WHEN attempts < max_attempts THEN NULL ELSE 'lease_expired_max_attempts' END,
          worker_id = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
        FROM expired WHERE j.id = expired.id RETURNING j.id, j.attempts, j.status
      ), released AS (
        UPDATE compute_provider_claims c SET finished_at = clock_timestamp()
        FROM changed j WHERE c.job_id = j.id AND c.attempt = j.attempts
      )
      SELECT status FROM changed
    `);
    const requeued = rows.filter(({ status }) => status === 'queued').length;
    return { requeued, failed: rows.length - requeued };
  }
}
