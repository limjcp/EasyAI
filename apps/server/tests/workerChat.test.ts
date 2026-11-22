import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from 'vitest';
import { buildApp } from '../src/app.js';
import { mintSessionToken } from '../src/auth/workerAuth.js';
import {
  consumeWorkerChatQuota,
  refundWorkerChatQuota,
  WORKER_CHAT_DAILY_LIMIT,
  workerChatUsageDay,
} from '../src/credits/workerChatQuota.js';
import { closeDb, db } from '../src/db/client.js';
import {
  creditTransactions,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  models,
  workerChatUsage,
  workers,
} from '../src/db/schema.js';
import { submitJob } from '../src/jobs/service.js';
import {
  extractAdvertisedModelKeys,
  resolveWorkerChatModel,
  workerChatMaxTokens,
} from '../src/routes/workerChat.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { hbKey, promptHoldKey, tokensKey } from '../src/redis/keys.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Free worker chat integration tests. They use the real Postgres/Redis from the
 * server test environment and act as both the worker and the executing worker,
 * like `workerMode.test.ts`.
 */

const env = process.env;
const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';
const VERIFICATION_SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';
const WORKER_CHAT_URL = '/v1/worker/chat/completions';

const originalWorkerMode = env[WORKER_MODE_ENV];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postWorkerChat(
  app: FastifyInstance,
  token: string | null,
  payload: Record<string, unknown>,
) {
  return app.inject({
    method: 'POST',
    url: WORKER_CHAT_URL,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload,
  });
}

function chatPayload(content = 'Explain why worker leases expire.') {
  return {
    messages: [{ role: 'user', content }],
  };
}

async function quotaRows(workerId: string) {
  return db
    .select()
    .from(workerChatUsage)
    .where(eq(workerChatUsage.workerId, workerId));
}

/**
 * The route refunds in a `finally` after the reply is sent, so a client can
 * observe the error before the counter update commits. Poll briefly.
 */
async function waitForQuotaCount(
  workerId: string,
  expected: number,
  timeoutMs = 2_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = -1;
  while (Date.now() < deadline) {
    const [row] = await quotaRows(workerId);
    count = row?.requestCount ?? 0;
    if (count === expected) {
      return count;
    }
    await sleep(10);
  }
  return count;
}

async function jobsForUser(userId: string) {
  return db
    .select({ id: inferenceJobs.id, purpose: inferenceJobs.purpose })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, userId));
}

interface AssignmentSummary {
  assignmentId: string;
  jobId: string;
}

interface FakeWorkerOutcome {
  accepted: boolean;
  acceptedPrompt: string | null;
  chunksPosted: number;
  completed: boolean;
}

async function jobStatus(jobId: string): Promise<string | null> {
  const [row] = await db
    .select({ status: inferenceJobs.status })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  return row?.status ?? null;
}

async function waitForStreaming(
  jobId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await jobStatus(jobId);
    if (status === 'STREAMING' || status === 'COMPLETED') {
      return true;
    }
    if (status === 'FAILED' || status === 'CANCELLED') {
      return false;
    }
    await sleep(10);
  }
  return false;
}

/**
 * Minimal executing worker: poll, retry accept across the prompt-hold window,
 * wait for STREAMING, post chunks, complete.
 */
async function runFakeWorker(
  app: FastifyInstance,
  sessionToken: string,
  chunks: string[],
): Promise<FakeWorkerOutcome> {
  const headers = { authorization: `Bearer ${sessionToken}` };
  const outcome: FakeWorkerOutcome = {
    accepted: false,
    acceptedPrompt: null,
    chunksPosted: 0,
    completed: false,
  };

  const pollDeadline = Date.now() + 5_000;
  let assignment: AssignmentSummary | null = null;
  while (!assignment && Date.now() < pollDeadline) {
    const poll = await app.inject({
      method: 'GET',
      url: '/v1/worker/assignments',
      headers,
    });
    if (poll.statusCode !== 200) {
      throw new Error(`worker poll failed with ${poll.statusCode}`);
    }
    const body = poll.json() as { assignments: AssignmentSummary[] };
    assignment = body.assignments[0] ?? null;
    if (!assignment) {
      await sleep(20);
    }
  }
  if (!assignment) {
    return outcome;
  }

  const acceptDeadline = Date.now() + 2_000;
  let accepted: { assignmentId: string; jobId: string; prompt: string } | null =
    null;
  while (!accepted && Date.now() < acceptDeadline) {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/worker/assignments/${assignment.assignmentId}/accept`,
      headers,
    });
    if (response.statusCode === 200) {
      accepted = response.json() as {
        assignmentId: string;
        jobId: string;
        prompt: string;
      };
      break;
    }
    // 409 ASSIGNMENT_NOT_READY covers the submit -> prompt-hold-write window.
    if (response.statusCode !== 409) {
      throw new Error(`worker accept failed with ${response.statusCode}`);
    }
    await sleep(20);
  }
  if (!accepted) {
    return outcome;
  }
  outcome.accepted = true;
  outcome.acceptedPrompt = accepted.prompt;

  if (!(await waitForStreaming(accepted.jobId, 3_000))) {
    return outcome;
  }

  for (const [index, token] of chunks.entries()) {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/worker/assignments/${accepted.assignmentId}/tokens`,
      headers,
      payload: { chunks: [{ token, index }] },
    });
    if (response.statusCode !== 200) {
      throw new Error(`worker token post failed with ${response.statusCode}`);
    }
    outcome.chunksPosted += 1;
  }

  const complete = await app.inject({
    method: 'POST',
    url: `/v1/worker/assignments/${accepted.assignmentId}/complete`,
    headers,
  });
  if (complete.statusCode !== 200) {
    throw new Error(`worker complete failed with ${complete.statusCode}`);
  }
  outcome.completed = true;
  return outcome;
}

async function cleanupRedis(jobId: string | null): Promise<void> {
  if (!jobId) {
    return;
  }
  const redis = await getRedis();
  await redis.del(promptHoldKey(jobId));
  const assignments = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId));
  await Promise.all(
    assignments.map((assignment) => redis.del(tokensKey(assignment.id))),
  );
}

beforeAll(() => {
  env[VERIFICATION_SAMPLE_ENV] = '0';
});

afterAll(async () => {
  if (originalWorkerMode === undefined) {
    delete env[WORKER_MODE_ENV];
  } else {
    env[WORKER_MODE_ENV] = originalWorkerMode;
  }
  delete env[VERIFICATION_SAMPLE_ENV];
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when the suite failed before opening a connection.
  }
});

afterEach(() => {
  if (originalWorkerMode === undefined) {
    delete env[WORKER_MODE_ENV];
  } else {
    env[WORKER_MODE_ENV] = originalWorkerMode;
  }
});

describe('worker chat quota', () => {
  let scenario: JobsScenario | undefined;

  afterEach(async () => {
    await scenario?.cleanup();
    scenario = undefined;
  });

  it('consumes ten requests per UTC day and rejects the eleventh', async () => {
    scenario = await createJobsScenario({ workerCount: 1 });
    const workerId = scenario.workerIds[0]!;
    const firstDay = new Date('2026-11-22T23:59:00.000Z');
    const nextDay = new Date('2026-11-23T00:00:00.000Z');

    const first = await consumeWorkerChatQuota(workerId, firstDay);
    expect(first).toEqual({
      limit: WORKER_CHAT_DAILY_LIMIT,
      remaining: 9,
      used: 1,
      usageDay: '2026-11-22',
    });

    let last = first;
    for (let index = 2; index <= WORKER_CHAT_DAILY_LIMIT; index += 1) {
      last = await consumeWorkerChatQuota(workerId, firstDay);
      expect(last.used).toBe(index);
      expect(last.remaining).toBe(WORKER_CHAT_DAILY_LIMIT - index);
    }
    expect(last.limit).toBe(10);
    expect(last.remaining).toBe(0);

    await expect(
      consumeWorkerChatQuota(workerId, firstDay),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'WORKER_CHAT_LIMIT_REACHED',
    });

    // A new UTC day starts a new row and allowance.
    const reset = await consumeWorkerChatQuota(workerId, nextDay);
    expect(reset).toEqual({
      limit: 10,
      remaining: 9,
      used: 1,
      usageDay: '2026-11-23',
    });

    const rows = await quotaRows(workerId);
    expect(
      rows.map((row) => ({ day: row.usageDay, count: row.requestCount })),
    ).toEqual([
      { day: '2026-11-22', count: 10 },
      { day: '2026-11-23', count: 1 },
    ]);
  });

  it('refunds only while the daily counter is positive', async () => {
    scenario = await createJobsScenario({ workerCount: 1 });
    const workerId = scenario.workerIds[0]!;
    const now = new Date('2026-11-22T12:00:00.000Z');
    const usageDay = workerChatUsageDay(now);

    await consumeWorkerChatQuota(workerId, now);
    await refundWorkerChatQuota(workerId, usageDay);
    let [row] = await quotaRows(workerId);
    expect(row?.requestCount).toBe(0);

    // A duplicate refund must not underflow the counter.
    await refundWorkerChatQuota(workerId, usageDay);
    [row] = await quotaRows(workerId);
    expect(row?.requestCount).toBe(0);

    await consumeWorkerChatQuota(workerId, now);
    await refundWorkerChatQuota(workerId, usageDay);
    [row] = await quotaRows(workerId);
    expect(row?.requestCount).toBe(0);
  });

  it('serialises concurrent requests so only the allowance succeeds', async () => {
    scenario = await createJobsScenario({ workerCount: 1 });
    const workerId = scenario.workerIds[0]!;
    const now = new Date('2026-11-22T12:00:00.000Z');

    const results = await Promise.allSettled(
      Array.from({ length: WORKER_CHAT_DAILY_LIMIT + 5 }, () =>
        consumeWorkerChatQuota(workerId, now),
      ),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      WORKER_CHAT_DAILY_LIMIT,
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult =>
        result.status === 'rejected',
    );
    expect(rejected).toHaveLength(5);
    for (const result of rejected) {
      expect(result.reason).toMatchObject({
        statusCode: 429,
        code: 'WORKER_CHAT_LIMIT_REACHED',
      });
    }

    const [row] = await quotaRows(workerId);
    expect(row?.requestCount).toBe(WORKER_CHAT_DAILY_LIMIT);
  });
});

describe('worker chat model resolution', () => {
  let scenario: JobsScenario | undefined;

  afterEach(async () => {
    await scenario?.cleanup();
    scenario = undefined;
  });

  it('extracts advertised model keys from documented shapes', () => {
    expect(extractAdvertisedModelKeys({ models: ['lfm3', 'm27'] })).toEqual([
      'lfm3',
      'm27',
    ]);
    expect(extractAdvertisedModelKeys({ models: { lfm3: {} } })).toEqual([
      'lfm3',
    ]);
    expect(extractAdvertisedModelKeys({ modelKeys: ['m27'] })).toEqual([
      'm27',
    ]);
    expect(extractAdvertisedModelKeys(null)).toEqual([]);
    expect(extractAdvertisedModelKeys({ models: [] })).toEqual([]);
  });

  it('trims, dedupes, drops empties, and caps advertised keys at 16', () => {
    expect(
      extractAdvertisedModelKeys({
        models: [' lfm3 ', '', 'lfm3', '   ', 'm27', 'm27'],
      }),
    ).toEqual(['lfm3', 'm27']);
    expect(
      extractAdvertisedModelKeys({ models: { ' lfm3 ': {}, '': {}, lfm3: {} } }),
    ).toEqual(['lfm3']);
    expect(extractAdvertisedModelKeys({ models: ' lfm3 ' })).toEqual(['lfm3']);

    const many = Array.from({ length: 100 }, (_, index) => `model-${index}`);
    const capped = extractAdvertisedModelKeys({ models: many });
    expect(capped).toHaveLength(16);
    expect(capped).toEqual(many.slice(0, 16));
  });

  it('defaults to 128 output tokens and caps at 256', () => {
    expect(workerChatMaxTokens(undefined)).toBe(128);
    expect(workerChatMaxTokens(64)).toBe(64);
    expect(workerChatMaxTokens(999)).toBe(256);
  });

  it('resolves an active model after missing advertised keys', async () => {
    scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const workerId = scenario.workerIds[0]!;
    const modelId = randomUUID();
    const revision = `r-${randomUUID().slice(0, 8)}`;

    await db.insert(models).values({
      id: modelId,
      modelKey: 'lfm3',
      revision,
      architecture: 'jobs-test',
      status: 'active',
    });
    try {
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: ['missing-a', 'missing-b', 'lfm3'],
            backends: ['llama.cpp'],
          },
        })
        .where(eq(hardwareProfiles.workerId, workerId));

      expect(await resolveWorkerChatModel(workerId)).toBe(`lfm3/${revision}`);
    } finally {
      await db.delete(models).where(eq(models.id, modelId));
    }
  });

  it('bounds a huge advertised list before querying models', async () => {
    scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const workerId = scenario.workerIds[0]!;
    const junk = Array.from({ length: 1_000 }, (_, index) => `missing-${index}`);

    // The real model is advertised after the 16-key cap, so a bounded lookup
    // ignores it instead of issuing a query per advertised key.
    await db
      .update(hardwareProfiles)
      .set({
        backendCapabilities: {
          models: [...junk, scenario.modelKey],
          backends: ['llama.cpp'],
        },
      })
      .where(eq(hardwareProfiles.workerId, workerId));

    expect(await resolveWorkerChatModel(workerId)).toBeNull();
  });

  it('resolves the worker latest advertised active model and fails closed otherwise', async () => {
    scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const workerId = scenario.workerIds[0]!;

    expect(await resolveWorkerChatModel(workerId)).toBe(
      `${scenario.modelKey}/r1`,
    );

    await db
      .update(hardwareProfiles)
      .set({
        backendCapabilities: {
          models: [`missing-model-${randomUUID()}`],
          backends: ['llama.cpp'],
        },
      })
      .where(eq(hardwareProfiles.workerId, workerId));

    expect(await resolveWorkerChatModel(workerId)).toBeNull();
  });
});

describe('job billing derives from purpose', () => {
  let scenario: JobsScenario | undefined;

  afterEach(async () => {
    await scenario?.cleanup();
    scenario = undefined;
  });

  it('rejects a legacy billable flag that disagrees with purpose', async () => {
    scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const base = {
      userId: scenario.userId,
      model: scenario.modelKey,
      messages: [{ role: 'user' as const, content: 'billing invariant' }],
      maxTokens: 8,
    };

    const freeUserJob = { ...base, purpose: 'user' as const, billable: false };
    await expect(submitJob(freeUserJob)).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
    });

    const chargedWorkerChat = {
      ...base,
      purpose: 'worker_chat' as const,
      billable: true,
    };
    await expect(submitJob(chargedWorkerChat)).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
    });

    expect(await jobsForUser(scenario.userId)).toHaveLength(0);
  });

  it('charges user jobs and keeps worker_chat jobs free without a flag', async () => {
    scenario = await createJobsScenario({ workerCount: 2, stageCount: 1 });
    const base = {
      userId: scenario.userId,
      model: scenario.modelKey,
      messages: [{ role: 'user' as const, content: 'summarise billing' }],
      maxTokens: 8,
    };

    const free = await submitJob({ ...base, purpose: 'worker_chat' });
    scenario.trackJob(free.jobId);
    expect(free.holdUnits).toBe(0);
    expect(
      await db
        .select()
        .from(creditTransactions)
        .where(eq(creditTransactions.referenceId, free.jobId)),
    ).toHaveLength(0);
    const [freeJob] = await db
      .select()
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, free.jobId));
    expect(freeJob?.purpose).toBe('worker_chat');

    const charged = await submitJob(base);
    scenario.trackJob(charged.jobId);
    expect(charged.holdUnits).toBeGreaterThan(0);
    const chargedLedger = await db
      .select()
      .from(creditTransactions)
      .where(eq(creditTransactions.referenceId, charged.jobId));
    expect(chargedLedger.map((row) => row.transactionType)).toContain('HOLD');
    const [chargedJob] = await db
      .select()
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, charged.jobId));
    expect(chargedJob?.purpose).toBe('user');
  });
});

describe('POST /v1/worker/chat/completions', () => {
  it('rejects missing and invalid worker sessions', async () => {
    const app = buildApp();
    try {
      const missing = await postWorkerChat(app, null, chatPayload());
      expect(missing.statusCode).toBe(401);
      expect((missing.json() as { error: { code: string } }).error.code).toBe(
        'UNAUTHORIZED',
      );

      const invalid = await postWorkerChat(
        app,
        'not-a-worker-session-token',
        chatPayload(),
      );
      expect(invalid.statusCode).toBe(401);
      expect((invalid.json() as { error: { code: string } }).error.code).toBe(
        'UNAUTHORIZED',
      );
    } finally {
      await app.close();
    }
  });

  it('returns 503 before consuming quota when worker execution is disabled', async () => {
    delete env[WORKER_MODE_ENV];
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const token = await mintSessionToken(scenario.workerIds[0]!);
      const response = await postWorkerChat(app, token, chatPayload());

      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKER_CHAT_UNAVAILABLE',
      );
      expect(await quotaRows(scenario.workerIds[0]!)).toHaveLength(0);
      expect(await jobsForUser(scenario.userId)).toHaveLength(0);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('returns 503 WORKER_NOT_ONLINE when the worker has no heartbeat', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const workerId = scenario.workerIds[0]!;
      const redis = await getRedis();
      await redis.del(hbKey(workerId));
      const token = await mintSessionToken(workerId);

      const response = await postWorkerChat(app, token, chatPayload());

      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKER_NOT_ONLINE',
      );
      expect(await quotaRows(workerId)).toHaveLength(0);
      expect(await jobsForUser(scenario.userId)).toHaveLength(0);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('returns 503 when the worker is not active', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const workerId = scenario.workerIds[0]!;
      await db
        .update(workers)
        .set({ status: 'inactive' })
        .where(eq(workers.id, workerId));
      const token = await mintSessionToken(workerId);

      const response = await postWorkerChat(app, token, chatPayload());

      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKER_CHAT_UNAVAILABLE',
      );
      expect(await quotaRows(workerId)).toHaveLength(0);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('returns 503 when the worker advertises no active model', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const workerId = scenario.workerIds[0]!;
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [`missing-model-${randomUUID()}`],
            backends: ['llama.cpp'],
          },
        })
        .where(eq(hardwareProfiles.workerId, workerId));
      const token = await mintSessionToken(workerId);

      const response = await postWorkerChat(app, token, chatPayload());

      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKER_CHAT_UNAVAILABLE',
      );
      expect(await quotaRows(workerId)).toHaveLength(0);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('rejects unsupported request fields before consuming quota', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const token = await mintSessionToken(scenario.workerIds[0]!);

      const response = await postWorkerChat(app, token, {
        ...chatPayload(),
        stream: true,
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'VALIDATION_FAILED',
      );
      expect(await quotaRows(scenario.workerIds[0]!)).toHaveLength(0);
      expect(await jobsForUser(scenario.userId)).toHaveLength(0);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('returns 429 with a clear message when the daily allowance is exhausted', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1 });
    const app = buildApp();
    try {
      const workerId = scenario.workerIds[0]!;
      const now = new Date();
      for (let index = 0; index < WORKER_CHAT_DAILY_LIMIT; index += 1) {
        await consumeWorkerChatQuota(workerId, now);
      }
      const token = await mintSessionToken(workerId);

      const response = await postWorkerChat(app, token, chatPayload());
      const body = response.json() as {
        error: { code: string; message?: string };
      };

      expect(response.statusCode).toBe(429);
      expect(body.error.code).toBe('WORKER_CHAT_LIMIT_REACHED');
      expect(body.error.message).toMatch(/midnight UTC/i);
      expect(await jobsForUser(scenario.userId)).toHaveLength(0);
      const [row] = await quotaRows(workerId);
      expect(row?.requestCount).toBe(WORKER_CHAT_DAILY_LIMIT);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('completes a free worker-mode request with no hold, usage, or reward', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const workerId = scenario.workerIds[0]!;
      const token = await mintSessionToken(workerId);
      const prompt = `free chat ${randomUUID()}`;

      const pending = postWorkerChat(app, token, {
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 64,
      });
      const worker = await runFakeWorker(app, token, ['Hello', 'from', 'worker']);
      const response = await pending;
      const body = response.json() as {
        id: string;
        object: string;
        model: string;
        output: string;
        jobId: string;
        status: string;
        choices: Array<{ message: { role: string; content: string } }>;
        usage: { prompt_tokens: number; completion_tokens: number };
        workerChat: { limit: number; remaining: number; used: number };
      };

      expect(response.statusCode).toBe(200);
      expect(worker.accepted).toBe(true);
      expect(worker.chunksPosted).toBe(3);
      expect(worker.completed).toBe(true);

      expect(body.object).toBe('chat.completion');
      expect(body.output).toBe('Hello from worker');
      expect(body.model).toBe(`${scenario.modelKey}/r1`);
      expect(body.status).toBe('completed');
      expect(body.choices[0]?.message).toEqual({
        role: 'assistant',
        content: 'Hello from worker',
      });
      expect(body.usage).toMatchObject({ completion_tokens: 3 });
      expect(body.workerChat).toEqual({ limit: 10, remaining: 9, used: 1 });
      expect(body.id).toBe(`chatcmpl-${body.jobId}`);

      jobId = body.jobId;
      scenario.trackJob(jobId);

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, jobId));
      expect(job).toMatchObject({
        purpose: 'worker_chat',
        status: 'COMPLETED',
        userId: scenario.userId,
        maxOutputTokens: 64,
      });

      // The free path must not create HOLD, USAGE, HOLD_RELEASE, or JOB_REWARD.
      const ledger = await db
        .select()
        .from(creditTransactions)
        .where(eq(creditTransactions.referenceId, jobId));
      expect(ledger).toHaveLength(0);

      const [usageRow] = await quotaRows(workerId);
      expect(usageRow).toMatchObject({ requestCount: 1 });
      expect(usageRow?.usageDay).toBe(workerChatUsageDay());
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
    }
  }, 20_000);

  it('refunds the quota when a completed job produces no output', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const workerId = scenario.workerIds[0]!;
      const token = await mintSessionToken(workerId);

      const pending = postWorkerChat(app, token, chatPayload());
      const worker = await runFakeWorker(app, token, []);
      const response = await pending;

      expect(response.statusCode).toBe(502);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'EMPTY_RESPONSE',
      );
      expect(worker.accepted).toBe(true);
      expect(worker.completed).toBe(true);

      const jobs = await jobsForUser(scenario.userId);
      expect(jobs).toHaveLength(1);
      jobId = jobs[0]!.id;
      scenario.trackJob(jobId);

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, jobId));
      expect(job).toMatchObject({ purpose: 'worker_chat', status: 'COMPLETED' });

      // No output means the reserved request is returned.
      expect(await waitForQuotaCount(workerId, 0)).toBe(0);
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
    }
  }, 20_000);

  it('refunds the quota when a completed job emits only an empty chunk', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const workerId = scenario.workerIds[0]!;
      const token = await mintSessionToken(workerId);

      const pending = postWorkerChat(app, token, chatPayload());
      const worker = await runFakeWorker(app, token, ['']);
      const response = await pending;

      // One empty token chunk makes outputTokens 1, but the reply is still
      // empty: the request must fail and the reserved request be returned.
      expect(response.statusCode).toBe(502);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'EMPTY_RESPONSE',
      );
      expect(worker.accepted).toBe(true);
      expect(worker.completed).toBe(true);

      const jobs = await jobsForUser(scenario.userId);
      expect(jobs).toHaveLength(1);
      jobId = jobs[0]!.id;
      scenario.trackJob(jobId);

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, jobId));
      expect(job).toMatchObject({ purpose: 'worker_chat', status: 'COMPLETED' });

      expect(await waitForQuotaCount(workerId, 0)).toBe(0);
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
    }
  }, 20_000);

  it('refunds the quota when scheduling throws NO_CAPACITY', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    try {
      const workerId = scenario.workerIds[0]!;

      // Occupy the only eligible worker with an active lease that does not
      // expire, so the request passes model resolution and consumes quota but
      // submission throws before any worker can run the job.
      const busyJobId = randomUUID();
      scenario.trackJob(busyJobId);
      await db.insert(inferenceJobs).values({
        id: busyJobId,
        userId: scenario.userId,
        modelId: scenario.modelId,
        status: 'ASSIGNED',
        priority: 0,
        maxInputTokens: 1,
        maxOutputTokens: 1,
        deadlineAt: new Date(Date.now() + 60_000),
        usageMetrics: { inputTokens: 1, outputTokens: 0, holdUnits: 0 },
      });
      await db.insert(jobAssignments).values({
        jobId: busyJobId,
        workerId,
        executionPlanId: scenario.planId,
        stageIndex: 0,
        attempt: 0,
        status: 'ASSIGNED',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });

      const token = await mintSessionToken(workerId);
      const response = await postWorkerChat(app, token, chatPayload());

      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'NO_CAPACITY',
      );

      // The unit was consumed and then refunded: the day row exists with 0.
      expect(await waitForQuotaCount(workerId, 0)).toBe(0);
      const [row] = await quotaRows(workerId);
      expect(row).toBeDefined();
      expect(row?.requestCount).toBe(0);

      const chatJobs = (await jobsForUser(scenario.userId)).filter(
        (job) => job.purpose === 'worker_chat',
      );
      expect(chatJobs).toHaveLength(1);
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  }, 20_000);
});
