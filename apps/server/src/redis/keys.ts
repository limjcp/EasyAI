/**
 * Redis key names for ephemeral worker state. These names are a cross-task
 * contract consumed by the scheduler (Task 6) and jobs (Task 7); changing a
 * key is a protocol change, not a refactor.
 */

/** Heartbeat freshness window required by the scheduler (<15s freshness). */
export const HEARTBEAT_TTL_SECONDS = 30;

/** Latest raw capacity snapshot, refreshed with every heartbeat. */
export const CAPACITY_TTL_SECONDS = 30;

export function hbKey(workerId: string): string {
  return `worker:heartbeat:${workerId}`;
}

export function capacityKey(workerId: string): string {
  return `worker:capacity:${workerId}`;
}

export function leaseKey(assignmentId: string): string {
  return `lease:${assignmentId}`;
}

export function cancelKey(jobId: string): string {
  return `job:cancel:${jobId}`;
}

/**
 * Redis Stream carrying worker-produced token chunks for one assignment
 * stage. Entries are execution payload (never logged); readers resume from
 * the last seen id.
 */
export function tokensKey(assignmentId: string): string {
  return `job:tokens:${assignmentId}`;
}

/**
 * Ephemeral hold for the one prompt a worker needs at accept time. The value
 * is execution payload: it is never logged and never persisted to Postgres.
 * It is encrypted at rest (`PROMPT_ENCRYPTION_KEY`) when configured; legacy
 * plaintext values remain readable during a rolling upgrade. The gateway write
 * path (Task 3) sets it after submission and deletes it when the job settles.
 */
export function promptHoldKey(jobId: string): string {
  return `job:prompt:${jobId}`;
}
