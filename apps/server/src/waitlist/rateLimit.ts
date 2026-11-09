/**
 * In-memory per-IP rate limit for the public waitlist endpoint.
 *
 * This is a cheap bot brake, not a distributed quota: counters live in the
 * process and reset on restart. The waitlist has no Redis dependency, so an
 * in-memory map keeps a malformed or abusive request from touching Postgres.
 */
const RATE_LIMIT_MAX_REQUESTS = 3;
const RATE_LIMIT_WINDOW_MS = 3_600_000;

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

/**
 * Records one request for `ip` and reports whether it is allowed.
 * The first three requests in a one-hour window are allowed; the fourth is not.
 */
export function checkWaitlistRateLimit(
  ip: string,
  now = Date.now(),
): boolean {
  const bucket = buckets.get(ip);
  if (bucket === undefined || now >= bucket.resetAt) {
    buckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
    return false;
  }
  bucket.count += 1;
  return true;
}

/** Test/ops hook: clears every per-IP window. */
export function resetWaitlistRateLimit(): void {
  buckets.clear();
}
