/**
 * Shared in-memory per-IP rate limiter.
 *
 * These limiters are cheap brakes on abuse, not distributed quotas: counters
 * live in the process and reset on restart. Every public endpoint that uses
 * one stays independent of Redis, so an abusive request never reaches
 * Postgres. Two memory-safety properties matter under IPv6 rotation:
 *
 * - expired buckets are swept lazily, at most once per
 *   `min(windowMs, 60_000)`, so a long window cannot pin dead entries forever;
 * - the bucket map never exceeds `maxEntries`; once full, a previously unseen
 *   address is refused (fail closed) instead of growing the map without bound.
 *
 * No caller may log the address it passes in: the limiters only ever return a
 * boolean.
 */

/** Default hard cap on tracked addresses per limiter instance. */
export const DEFAULT_MAX_ENTRIES = 10_000;

/** Sweep cadence ceiling; long windows still clean up once a minute. */
const MAX_SWEEP_INTERVAL_MS = 60_000;

export interface IpRateLimiterOptions {
  /** Requests allowed per address per window (the N+1th is denied). */
  maxRequests: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Hard cap on tracked addresses. Defaults to `DEFAULT_MAX_ENTRIES`. */
  maxEntries?: number;
}

export interface IpRateLimiter {
  /**
   * Records one attempt for `ip` and reports whether it is allowed. `now` is
   * injectable so tests never wait on a wall clock.
   */
  check(ip: string, now?: number): boolean;
  /** Test/ops hook: clears every window and restarts the sweep schedule. */
  reset(): void;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export function createIpRateLimiter({
  maxRequests,
  windowMs,
  maxEntries = DEFAULT_MAX_ENTRIES,
}: IpRateLimiterOptions): IpRateLimiter {
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new RangeError('maxRequests must be a positive integer');
  }
  if (!Number.isFinite(windowMs) || windowMs < 1) {
    throw new RangeError('windowMs must be a positive number');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive integer');
  }

  const sweepIntervalMs = Math.min(windowMs, MAX_SWEEP_INTERVAL_MS);
  const buckets = new Map<string, RateLimitBucket>();
  let nextSweepAt = 0;

  function sweepExpired(now: number): void {
    if (now < nextSweepAt) {
      return;
    }
    nextSweepAt = now + sweepIntervalMs;
    for (const [ip, bucket] of buckets) {
      if (now >= bucket.resetAt) {
        buckets.delete(ip);
      }
    }
  }

  function check(ip: string, now = Date.now()): boolean {
    sweepExpired(now);

    const bucket = buckets.get(ip);
    if (bucket === undefined) {
      // Fail closed when the map is full: refusing a new address is bounded
      // memory cost, admitting it is unbounded under IPv6 rotation. A full map
      // therefore denies unseen IPs until buckets expire, which converts
      // unbounded memory into a bounded, global 429. Accepted for the
      // single-instance beta; revisit if this limiter fronts a shared proxy.
      if (buckets.size >= maxEntries) {
        return false;
      }
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      return true;
    }

    if (now >= bucket.resetAt) {
      bucket.count = 1;
      bucket.resetAt = now + windowMs;
      return true;
    }
    if (bucket.count >= maxRequests) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  return {
    check,
    reset(): void {
      buckets.clear();
      nextSweepAt = 0;
    },
  };
}
