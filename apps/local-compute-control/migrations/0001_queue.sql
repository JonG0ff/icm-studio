CREATE TABLE compute_workers (
  id text PRIMARY KEY,
  name text NOT NULL,
  capabilities_json jsonb NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL CHECK (mode IN ('active', 'idle', 'paused')),
  status text NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'disabled'))
);

CREATE TABLE compute_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  lane text NOT NULL CHECK (lane IN ('api_container', 'browser_container', 'native_media')),
  requires_archive_drive boolean NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'needs_review', 'failed', 'canceled')),
  priority integer NOT NULL DEFAULT 0,
  offpeak_only boolean NOT NULL DEFAULT false,
  offpeak_provider text,
  payload_json jsonb NOT NULL DEFAULT '{}',
  input_keys_json jsonb NOT NULL DEFAULT '[]',
  output_keys_json jsonb NOT NULL DEFAULT '[]',
  metrics_json jsonb NOT NULL DEFAULT '{}',
  worker_id text REFERENCES compute_workers(id),
  lease_expires_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  error_summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (attempts BETWEEN 0 AND max_attempts),
  CHECK (lane <> 'native_media' OR requires_archive_drive),
  CHECK (NOT offpeak_only OR offpeak_provider IS NOT NULL),
  CHECK ((status = 'running') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'running' OR worker_id IS NOT NULL)
);

-- PostgreSQL column defaults cannot reference the lane of the new row.
CREATE FUNCTION compute_default_archive_drive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.requires_archive_drive := coalesce(NEW.requires_archive_drive, NEW.lane = 'native_media');
  RETURN NEW;
END;
$$;
CREATE TRIGGER compute_default_archive_drive BEFORE INSERT ON compute_jobs
FOR EACH ROW EXECUTE FUNCTION compute_default_archive_drive();

CREATE INDEX compute_jobs_claim ON compute_jobs (priority DESC, created_at, id) WHERE status = 'queued';
CREATE INDEX compute_jobs_expire ON compute_jobs (lease_expires_at) WHERE status = 'running';

CREATE TABLE compute_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES compute_jobs(id),
  direction text NOT NULL CHECK (direction IN ('input', 'output')),
  object_key text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  retention text NOT NULL DEFAULT 'ephemeral' CHECK (retention IN ('ephemeral', 'retained')),
  archived_local_path text,
  deleted_at timestamptz,
  UNIQUE (job_id, direction, object_key)
);
