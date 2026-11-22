-- 0007_worker_chat.sql — free daily worker chat allowance (worker chat slice).
--
-- Design notes:
--   * `worker_chat_usage` is one row per worker per UTC day. It stores only a
--     request counter (no prompt, response, or conversation content).
--   * The counter is durable, unlike Redis, so a restart or deploy cannot reset
--     the daily allowance or make instances disagree.
--   * `purpose = 'worker_chat'` marks non-billable jobs created by the worker
--     chat endpoint. Existing purposes keep their exact meaning; the named
--     constraint is re-created with all three values.

ALTER TABLE inference_jobs
  DROP CONSTRAINT IF EXISTS inference_jobs_purpose_check;

ALTER TABLE inference_jobs
  ADD CONSTRAINT inference_jobs_purpose_check
  CHECK (purpose IN ('user', 'verification', 'worker_chat'));

CREATE TABLE IF NOT EXISTS worker_chat_usage (
  worker_id UUID NOT NULL REFERENCES workers (id) ON DELETE CASCADE,
  usage_day DATE NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (worker_id, usage_day)
);
