import { afterAll, describe, expect, it, vi } from 'vitest';

const dbMocks = vi.hoisted(() => ({ selectCalls: 0 }));

vi.mock('../src/db/client.js', () => ({
  db: {
    select: () => {
      dbMocks.selectCalls += 1;
      throw new Error('postgres unavailable');
    },
  },
  closeDb: async () => undefined,
}));

vi.mock('../src/redis/client.js', () => ({
  getRedis: async () => ({ ping: async () => 'PONG' }),
  getStreamReader: async () => ({ ping: async () => 'PONG' }),
  closeRedis: async () => undefined,
  closeStreamReader: async () => undefined,
  isUsingMemoryRedis: () => false,
}));

import { buildApp } from '../src/app.js';
import { loadPublicStatus } from '../src/status/publicStatus.js';

const UNAVAILABLE_BODY = {
  status: 'unknown',
  staleAfterSeconds: 30,
  workers: { active: 0, total: 0 },
  models: [],
  jobs24h: 0,
  tokens24h: 0,
  p50TtftMs: null,
  components: {
    gateway: 'operational',
    scheduler: 'unknown',
    workerNetwork: 'unknown',
  },
} as const;

afterAll(() => {
  vi.restoreAllMocks();
});

describe('public status Postgres failure path', () => {
  it('returns the documented zeroed 503 body from the loader', async () => {
    const now = new Date('2026-11-09T12:00:00.000Z');
    const result = await loadPublicStatus(now);

    expect(result.httpStatus).toBe(503);
    expect(result.body).toEqual({
      ...UNAVAILABLE_BODY,
      generatedAt: now.toISOString(),
    });
  });

  it('returns the same 503 body from the route with no-store and no ETag', async () => {
    const app = buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/public/status' });

      expect(res.statusCode).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers.etag).toBeUndefined();
      expect(res.json()).toEqual({
        ...UNAVAILABLE_BODY,
        generatedAt: expect.any(String),
      });
    } finally {
      await app.close();
    }
  });
});

describe('public status module cache', () => {
  it('serves within 30 s, bypasses when now is supplied, and expires after 30 s', async () => {
    // Warm the cache. The exact previous test order is irrelevant: a warm cache
    // from the route test or this call both give a stable baseline.
    await loadPublicStatus();
    const warmedAt = dbMocks.selectCalls;
    expect(warmedAt).toBeGreaterThan(0);

    const cachedHit = await loadPublicStatus();
    expect(cachedHit.httpStatus).toBe(503);
    expect(dbMocks.selectCalls).toBe(warmedAt);

    const bypass = await loadPublicStatus(new Date());
    expect(bypass.httpStatus).toBe(503);
    expect(dbMocks.selectCalls).toBe(warmedAt + 1);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 30_001);
    try {
      const expired = await loadPublicStatus();
      expect(expired.httpStatus).toBe(503);
      expect(dbMocks.selectCalls).toBe(warmedAt + 2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not populate the cache when now is supplied', async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 120_000);
    try {
      const beforeBypass = dbMocks.selectCalls;
      await loadPublicStatus(new Date());
      const afterBypass = dbMocks.selectCalls;
      expect(afterBypass).toBeGreaterThan(beforeBypass);

      // Any pre-existing cache fill is stale at the mocked time. If the bypass
      // call had written the cache, this would be a hit (no new select).
      await loadPublicStatus();
      expect(dbMocks.selectCalls).toBeGreaterThan(afterBypass);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
