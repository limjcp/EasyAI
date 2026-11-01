import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import {
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  modelShards,
  models,
  users,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import {
  JOB_DEADLINE_MS,
  JobError,
  PIPELINE_STAGE_BUDGET_FALLBACK_MS,
  STAGE_TIMEOUT_MS,
  isPipelinePlan,
  stageBudgetMs,
  submitJob,
} from '../src/jobs/service.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { hbKey, leaseKey } from '../src/redis/keys.js';
import {
  runCancelScenario,
  runDuplicateResultScenario,
  runDuplicateTransitionScenario,
  runFullLifecycleScenario,
  runInsufficientCreditsScenario,
  runLeaseExpiryScenario,
  runMidStreamCancelScenario,
  runNoCapacityScenario,
  runPiiRedactionScenario,
  runRejectReplanScenario,
  runRejectThenExecuteScenario,
  runReplanLimitScenario,
  runStageTimeoutScenario,
} from './helpers/jobsScenario.js';

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

/**
 * Pipeline fixtures. They stay local to this suite because Task 1 is the only
 * consumer; `jobsScenario.ts` keeps the single-worker scenarios untouched.
 */
const PIPELINE_RUN_ID = `${Date.now()}-${randomUUID().slice(0, 8)}`;
let pipelineSequence = 0;

type PipelineRole = 'front' | 'rpc';

interface PipelineStageFixture {
  workerGroup: PipelineRole;
  backend: string;
  llamacppBuild?: string;
  requiredVramMb?: number;
}

interface PipelineFixtureOptions {
  rpcWorkers?: number;
  frontWorkers?: number;
  stages?: PipelineStageFixture[];
  /** `null` models a manifest shard with an unknown size. */
  shardSizeBytes?: number | null;
}

interface PipelineFixture {
  userId: string;
  modelKey: string;
  modelId: string;
  planId: string;
  frontWorkerIds: string[];
  rpcWorkerIds: string[];
  cleanup(): Promise<void>;
}

const DEFAULT_PIPELINE_STAGES: PipelineStageFixture[] = [
  { workerGroup: 'rpc', backend: 'rpc', llamacppBuild: 'test-build' },
  { workerGroup: 'rpc', backend: 'rpc', llamacppBuild: 'test-build' },
  { workerGroup: 'front', backend: 'llamacpp', llamacppBuild: 'test-build' },
];

async function createPipelineFixture(
  options: PipelineFixtureOptions = {},
): Promise<PipelineFixture> {
  pipelineSequence += 1;
  const suffix = `${PIPELINE_RUN_ID}-${pipelineSequence}`;
  const stages = options.stages ?? DEFAULT_PIPELINE_STAGES;
  const userId = randomUUID();
  const modelId = randomUUID();
  const planId = randomUUID();
  const modelKey = `pp-jobs-${suffix}`;
  const frontWorkerIds: string[] = [];
  const rpcWorkerIds: string[] = [];
  const workerIds: string[] = [];
  const redisKeys: string[] = [];

  await db.insert(users).values({
    id: userId,
    email: `pp-jobs-${suffix}@test.local`,
    status: 'active',
  });
  await db.insert(models).values({
    id: modelId,
    modelKey,
    revision: 'r1',
    architecture: 'pipeline-test',
    status: 'active',
  });

  await db.insert(executionPlans).values({
    id: planId,
    modelId,
    modelRevision: 'r1',
    planHash: `pp-plan-hash-${suffix}`,
    planJson: {
      modelKey,
      revision: 'r1',
      layerCount: stages.length * 6,
      stages: stages.map((stage, stageIndex) => ({
        stageIndex,
        shardKey: `s${stageIndex}`,
        firstLayer: stageIndex * 6,
        lastLayer: stageIndex * 6 + 5,
        workerGroup: stage.workerGroup,
        backend: stage.backend,
        ...(stage.llamacppBuild === undefined
          ? {}
          : { llamacppBuild: stage.llamacppBuild }),
        requiredVramMb: stage.requiredVramMb ?? 1_000,
      })),
    },
  });

  const shardSizeBytes =
    options.shardSizeBytes === undefined
      ? 1024 ** 3
      : options.shardSizeBytes;
  await db.insert(modelShards).values(
    stages.map((_stage, stageIndex) => ({
      modelId,
      shardKey: `s${stageIndex}`,
      firstLayer: stageIndex * 6,
      lastLayer: stageIndex * 6 + 5,
      sizeBytes: shardSizeBytes,
      sha256: 'b'.repeat(64),
    })),
  );

  const redis = await getRedis();
  const addWorker = async (role: PipelineRole): Promise<string> => {
    const workerId = randomUUID();
    await db.insert(workers).values({
      id: workerId,
      ownerUserId: userId,
      devicePublicKey: Buffer.from(`pp-jobs-worker-${workerId}`, 'utf8'),
      status: 'active',
      protocolVersion: '1.0',
      lastSeenAt: new Date(),
    });
    await db.insert(hardwareProfiles).values({
      workerId,
      ramAvailableMb: 64_000,
      ramTotalMb: 64_000,
      gpuJson: { vramAvailableMb: 40_000 },
      backendCapabilities: {
        models: [modelKey],
        role,
        backend: role === 'front' ? 'llamacpp' : 'rpc',
        llamacppBuild: 'test-build',
      },
      benchmarkJson: { rttMs: 4, downMbps: 1_000, upMbps: 1_000 },
    });
    const heartbeatKey = hbKey(workerId);
    redisKeys.push(heartbeatKey);
    await redis.setWithTtl(
      heartbeatKey,
      JSON.stringify({
        workerId,
        availableRamMb: 64_000,
        availableVramMb: 40_000,
        gpuUtilization: 1,
        temperatureC: 40,
        observedAt: new Date().toISOString(),
      }),
      30,
    );
    workerIds.push(workerId);
    return workerId;
  };

  for (let index = 0; index < (options.rpcWorkers ?? 2); index += 1) {
    rpcWorkerIds.push(await addWorker('rpc'));
  }
  for (let index = 0; index < (options.frontWorkers ?? 1); index += 1) {
    frontWorkerIds.push(await addWorker('front'));
  }

  const cleanup = async (): Promise<void> => {
    const ownedJobs = await db
      .select({ id: inferenceJobs.id })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.userId, userId));
    const jobIds = ownedJobs.map((row) => row.id);
    if (jobIds.length > 0) {
      const assignments = await db
        .select({ id: jobAssignments.id })
        .from(jobAssignments)
        .where(inArray(jobAssignments.jobId, jobIds));
      await Promise.all(
        assignments.map((row) =>
          redis.del(leaseKey(row.id)).catch(() => undefined),
        ),
      );
      await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, jobIds));
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.jobId, jobIds));
      await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobIds));
    }
    await Promise.all(
      redisKeys.map((key) => redis.del(key).catch(() => undefined)),
    );
    if (workerIds.length > 0) {
      await db
        .delete(hardwareProfiles)
        .where(inArray(hardwareProfiles.workerId, workerIds));
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, workerIds));
      await db.delete(workers).where(inArray(workers.id, workerIds));
    }
    await db.delete(modelShards).where(eq(modelShards.modelId, modelId));
    await db.delete(executionPlans).where(eq(executionPlans.id, planId));
    await db.delete(models).where(eq(models.id, modelId));
    await db.delete(users).where(eq(users.id, userId));
  };

  return {
    userId,
    modelKey,
    modelId,
    planId,
    frontWorkerIds,
    rpcWorkerIds,
    cleanup,
  };
}

describe('pipeline scheduling', () => {
  it('fails with 503 NO_CAPACITY naming the missing stage role', async () => {
    const fixture = await createPipelineFixture({
      rpcWorkers: 0,
      frontWorkers: 1,
    });
    try {
      let error: unknown;
      try {
        await submitJob({
          userId: fixture.userId,
          model: fixture.modelKey,
          messages: [{ role: 'user', content: 'Pipeline with no RPC peers.' }],
          maxTokens: 32,
        });
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(JobError);
      const jobError = error as JobError;
      expect(jobError.statusCode).toBe(503);
      expect(jobError.code).toBe('NO_CAPACITY');
      expect(jobError.message).toContain('rpc');

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.userId, fixture.userId))
        .limit(1);
      expect(job?.status).toBe('FAILED');
      expect(job?.failureCode).toBe('NO_CAPACITY');
    } finally {
      await fixture.cleanup();
    }
  });

  it('reserves one READY row per stage on distinct role-compatible workers', async () => {
    const fixture = await createPipelineFixture({
      rpcWorkers: 2,
      frontWorkers: 1,
    });
    try {
      const submitted = await submitJob({
        userId: fixture.userId,
        model: fixture.modelKey,
        messages: [{ role: 'user', content: 'Reserve the whole pipeline.' }],
        maxTokens: 32,
      });

      const assignments = [...submitted.assignments].sort(
        (left, right) => left.stageIndex - right.stageIndex,
      );
      expect(assignments).toHaveLength(3);
      expect(assignments.map((row) => row.stageIndex)).toEqual([0, 1, 2]);
      expect(assignments.every((row) => row.attempt === 0)).toBe(true);
      expect(assignments.map((row) => row.status)).toEqual([
        'READY',
        'READY',
        'READY',
      ]);

      const workerIds = assignments.map((row) => row.workerId);
      expect(new Set(workerIds).size).toBe(3);
      expect(fixture.rpcWorkerIds).toContain(workerIds[0]);
      expect(fixture.rpcWorkerIds).toContain(workerIds[1]);
      expect(fixture.frontWorkerIds).toContain(workerIds[2]);

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, submitted.jobId))
        .limit(1);
      expect(job?.status).toBe('READY');

      // 3 model shards x 1 GiB => 60 s base + 3 x 60 s, plus the job deadline.
      const expectedRemaining =
        60_000 + 3 * 60_000 + JOB_DEADLINE_MS;
      expect(job?.deadlineAt).toBeInstanceOf(Date);
      const remaining =
        (job!.deadlineAt as Date).getTime() - job!.createdAt.getTime();
      expect(remaining).toBeGreaterThan(expectedRemaining - 5_000);
      expect(remaining).toBeLessThanOrEqual(expectedRemaining + 5_000);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('pipeline budgets', () => {
  const frontStage = {
    stageIndex: 2,
    workerGroup: 'front',
    backend: 'llamacpp',
    requiredVramMb: 1_000,
    requiredRamMb: 0,
  };

  it('scales the stage budget with shard bytes', () => {
    expect(stageBudgetMs(frontStage, 2 * 1024 ** 3)).toBe(
      60_000 + 2 * 60_000,
    );
  });

  it('falls back to 300 s when shard bytes are unknown', () => {
    expect(stageBudgetMs(frontStage, null)).toBe(
      PIPELINE_STAGE_BUDGET_FALLBACK_MS,
    );
    expect(stageBudgetMs(frontStage, undefined)).toBe(
      PIPELINE_STAGE_BUDGET_FALLBACK_MS,
    );
  });

  it('detects a pipeline plan from its front stage', () => {
    expect(
      isPipelinePlan({
        stages: [
          { stageIndex: 0, workerGroup: 'rpc' },
          { stageIndex: 1, workerGroup: 'front' },
        ],
      }),
    ).toBe(true);
    expect(
      isPipelinePlan({
        stages: [{ stageIndex: 0 }, { stageIndex: 1 }],
      }),
    ).toBe(false);
    expect(isPipelinePlan(null)).toBe(false);
  });
});

describe('jobs', () => {
  it('uses the plan Global Constraints 30 s per-stage timeout by default', () => {
    expect(STAGE_TIMEOUT_MS).toBe(30_000);
  });

  it('submits a chat completion through the full lifecycle', async () => {
    const outcome = await runFullLifecycleScenario();

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.response.status).toBe('completed');
    expect(outcome.response.jobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(outcome.response.output).toEqual(expect.any(String));
    expect(
      (outcome.response.output as string).split(/\s+/).length,
    ).toBeGreaterThanOrEqual(5);

    expect(outcome.jobStatus).toBe('COMPLETED');
    expect(outcome.assignmentStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
    expect(outcome.attempts).toEqual([0]);
    expect(outcome.metricsCount).toBeGreaterThanOrEqual(1);

    expect(outcome.transactionTypes).toEqual(
      expect.arrayContaining(['HOLD', 'USAGE', 'HOLD_RELEASE']),
    );
    expect(outcome.reservedUnits).toBe(0);
    expect(outcome.availableUnits).toBe(
      outcome.initialUnits - outcome.outputTokens,
    );
    expect(outcome.outputTokens).toBeGreaterThan(0);
  });

  it('cancels a job via cancelKey and releases the hold', async () => {
    const outcome = await runCancelScenario();

    expect(outcome.errorCode).toBe('CANCELLED');
    expect(outcome.jobStatus).toBe('CANCELLED');
    expect(outcome.assignmentStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.transactionTypes).toContain('HOLD_RELEASE');
    expect(outcome.transactionTypes).not.toContain('USAGE');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('cancels a job mid-stream and keeps the partial tokens private', async () => {
    const outcome = await runMidStreamCancelScenario();

    expect(outcome.errorCode).toBe('CANCELLED');
    expect(outcome.tokensSeen).toBeGreaterThanOrEqual(1);
    expect(outcome.jobStatus).toBe('CANCELLED');
    expect(outcome.assignmentStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.reservedUnits).toBe(0);
  });

  it('releases a rejected assignment and replans with attempt+1', async () => {
    const outcome = await runRejectReplanScenario();

    expect(outcome.status).toBe('completed');
    expect(outcome.output.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(outcome.attempt).toBe(1);
    expect(outcome.attempts).toEqual([0, 1]);
    expect(outcome.oldStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.newStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
    expect(outcome.taskTokenCount).toBe(3);
    expect(outcome.taskClaims).toHaveLength(3);
    expect(new Set(outcome.taskClaims.map((claim) => claim.stageIndex))).toEqual(
      new Set([0, 1, 2]),
    );
    for (const claim of outcome.taskClaims) {
      expect(claim.jobId).toEqual(expect.any(String));
      expect(claim.planId).toEqual(expect.any(String));
    }
  });

  it('auto-replans when execution resumes after a worker reject', async () => {
    const outcome = await runRejectThenExecuteScenario();

    expect(outcome.status).toBe('completed');
    expect(outcome.output.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(outcome.attempts).toEqual([0, 1]);
    expect(outcome.oldStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.newStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
  });

  it('fails after two replans (worker reject path)', async () => {    const outcome = await runReplanLimitScenario();

    expect(outcome.statuses).toEqual(['READY', 'READY', 'FAILED']);
    expect(outcome.attemptCount).toBe(3);
    expect(outcome.status).toBe('FAILED');
    expect(outcome.failureCode).toBe('WORKER_LOST');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('lease expiry replans then fails after 2 attempts', async () => {
    const outcome = await runLeaseExpiryScenario();

    expect(outcome.attempts).toBe(3);
    expect(outcome.status).toBe('FAILED');
    expect(outcome.failureCode).toBe('LEASE_EXPIRED');
  });

  it('stage timeout fails the job with STAGE_TIMEOUT', async () => {
    const outcome = await runStageTimeoutScenario();

    expect(outcome.errorCode).toBe('STAGE_TIMEOUT');
    expect(outcome.jobStatus).toBe('FAILED');
    expect(outcome.failureCode).toBe('STAGE_TIMEOUT');
    expect(outcome.assignmentStatuses).toContain('FAILED');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('fails closed when no worker is eligible', async () => {
    const outcome = await runNoCapacityScenario();

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.errorCode).toBe('NO_CAPACITY');
    expect(outcome.jobStatus).toBe('FAILED');
    expect(outcome.failureCode).toBe('NO_CAPACITY');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('rejects insufficient credits before creating a job', async () => {
    const outcome = await runInsufficientCreditsScenario();

    expect(outcome.httpStatus).toBe(402);
    expect(outcome.errorCode).toBe('INSUFFICIENT_CREDITS');
    expect(outcome.jobCount).toBe(0);
    expect(outcome.reservedUnits).toBe(0);
  });

  it('redacts email and phone before the executor sees the prompt', async () => {
    const outcome = await runPiiRedactionScenario();

    expect(outcome.prompts.length).toBeGreaterThanOrEqual(1);
    for (const prompt of outcome.prompts) {
      expect(prompt).toContain('[EMAIL_REDACTED]');
      expect(prompt).toContain('[PHONE_REDACTED]');
      expect(prompt).not.toContain('alice@example.com');
      expect(prompt).not.toContain('555');
    }
    expect(outcome.output).toContain('word0');
    expect(outcome.usageJson).not.toContain('alice@example.com');
    expect(outcome.usageJson).not.toContain('555');
    expect(outcome.rowJson).not.toContain('alice@example.com');
    expect(outcome.rowJson).not.toContain('555');
  });

  it('duplicate READY transition is ignored', async () => {
    expect(await runDuplicateTransitionScenario()).toBe('ignored');
  });

  it('duplicate stage result ignored', async () => {
    expect(await runDuplicateResultScenario()).toBe('ignored');
  });
});
