ALTER TABLE compute_jobs
  ADD COLUMN placement_mode text NOT NULL DEFAULT 'local'
    CHECK (placement_mode IN ('local', 'local_first', 'railway')),
  ADD COLUMN fallback_after_seconds integer CHECK (fallback_after_seconds BETWEEN 30 AND 86400),
  ADD CHECK (placement_mode = 'local_first' OR fallback_after_seconds IS NULL),
  ADD CHECK (lane <> 'native_media' OR placement_mode = 'local');

CREATE INDEX compute_jobs_placement_claim ON compute_jobs (status, placement_mode, kind)
  WHERE status = 'queued';
