import type { PoolClient } from 'pg';
import { inProviderWindow, type OffpeakPolicy } from './offpeak.js';

type Admission = { provider: string; offpeak: boolean; remaining_calls: number | null };

export async function claimAdmissions(client: PoolClient, policy: OffpeakPolicy): Promise<Admission[]> {
  const providers = Object.entries(policy);
  if (!providers.length) return [];

  // Serialize policy admission across replicas and workers. Use a separate statement so a waiter
  // reads budget and job state committed by the previous claim.
  await client.query('SELECT pg_advisory_xact_lock(7605300103)');
  const { rows: [sample] } = await client.query<{ checked_at: Date }>('SELECT clock_timestamp() AS checked_at');
  const at = sample!.checked_at;
  const metered: Admission[] = [];
  const subscriptions = [];
  for (const [provider, config] of providers) {
    if (config.billing_mode === 'metered_offpeak') {
      metered.push({ provider, offpeak: inProviderWindow(config, at), remaining_calls: null });
    } else {
      subscriptions.push({ provider, ...config });
    }
  }
  if (!subscriptions.length) return metered;

  const { rows } = await client.query<Admission>(`
    SELECT s.provider, true AS offpeak, greatest(0, s.max_calls - (
      SELECT coalesce(sum(c.calls), 0)
      FROM compute_provider_claims c
      WHERE c.provider = s.provider AND (
        c.finished_at IS NULL OR c.finished_at > $2::timestamptz - make_interval(secs => s.rolling_window_seconds)
      )
    ))::int AS remaining_calls
    FROM jsonb_to_recordset($1::jsonb) AS s(provider text, max_concurrent int, max_calls int, rolling_window_seconds int)
    WHERE (SELECT count(*) FROM compute_jobs j
      WHERE j.offpeak_provider = s.provider AND j.status = 'running' AND j.lease_expires_at > $2
    ) < s.max_concurrent
  `, [JSON.stringify(subscriptions), at]);
  return [...metered, ...rows];
}

export async function recordProviderClaim(client: PoolClient, job: {
  id: string;
  attempts: number;
  offpeak_provider: string | null;
  provider_calls: number;
}) {
  if (job.offpeak_provider === null) return;
  await client.query(`
    INSERT INTO compute_provider_claims (job_id, attempt, provider, calls) VALUES ($1, $2, $3, $4)
  `, [job.id, job.attempts, job.offpeak_provider, job.provider_calls]);
}
