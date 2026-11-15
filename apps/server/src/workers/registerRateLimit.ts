import { createIpRateLimiter } from '../rateLimit/ipRateLimiter.js';

/**
 * Coarse in-memory per-IP rate limit for public worker registration.
 *
 * Registration is unauthenticated and writes to Postgres, so an attacker could
 * otherwise spend pool connections on `enr_`-shaped junk at line rate. Thirty
 * requests per address per hour keeps honest retries (a mistyped or expired
 * token) working while bounding database work. Counters are process-local, the
 * check fails closed, and the address is never logged.
 */
const limiter = createIpRateLimiter({
  maxRequests: 30,
  windowMs: 3_600_000,
});

/**
 * Records one registration attempt for `ip` and reports whether it is allowed.
 * The first thirty requests in a one-hour window are allowed; the 31st is not.
 */
export function checkWorkerRegisterRateLimit(
  ip: string,
  now = Date.now(),
): boolean {
  return limiter.check(ip, now);
}

/** Test/ops hook: clears every per-IP window. */
export function resetWorkerRegisterRateLimit(): void {
  limiter.reset();
}
