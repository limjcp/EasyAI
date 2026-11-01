/**
 * Ephemeral prompt hand-off for worker-executed jobs (worker-execution plan,
 * Task 2).
 *
 * The prompt is the one piece of job input that must not live in Postgres and
 * must not be logged. The gateway (Task 3) writes it to Redis after successful
 * submission; the accept endpoint reads it once and returns it in the accept
 * response; the gateway deletes it when the job settles.
 */

import { getRedis } from '../redis/client.js';
import { promptHoldKey } from '../redis/keys.js';

/**
 * Writes `prompt` under the job's hold key with a TTL. Callers are responsible
 * for the TTL policy (Task 3 uses 120 s); validation here keeps a bad TTL from
 * creating an immortal payload.
 */
export async function writePromptHold(
  jobId: string,
  prompt: string,
  ttlSeconds: number,
): Promise<void> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new TypeError('ttlSeconds must be a positive integer');
  }
  const redis = await getRedis();
  await redis.setWithTtl(promptHoldKey(jobId), prompt, ttlSeconds);
}

/**
 * Reads the job's prompt hold, or `null` when it is absent/expired. The value
 * is execution payload: callers must never log it or persist it.
 */
export async function readPromptHold(jobId: string): Promise<string | null> {
  const redis = await getRedis();
  return redis.get(promptHoldKey(jobId));
}
