import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { buildApp } from '../src/app.js';
import { mintSessionToken } from '../src/auth/workerAuth.js';
import { closeDb, db } from '../src/db/client.js';
import {
  creditAccounts,
  creditTransactions,
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  modelShards,
  models,
  verificationJobs,
} from '../src/db/schema.js';
import { readPromptHold } from '../src/jobs/promptHold.js';
import {
  redactPii,
  submitPreparedJob,
  verificationGuardFor,
} from '../src/jobs/service.js';
import { registerChatRoutes } from '../src/routes/chat.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { promptHoldKey, tokensKey } from '../src/redis/keys.js';
import {
  awaitVerificationIdle,
  setVerificationDrainForTests,
  verificationPromptKey,
} from '../src/verification/coordinator.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * The hold-write failure path needs a Redis outage that is inconvenient to
 * simulate for real, so only `writePromptHold` is swapped for a controllable
 * stub. `readPromptHold` and every other export stay real.
 */
const promptHoldState = vi.hoisted(() => ({ failWrite: false }));

vi.mock('../src/jobs/promptHold.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/jobs/promptHold.js')>();
  return {
    ...actual,
    writePromptHold: async (
      jobId: string,
      prompt: string,
      ttlSeconds: number,
    ): Promise<void> => {
      if (promptHoldState.failWrite) {
        throw new Error('simulated prompt hold write failure');
      }
      return actual.writePromptHold(jobId, prompt, ttlSeconds);
    },
  };
});

/**
 * `cancelJob` runs for real unless a test pins one call open with a manually
 * settled promise. `calls` proves the rollback path invoked it, and the
 * deferred handle lets a test prove the route awaits it before responding.
 */
interface DeferredCancel {
  resolve: () => void;
  reject: () => void;
}

const cancelState = vi.hoisted(() => ({
  calls: 0,
  deferNext: false,
  deferred: null as DeferredCancel | null,
}));

vi.mock('../src/jobs/service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/jobs/service.js')>();
  return {
    ...actual,
    cancelJob: async (jobId: string) => {
      cancelState.calls += 1;
      if (cancelState.deferNext) {
        cancelState.deferNext = false;
        type CancelResult = Awaited<ReturnType<typeof actual.cancelJob>>;
        return new Promise<CancelResult>((resolve, reject) => {
          cancelState.deferred = {
            resolve: () => resolve(undefined as unknown as CancelResult),
            reject: () => reject(new Error('simulated cancel failure')),
          };
        });
      }
      return actual.cancelJob(jobId);
    },
  };
});

/**
 * A hard test timeout skips a test's `finally`, so reset the shared stubs here
 * too; otherwise an armed flag could alter later tests. Settling any leftover
 * deferred cancel also unblocks a route awaiting it.
 */
afterEach(() => {
  promptHoldState.failWrite = false;
  cancelState.deferNext = false;
  const deferred = cancelState.deferred;
  cancelState.deferred = null;
  deferred?.resolve();
});

/**
 * Gateway worker-executed mode (worker-execution plan, Task 3).
 *
 * With `WORKER_EXECUTED_JOBS=true` the chat route must stage the prompt in the
 * ephemeral Redis hold and stream tokens through `StreamTokenExecutor`, so a
 * real worker can drive the job over the worker HTTP endpoints. These tests act
 * as that worker: poll, accept, post chunks, complete. The final test scans
 * Postgres and the captured application logs for the prompt marker.
 */

const env = process.env;
const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';
const VERIFICATION_SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface AcceptedAssignment {
  assignmentId: string;
  jobId: string;
  prompt: string;
  sampling?: unknown;
}

interface FakeWorkerOutcome {
  accepted: boolean;
  acceptedPrompt: string | null;
  acceptedSampling: unknown;
  chunksPosted: number;
  completed: boolean;
}

interface AssignmentSummary {
  assignmentId: string;
  jobId: string;
}

/**
 * Minimal worker: poll for the scenario's assignment, retry accept until the
 * gateway has written the hold, wait for the job to be STREAMING (so
 * `prepareExecution` has already snapshotted the assignment rows), then post
 * one chunk per request and complete.
 */
async function runFakeWorker(
  app: FastifyInstance,
  sessionToken: string,
  chunks: string[],
  options: {
    pollMs?: number;
    acceptRetryMs?: number;
    streamingWaitMs?: number;
  } = {},
): Promise<FakeWorkerOutcome> {
  const headers = { authorization: `Bearer ${sessionToken}` };
  const outcome: FakeWorkerOutcome = {
    accepted: false,
    acceptedPrompt: null,
    acceptedSampling: undefined,
    chunksPosted: 0,
    completed: false,
  };

  const pollDeadline = Date.now() + (options.pollMs ?? 5_000);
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

  const acceptDeadline = Date.now() + (options.acceptRetryMs ?? 2_000);
  let accepted: AcceptedAssignment | null = null;
  while (!accepted && Date.now() < acceptDeadline) {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/worker/assignments/${assignment.assignmentId}/accept`,
      headers,
    });
    if (response.statusCode === 200) {
      accepted = response.json() as AcceptedAssignment;
      break;
    }
    // 409 ASSIGNMENT_NOT_READY covers the submit -> hold-write window and any
    // lost race with a competing accept.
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
  outcome.acceptedSampling = accepted.sampling;

  const streaming = await waitForStreaming(
    accepted.jobId,
    options.streamingWaitMs ?? 3_000,
  );
  if (!streaming) {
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

async function jobStatus(jobId: string): Promise<string | null> {
  const [row] = await db
    .select({ status: inferenceJobs.status })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  return row?.status ?? null;
}

/** Latest job for the scenario; SSE responses do not carry the `jobId` field. */
async function latestJobId(scenario: JobsScenario): Promise<string> {
  const [row] = await db
    .select({ id: inferenceJobs.id })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, scenario.userId))
    .orderBy(desc(inferenceJobs.createdAt))
    .limit(1);
  if (!row) {
    throw new Error('expected the chat request to create a job');
  }
  return row.id;
}

/** Job plus a claimable assignment for the scenario's first worker. */
async function createPollableAssignment(
  scenario: JobsScenario,
  options: { stageIndex?: number; jobId?: string } = {},
): Promise<{ jobId: string; assignmentId: string }> {
  let jobId = options.jobId;
  if (jobId === undefined) {
    const [job] = await db
      .insert(inferenceJobs)
      .values({ userId: scenario.userId, modelId: scenario.modelId })
      .returning({ id: inferenceJobs.id });
    if (!job) {
      throw new Error('job insert failed');
    }
    jobId = job.id;
    scenario.trackJob(jobId);
  }

  const [assignment] = await db
    .insert(jobAssignments)
    .values({
      jobId,
      workerId: scenario.workerIds[0]!,
      executionPlanId: scenario.planId,
      stageIndex: options.stageIndex ?? 0,
      attempt: 0,
      status: 'ASSIGNED',
    })
    .returning({ id: jobAssignments.id });
  if (!assignment) {
    throw new Error('assignment insert failed');
  }
  return { jobId, assignmentId: assignment.id };
}

/** Wait until `executeJob` has transitioned the job to STREAMING. */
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

interface ChatRunResult {
  statusCode: number;
  contentType: string;
  body: string;
  json: Record<string, unknown>;
  worker: FakeWorkerOutcome;
  jobId: string | null;
}

async function runWorkerModeChat(input: {
  chatApp: FastifyInstance;
  workerApp: FastifyInstance;
  scenario: JobsScenario;
  promptText: string;
  chunks: string[];
  stream?: boolean;
  sampling?: Record<string, unknown>;
}): Promise<ChatRunResult> {
  const { chatApp, workerApp, scenario, promptText, chunks } = input;
  const sessionToken = await mintSessionToken(scenario.workerIds[0]!);

  // Start the chat request first, then act as the worker while it waits on the
  // token stream. Both run against the same DB/Redis, so the app instances are
  // interchangeable.
  const chatRequest = chatApp.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
    payload: {
      model: scenario.modelKey,
      messages: [{ role: 'user', content: promptText }],
      max_tokens: 64,
      stream: input.stream ?? false,
      ...(input.sampling === undefined ? {} : input.sampling),
    },
  });
  const worker = await runFakeWorker(workerApp, sessionToken, chunks);
  const response = await chatRequest;

  const contentType = String(response.headers['content-type'] ?? '');
  const json = contentType.includes('application/json')
    ? (response.json() as Record<string, unknown>)
    : {};
  return {
    statusCode: response.statusCode,
    contentType,
    body: response.body,
    json,
    worker,
    jobId: typeof json.jobId === 'string' ? json.jobId : null,
  };
}

/** Remove the per-job Redis artifacts the jobs service does not clean up. */
async function cleanupRedis(jobId: string | null): Promise<void> {
  const redis = await getRedis();
  if (jobId) {
    await redis.del(promptHoldKey(jobId));
    const assignments = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(eq(jobAssignments.jobId, jobId));
    await Promise.all(
      assignments.map((assignment) => redis.del(tokensKey(assignment.id))),
    );
  }
}

/** JSON snapshot of every row a completed job can touch, for the privacy scan. */
async function jobRowsAsText(
  scenario: JobsScenario,
  jobId: string,
): Promise<string> {
  const [job] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId));
  const assignments = await db
    .select()
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId));
  const metrics = await db
    .select()
    .from(jobMetrics)
    .where(eq(jobMetrics.jobId, jobId));
  const transactions = await db
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.accountId, scenario.accountId));
  const [account] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.id, scenario.accountId));
  const [plan] = await db
    .select()
    .from(executionPlans)
    .where(eq(executionPlans.id, scenario.planId));
  const [model] = await db
    .select()
    .from(models)
    .where(eq(models.id, scenario.modelId));
  return JSON.stringify({
    job,
    assignments,
    metrics,
    transactions,
    account,
    plan,
    model,
  });
}

/**
 * These tests are about worker execution, not sampling: pin verification
 * detection off so a random 1% hash hit cannot add shadow jobs to their
 * assertions. The sampled-verification case below opts back in locally.
 */
beforeAll(() => {
  env[VERIFICATION_SAMPLE_ENV] = '0';
});

afterAll(async () => {
  delete env[WORKER_MODE_ENV];
  delete env[VERIFICATION_SAMPLE_ENV];
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when the suite failed before opening a connection.
  }
});

describe('gateway worker-executed mode', () => {
  it('completes a chat request from worker HTTP chunks', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    const promptText = `hold-only prompt ${randomUUID()}`;
    let jobId: string | null = null;
    try {
      const result = await runWorkerModeChat({
        chatApp: app,
        workerApp: app,
        scenario,
        promptText,
        chunks: ['Hello', 'worker'],
      });
      jobId = result.jobId;

      expect(result.statusCode).toBe(200);
      expect(result.json.status).toBe('completed');
      expect(result.json.output).toBe('Hello worker');
      expect(result.json.choices).toMatchObject([
        { message: { role: 'assistant', content: 'Hello worker' } },
      ]);
      expect(result.json.usage).toMatchObject({ completion_tokens: 2 });

      expect(result.worker.accepted).toBe(true);
      expect(result.worker.chunksPosted).toBe(2);
      expect(result.worker.completed).toBe(true);
      // The accept response carries the exact gateway-built ChatML prompt
      // (PII-redacted per message, assistant generation cue appended).
      expect(result.worker.acceptedPrompt).toBe(
        `<|startoftext|><|im_start|>user\n${redactPii(promptText)}<|im_end|>\n` +
          '<|im_start|>assistant\n<think></think>',
      );

      expect(jobId).toEqual(expect.any(String));
      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, jobId!));
      expect(job?.status).toBe('COMPLETED');

      const assignments = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, jobId!));
      expect(assignments.map((row) => row.status)).toEqual(['COMPLETED']);

      // A completed worker-executed job pays its contributor: 10 base units
      // plus one unit per output token (2 chunks posted above).
      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(
          and(
            eq(creditAccounts.ownerType, 'worker'),
            eq(creditAccounts.ownerId, assignments[0].workerId),
          ),
        );
      const [reward] = await db
        .select()
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.accountId, account!.id),
            eq(creditTransactions.transactionType, 'JOB_REWARD'),
          ),
        );
      expect(reward).toMatchObject({
        amountUnits: 12,
        referenceId: jobId,
        idempotencyKey: `worker-reward:${jobId}:${assignments[0].workerId}`,
      });
      expect(account!.availableUnits).toBe(12);

      // The hold must not survive the settled job: TTL is only the backstop.
      expect(await readPromptHold(jobId!)).toBeNull();
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('forwards per-request sampling overrides to the worker on accept', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const result = await runWorkerModeChat({
        chatApp: app,
        workerApp: app,
        scenario,
        promptText: `sampling override prompt ${randomUUID()}`,
        chunks: ['Hello', 'worker'],
        sampling: {
          temperature: 0.9,
          repetition_penalty: 1.3,
          stop: ['CUSTOM_STOP'],
        },
      });
      jobId = result.jobId;

      expect(result.statusCode).toBe(200);
      expect(result.worker.accepted).toBe(true);
      expect(result.worker.completed).toBe(true);
      // Resolved server-side (defaults filled, always-on stops first) and
      // persisted on the job so the accept response can forward it.
      expect(result.worker.acceptedSampling).toEqual({
        temperature: 0.9,
        top_k: 50,
        repetitionPenalty: 1.3,
        stop: ['<|im_end|>', '<|im_start|>', 'CUSTOM_STOP'],
      });
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('forwards the resolved sampling defaults on accept when no overrides are sent', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const result = await runWorkerModeChat({
        chatApp: app,
        workerApp: app,
        scenario,
        promptText: `sampling defaults prompt ${randomUUID()}`,
        chunks: ['Hello', 'worker'],
      });
      jobId = result.jobId;

      expect(result.statusCode).toBe(200);
      expect(result.worker.accepted).toBe(true);
      expect(result.worker.acceptedSampling).toEqual({
        temperature: 0.1,
        top_k: 50,
        repetitionPenalty: 1.1,
        stop: ['<|im_end|>', '<|im_start|>'],
      });
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('streams worker chunks as SSE when stream=true', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    try {
      const result = await runWorkerModeChat({
        chatApp: app,
        workerApp: app,
        scenario,
        promptText: `streamed prompt ${randomUUID()}`,
        chunks: ['streamed', 'from', 'worker'],
        stream: true,
      });
      // SSE responses carry no `jobId` body field; resolve it durably.
      jobId = await latestJobId(scenario);

      expect(result.statusCode).toBe(200);
      expect(result.contentType).toMatch(/text\/event-stream/);
      const events = result.body
        .split('\n\n')
        .map((event) => event.trim())
        .filter((event) => event.length > 0);
      expect(events.at(-1)).toBe('data: [DONE]');

      const chunks = events.slice(0, -1).map((event) => {
        expect(event.startsWith('data: ')).toBe(true);
        return JSON.parse(event.slice('data: '.length)) as {
          id: string;
          object: string;
          choices: Array<{ delta: { content: string } }>;
        };
      });
      expect(chunks).toHaveLength(3);
      expect(chunks.map((chunk) => chunk.choices[0]?.delta.content)).toEqual([
        'streamed',
        ' from',
        ' worker',
      ]);
      expect(chunks.map((chunk) => chunk.id)).toEqual([
        `chatcmpl-${jobId}`,
        `chatcmpl-${jobId}`,
        `chatcmpl-${jobId}`,
      ]);
      expect(result.worker.completed).toBe(true);
      expect(await jobStatus(jobId)).toBe('COMPLETED');
      expect(await readPromptHold(jobId)).toBeNull();
    } finally {
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('never writes the prompt to Postgres or the logs', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });

    // A dedicated chat app with a capturing logger: the built-in app logs to
    // stdout, which the test cannot inspect reliably on every platform.
    const logLines: string[] = [];
    const chatApp = Fastify({
      logger: {
        level: 'info',
        stream: { write: (line: string) => logLines.push(line) },
      },
    });
    registerChatRoutes(chatApp);
    const workerApp = buildApp();
    const marker = `hold-only-${randomUUID()}`;
    const promptText = `${marker} must never be durable`;
    let jobId: string | null = null;
    try {
      const result = await runWorkerModeChat({
        chatApp,
        workerApp,
        scenario,
        promptText,
        chunks: ['classified', 'payload'],
      });
      jobId = result.jobId;

      // Prove the worker path ran before trusting the absence assertions.
      expect(result.statusCode).toBe(200);
      expect(result.json.output).toBe('classified payload');
      expect(result.worker.accepted).toBe(true);
      expect(result.worker.acceptedPrompt).toContain(marker);
      expect(result.worker.completed).toBe(true);
      expect(jobId).toEqual(expect.any(String));

      const durable = await jobRowsAsText(scenario, jobId!);
      expect(durable.length).toBeGreaterThan(0);
      expect(durable).not.toContain(marker);
      expect(durable).not.toContain(promptText);

      const logs = logLines.join('');
      // A silent logger would make the absence check vacuous.
      expect(logs.length).toBeGreaterThan(0);
      expect(logs).not.toContain(marker);
      expect(logs).not.toContain(promptText);

      expect(await readPromptHold(jobId!)).toBeNull();
    } finally {
      await cleanupRedis(jobId);
      await workerApp.close();
      await chatApp.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  // Streaming commits SSE headers before the hold write, so `stream: true`
  // returns an SSE error frame instead of 503 by design for now.
  it('cancels the job and releases the hold when the prompt cannot be staged', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    // A capturing logger makes the failure entry observable without stdout.
    const logLines: string[] = [];
    const app = Fastify({
      logger: {
        level: 'info',
        stream: { write: (line: string) => logLines.push(line) },
      },
    });
    registerChatRoutes(app);
    const marker = `hold-failure-${randomUUID()}`;
    const promptText = `${marker} must never be logged`;
    let jobId: string | null = null;
    try {
      promptHoldState.failWrite = true;
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
        payload: {
          model: scenario.modelKey,
          messages: [{ role: 'user', content: promptText }],
          max_tokens: 64,
        },
      });

      expect(response.statusCode).toBe(503);
      expect(
        (response.json() as { error: { code: string } }).error.code,
      ).toBe('PROMPT_HOLD_UNAVAILABLE');

      // The job must not stay claimable-but-unexecutable until its deadline.
      jobId = await latestJobId(scenario);
      scenario.trackJob(jobId);
      expect(await jobStatus(jobId)).toBe('CANCELLED');

      // The credit hold is settled by the cancel, and no usage is charged.
      const ledger = await db
        .select({
          transactionType: creditTransactions.transactionType,
          referenceId: creditTransactions.referenceId,
        })
        .from(creditTransactions)
        .where(eq(creditTransactions.accountId, scenario.accountId));
      const jobEntries = ledger.filter((row) => row.referenceId === jobId);
      expect(jobEntries.map((row) => row.transactionType)).toEqual(
        expect.arrayContaining(['HOLD', 'HOLD_RELEASE']),
      );
      expect(
        jobEntries.some((row) => row.transactionType === 'USAGE'),
      ).toBe(false);

      const [account] = await db
        .select({ reservedUnits: creditAccounts.reservedUnits })
        .from(creditAccounts)
        .where(eq(creditAccounts.id, scenario.accountId));
      expect(Number(account?.reservedUnits)).toBe(0);

      // The failure is logged with its job id, never with the prompt.
      expect(logLines.length).toBeGreaterThan(0);
      const entries = logLines
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      const failures = entries.filter(
        (entry) => entry.event === 'prompt_hold_failed',
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]?.jobId).toBe(jobId);
      const logs = logLines.join('');
      expect(logs).not.toContain(marker);
      expect(logs).not.toContain(promptText);

      // The write failed, so nothing may remain under the hold key.
      expect(await readPromptHold(jobId)).toBeNull();
    } finally {
      promptHoldState.failWrite = false;
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('still returns 503 when the cancellation itself fails', async () => {
    env[WORKER_MODE_ENV] = 'true';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    let jobId: string | null = null;
    let responsePromise: Promise<{
      statusCode: number;
      json: () => unknown;
    }> | null = null;
    try {
      promptHoldState.failWrite = true;
      cancelState.calls = 0;
      cancelState.deferNext = true;
      responsePromise = app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
        payload: {
          model: scenario.modelKey,
          messages: [
            { role: 'user', content: `unstaged prompt ${randomUUID()}` },
          ],
          max_tokens: 64,
        },
      });

      // The route must await the cancel before replying: while the mocked
      // promise is unsettled no response may exist, which is what pins
      // `await cancelJob(...)` against a `void cancelJob(...)` regression.
      const cancelDeadline = Date.now() + 2_000;
      while (cancelState.calls === 0 && Date.now() < cancelDeadline) {
        await sleep(5);
      }
      expect(cancelState.calls).toBe(1);
      expect(cancelState.deferred).not.toBeNull();

      let responseSettled = false;
      void responsePromise.then(
        () => {
          responseSettled = true;
        },
        () => {
          responseSettled = true;
        },
      );
      await sleep(50);
      expect(responseSettled).toBe(false);

      // Rejecting the deferred simulates a failing cancel; the failure must
      // not mask the 503.
      cancelState.deferred?.reject();
      cancelState.deferred = null;
      const response = await responsePromise;
      expect(response.statusCode).toBe(503);
      expect(response.statusCode).not.toBe(500);
      expect(response.json()).toEqual({
        error: { code: 'PROMPT_HOLD_UNAVAILABLE' },
      });

      jobId = await latestJobId(scenario);
      scenario.trackJob(jobId);
      // The simulated cancel failed before touching the row, so the job keeps
      // its hold; only the response contract is under test here.
      expect(await jobStatus(jobId)).toBe('READY');
      expect(await readPromptHold(jobId)).toBeNull();
    } finally {
      promptHoldState.failWrite = false;
      cancelState.deferNext = false;
      const deferred = cancelState.deferred;
      cancelState.deferred = null;
      deferred?.resolve();
      if (responsePromise) {
        await responsePromise.catch(() => undefined);
      }
      await cleanupRedis(jobId);
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);

  it('still returns 200 when sampled verification cannot dispatch', async () => {
    env[WORKER_MODE_ENV] = 'true';
    env[VERIFICATION_SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    const redis = await getRedis();
    let jobId: string | null = null;
    let shadowJobId: string | null = null;
    try {
      setVerificationDrainForTests(true);
      // Design §5.2: verification needs the source worker's advertised
      // backend. The shared fixture omits it, so opt this worker in.
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
          },
        })
        .where(eq(hardwareProfiles.workerId, scenario.workerIds[0]!));

      const result = await runWorkerModeChat({
        chatApp: app,
        workerApp: app,
        scenario,
        promptText: `sampled prompt ${randomUUID()}`,
        chunks: ['sampled', 'verification', 'shadow', 'output'],
      });
      jobId = result.jobId;

      // The chat response is independent of the detached verification work.
      expect(result.statusCode).toBe(200);
      expect(result.json.output).toBe('sampled verification shadow output');
      await awaitVerificationIdle();

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId!));
      expect(verification).toBeDefined();
      expect(verification?.verdict).toBe('INCONCLUSIVE');
      expect(verification?.reason).toBe('NO_WORKER');
      shadowJobId = verification?.shadowJobId ?? null;
      expect(shadowJobId).toEqual(expect.any(String));

      // The only worker produced the source output, so the shadow is excluded
      // and dispatch fails; the durable row still records NO_WORKER.
      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId!));
      expect(shadow?.purpose).toBe('verification');
      expect(shadow?.status).toBe('FAILED');
      expect(shadow?.failureCode).toBe('NO_CAPACITY');
    } finally {
      if (shadowJobId !== null) {
        await redis.del(promptHoldKey(shadowJobId));
      }
      if (jobId !== null) {
        await redis.del(verificationPromptKey(jobId));
      }
      await cleanupRedis(jobId);
      setVerificationDrainForTests(false);
      env[VERIFICATION_SAMPLE_ENV] = '0';
      await app.close();
      await scenario.cleanup();
      delete env[WORKER_MODE_ENV];
    }
  }, 20_000);
});

describe('worker poll view model estimate', () => {
  it('carries the model key and shard VRAM estimate', async () => {
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    try {
      // The scenario model key is random; this test pins the wire value.
      await db
        .update(models)
        .set({ modelKey: 'm-test', revision: `r1-${randomUUID()}` })
        .where(eq(models.id, scenario.modelId));
      await db.insert(modelShards).values([
        {
          modelId: scenario.modelId,
          shardKey: 's0',
          firstLayer: 0,
          lastLayer: 14,
          sizeBytes: 600_000_000,
          sha256: 'a'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 's1',
          firstLayer: 15,
          lastLayer: 29,
          sizeBytes: 500_000_000,
          sha256: 'b'.repeat(64),
        },
      ]);
      const { jobId, assignmentId } = await createPollableAssignment(scenario);

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: {
          authorization: `Bearer ${await mintSessionToken(scenario.workerIds[0]!)}`,
        },
      });

      expect(poll.statusCode).toBe(200);
      expect(poll.json()).toEqual({
        assignments: [
          {
            assignmentId,
            jobId,
            stageIndex: 0,
            attempt: 0,
            model: 'm-test',
            // ceil(1_100_000_000 / 1_048_576) = 1050; 1049 MiB would be
            // 1_099_956_224 bytes, below the shard total.
            estimatedVramMb: 1050,
          },
        ],
      });
    } finally {
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, scenario.modelId));
      await app.close();
      await scenario.cleanup();
    }
  });

  it('omits both fields when the model has no shards', async () => {
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    try {
      const { jobId, assignmentId } = await createPollableAssignment(scenario);

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: {
          authorization: `Bearer ${await mintSessionToken(scenario.workerIds[0]!)}`,
        },
      });

      expect(poll.statusCode).toBe(200);
      const body = poll.json() as {
        assignments: Array<Record<string, unknown>>;
      };
      expect(body.assignments).toEqual([
        { assignmentId, jobId, stageIndex: 0, attempt: 0 },
      ]);
      expect(body.assignments[0]).not.toHaveProperty('model');
      expect(body.assignments[0]).not.toHaveProperty('estimatedVramMb');
    } finally {
      await app.close();
      await scenario.cleanup();
    }
  });

  it('reports each pipeline stage its own shard estimate', async () => {
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 3 });
    const app = buildApp();
    try {
      await db
        .update(models)
        .set({ modelKey: 'm-pp', revision: `r1-${randomUUID()}` })
        .where(eq(models.id, scenario.modelId));
      await db
        .update(executionPlans)
        .set({
          planJson: {
            modelKey: 'm-pp',
            revision: 'r1',
            layerCount: 45,
            stages: [
              {
                stageIndex: 0,
                shardKey: 'shard-a',
                firstLayer: 0,
                lastLayer: 14,
                workerGroup: 'rpc',
              },
              {
                stageIndex: 1,
                shardKey: 'shard-b',
                firstLayer: 15,
                lastLayer: 29,
                workerGroup: 'rpc',
              },
              {
                stageIndex: 2,
                shardKey: 'shard-c',
                firstLayer: 30,
                lastLayer: 44,
                workerGroup: 'front',
              },
            ],
          },
        })
        .where(eq(executionPlans.id, scenario.planId));
      await db.insert(modelShards).values([
        {
          modelId: scenario.modelId,
          shardKey: 'shard-a',
          firstLayer: 0,
          lastLayer: 14,
          sizeBytes: 512 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-b',
          firstLayer: 15,
          lastLayer: 29,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'b'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-c',
          firstLayer: 30,
          lastLayer: 44,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'c'.repeat(64),
        },
      ]);
      const stage0 = await createPollableAssignment(scenario, {
        stageIndex: 0,
      });
      await createPollableAssignment(scenario, {
        stageIndex: 1,
        jobId: stage0.jobId,
      });
      await createPollableAssignment(scenario, {
        stageIndex: 2,
        jobId: stage0.jobId,
      });

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: {
          authorization: `Bearer ${await mintSessionToken(scenario.workerIds[0]!)}`,
        },
      });

      expect(poll.statusCode).toBe(200);
      const body = poll.json() as {
        assignments: Array<Record<string, unknown>>;
      };
      expect(
        body.assignments.map((assignment) => assignment.stageIndex),
      ).toEqual([0, 1, 2]);
      // The model total is 1024 MiB. Each stage must report only its own
      // shard, so the old whole-model value must not appear anywhere.
      expect(
        body.assignments.map((assignment) => assignment.estimatedVramMb),
      ).toEqual([512, 256, 256]);
      expect(
        body.assignments.map((assignment) => assignment.model),
      ).toEqual(['m-pp', 'm-pp', 'm-pp']);
    } finally {
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, scenario.modelId));
      await app.close();
      await scenario.cleanup();
    }
  });

  it('falls back to the whole-model total when the stage shard has no manifest row', async () => {
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 3 });
    const app = buildApp();
    try {
      await db
        .update(models)
        .set({ modelKey: 'm-pp', revision: `r1-${randomUUID()}` })
        .where(eq(models.id, scenario.modelId));
      await db
        .update(executionPlans)
        .set({
          planJson: {
            modelKey: 'm-pp',
            revision: 'r1',
            layerCount: 45,
            stages: [
              {
                stageIndex: 0,
                shardKey: 'shard-x',
                firstLayer: 0,
                lastLayer: 14,
                workerGroup: 'rpc',
              },
              {
                stageIndex: 1,
                shardKey: 'shard-b',
                firstLayer: 15,
                lastLayer: 29,
                workerGroup: 'rpc',
              },
              {
                stageIndex: 2,
                shardKey: 'shard-c',
                firstLayer: 30,
                lastLayer: 44,
                workerGroup: 'front',
              },
            ],
          },
        })
        .where(eq(executionPlans.id, scenario.planId));
      // The manifest is populated for the plan's other stages (and one extra
      // shard), so only the assignment's own `shard-x` lookup misses.
      await db.insert(modelShards).values([
        {
          modelId: scenario.modelId,
          shardKey: 'shard-a',
          firstLayer: 0,
          lastLayer: 14,
          sizeBytes: 512 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-b',
          firstLayer: 15,
          lastLayer: 29,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'b'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-c',
          firstLayer: 30,
          lastLayer: 44,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'c'.repeat(64),
        },
      ]);
      const { jobId, assignmentId } = await createPollableAssignment(scenario, {
        stageIndex: 0,
      });

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: {
          authorization: `Bearer ${await mintSessionToken(scenario.workerIds[0]!)}`,
        },
      });

      expect(poll.statusCode).toBe(200);
      // A missing stage shard is not a reason to omit or throw: the worker
      // still needs a conservative whole-model total for its policy gate.
      expect(poll.json()).toEqual({
        assignments: [
          {
            assignmentId,
            jobId,
            stageIndex: 0,
            attempt: 0,
            model: 'm-pp',
            estimatedVramMb: 1024,
          },
        ],
      });
    } finally {
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, scenario.modelId));
      await app.close();
      await scenario.cleanup();
    }
  });

  it('falls back to the whole-model total for a malformed pipeline plan', async () => {
    const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
    const app = buildApp();
    try {
      await db
        .update(models)
        .set({ modelKey: 'm-pp', revision: `r1-${randomUUID()}` })
        .where(eq(models.id, scenario.modelId));
      // Pipeline-shaped model, but `stages` is not an array. A malformed plan
      // must degrade to the whole-model fallback instead of throwing.
      await db
        .update(executionPlans)
        .set({
          planJson: {
            modelKey: 'm-pp',
            revision: 'r1',
            layerCount: 45,
            stages: 'not-an-array',
          },
        })
        .where(eq(executionPlans.id, scenario.planId));
      await db.insert(modelShards).values([
        {
          modelId: scenario.modelId,
          shardKey: 'shard-a',
          firstLayer: 0,
          lastLayer: 14,
          sizeBytes: 512 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-b',
          firstLayer: 15,
          lastLayer: 29,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'b'.repeat(64),
        },
        {
          modelId: scenario.modelId,
          shardKey: 'shard-c',
          firstLayer: 30,
          lastLayer: 44,
          sizeBytes: 256 * 1024 * 1024,
          sha256: 'c'.repeat(64),
        },
      ]);
      const { jobId, assignmentId } = await createPollableAssignment(scenario);

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: {
          authorization: `Bearer ${await mintSessionToken(scenario.workerIds[0]!)}`,
        },
      });

      expect(poll.statusCode).toBe(200);
      expect(poll.json()).toEqual({
        assignments: [
          {
            assignmentId,
            jobId,
            stageIndex: 0,
            attempt: 0,
            model: 'm-pp',
            estimatedVramMb: 1024,
          },
        ],
      });
    } finally {
      await db
        .delete(modelShards)
        .where(eq(modelShards.modelId, scenario.modelId));
      await app.close();
      await scenario.cleanup();
    }
  });
});

describe('prepared verification jobs', () => {
  it('dispatches a shadow without credits and guards its replans', async () => {
    const scenario = await createJobsScenario({ workerCount: 2, stageCount: 1 });
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      const shadowWorkerId = scenario.workerIds[1]!;

      // The source worker advertises the runtime the shadow must match.
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
            llamacppBuild: 'test-build',
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));

      // The source job and its completed assignment; the shadow references it.
      const [source] = await db
        .insert(inferenceJobs)
        .values({
          userId: scenario.userId,
          modelId: scenario.modelId,
          status: 'COMPLETED',
          completedAt: new Date(),
        })
        .returning({ id: inferenceJobs.id });
      if (!source) {
        throw new Error('source job insert failed');
      }
      scenario.trackJob(source.id);
      await db.insert(jobAssignments).values({
        jobId: source.id,
        workerId: sourceWorkerId,
        executionPlanId: scenario.planId,
        stageIndex: 0,
        attempt: 0,
        status: 'COMPLETED',
      });

      const prompt = 'Contact alice@example.com about the shadow output.';
      const shadowJobId = randomUUID();
      const submitted = await submitPreparedJob({
        jobId: shadowJobId,
        userId: scenario.userId,
        modelId: scenario.modelId,
        planId: scenario.planId,
        prompt,
        maxOutputTokens: 64,
        purpose: 'verification',
        verificationOfJobId: source.id,
        excludeWorkerIds: [sourceWorkerId],
      });
      scenario.trackJob(shadowJobId);

      // The prompt is byte-for-byte the caller's string: no redaction/rebuild.
      expect(submitted.prompt).toBe(prompt);
      expect(submitted.holdUnits).toBe(0);
      expect(submitted.attempt).toBe(0);
      expect(submitted.planId).toBe(scenario.planId);
      expect(submitted.modelKey).toBe(scenario.modelKey);
      expect(submitted.assignments).toHaveLength(1);
      expect(submitted.assignments[0]?.workerId).toBe(shadowWorkerId);

      const [job] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(job?.purpose).toBe('verification');
      expect(job?.verificationOfJobId).toBe(source.id);
      expect(['RESERVED', 'ASSIGNED', 'READY']).toContain(job?.status);

      const assignments = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, shadowJobId));
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.workerId).toBe(shadowWorkerId);

      // No credit side effects: the ledger has no reference to the shadow and
      // the user's pre-existing account is untouched.
      const shadowTransactions = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(eq(creditTransactions.referenceId, shadowJobId));
      expect(shadowTransactions).toHaveLength(0);
      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(eq(creditAccounts.id, scenario.accountId));
      expect(Number(account?.availableUnits)).toBe(scenario.initialUnits);
      expect(Number(account?.reservedUnits)).toBe(0);

      // Replan safety (R-C1-9): a shadow replan keeps the source exclusion and
      // runtime pin; a normal user job gets no constraints.
      await expect(verificationGuardFor(shadowJobId)).resolves.toEqual({
        excludeWorkerIds: [sourceWorkerId],
        requireBackend: 'llamacpp',
        requireLlamacppBuild: 'test-build',
      });
      await expect(verificationGuardFor(source.id)).resolves.toEqual({
        excludeWorkerIds: [],
      });
    } finally {
      await scenario.cleanup();
    }
  }, 20_000);
});
