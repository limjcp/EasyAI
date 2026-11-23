-- Reusable wallet-recovery codes. The raw `krc_` code is shown once at
-- registration and stored by the worker app; only its peppered hash lives here.
CREATE TABLE IF NOT EXISTS worker_recovery_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id UUID NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  code_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS worker_recovery_codes_code_hash_unique
  ON worker_recovery_codes (code_hash);

CREATE INDEX IF NOT EXISTS worker_recovery_codes_worker_idx
  ON worker_recovery_codes (worker_id, revoked_at);
