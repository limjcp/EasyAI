import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import {
  creditTransactions,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  verificationJobs,
} from '../src/db/schema.js';
import { readPromptHold } from '../src/jobs/promptHold.js';
import { estimateTokens } from '../src/jobs/service.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { promptHoldKey } from '../src/redis/keys.js';
import {
  awaitVerificationIdle,
  onJobCompleted,
  setVerificationDrainForTests,
  verificationPromptKey,
  type JobCompletedArgs,
} from '../src/verification/coordinator.js';
import {
  isSampled,
  verificationSampleRate,
} from '../src/verification/sampling.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Verification sampling and shadow dispatch (trust-verification slice, C1).
 *
 * The coordinator is exercised directly against Postgres/Redis with seeded
 * completed jobs; the chat hook itself is covered by `workerMode.test.ts`.
 */

const SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';
const SOURCE_PROMPT = 'user: verify the deterministic output';
const LONG_ENOUGH_OUTPUT =
  'this output is long enough to pass the eight-token floor';

let previousSampleRate: string | undefined;

beforeEach(() => {
  previousSampleRate = process.env[SAMPLE_ENV];
  process.env[SAMPLE_ENV] = '0';
  setVerificationDrainForTests(true);
});

afterEach(() => {
  if (previousSampleRate === undefined) {
    delete process.env[SAMPLE_ENV];
  } else {
    process.env[SAMPLE_ENV] = previousSampleRate;
  }
  setVerificationDrainForTests(false);
});

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when the suite failed before opening a connection.
  }
});

async function deleteKeys(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const redis = await getRedis();
  await Promise.all(keys.map((key) => redis.del(key).catch(() => undefined)));
}

/** A completed single-stage job plus its completed stage-0 assignment. */
async function seedCompletedSource(
  scenario: JobsScenario,
  workerId = scenario.workerIds[0]!,
): Promise<{ jobId: string; assignmentId: string }> {
  const [job] = await db
    .insert(inferenceJobs)
    .values({
      userId: scenario.userId,
      modelId: scenario.modelId,
      status: 'COMPLETED',
      completedAt: new Date(),
      maxOutputTokens: 64,
    })
    .returning({ id: inferenceJobs.id });
  if (!job) {
    throw new Error('source job insert failed');
  }
  scenario.trackJob(job.id);

  const [assignment] = await db
    .insert(jobAssignments)
    .values({
      jobId: job.id,
      workerId,
      executionPlanId: scenario.planId,
      stageIndex: 0,
      attempt: 0,
      status: 'COMPLETED',
    })
    .returning({ id: jobAssignments.id });
  if (!assignment) {
    throw new Error('source assignment insert failed');
  }

  return { jobId: job.id, assignmentId: assignment.id };
}

function completedArgs(
  scenario: JobsScenario,
  jobId: string,
  output = LONG_ENOUGH_OUTPUT,
): JobCompletedArgs {
  return {
    jobId,
    userId: scenario.userId,
    modelId: scenario.modelId,
    planId: scenario.planId,
    prompt: SOURCE_PROMPT,
    maxOutputTokens: 64,
    output,
  };
}

describe('verification sampling', () => {
  it('is stable for the same id and exact at the rate bounds', () => {
    const jobId = `stable-${randomUUID()}`;
    expect(isSampled(jobId, 0.5)).toBe(isSampled(jobId, 0.5));
    expect(isSampled(jobId, 0)).toBe(false);
    expect(isSampled(jobId, 1)).toBe(true);

    // The hash spreads ids across the 32-bit space rather than clustering.
    let hits = 0;
    for (let index = 0; index < 1_000; index += 1) {
      if (isSampled(`spread-${index}`, 0.5)) {
        hits += 1;
      }
    }
    expect(hits).toBeGreaterThan(400);
    expect(hits).toBeLessThan(600);
  });

  it('reads the env each call, defaults, and clamps', () => {
    delete process.env[SAMPLE_ENV];
    expect(verificationSampleRate()).toBe(0.01);

    process.env[SAMPLE_ENV] = '0.25';
    expect(verificationSampleRate()).toBe(0.25);

    process.env[SAMPLE_ENV] = '7';
    expect(verificationSampleRate()).toBe(1);

    process.env[SAMPLE_ENV] = '-3';
    expect(verificationSampleRate()).toBe(0);

    // A parsed infinity is numeric, not unparseable: clamp it rather than
    // falling back to the default.
    process.env[SAMPLE_ENV] = 'Infinity';
    expect(verificationSampleRate()).toBe(1);

    process.env[SAMPLE_ENV] = '-Infinity';
    expect(verificationSampleRate()).toBe(0);

    process.env[SAMPLE_ENV] = 'not-a-number';
    expect(verificationSampleRate()).toBe(0.01);
  });
});

describe('verification coordinator', () => {
  it('dispatches exactly one unpaid shadow for a sampled completed job', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      const shadowWorkerId = scenario.workerIds[1]!;

      // Both advertise the runtime the shadow must match against.
      const capabilities = {
        models: [scenario.modelKey],
        backends: ['llama.cpp'],
        backend: 'llamacpp',
        llamacppBuild: 'test-build',
      };
      await Promise.all(
        [sourceWorkerId, shadowWorkerId].map((workerId) =>
          db
            .update(hardwareProfiles)
            .set({ backendCapabilities: capabilities })
            .where(eq(hardwareProfiles.workerId, workerId)),
        ),
      );

      const { jobId, assignmentId } = await seedCompletedSource(scenario);
      expect(estimateTokens(LONG_ENOUGH_OUTPUT)).toBeGreaterThanOrEqual(8);

      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(1);
      const verification = rows[0]!;
      expect(verification.verdict).toBe('PENDING');
      expect(verification.sourceJobId).toBe(jobId);
      expect(verification.sourceAssignmentId).toBe(assignmentId);
      expect(verification.workerId).toBe(sourceWorkerId);
      expect(verification.shadowJobId).toEqual(expect.any(String));
      expect(verification.completedAt).toBeNull();

      const shadowJobId = verification.shadowJobId!;
      redisKeys.push(promptHoldKey(shadowJobId), verificationPromptKey(jobId));

      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(shadow?.purpose).toBe('verification');
      expect(shadow?.verificationOfJobId).toBe(jobId);
      expect(['PENDING', 'RESERVED', 'ASSIGNED', 'READY']).toContain(
        shadow?.status,
      );

      const shadowAssignments = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, shadowJobId));
      expect(shadowAssignments).toHaveLength(1);
      expect(shadowAssignments[0]?.workerId).toBe(shadowWorkerId);
      expect(shadowAssignments[0]?.workerId).not.toBe(sourceWorkerId);

      // Exactly one shadow for the source job, and no credits moved.
      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(
          and(
            eq(inferenceJobs.userId, scenario.userId),
            eq(inferenceJobs.purpose, 'verification'),
          ),
        );
      expect(shadowRows).toEqual([{ id: shadowJobId }]);
      const transactions = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(eq(creditTransactions.referenceId, shadowJobId));
      expect(transactions).toHaveLength(0);

      // Both prompt holds exist before the worker can accept the shadow.
      expect(await readPromptHold(shadowJobId)).toBe(SOURCE_PROMPT);
      const redis = await getRedis();
      expect(await redis.get(verificationPromptKey(jobId))).toBe(
        SOURCE_PROMPT,
      );

      await awaitVerificationIdle();
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('does nothing at a zero sample rate', async () => {
    process.env[SAMPLE_ENV] = '0';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);

      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips a plan with more than one stage', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 2,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);

      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips output below the eight-token floor', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);
      const shortOutput = 'too short';
      expect(estimateTokens(shortOutput)).toBeLessThan(8);

      await onJobCompleted(completedArgs(scenario, jobId, shortOutput));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips a source worker that advertised no backend', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      // Design §5.2 gate: capability backends alone are not enough; the exact
      // `backend_capabilities.backend` field must be advertised.
      await Promise.all(
        scenario.workerIds.map((workerId) =>
          db
            .update(hardwareProfiles)
            .set({
              backendCapabilities: {
                models: [scenario.modelKey],
                backends: ['llama.cpp'],
              },
            })
            .where(eq(hardwareProfiles.workerId, workerId)),
        ),
      );

      const { jobId } = await seedCompletedSource(scenario);
      const redis = await getRedis();
      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);

      // The gate precedes the prompt-hold writes, so even the backup key for
      // the source cannot exist.
      expect(await redis.get(verificationPromptKey(jobId))).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('writes no verification row when shadow preparation fails before insertion', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));

      const { jobId } = await seedCompletedSource(scenario);
      redisKeys.push(verificationPromptKey(jobId));

      // An unknown model makes `loadJobContextForPlan` throw before the shadow
      // inference_jobs insert, so the existence check finds nothing and
      // R-C1-10 records no verification row.
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          onJobCompleted({
            ...completedArgs(scenario, jobId),
            modelId: randomUUID(),
          }),
        ).resolves.toBeUndefined();
      } finally {
        logged.mockRestore();
      }

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  });

  it('keeps a PENDING row when shadow dispatch fails after insertion', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      const otherWorkerId = scenario.workerIds[1]!;
      // The only alternative worker advertises a different build, so the
      // backend/build pin rejects it and dispatch fails after the shadow row
      // was inserted (R-C1-10).
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
            llamacppBuild: 'build-a',
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
            llamacppBuild: 'build-b',
          },
        })
        .where(eq(hardwareProfiles.workerId, otherWorkerId));

      const { jobId } = await seedCompletedSource(scenario);

      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      let logCalls: unknown[] = [];
      try {
        await expect(
          onJobCompleted(completedArgs(scenario, jobId)),
        ).resolves.toBeUndefined();
      } finally {
        logCalls = logged.mock.calls.map((call) => call[0]);
        logged.mockRestore();
      }
      expect(logCalls).toContain(
        JSON.stringify({ jobId, event: 'verification_failed' }),
      );

      const rows = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(1);
      const verification = rows[0]!;
      expect(verification.verdict).toBe('PENDING');
      expect(verification.workerId).toBe(sourceWorkerId);

      const shadowJobId = verification.shadowJobId!;
      redisKeys.push(promptHoldKey(shadowJobId), verificationPromptKey(jobId));
      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(shadow?.purpose).toBe('verification');
      expect(shadow?.status).toBe('FAILED');
      expect(shadow?.failureCode).toBe('NO_CAPACITY');

      // The holds are already written and expire on their own if unused.
      expect(await readPromptHold(shadowJobId)).toBe(SOURCE_PROMPT);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);
});
