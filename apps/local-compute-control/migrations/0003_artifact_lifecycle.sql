ALTER TABLE compute_jobs
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN published_at timestamptz;

ALTER TABLE compute_artifacts
  ADD COLUMN archive_verified_at timestamptz,
  ADD CONSTRAINT compute_artifacts_archive_evidence
    CHECK (archive_verified_at IS NULL OR archived_local_path IS NOT NULL);

CREATE INDEX compute_artifacts_live_object ON compute_artifacts (object_key) WHERE deleted_at IS NULL;

-- Existing rows wait from migration time because their most recent presign is unknown.
ALTER TABLE compute_upload_reservations
  ADD COLUMN last_signed_at timestamptz NOT NULL DEFAULT clock_timestamp();
