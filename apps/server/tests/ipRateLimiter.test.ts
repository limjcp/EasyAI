import { describe, expect, it } from 'vitest';
import { createIpRateLimiter } from '../src/rateLimit/ipRateLimiter.js';

/**
 * Unit tests for the shared in-memory IP limiter. `now` is injected, so no
 * test waits on a real clock.
 */
describe('createIpRateLimiter', () => {
  it('allows the first N requests and denies the N+1th', () => {
    const limiter = createIpRateLimiter({ maxRequests: 3, windowMs: 60_000 });

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.1', 0)).toBe(false);
    // Denied attempts do not consume further budget; another address is
    // tracked separately.
    expect(limiter.check('203.0.113.2', 0)).toBe(true);
  });

  it('clears every bucket on reset', () => {
    const limiter = createIpRateLimiter({ maxRequests: 1, windowMs: 60_000 });

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.1', 0)).toBe(false);

    limiter.reset();

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
  });

  it('allows the address again once its window expires', () => {
    const limiter = createIpRateLimiter({ maxRequests: 2, windowMs: 1_000 });

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.1', 500)).toBe(true);
    expect(limiter.check('203.0.113.1', 999)).toBe(false);
    expect(limiter.check('203.0.113.1', 1_000)).toBe(true);
    expect(limiter.check('203.0.113.1', 1_001)).toBe(true);
    expect(limiter.check('203.0.113.1', 1_002)).toBe(false);
  });

  it('refuses a new address when maxEntries is full', () => {
    const limiter = createIpRateLimiter({
      maxRequests: 1,
      windowMs: 60_000,
      maxEntries: 2,
    });

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.2', 0)).toBe(true);
    // The map is at its hard cap: an unseen address fails closed.
    expect(limiter.check('203.0.113.3', 0)).toBe(false);
    // Known addresses keep their existing window.
    expect(limiter.check('203.0.113.1', 0)).toBe(false);
  });

  it('sweeps expired buckets before enforcing the cap', () => {
    const limiter = createIpRateLimiter({
      maxRequests: 1,
      windowMs: 1_000,
      maxEntries: 2,
    });

    expect(limiter.check('203.0.113.1', 0)).toBe(true);
    expect(limiter.check('203.0.113.2', 0)).toBe(true);
    expect(limiter.check('203.0.113.3', 500)).toBe(false);

    // Past the sweep interval (min(windowMs, 60s)) both buckets are expired
    // and collected, so a previously unseen address is admitted again.
    expect(limiter.check('203.0.113.3', 2_000)).toBe(true);
    expect(limiter.check('203.0.113.4', 2_000)).toBe(true);
    expect(limiter.check('203.0.113.5', 2_000)).toBe(false);
  });

  it('rejects invalid configuration', () => {
    expect(() =>
      createIpRateLimiter({ maxRequests: 0, windowMs: 1_000 }),
    ).toThrow(RangeError);
    expect(() =>
      createIpRateLimiter({ maxRequests: 1, windowMs: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      createIpRateLimiter({ maxRequests: 1, windowMs: 1_000, maxEntries: 0 }),
    ).toThrow(RangeError);
  });
});
