ALTER TABLE compute_jobs ADD COLUMN provider_calls integer NOT NULL DEFAULT 1
  CHECK (provider_calls BETWEEN 1 AND 100000);

CREATE TABLE compute_provider_claims (
  job_id uuid NOT NULL,
  attempt integer NOT NULL,
  provider text NOT NULL,
  calls integer NOT NULL CHECK (calls BETWEEN 1 AND 100000),
  finished_at timestamptz,
  PRIMARY KEY (job_id, attempt)
);

CREATE INDEX compute_provider_claims_window ON compute_provider_claims (provider, finished_at);
CREATE INDEX compute_jobs_provider_leases ON compute_jobs (offpeak_provider, lease_expires_at)
  WHERE status = 'running' AND offpeak_provider IS NOT NULL;
