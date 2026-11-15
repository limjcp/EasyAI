import { createIpRateLimiter } from '../rateLimit/ipRateLimiter.js';

/**
 * In-memory per-IP rate limit for public worker enrollment-token issuance.
 *
 * This is a cheap brake on token farming, not a distributed quota: counters
 * live in the process and reset on restart. Issuance has no Redis dependency
 * so an abusive request never reaches Postgres, and no IP is ever logged.
 * Buckets are swept lazily and capped so IPv6 rotation cannot exhaust memory.
 */
const limiter = createIpRateLimiter({
  maxRequests: 3,
  windowMs: 3_600_000,
});

/**
 * Records one issuance attempt for `ip` and reports whether it is allowed.
 * The first three requests in a one-hour window are allowed; the fourth is not.
 */
export function checkWorkerEnrollRateLimit(
  ip: string,
  now = Date.now(),
): boolean {
  return limiter.check(ip, now);
}

/** Test/ops hook: clears every per-IP window. */
export function resetWorkerEnrollRateLimit(): void {
  limiter.reset();
}
