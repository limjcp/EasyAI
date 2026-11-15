-- 0006_worker_enroll_tokens.sql — public worker enrollment tokens (public
-- worker beta, Task 1).
--
-- Design notes:
--   * Only the peppered SHA-256 hash of a token is stored. The raw token is
--     returned once to the client and never persisted or logged.
--   * `token_prefix` is the first 12 characters (the `enr_` namespace plus 8
--     base62 characters) so operators can identify a token without holding the
--     secret.
--   * Public tokens are single-use and expire 30 minutes after issuance:
--     `consumed_at`/`consumed_worker_id` record redemption, and the expiry
--     index supports cleanup and validation scans.
--   * `consumed_worker_id` references the worker created in the same
--     transaction as consumption.

CREATE TABLE IF NOT EXISTS worker_enroll_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_worker_id UUID REFERENCES workers(id)
);

CREATE INDEX IF NOT EXISTS worker_enroll_tokens_expiry_idx
  ON worker_enroll_tokens (expires_at);
