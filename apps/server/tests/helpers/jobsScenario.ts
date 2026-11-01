import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { mintApiKey } from '../../src/auth/keys.js';
import { verifyTaskToken } from '../../src/auth/workerAuth.js';
import { db } from '../../src/db/client.js';
import {
  apiKeys,
  creditAccounts,
  creditTransactions,
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  models,
  users,
  workerSessions,
  workers,
} from '../../src/db/schema.js';
import { MockExecutor } from '../../src/jobs/mockExecutor.js';
import {
  JobError,
  cancelJob,
  executeJob,
  replanJob,
  replanJobAfterWorkerReject,
  requestCancellation,
  runChatCompletion,
  submitJob,
  transitionJob,
  type SubmittedJob,
} from '../../src/jobs/service.js';
import type {
  ChatCompletionInput,
  ExecutorPort,
  TokenChunk,
} from '../../src/jobs/types.js';
import { getRedis } from '../../src/redis/client.js';
import { cancelKey, hbKey, leaseKey } from '../../src/redis/keys.js';
import { rejectAssignment } from '../../src/workers/registry.js';

/**
 * Integration fixtures for the Task 7 job lifecycle. Every scenario owns a
 * unique user/model/plan/worker namespace and removes its rows in `cleanup`.
 *
 * Credit ledger rows are intentionally never deleted: the DB trigger makes
 * `credit_transactions` append-only, so each scenario leaves its own ledger
 * history behind (matches the production invariant).
 */

const RUN_ID = `${Date.now()}-${randomUUID().slice(0, 8)}`;

let scenarioSequence = 0;

export interface JobsScenarioOptions {
  workerCount?: number;
  accountUnits?: number;
  stageCount?: number;
}

export interface JobsScenario {
  userId: string;
  apiKeySecret: string;
  modelKey: string;
  modelId: string;
  planId: string;
  workerIds: string[];
  accountId: string;
  initialUnits: number;
  trackJob(jobId: string): string;
  cleanup(): Promise<void>;
}

export async function createJobsScenario(
  options: JobsScenarioOptions = {},
): Promise<JobsScenario> {
  scenarioSequence += 1;
  const suffix = `${RUN_ID}-${scenarioSequence}`;
  const workerCount = options.workerCount ?? 3;
  const stageCount = options.stageCount ?? 3;
  const initialUnits = options.accountUnits ?? 100_000;
  const redisKeys = new Set<string>();
  const jobIds = new Set<string>();

  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `jobs-${suffix}@test.local`,
    status: 'active',
  });

  const { secret } = await mintApiKey(userId, ['chat']);

  const modelKey = `jobs-model-${suffix}`;
  const modelId = randomUUID();
  await db.insert(models).values({
    id: modelId,
    modelKey,
    revision: 'r1',
    architecture: 'jobs-test',
    status: 'active',
  });

  const planId = randomUUID();
  await db.insert(executionPlans).values({
    id: planId,
    modelId,
    modelRevision: 'r1',
    planHash: `jobs-plan-hash-${suffix}`,
    planJson: {
      modelKey,
      revision: 'r1',
      layerCount: 46,
      stages: Array.from({ length: stageCount }, (_, stageIndex) => ({
        stageIndex,
        shardKey: `s${stageIndex}`,
        firstLayer: stageIndex * 15,
        lastLayer: stageIndex * 15 + 14,
        requiredVramMb: 1_000,
        requiredRamMb: 2_000,
      })),
    },
  });

  const accountId = randomUUID();
  await db.insert(creditAccounts).values({
    id: accountId,
    ownerType: 'user',
    ownerId: userId,
    availableUnits: initialUnits,
    reservedUnits: 0,
  });

  const workerIds: string[] = [];
  const redis = await getRedis();
  for (let index = 0; index < workerCount; index += 1) {
    const workerId = randomUUID();
    workerIds.push(workerId);
    await db.insert(workers).values({
      id: workerId,
      ownerUserId: userId,
      devicePublicKey: Buffer.from(`jobs-test-worker-${workerId}`, 'utf8'),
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
        backends: ['llama.cpp'],
      },
      benchmarkJson: { rttMs: 4, downMbps: 1_000, upMbps: 1_000 },
    });

    const heartbeatKey = hbKey(workerId);
    redisKeys.add(heartbeatKey);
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
  }

  const trackJob = (jobId: string): string => {
    jobIds.add(jobId);
    return jobId;
  };

  const cleanup = async (): Promise<void> => {
    // Include every job owned by this scenario's user, not just explicitly
    // tracked ids: an assertion that fails before `trackJob` must not leave
    // assignments behind and mask the original error during FK cleanup.
    const owned = await db
      .select({ id: inferenceJobs.id })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.userId, userId));
    const jobs = [...new Set([...jobIds, ...owned.map((row) => row.id)])];
    if (jobs.length > 0) {
      const assignments = await db
        .select({ id: jobAssignments.id })
        .from(jobAssignments)
        .where(inArray(jobAssignments.jobId, jobs));
      await Promise.all(
        assignments.map((assignment) =>
          redis.del(leaseKey(assignment.id)).catch(() => undefined),
        ),
      );
      await Promise.all(
        jobs.map((jobId) =>
          redis.del(cancelKey(jobId)).catch(() => undefined),
        ),
      );
      await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, jobs));
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.jobId, jobs));
      await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobs));
    }

    await Promise.all(
      [...redisKeys].map((key) => redis.del(key).catch(() => undefined)),
    );

    if (workerIds.length > 0) {
      // Belt and braces: any assignment row left by an untracked job still
      // references these workers and would block the worker delete below.
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.workerId, workerIds));
      await db
        .delete(hardwareProfiles)
        .where(inArray(hardwareProfiles.workerId, workerIds));
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, workerIds));
      await db.delete(workers).where(inArray(workers.id, workerIds));
    }
    await db.delete(executionPlans).where(eq(executionPlans.id, planId));
    await db.delete(models).where(eq(models.id, modelId));
    await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
  };

  return {
    userId,
    apiKeySecret: secret,
    modelKey,
    modelId,
    planId,
    workerIds,
    accountId,
    initialUnits,
    trackJob,
    cleanup,
  };
}

async function postChatCompletion(
  scenario: JobsScenario,
  body: Record<string, unknown>,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const app = buildApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
      payload: body,
    });
    return {
      statusCode: response.statusCode,
      body: response.json() as Record<string, unknown>,
    };
  } finally {
    await app.close();
  }
}

function chatInput(
  scenario: JobsScenario,
  content = 'Summarize why 30 second leases need renewal.',
  maxTokens = 64,
): ChatCompletionInput {
  return {
    userId: scenario.userId,
    model: scenario.modelKey,
    messages: [{ role: 'user', content }],
    maxTokens,
  };
}

async function jobRow(jobId: string) {
  const [row] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  if (!row) {
    throw new Error(`job ${jobId} not found`);
  }
  return row;
}

async function assignmentRows(jobId: string) {
  return db
    .select()
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId))
    .orderBy(jobAssignments.attempt, jobAssignments.stageIndex);
}

async function latestJobFor(scenario: JobsScenario) {
  const [row] = await db
    .select()
    .from(inferenceJobs)
    .where(
      and(
        eq(inferenceJobs.userId, scenario.userId),
        eq(inferenceJobs.modelId, scenario.modelId),
      ),
    )
    .orderBy(desc(inferenceJobs.createdAt))
    .limit(1);
  return row ?? null;
}

async function accountRow(scenario: JobsScenario) {
  const [row] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.id, scenario.accountId))
    .limit(1);
  if (!row) {
    throw new Error(`credit account ${scenario.accountId} not found`);
  }
  return row;
}

async function transactionRows(scenario: JobsScenario) {
  return db
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.accountId, scenario.accountId))
    .orderBy(creditTransactions.createdAt);
}

export interface FullLifecycleOutcome {
  httpStatus: number;
  response: Record<string, unknown>;
  jobStatus: string;
  assignmentStatuses: string[];
  attempts: number[];
  metricsCount: number;
  transactionTypes: string[];
  reservedUnits: number;
  availableUnits: number;
  initialUnits: number;
  outputTokens: number;
}

export async function runFullLifecycleScenario(): Promise<FullLifecycleOutcome> {
  const scenario = await createJobsScenario();
  try {
    const result = await postChatCompletion(scenario, {
      model: scenario.modelKey,
      messages: [
        {
          role: 'user',
          content: 'Explain why a worker lease must expire quickly.',
        },
      ],
      maxTokens: 64,
    });

    const jobId =
      typeof result.body.jobId === 'string' ? result.body.jobId : null;
    if (jobId) {
      scenario.trackJob(jobId);
    }

    const job = jobId ? await jobRow(jobId) : null;
    const assignments = jobId ? await assignmentRows(jobId) : [];
    const metrics = jobId
      ? await db
          .select({ id: jobMetrics.id })
          .from(jobMetrics)
          .where(eq(jobMetrics.jobId, jobId))
      : [];
    const transactions = await transactionRows(scenario);
    const account = await accountRow(scenario);
    const output = typeof result.body.output === 'string' ? result.body.output : '';
    const usage =
      job?.usageMetrics && typeof job.usageMetrics === 'object'
        ? (job.usageMetrics as Record<string, unknown>)
        : {};

    return {
      httpStatus: result.statusCode,
      response: result.body,
      jobStatus: job?.status ?? 'MISSING',
      assignmentStatuses: assignments.map((row) => row.status),
      attempts: [...new Set(assignments.map((row) => row.attempt))].sort(
        (left, right) => left - right,
      ),
      metricsCount: metrics.length,
      transactionTypes: transactions.map((row) => row.transactionType),
      reservedUnits: Number(account.reservedUnits),
      availableUnits: Number(account.availableUnits),
      initialUnits: scenario.initialUnits,
      outputTokens:
        typeof usage.outputTokens === 'number'
          ? usage.outputTokens
          : output.split(/\s+/).filter(Boolean).length,
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface CancelOutcome {
  errorCode: string | null;
  jobStatus: string;
  assignmentStatuses: string[];
  transactionTypes: string[];
  reservedUnits: number;
}

export async function runCancelScenario(): Promise<CancelOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    await requestCancellation(submitted.jobId);

    let errorCode: string | null = null;
    try {
      await executeJob(submitted);
    } catch (error) {
      if (error instanceof JobError) {
        errorCode = error.code;
      } else {
        throw error;
      }
    }

    const job = await jobRow(submitted.jobId);
    const assignments = await assignmentRows(submitted.jobId);
    const transactions = await transactionRows(scenario);
    const account = await accountRow(scenario);

    return {
      errorCode,
      jobStatus: job.status,
      assignmentStatuses: assignments.map((row) => row.status),
      transactionTypes: transactions.map((row) => row.transactionType),
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface MidStreamCancelOutcome {
  errorCode: string | null;
  tokensSeen: number;
  jobStatus: string;
  assignmentStatuses: string[];
  reservedUnits: number;
}

/** Cancels after the first streamed token; exercises the 500 ms poll path. */
export async function runMidStreamCancelScenario(): Promise<MidStreamCancelOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    const redis = await getRedis();
    let tokensSeen = 0;
    let errorCode: string | null = null;
    try {
      await executeJob(submitted, {
        cancelPollMs: 0,
        onToken: async () => {
          tokensSeen += 1;
          if (tokensSeen === 1) {
            await redis.setWithTtl(cancelKey(submitted.jobId), '1', 60);
          }
        },
      });
    } catch (error) {
      if (error instanceof JobError) {
        errorCode = error.code;
      } else {
        throw error;
      }
    }

    const job = await jobRow(submitted.jobId);
    const assignments = await assignmentRows(submitted.jobId);
    const account = await accountRow(scenario);
    return {
      errorCode,
      tokensSeen,
      jobStatus: job.status,
      assignmentStatuses: assignments.map((row) => row.status),
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface RejectReplanOutcome {
  status: string;
  output: string;
  attempt: number;
  oldStatuses: string[];
  newStatuses: string[];
  attempts: number[];
  taskTokenCount: number;
  taskClaims: Array<{ jobId: string; planId: string; stageIndex: number }>;
}

export async function runRejectReplanScenario(): Promise<RejectReplanOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    const taskClaims: Array<{
      jobId: string;
      planId: string;
      stageIndex: number;
    }> = [];
    for (const token of submitted.taskTokens.values()) {
      const payload = await verifyTaskToken(token);
      taskClaims.push({
        jobId: payload.job_id,
        planId: payload.plan_id,
        stageIndex: payload.stage_index,
      });
    }

    const first = submitted.assignments.find((row) => row.stageIndex === 0);
    if (!first) {
      throw new Error('expected a stage 0 assignment');
    }

    // Exercise the real Task 4 worker-scoped reject path before replanning.
    await rejectAssignment(first.workerId, first.id, 'OVER_BUDGET_VRAM');

    const replanned = await replanJobAfterWorkerReject(
      submitted.jobId,
      first.id,
      'OVER_BUDGET_VRAM',
    );
    if (
      replanned.status !== 'READY' ||
      !replanned.assignments ||
      !replanned.taskTokens
    ) {
      throw new Error('expected a READY replan');
    }

    const resumed: SubmittedJob = {
      ...submitted,
      attempt: replanned.attempt,
      assignments: replanned.assignments,
      taskTokens: replanned.taskTokens,
    };
    const execution = await executeJob(resumed);

    const assignments = await assignmentRows(submitted.jobId);
    return {
      status: execution.status,
      output: execution.output,
      attempt: replanned.attempt,
      oldStatuses: assignments
        .filter((row) => row.attempt === 0)
        .map((row) => row.status),
      newStatuses: assignments
        .filter((row) => row.attempt === 1)
        .map((row) => row.status),
      attempts: [...new Set(assignments.map((row) => row.attempt))].sort(
        (left, right) => left - right,
      ),
      taskTokenCount: submitted.taskTokens.size,
      taskClaims,
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface AutoReplanOutcome {
  status: string;
  output: string;
  attempts: number[];
  oldStatuses: string[];
  newStatuses: string[];
}

/** Reject via Task 4, then resume execution without an explicit replan call. */
export async function runRejectThenExecuteScenario(): Promise<AutoReplanOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    const first = submitted.assignments.find((row) => row.stageIndex === 0);
    if (!first) {
      throw new Error('expected a stage 0 assignment');
    }
    await rejectAssignment(first.workerId, first.id, 'OVER_BUDGET_VRAM');

    const execution = await executeJob(submitted);
    const assignments = await assignmentRows(submitted.jobId);
    return {
      status: execution.status,
      output: execution.output,
      attempts: [...new Set(assignments.map((row) => row.attempt))].sort(
        (left, right) => left - right,
      ),
      oldStatuses: assignments
        .filter((row) => row.attempt === 0)
        .map((row) => row.status),
      newStatuses: assignments
        .filter((row) => row.attempt === 1)
        .map((row) => row.status),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface ReplanLimitOutcome {
  statuses: string[];
  attemptCount: number;
  status: string;
  failureCode: string | null;
  reservedUnits: number;
}

export async function runReplanLimitScenario(): Promise<ReplanLimitOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    const statuses: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const rows = await assignmentRows(submitted.jobId);
      const latest = rows[rows.length - 1];
      if (!latest) {
        throw new Error('expected an assignment to reject');
      }
      const outcome = await replanJobAfterWorkerReject(
        submitted.jobId,
        latest.id,
        'OVER_BUDGET_VRAM',
      );
      statuses.push(outcome.status);
    }

    const job = await jobRow(submitted.jobId);
    const assignments = await assignmentRows(submitted.jobId);
    const account = await accountRow(scenario);

    return {
      statuses,
      attemptCount: new Set(assignments.map((row) => row.attempt)).size,
      status: job.status,
      failureCode: job.failureCode,
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface LeaseExpiryOutcome {
  attempts: number;
  status: string;
  failureCode: string | null;
}

/** Old plan-Task-7 scenario: two bounded replans then FAILED. */
export async function runLeaseExpiryScenario(): Promise<LeaseExpiryOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    for (let index = 0; index < 3; index += 1) {
      await replanJob(submitted.jobId, 'LEASE_EXPIRED');
    }

    const job = await jobRow(submitted.jobId);
    const assignments = await assignmentRows(submitted.jobId);
    return {
      attempts: new Set(assignments.map((row) => row.attempt)).size,
      status: job.status,
      failureCode: job.failureCode,
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface StageTimeoutOutcome {
  errorCode: string | null;
  jobStatus: string;
  failureCode: string | null;
  assignmentStatuses: string[];
  reservedUnits: number;
}

export async function runStageTimeoutScenario(): Promise<StageTimeoutOutcome> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    let errorCode: string | null = null;
    try {
      await executeJob(submitted, {
        executor: new MockExecutor({ delayMs: 30 }),
        stageTimeoutMs: 5,
      });
    } catch (error) {
      if (error instanceof JobError) {
        errorCode = error.code;
      } else {
        throw error;
      }
    }

    const job = await jobRow(submitted.jobId);
    const assignments = await assignmentRows(submitted.jobId);
    const account = await accountRow(scenario);

    return {
      errorCode,
      jobStatus: job.status,
      failureCode: job.failureCode,
      assignmentStatuses: assignments.map((row) => row.status),
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface NoCapacityOutcome {
  httpStatus: number;
  errorCode: string | null;
  jobStatus: string;
  failureCode: string | null;
  reservedUnits: number;
}

export async function runNoCapacityScenario(): Promise<NoCapacityOutcome> {
  const scenario = await createJobsScenario({ workerCount: 0 });
  try {
    const result = await postChatCompletion(scenario, {
      model: scenario.modelKey,
      messages: [{ role: 'user', content: 'No workers are available.' }],
      maxTokens: 32,
    });

    const job = await latestJobFor(scenario);
    if (job) {
      scenario.trackJob(job.id);
    }
    const account = await accountRow(scenario);
    const error = result.body.error as { code?: unknown } | undefined;

    return {
      httpStatus: result.statusCode,
      errorCode: typeof error?.code === 'string' ? error.code : null,
      jobStatus: job?.status ?? 'MISSING',
      failureCode: job?.failureCode ?? null,
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

export interface InsufficientCreditsOutcome {
  httpStatus: number;
  errorCode: string | null;
  jobCount: number;
  reservedUnits: number;
}

export async function runInsufficientCreditsScenario(): Promise<InsufficientCreditsOutcome> {
  const scenario = await createJobsScenario({ accountUnits: 0 });
  try {
    const result = await postChatCompletion(scenario, {
      model: scenario.modelKey,
      messages: [{ role: 'user', content: 'This should be refused.' }],
      maxTokens: 32,
    });

    const jobs = await db
      .select({ id: inferenceJobs.id })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.userId, scenario.userId));
    const account = await accountRow(scenario);
    const error = result.body.error as { code?: unknown } | undefined;

    return {
      httpStatus: result.statusCode,
      errorCode: typeof error?.code === 'string' ? error.code : null,
      jobCount: jobs.length,
      reservedUnits: Number(account.reservedUnits),
    };
  } finally {
    await scenario.cleanup();
  }
}

class CapturingExecutor implements ExecutorPort {
  readonly prompts: string[] = [];

  async *streamTokens(
    _assignmentId: string,
    prompt: string,
  ): AsyncIterable<TokenChunk> {
    this.prompts.push(prompt);
    for (let index = 0; index < 5; index += 1) {
      yield { token: `word${index}`, index };
    }
  }
}

export interface PiiRedactionOutcome {
  prompts: string[];
  output: string;
  usageJson: string;
  rowJson: string;
}

export async function runPiiRedactionScenario(): Promise<PiiRedactionOutcome> {
  const scenario = await createJobsScenario();
  try {
    const executor = new CapturingExecutor();
    const execution = await runChatCompletion(
      chatInput(
        scenario,
        'Contact alice@example.com or +1 (555) 123-4567 about the lease.',
      ),
      { executor },
    );
    scenario.trackJob(execution.jobId);

    const job = await jobRow(execution.jobId);
    return {
      prompts: executor.prompts,
      output: execution.output,
      usageJson: JSON.stringify(job.usageMetrics ?? {}),
      rowJson: JSON.stringify(job),
    };
  } finally {
    await scenario.cleanup();
  }
}

export async function runDuplicateTransitionScenario(): Promise<'ignored'> {
  const scenario = await createJobsScenario();
  try {
    const submitted = await submitJob(chatInput(scenario));
    scenario.trackJob(submitted.jobId);

    const first = await transitionJob(submitted.jobId, 'READY');
    const second = await transitionJob(submitted.jobId, 'READY');

    const streamingAt = new Date('2026-01-01T00:00:00.000Z');
    const streaming = await transitionJob(submitted.jobId, 'STREAMING', {
      startedAt: streamingAt,
    });
    const duplicate = await transitionJob(submitted.jobId, 'STREAMING', {
      startedAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    const ignored =
      first.status === 'READY' &&
      second.status === 'READY' &&
      streaming.startedAt?.getTime() === streamingAt.getTime() &&
      duplicate.startedAt?.getTime() === streamingAt.getTime();

    await cancelJob(submitted.jobId);
    if (!ignored) {
      throw new Error('duplicate transition was not idempotent');
    }
    return 'ignored';
  } finally {
    await scenario.cleanup();
  }
}

/** Old plan-Task-7 name, same idempotency contract. */
export async function runDuplicateResultScenario(): Promise<'ignored'> {
  return runDuplicateTransitionScenario();
}
