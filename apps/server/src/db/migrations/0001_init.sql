-- 0001_init.sql — control-plane schema (DATABASE_SCHEMA §2 + §3)
--
-- Design notes:
--   * UUID PKs use gen_random_uuid() in SQL; services may supply UUIDv7 values
--     explicitly where ordering matters.
--   * All timestamps are TIMESTAMPTZ in UTC.
--   * models is unique on (model_key, revision) per §3. A globally unique
--     model_key would make revision rotation (new row, old row retained for
--     audit) impossible and would make the §3 composite index redundant.
--   * credit_transactions is append-only; a trigger rejects UPDATE/DELETE.
--   * job_assignments.attempt is required by the design's assignment
--     idempotency key (job_id, stage_index, attempt), even though the entity
--     list in DATABASE_SCHEMA §2 omits it.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT NOT NULL,
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_status_check CHECK (status IN ('active', 'suspended', 'deleted'))
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (email);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id),
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_hash_unique ON api_keys (key_hash);

CREATE TABLE IF NOT EXISTS workers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users (id),
  device_public_key BYTEA NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  client_version TEXT,
  protocol_version TEXT NOT NULL,
  region_code TEXT,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT workers_status_check CHECK (status IN ('active', 'inactive', 'draining', 'revoked'))
);

CREATE INDEX IF NOT EXISTS workers_status_last_seen_idx ON workers (status, last_seen_at);

CREATE TABLE IF NOT EXISTS hardware_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id UUID NOT NULL REFERENCES workers (id),
  cpu_json JSONB,
  gpu_json JSONB,
  ram_total_mb BIGINT,
  ram_available_mb BIGINT,
  backend_capabilities JSONB,
  benchmark_json JSONB,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hardware_profiles_worker_observed_idx
  ON hardware_profiles (worker_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS worker_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id UUID NOT NULL REFERENCES workers (id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  disconnect_reason TEXT,
  client_ip_prefix INET
);

CREATE TABLE IF NOT EXISTS models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  architecture TEXT NOT NULL,
  parameter_count BIGINT,
  quantization TEXT,
  license_id TEXT,
  manifest_uri TEXT,
  manifest_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT models_status_check
    CHECK (status IN ('pending', 'active', 'inactive', 'deprecated', 'revoked'))
);

CREATE UNIQUE INDEX IF NOT EXISTS models_model_key_revision_unique
  ON models (model_key, revision);

CREATE TABLE IF NOT EXISTS model_shards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id UUID NOT NULL REFERENCES models (id),
  shard_key TEXT NOT NULL,
  first_layer INTEGER NOT NULL,
  last_layer INTEGER NOT NULL,
  size_bytes BIGINT,
  sha256 TEXT NOT NULL,
  artifact_uri TEXT,
  metadata JSONB,
  CONSTRAINT model_shards_layer_range_check CHECK (first_layer >= 0 AND last_layer >= first_layer)
);

CREATE UNIQUE INDEX IF NOT EXISTS model_shards_model_id_shard_key_unique
  ON model_shards (model_id, shard_key);

CREATE TABLE IF NOT EXISTS execution_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id UUID NOT NULL REFERENCES models (id),
  model_revision TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  plan_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inference_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users (id),
  model_id UUID NOT NULL REFERENCES models (id),
  status TEXT NOT NULL DEFAULT 'QUEUED',
  priority INTEGER NOT NULL DEFAULT 0,
  max_input_tokens INTEGER,
  max_output_tokens INTEGER,
  deadline_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failure_code TEXT,
  usage_metrics JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT inference_jobs_status_check
    CHECK (status IN ('QUEUED', 'PLANNING', 'RESERVING', 'PREPARING', 'RUNNING', 'COMPLETED', 'RECOVERING', 'REPLANNING', 'FAILED', 'CANCELLED', 'EXPIRED'))
);

CREATE INDEX IF NOT EXISTS inference_jobs_status_priority_created_idx
  ON inference_jobs (status, priority, created_at);

CREATE TABLE IF NOT EXISTS job_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES inference_jobs (id),
  worker_id UUID NOT NULL REFERENCES workers (id),
  execution_plan_id UUID NOT NULL REFERENCES execution_plans (id),
  stage_index INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'ASSIGNED',
  accepted_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  failure_code TEXT,
  CONSTRAINT job_assignments_status_check
    CHECK (status IN ('PENDING', 'RESERVED', 'ASSIGNED', 'ACCEPTED', 'READY', 'RUNNING', 'COMPLETED', 'FAILED', 'REJECTED', 'RELEASED', 'EXPIRED'))
);

CREATE INDEX IF NOT EXISTS job_assignments_worker_status_lease_idx
  ON job_assignments (worker_id, status, lease_expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS job_assignments_job_stage_attempt_unique
  ON job_assignments (job_id, stage_index, attempt);

CREATE TABLE IF NOT EXISTS job_metrics (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id UUID NOT NULL REFERENCES inference_jobs (id),
  assignment_id UUID REFERENCES job_assignments (id),
  metric_name TEXT NOT NULL,
  metric_value DOUBLE PRECISION NOT NULL,
  unit TEXT,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_metrics_job_observed_idx
  ON job_metrics (job_id, observed_at);

CREATE TABLE IF NOT EXISTS credit_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL,
  owner_id UUID NOT NULL,
  available_units BIGINT NOT NULL DEFAULT 0,
  reserved_units BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS credit_accounts_owner_unique
  ON credit_accounts (owner_type, owner_id);

CREATE TABLE IF NOT EXISTS credit_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES credit_accounts (id),
  transaction_type TEXT NOT NULL,
  amount_units BIGINT NOT NULL,
  reference_type TEXT,
  reference_id UUID,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS credit_transactions_account_created_idx
  ON credit_transactions (account_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS credit_transactions_idempotency_key_unique
  ON credit_transactions (idempotency_key);

CREATE TABLE IF NOT EXISTS worker_reputation (
  worker_id UUID PRIMARY KEY REFERENCES workers (id),
  successful_jobs BIGINT NOT NULL DEFAULT 0,
  failed_jobs BIGINT NOT NULL DEFAULT 0,
  verified_compute_units BIGINT NOT NULL DEFAULT 0,
  rolling_uptime_seconds BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-only ledger: settled transactions are immutable. Correct errors with
-- compensating entries, never with UPDATE/DELETE.
CREATE OR REPLACE FUNCTION credit_transactions_reject_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'credit_transactions is append-only; insert a compensating transaction instead';
END;
$$;

DROP TRIGGER IF EXISTS credit_transactions_append_only ON credit_transactions;
CREATE TRIGGER credit_transactions_append_only
  BEFORE UPDATE OR DELETE ON credit_transactions
  FOR EACH ROW
  EXECUTE FUNCTION credit_transactions_reject_mutation();
