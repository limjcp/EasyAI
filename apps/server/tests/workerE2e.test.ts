import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CannedBackend,
  runWorker,
  type InferenceBackend,
  type TokenChunk,
  type WorkerConfig,
  type WorkerLogger,
} from '@easyai/worker';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  creditAccounts,
  creditTransactions,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { readPromptHold } from '../src/jobs/promptHold.js';
import { STREAM_EOF, readTokenStream } from '../src/jobs/tokenStream.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { capacityKey, hbKey, tokensKey } from '../src/redis/keys.js';
import { createJobsScenario, type JobsScenario } from './helpers/jobsScenario.js';

/**
 * End-to-end worker execution (worker-execution plan, Task 5).
 *
 * A real `@easyai/worker` process loop (`runWorker`) enrolls over HTTP,
 * reports capabilities, heartbeats, polls, accepts, generates with
 * `CannedBackend`, posts tokens, and completes while the gateway runs in
 * `WORKER_EXECUTED_JOBS=true` mode. The second case aborts the worker after it
 * has streamed tokens but before it can complete, and asserts the gateway's
 * 30 s stage deadline settles the job instead of hanging.
 *
 * Infrastructure: migrated Postgres and the compose Redis. The device key is
 * always written to a throwaway temp file, never to the developer's
 * `~/.easyai/device-key.json`. Prompt text stays in memory/ephemeral Redis;
 * assertions never log it.
 */

const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';

/** Exactly `MOCK_TOKENS` in `apps/server/src/jobs/mockExecutor.ts`. */
const CANNED_WORDS = ['Hello', 'from', 'the', 'mock', 'executor'];

/** Worker VRAM budget declared in `startWorker`; the fake GPU reports it free. */
const E2E_VRAM_MB = 2_000;
/**
 * Deterministic `nvidia-smi` row for the in-process worker. Without it the
 * capability re-report depends on the host GPU; with it the startup degraded
 * profile and the resolved re-report are exercised on every machine.
 */
const E2E_GPU_ROW = `EasyAI Test GPU, 000.00, 8192, ${E2E_VRAM_MB}`;

/** The job's per-stage deadline; the kill case must settle inside it. */
const STAGE_DEADLINE_MS = 30_000;
/** Brief's max window for the kill case to reach a terminal state. */
const KILL_SETTLE_LIMIT_MS = 35_000;

const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

let app: FastifyInstance;
let baseUrl = '';
let previousWorkerMode: string | undefined;

const tempDirs: string[] = [];
const registeredWorkerIds: string[] = [];
const assignmentIds: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs: number,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false = null;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) {
      return last;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function makeDeviceKeyPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-worker-e2e-'));
  tempDirs.push(dir);
  return path.join(dir, 'device-key.json');
}

interface RunningWorker {
  /** Resolves with the worker id from the registration log. */
  workerId: Promise<string>;
  /** Settles when the loop stops (rejects when the loop fails). */
  stopped: Promise<void>;
  abort(): void;
  warnings: string[];
}

/**
 * Starts `runWorker` in the background with a deterministic abort signal
 * (never SIGINT) and a quiet logger that keeps only operational messages.
 */
async function startWorker(input: {
  scenario: JobsScenario;
  label: string;
  backend: InferenceBackend;
}): Promise<RunningWorker> {
  const { scenario, label, backend } = input;
  const controller = new AbortController();
  const warnings: string[] = [];

  let resolveWorkerId: (workerId: string) => void = () => {};
  const workerId = new Promise<string>((resolve) => {
    resolveWorkerId = resolve;
  });

  const logger: WorkerLogger = {
    info: (message) => {
      const matched = /^\[worker\] registered (\S+)$/.exec(message);
      if (matched?.[1]) {
        registeredWorkerIds.push(matched[1]);
        resolveWorkerId(matched[1]);
      }
    },
    warn: (message) => {
      warnings.push(message);
    },
    error: (message) => {
      warnings.push(message);
    },
  };

  const config: WorkerConfig = {
    controlPlaneUrl: baseUrl,
    enrollToken: `seed-enroll-e2e-${runId}-${label}`,
    deviceKeyPath: await makeDeviceKeyPath(),
    backend: 'canned',
    role: 'single',
    modelKeys: [scenario.modelKey],
    // The scenario plan requires 1000 MB/stage; the scheduler adds 15%.
    vramMb: E2E_VRAM_MB,
  };

  const stopped = runWorker(config, backend, undefined, {
    signal: controller.signal,
    pollIntervalMs: 50,
    heartbeatIntervalMs: 10_000,
    logger,
    // Startup posts the degraded profile; this probe resolves immediately so
    // the one-shot resolved-GPU re-report is deterministic on every host.
    profileDeps: { execSmi: () => E2E_GPU_ROW },
  });
  // The loop may fail before registering; keep the rejection handled and let
  // `workerIdOrFailure` report it with context.
  stopped.catch(() => undefined);

  return {
    workerId,
    stopped,
    abort: () => controller.abort(),
    warnings,
  };
}

/** Registration failure is more useful than a bare wait timeout. */
async function workerIdOrFailure(worker: RunningWorker): Promise<string> {
  return Promise.race([
    worker.workerId,
    worker.stopped.then(() => {
      throw new Error(
        `worker stopped before registering: ${worker.warnings.join(' | ')}`,
      );
    }),
  ]);
}

/** Heartbeat is written after capabilities, so this proves both landed. */
async function waitForHeartbeat(workerId: string): Promise<void> {
  const redis = await getRedis();
  await waitFor(
    async () => (await redis.get(hbKey(workerId))) !== null,
    `worker ${workerId} heartbeat`,
    10_000,
  );
}

interface ChatResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

function postChatCompletion(
  scenario: JobsScenario,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<ChatResponse> {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${scenario.apiKeySecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: scenario.modelKey, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async (response) => ({
    statusCode: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }));
}

async function latestJobIds(scenario: JobsScenario): Promise<string[]> {
  const rows = await db
    .select({ id: inferenceJobs.id })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, scenario.userId))
    .orderBy(desc(inferenceJobs.createdAt));
  return rows.map((row) => row.id);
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

async function assignmentsFor(jobId: string) {
  return db
    .select()
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId))
    .orderBy(jobAssignments.stageIndex);
}

/** Reads every buffered entry; ends after a short empty read. */
async function readStreamChunks(assignmentId: string): Promise<TokenChunk[]> {
  const chunks: TokenChunk[] = [];
  let lastId = '0';
  for (;;) {
    const entry = await readTokenStream(assignmentId, lastId, 100);
    if (!entry) {
      return chunks;
    }
    lastId = entry.id;
    chunks.push(entry.chunk);
  }
}

/** Last index a worker has actually appended to the assignment stream. */
async function lastStreamIndex(assignmentId: string): Promise<number | null> {
  const redis = await getRedis();
  const entry = await redis.xLastEntry(tokensKey(assignmentId));
  if (!entry) {
    return null;
  }
  const index = Number(entry.fields.index);
  return Number.isSafeInteger(index) ? index : null;
}

/**
 * Backend fixture for the kill case: emits enough chunks to force one
 * mid-generation batch POST (128), then waits for the worker's abort signal.
 */
function stallingBackend(tokenCount: number): InferenceBackend {
  return {
    async generate(_prompt, { maxTokens, signal }, onToken) {
      const limit = Math.min(tokenCount, Math.max(0, Math.trunc(maxTokens)));
      for (let index = 0; index < limit; index += 1) {
        onToken({ token: `chunk-${index}`, index });
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      const error = new Error('generation aborted');
      error.name = 'AbortError';
      throw error;
    },
  };
}

beforeAll(async () => {
  process.env.VERIFICATION_SAMPLE_RATE = '0';
  previousWorkerMode = process.env[WORKER_MODE_ENV];
  process.env[WORKER_MODE_ENV] = 'true';
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    throw new Error('expected the test server to bind a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  try {
    if (previousWorkerMode === undefined) {
      delete process.env[WORKER_MODE_ENV];
    } else {
      process.env[WORKER_MODE_ENV] = previousWorkerMode;
    }

    if (app) {
      await app.close();
    }

    const redis = await getRedis();
    await Promise.all([
      ...assignmentIds.map((assignmentId) =>
        redis.del(tokensKey(assignmentId)).catch(() => undefined),
      ),
      ...registeredWorkerIds.flatMap((workerId) => [
        redis.del(hbKey(workerId)).catch(() => undefined),
        redis.del(capacityKey(workerId)).catch(() => undefined),
      ]),
    ]);

    if (registeredWorkerIds.length > 0) {
      // Assignments first: scenario cleanup normally removed them, but a
      // failed assertion must not leave a foreign key behind.
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.workerId, registeredWorkerIds));
      await db
        .delete(hardwareProfiles)
        .where(inArray(hardwareProfiles.workerId, registeredWorkerIds));
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, registeredWorkerIds));
      await db.delete(workers).where(inArray(workers.id, registeredWorkerIds));
    }

    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  } finally {
    try {
      await closeRedis();
      await closeDb();
    } catch {
      // Nothing to close when the suite failed before opening a connection.
    }
  }
});

describe('worker end-to-end execution', () => {
  it('streams a chat completion through a live worker and bills the output', async () => {
    const scenario = await createJobsScenario({
      workerCount: 0,
      stageCount: 1,
    });
    const worker = await startWorker({
      scenario,
      label: 'happy',
      backend: new CannedBackend(),
    });
    const promptMarker = `hold-only-${randomUUID()}`;
    let jobId: string | null = null;

    try {
      const workerId = await workerIdOrFailure(worker);
      await waitForHeartbeat(workerId);

      const response = await postChatCompletion(
        scenario,
        {
          messages: [{ role: 'user', content: `${promptMarker} hello` }],
          max_tokens: 64,
        },
        30_000,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body.status).toBe('completed');
      expect(response.body.output).toBe(CANNED_WORDS.join(' '));
      expect(response.body.choices).toMatchObject([
        { message: { role: 'assistant', content: CANNED_WORDS.join(' ') } },
      ]);
      expect(response.body.usage).toMatchObject({ completion_tokens: 5 });

      jobId =
        typeof response.body.jobId === 'string' ? response.body.jobId : null;
      expect(jobId).toEqual(expect.any(String));
      scenario.trackJob(jobId!);

      // Live register → capabilities → heartbeat evidence.
      const [registered] = await db
        .select()
        .from(workers)
        .where(eq(workers.id, workerId));
      expect(registered?.status).toBe('active');
      expect(registered?.protocolVersion).toBe('1.0');
      expect(registered?.lastSeenAt).toBeInstanceOf(Date);

      // Hardware profiles are append-only. The worker posts capabilities
      // twice: once degraded at startup and once when the background probe
      // resolves. Accept one-or-more rows, but the newest row must carry the
      // resolved GPU telemetry and the live worker's advertised VRAM budget.
      const profiles = await db
        .select()
        .from(hardwareProfiles)
        .where(eq(hardwareProfiles.workerId, workerId))
        .orderBy(desc(hardwareProfiles.observedAt));
      expect(profiles.length).toBeGreaterThanOrEqual(1);
      const latestProfile = profiles[0];
      expect(latestProfile?.gpuJson).toMatchObject({
        telemetry: 'available',
        model: 'EasyAI Test GPU',
        vramAvailableMb: E2E_VRAM_MB,
      });
      expect(latestProfile?.backendCapabilities).toMatchObject({
        models: [scenario.modelKey],
      });

      // The worker's five canned tokens, then the completion terminator.
      const [assignment] = await assignmentsFor(jobId!);
      expect(assignment).toBeDefined();
      assignmentIds.push(assignment!.id);
      expect(assignment?.status).toBe('COMPLETED');

      const chunks = await readStreamChunks(assignment!.id);
      expect(chunks.map((chunk) => chunk.token)).toEqual([
        ...CANNED_WORDS,
        STREAM_EOF,
      ]);
      expect(chunks.map((chunk) => chunk.index)).toEqual([0, 1, 2, 3, 4, 5]);

      // Durable job state and output billing.
      const job = await jobRow(jobId!);
      expect(job.status).toBe('COMPLETED');
      expect(job.usageMetrics).toMatchObject({ outputTokens: 5 });
      expect(job.failureCode).toBeNull();

      const transactions = await db
        .select()
        .from(creditTransactions)
        .where(eq(creditTransactions.accountId, scenario.accountId));
      const usage = transactions.find(
        (row) =>
          row.referenceId === jobId && row.transactionType === 'USAGE',
      );
      expect(usage?.amountUnits).toBe(-5);
      expect(
        transactions.some(
          (row) =>
            row.referenceId === jobId &&
            row.transactionType === 'HOLD_RELEASE',
        ),
      ).toBe(true);

      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(eq(creditAccounts.id, scenario.accountId));
      expect(Number(account?.availableUnits)).toBe(scenario.initialUnits - 5);
      expect(Number(account?.reservedUnits)).toBe(0);

      // Privacy: prompt text never becomes durable state.
      const durable = JSON.stringify({
        job,
        assignments: await assignmentsFor(jobId!),
      });
      expect(durable).not.toContain(promptMarker);
      expect(await readPromptHold(jobId!)).toBeNull();
    } finally {
      worker.abort();
      await worker.stopped.catch(() => undefined);
      await scenario.cleanup();
    }
  }, 40_000);

  it('fails the job within the stage deadline when the worker dies mid-stream', async () => {
    const scenario = await createJobsScenario({
      workerCount: 0,
      stageCount: 1,
    });
    const worker = await startWorker({
      scenario,
      label: 'kill',
      backend: stallingBackend(130),
    });
    let jobId: string | null = null;

    try {
      const workerId = await workerIdOrFailure(worker);
      await waitForHeartbeat(workerId);

      const before = new Set(await latestJobIds(scenario));
      const pendingChat = postChatCompletion(
        scenario,
        {
          messages: [{ role: 'user', content: `kill-case ${randomUUID()}` }],
          max_tokens: 200,
        },
        STAGE_DEADLINE_MS + 15_000,
      );

      jobId = await waitFor(
        async () => {
          const ids = await latestJobIds(scenario);
          return ids.find((id) => !before.has(id)) ?? null;
        },
        'the chat request to create a job',
        10_000,
      );
      scenario.trackJob(jobId);

      const assignment = await waitFor(
        async () => {
          const rows = await assignmentsFor(jobId!);
          const row = rows[0];
          return row && row.status === 'ACCEPTED' ? row : null;
        },
        'the worker to accept the assignment',
        15_000,
      );
      assignmentIds.push(assignment.id);

      // The worker buffers up to 128 chunks before its first POST; entering
      // the stream proves it is genuinely mid-stream before we kill it.
      await waitFor(
        async () => {
          const index = await lastStreamIndex(assignment.id);
          return index !== null && index >= 127 ? index : null;
        },
        '128 streamed tokens',
        20_000,
      );

      const killedAt = Date.now();
      worker.abort();
      await worker.stopped.catch(() => undefined);

      const response = await pendingChat;
      const elapsedMs = Date.now() - killedAt;

      // The gateway must settle the job, not hang: STAGE_TIMEOUT at 30 s.
      expect(response.statusCode).toBe(504);
      expect(response.body).toEqual({ error: { code: 'STAGE_TIMEOUT' } });
      // No tight timing: the only contract is "settles, never hangs".
      expect(elapsedMs).toBeLessThanOrEqual(KILL_SETTLE_LIMIT_MS);

      const job = await jobRow(jobId);
      expect(job.status).toBe('FAILED');
      expect(job.failureCode).toBe('STAGE_TIMEOUT');

      const [failedAssignment] = await assignmentsFor(jobId);
      expect(failedAssignment?.status).toBe('FAILED');
      // Credits are released, not charged, on a failed stage.
      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(eq(creditAccounts.id, scenario.accountId));
      expect(Number(account?.reservedUnits)).toBe(0);
      expect(await readPromptHold(jobId)).toBeNull();
    } finally {
      worker.abort();
      await worker.stopped.catch(() => undefined);
      await scenario.cleanup();
    }
  }, 60_000);
});
