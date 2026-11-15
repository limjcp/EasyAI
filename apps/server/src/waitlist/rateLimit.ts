import { createIpRateLimiter } from '../rateLimit/ipRateLimiter.js';

/**
 * In-memory per-IP rate limit for the public waitlist endpoint.
 *
 * This is a cheap bot brake, not a distributed quota: counters live in the
 * process and reset on restart. The waitlist has no Redis dependency, so an
 * in-memory map keeps a malformed or abusive request from touching Postgres.
 * Buckets are swept lazily and capped so IPv6 rotation cannot exhaust memory.
 */
const limiter = createIpRateLimiter({
  maxRequests: 3,
  windowMs: 3_600_000,
});

/**
 * Records one request for `ip` and reports whether it is allowed.
 * The first three requests in a one-hour window are allowed; the fourth is not.
 */
export function checkWaitlistRateLimit(
  ip: string,
  now = Date.now(),
): boolean {
  return limiter.check(ip, now);
}

/** Test/ops hook: clears every per-IP window. */
export function resetWaitlistRateLimit(): void {
  limiter.reset();
}
