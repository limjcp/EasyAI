import { createIpRateLimiter } from '../rateLimit/ipRateLimiter.js';

/**
 * Public wallet recovery is unauthenticated and reads/writes Postgres. Ten
 * attempts per address per hour covers mistyped codes while bounding abuse.
 * Counters are process-local; the address is never logged.
 */
const limiter = createIpRateLimiter({
  maxRequests: 10,
  windowMs: 3_600_000,
});

export function checkWorkerRecoverRateLimit(
  ip: string,
  now = Date.now(),
): boolean {
  return limiter.check(ip, now);
}

export function resetWorkerRecoverRateLimit(): void {
  limiter.reset();
}
