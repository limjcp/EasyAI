import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, db } from '../src/db/client.js';
import { jobMetrics } from '../src/db/schema.js';
import {
  executeJob,
  submitJob,
  timeToFirstTokenMs,
} from '../src/jobs/service.js';
import { closeRedis } from '../src/redis/client.js';
import {
  deriveOverallStatus,
  loadPublicStatus,
  publicStatusUnavailable,
} from '../src/status/publicStatus.js';
import { createJobsScenario } from './helpers/jobsScenario.js';

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

describe('deriveOverallStatus', () => {
  it('is unknown when Postgres is unreachable', () => {
    expect(deriveOverallStatus({ postgresReachable: false, redisReachable: true, activeModels: 1, activeWorkers: 2 })).toBe('unknown');
  });
  it('is degraded when Redis is unreachable', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: false, activeModels: 1, activeWorkers: 2 })).toBe('degraded');
  });
  it('is degraded with zero active workers', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: true, activeModels: 0, activeWorkers: 0 })).toBe('degraded');
  });
  it('is operational only with a model and a worker', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: true, activeModels: 1, activeWorkers: 1 })).toBe('operational');
  });
});

describe('publicStatusUnavailable', () => {
  it('returns the documented 503 unknown body', () => {
    const result = publicStatusUnavailable(
      new Date('2026-11-09T12:00:00.000Z'),
    );
    expect(result).toEqual({
      httpStatus: 503,
      body: {
        status: 'unknown',
        generatedAt: '2026-11-09T12:00:00.000Z',
        staleAfterSeconds: 30,
        workers: { active: 0, total: 0 },
        models: [],
        jobs24h: 0,
        tokens24h: null,
        p50TtftMs: null,
        components: {
          gateway: 'operational',
          scheduler: 'unknown',
          workerNetwork: 'unknown',
        },
      },
    });
  });
});

describe('timeToFirstTokenMs', () => {
  it('measures elapsed milliseconds and clamps negative values to zero', () => {
    expect(timeToFirstTokenMs(1_000, 1_750)).toBe(750);
    expect(timeToFirstTokenMs(1_000, 900)).toBe(0);
  });
});

describe('time_to_first_token_ms metric', () => {
  it('is recorded once per completed job', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const submitted = await submitJob({
        userId: scenario.userId,
        model: scenario.modelKey,
        messages: [{ role: 'user', content: 'Measure the first token.' }],
        maxTokens: 32,
      });
      scenario.trackJob(submitted.jobId);

      await executeJob(submitted);

      const rows = await db
        .select({
          name: jobMetrics.metricName,
          value: jobMetrics.metricValue,
          unit: jobMetrics.unit,
        })
        .from(jobMetrics)
        .where(eq(jobMetrics.jobId, submitted.jobId));
      const ttft = rows.filter(
        (row) => row.name === 'time_to_first_token_ms',
      );
      expect(ttft).toHaveLength(1);
      expect(ttft[0]!.unit).toBe('ms');
      expect(ttft[0]!.value).toBeGreaterThanOrEqual(0);

      // The completed user job is visible in the aggregate snapshot, and the
      // model row carries both capacity and the new TTFT sample.
      const snapshot = await loadPublicStatus(new Date());
      expect(snapshot.httpStatus).toBe(200);
      expect(snapshot.body.workers.active).toBeGreaterThanOrEqual(1);
      const model = snapshot.body.models.find(
        (entry) => entry.key === scenario.modelKey,
      );
      expect(model).toBeDefined();
      expect(model!.status).toBe('active');
      expect(model!.revision).toBe('r1');
      expect(model!.activeWorkers).toBeGreaterThanOrEqual(1);
      expect(model!.p50TtftMs).not.toBeNull();
      expect(snapshot.body.jobs24h).toBeGreaterThanOrEqual(1);
      expect(snapshot.body.tokens24h).toBeGreaterThanOrEqual(5);
      expect(snapshot.body.p50TtftMs).not.toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });
});
