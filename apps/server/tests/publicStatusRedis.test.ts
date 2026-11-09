import { afterAll, describe, expect, it, vi } from 'vitest';

const redisMocks = vi.hoisted(() => ({
  store: {
    ping: async (): Promise<string> => {
      throw new Error('redis unavailable');
    },
    setWithTtl: async (): Promise<void> => undefined,
    del: async (): Promise<void> => undefined,
  },
}));

vi.mock('../src/redis/client.js', () => ({
  getRedis: async () => redisMocks.store,
  getStreamReader: async () => redisMocks.store,
  closeRedis: async () => undefined,
  closeStreamReader: async () => undefined,
  isUsingMemoryRedis: () => false,
}));

import { buildApp } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { createJobsScenario } from './helpers/jobsScenario.js';

afterAll(async () => {
  await closeDb();
});

describe('public status Redis failure path', () => {
  it('returns 200 degraded while Postgres capacity stays visible', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const app = buildApp();
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/v1/public/status',
        });

        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe(
          'public, max-age=30, stale-while-revalidate=30',
        );

        const body = res.json();
        // §12.2: scheduler requires Postgres AND Redis; workerNetwork only
        // requires an active worker. Redis loss alone is 200/degraded.
        expect(body.status).toBe('degraded');
        expect(body.components).toEqual({
          gateway: 'operational',
          scheduler: 'degraded',
          workerNetwork: 'operational',
        });
        expect(body.workers.active).toBeGreaterThanOrEqual(1);
        expect(body.models.some((model: { key: string }) => model.key === scenario.modelKey)).toBe(
          true,
        );
        const model = body.models.find(
          (entry: { key: string }) => entry.key === scenario.modelKey,
        );
        expect(model).toMatchObject({
          revision: 'r1',
          status: 'active',
        });
        expect(model.activeWorkers).toBeGreaterThanOrEqual(1);
        expect(res.headers.etag).toBe(
          `W/"${body.generatedAt}-${body.workers.active}-${body.models.length}"`,
        );
      } finally {
        await app.close();
      }
    } finally {
      await scenario.cleanup();
    }
  });
});
