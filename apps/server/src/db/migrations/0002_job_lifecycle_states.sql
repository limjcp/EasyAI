-- Task 7 lifecycle states. The Task 2 constraint enumerated the design-level
-- job states, but the Task 7 brief requires the explicit vertical-slice states
-- PENDING -> RESERVED -> ASSIGNED -> READY -> STREAMING -> COMPLETED.
-- Existing statuses are retained for backward compatibility with the design.
ALTER TABLE inference_jobs
  DROP CONSTRAINT IF EXISTS inference_jobs_status_check;

ALTER TABLE inference_jobs
  ADD CONSTRAINT inference_jobs_status_check
  CHECK (status IN (
    'QUEUED',
    'PLANNING',
    'RESERVING',
    'PREPARING',
    'RUNNING',
    'COMPLETED',
    'RECOVERING',
    'REPLANNING',
    'FAILED',
    'CANCELLED',
    'EXPIRED',
    'PENDING',
    'RESERVED',
    'ASSIGNED',
    'READY',
    'STREAMING'
  ));
