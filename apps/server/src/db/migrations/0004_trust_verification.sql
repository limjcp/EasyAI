-- 0004_trust_verification.sql — verification jobs and reputation columns
-- (trust-verification slice, C1).
--
-- Design notes:
--   * `inference_jobs.purpose` distinguishes user traffic from sampled
--     re-execution (shadow verification work). Defaults to 'user' so existing
--     rows and inserts are unchanged.
--   * `verification_jobs` records one verdict per source job; the unique
--     `source_job_id` enforces that a job is never verified twice.
--   * `worker_reputation.worker_id` was created without a delete action, which
--     blocks worker deletion. It is re-created with ON DELETE CASCADE so a
--     deleted worker cannot leave a dangling reputation row.
--   * Workers may predate reputation-row creation at registration; the
--     backfill gives every current worker a row.

ALTER TABLE inference_jobs
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS verification_of_job_id UUID;

ALTER TABLE inference_jobs
  DROP CONSTRAINT IF EXISTS inference_jobs_purpose_check;

ALTER TABLE inference_jobs
  ADD CONSTRAINT inference_jobs_purpose_check
  CHECK (purpose IN ('user', 'verification'));

ALTER TABLE inference_jobs
  DROP CONSTRAINT IF EXISTS inference_jobs_verification_of_job_id_fkey;

ALTER TABLE inference_jobs
  ADD CONSTRAINT inference_jobs_verification_of_job_id_fkey
  FOREIGN KEY (verification_of_job_id) REFERENCES inference_jobs (id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS verification_jobs (
  id UUID PRIMARY KEY,
  source_job_id UUID NOT NULL UNIQUE
    REFERENCES inference_jobs (id) ON DELETE CASCADE,
  shadow_job_id UUID
    REFERENCES inference_jobs (id) ON DELETE SET NULL,
  source_assignment_id UUID
    REFERENCES job_assignments (id) ON DELETE SET NULL,
  worker_id UUID NOT NULL
    REFERENCES workers (id) ON DELETE CASCADE,
  verdict TEXT NOT NULL DEFAULT 'PENDING',
  reason TEXT,
  agreement DOUBLE PRECISION,
  token_count_ratio DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT verification_jobs_verdict_check
    CHECK (verdict IN ('PENDING', 'MATCH', 'MISMATCH', 'INCONCLUSIVE'))
);

-- Align databases that briefly carried a generated id default with the schema
-- mirror, which requires callers to supply the UUID (like other service-issued
-- identifiers in this codebase).
ALTER TABLE verification_jobs
  ALTER COLUMN id DROP DEFAULT;

CREATE INDEX IF NOT EXISTS verification_jobs_verdict_created_idx
  ON verification_jobs (verdict, created_at);

CREATE INDEX IF NOT EXISTS verification_jobs_worker_completed_idx
  ON verification_jobs (worker_id, completed_at);

ALTER TABLE worker_reputation
  ADD COLUMN IF NOT EXISTS verification_matches BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS verification_mismatches BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS quarantine_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;

INSERT INTO worker_reputation (worker_id)
SELECT id FROM workers
ON CONFLICT (worker_id) DO NOTHING;

ALTER TABLE worker_reputation
  DROP CONSTRAINT IF EXISTS worker_reputation_worker_id_fkey;

ALTER TABLE worker_reputation
  ADD CONSTRAINT worker_reputation_worker_id_fkey
  FOREIGN KEY (worker_id) REFERENCES workers (id) ON DELETE CASCADE;
