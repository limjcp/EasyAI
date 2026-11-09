import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { closeDb, db } from '../src/db/client.js';
import {
  inferenceJobs,
  jobMetrics,
  workerReputation,
  workers,
} from '../src/db/schema.js';
import {
  executeJob,
  submitJob,
  timeToFirstTokenMs,
} from '../src/jobs/service.js';
import { closeRedis } from '../src/redis/client.js';
import {
  ACTIVE_WORKER_WINDOW_MS,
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
        tokens24h: 0,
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

      // TTFT starts at request acceptance, so a queue delay before executeJob
      // must be included. The old startedAt base would report near zero.
      await db
        .update(inferenceJobs)
        .set({ createdAt: new Date(Date.now() - 5_000) })
        .where(eq(inferenceJobs.id, submitted.jobId));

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
      expect(ttft[0]!.value).toBeGreaterThanOrEqual(4_000);
      expect(ttft[0]!.value).toBeLessThan(60_000);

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

describe('public status C1 exclusions', () => {
  it('excludes a worker whose heartbeat is stale', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      await db
        .update(workers)
        .set({
          lastSeenAt: new Date(
            Date.now() - ACTIVE_WORKER_WINDOW_MS - 1_000,
          ),
        })
        .where(eq(workers.id, scenario.workerIds[0]!));

      const snapshot = await loadPublicStatus(new Date());
      expect(
        snapshot.body.models.some(
          (model) => model.key === scenario.modelKey,
        ),
      ).toBe(false);
    } finally {
      await scenario.cleanup();
    }
  });

  it('excludes a quarantined worker with a fresh heartbeat', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      await db.insert(workerReputation).values({
        workerId: scenario.workerIds[0]!,
        quarantinedAt: new Date(),
      });

      const snapshot = await loadPublicStatus(new Date());
      expect(
        snapshot.body.models.some(
          (model) => model.key === scenario.modelKey,
        ),
      ).toBe(false);
    } finally {
      await scenario.cleanup();
    }
  });

  it('omits an active model that has zero active workers', async () => {
    const scenario = await createJobsScenario({
      workerCount: 0,
      stageCount: 1,
    });
    try {
      const snapshot = await loadPublicStatus(new Date());
      expect(
        snapshot.body.models.some(
          (model) => model.key === scenario.modelKey,
        ),
      ).toBe(false);
    } finally {
      await scenario.cleanup();
    }
  });

  it('excludes verification jobs from jobs24h, tokens24h, and p50 TTFT', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const before = (await loadPublicStatus(new Date())).body;
      const now = new Date();
      const jobBase = {
        userId: scenario.userId,
        modelId: scenario.modelId,
        status: 'COMPLETED',
        createdAt: now,
        completedAt: now,
      } as const;

      const userJobs = await db
        .insert(inferenceJobs)
        .values(
          Array.from({ length: 3 }, () => ({
            ...jobBase,
            purpose: 'user',
          })),
        )
        .returning({ id: inferenceJobs.id });
      const verificationJobs = await db
        .insert(inferenceJobs)
        .values(
          Array.from({ length: 50 }, () => ({
            ...jobBase,
            purpose: 'verification',
          })),
        )
        .returning({ id: inferenceJobs.id });
      for (const job of [...userJobs, ...verificationJobs]) {
        scenario.trackJob(job.id);
      }

      await db.insert(jobMetrics).values([
        ...userJobs.flatMap((job) => [
          {
            jobId: job.id,
            metricName: 'output_tokens',
            metricValue: 10,
            unit: 'tokens',
            observedAt: now,
          },
          {
            jobId: job.id,
            metricName: 'time_to_first_token_ms',
            metricValue: 100,
            unit: 'ms',
            observedAt: now,
          },
        ]),
        ...verificationJobs.flatMap((job) => [
          {
            jobId: job.id,
            metricName: 'output_tokens',
            metricValue: 10_000_000,
            unit: 'tokens',
            observedAt: now,
          },
          {
            jobId: job.id,
            metricName: 'time_to_first_token_ms',
            metricValue: 10_000_000,
            unit: 'ms',
            observedAt: now,
          },
        ]),
      ]);

      const after = (await loadPublicStatus(new Date())).body;

      // The aggregate is global and this suite shares a dev database, so a
      // concurrent cleanup can remove an unrelated job between snapshots.
      // Assert our three user jobs are present in the absolute count, and use
      // the delta only as the upper-bound proof that the fifty verification
      // shadows were excluded.
      expect(after.jobs24h).toBeGreaterThanOrEqual(3);
      const jobsDelta = after.jobs24h - before.jobs24h;
      expect(jobsDelta).toBeLessThan(50);

      // User jobs add 30 output tokens; verification adds 500,000,000.
      const tokensDelta =
        (after.tokens24h ?? 0) - (before.tokens24h ?? 0);
      expect(tokensDelta).toBeGreaterThanOrEqual(30);
      expect(tokensDelta).toBeLessThan(100_000_000);

      // Fifty 10,000,000 ms samples would move the median far outside this.
      expect(after.p50TtftMs).not.toBeNull();
      expect(after.p50TtftMs ?? Number.POSITIVE_INFINITY).toBeLessThan(
        1_000_000,
      );

      const model = after.models.find(
        (entry) => entry.key === scenario.modelKey,
      );
      expect(model).toBeDefined();
      expect(model!.p50TtftMs).toBe(100);
    } finally {
      await scenario.cleanup();
    }
  });
});
