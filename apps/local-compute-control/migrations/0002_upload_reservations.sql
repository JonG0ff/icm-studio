CREATE TABLE compute_upload_reservations (
  object_key text PRIMARY KEY,
  job_id uuid REFERENCES compute_jobs(id),
  attempt integer CHECK (attempt BETWEEN 1 AND 10),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes BETWEEN 0 AND 5000000000),
  retention text NOT NULL CHECK (retention IN ('ephemeral', 'retained')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((job_id IS NULL AND attempt IS NULL AND object_key LIKE 'compute-inputs/%') OR
         (job_id IS NOT NULL AND attempt IS NOT NULL AND object_key LIKE 'compute-jobs/%'))
);

CREATE INDEX compute_upload_reservations_attempt ON compute_upload_reservations (job_id, attempt);
