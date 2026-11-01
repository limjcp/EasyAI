import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { mintApiKey } from '../../src/auth/keys.js';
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
import { seed } from '../../src/db/seed.js';
import { executeJob, submitJob } from '../../src/jobs/service.js';
import type { ChatMessage } from '../../src/jobs/types.js';
import { getRedis } from '../../src/redis/client.js';
import { cancelKey, capacityKey, hbKey, leaseKey } from '../../src/redis/keys.js';
import { findEligibleWorkers } from '../../src/scheduler/eligibility.js';

/**
 * Task 9 end-to-end fixtures.
 *
 * `spawnMockPool(n)` enrolls n mock workers through the real worker API,
 * submits a hardware profile, and keeps their Redis heartbeats fresh until
 * `stop()` is called. `waitForHealthyWorkers(n)` polls the Task 6 scheduler so
 * the pool is proven eligible before a chat completion is attempted.
 *
 * The two completion helpers use the public HTTP gateway. The reject scenario
 * necessarily starts from the jobs service (so the assignment exists before
 * execution begins) but rejects through the real authenticated worker endpoint
 * and then resumes the normal Task 7 execute/replan path.
 */

const MODEL_KEY = 'm27';
const MODEL_REVISION = 'r1';
export const E2E_MODEL = `${MODEL_KEY}/${MODEL_REVISION}`;

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEALTH_TIMEOUT_MS = 15_000;
const HEARTBEAT_RAM_MB = 64_000;
const HEARTBEAT_VRAM_MB = 40_000;

const RUN_ID = `${Date.now()}-${randomUUID().slice(0, 8)}`;

export interface ChatPayload {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  max_tokens?: number;
}

export interface ChatCompletionResult {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: Record<string, unknown>;
  rawBody: string;
  events: string[];
  done: boolean;
  jobId: string | null;
}

export interface LedgerTransaction {
  id: string;
  transactionType: string;
  amountUnits: number;
  referenceType: string | null;
  referenceId: string | null;
}

export interface E2eAccount {
  accountId: string;
  userId: string;
  availableUnits: number;
  reservedUnits: number;
  transactions: LedgerTransaction[];
}

export interface WorkerRejectOutcome {
  status: string;
  jobId: string;
  rejectStatusCode: number;
  attempts: number[];
  oldStatuses: string[];
  newStatuses: string[];
  output: string;
}

export interface MockWorker {
  workerId: string;
  sessionToken: string;
  refreshToken: string;
}

export interface MockWorkerPool {
  userId: string;
  workerIds: string[];
  workers: MockWorker[];
  stop(): Promise<void>;
}

interface InternalWorker extends MockWorker {
  timer: NodeJS.Timeout | null;
  stopped: boolean;
}

interface InternalPool {
  userId: string;
  apiKeySecret: string;
  workerIds: string[];
  workers: InternalWorker[];
  app: FastifyInstance;
  jobIds: Set<string>;
  running: boolean;
}

let activePool: InternalPool | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireActivePool(): InternalPool {
  if (!activePool) {
    throw new Error('mock worker pool has not been spawned');
  }
  return activePool;
}

async function ensureSeededModel(): Promise<void> {
  const [model] = await db
    .select({ id: models.id })
    .from(models)
    .where(
      and(
        eq(models.modelKey, MODEL_KEY),
        eq(models.revision, MODEL_REVISION),
      ),
    )
    .limit(1);

  if (model) {
    const [plan] = await db
      .select({ id: executionPlans.id })
      .from(executionPlans)
      .where(eq(executionPlans.modelId, model.id))
      .limit(1);
    if (plan) {
      return;
    }
  }

  // The seeded m27/r1 model + plan is the documented e2e prerequisite. Repair
  // a half-seeded local database instead of failing with an opaque 400.
  await seed();
}

async function sendHeartbeat(
  internal: InternalPool,
  worker: InternalWorker,
): Promise<number> {
  try {
    const response = await internal.app.inject({
      method: 'POST',
      url: '/v1/worker/heartbeat',
      headers: { authorization: `Bearer ${worker.sessionToken}` },
      payload: {
        availableRamMb: HEARTBEAT_RAM_MB,
        availableVramMb: HEARTBEAT_VRAM_MB,
        gpuUtilization: 5,
        temperatureC: 42,
      },
    });
    return response.statusCode;
  } catch {
    return 0;
  }
}

function scheduleHeartbeats(
  internal: InternalPool,
  worker: InternalWorker,
): void {
  const tick = (): void => {
    if (!internal.running || worker.stopped) {
      return;
    }
    worker.timer = setTimeout(() => {
      void sendHeartbeat(internal, worker).finally(tick);
    }, HEARTBEAT_INTERVAL_MS);
    worker.timer.unref();
  };
  tick();
}

async function registerMockWorker(
  internal: InternalPool,
  index: number,
): Promise<InternalWorker> {
  const label = `${RUN_ID}-${index + 1}`;
  const registered = await internal.app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    payload: {
      protocolVersion: '1.0',
      devicePublicKey: `ed25519:e2e-worker-${label}`,
      enrollToken: `seed-enroll-e2e-${label}`,
    },
  });
  if (registered.statusCode !== 201) {
    throw new Error(
      `mock worker register failed: ${registered.statusCode} ${registered.body}`,
    );
  }
  const body = registered.json() as {
    workerId: string;
    sessionToken: string;
    refreshToken: string;
  };

  const capabilities = await internal.app.inject({
    method: 'POST',
    url: '/v1/worker/capabilities',
    headers: { authorization: `Bearer ${body.sessionToken}` },
    payload: {
      cpuJson: { arch: 'x86_64', cores: 8 },
      gpuJson: { model: 'e2e-mock-gpu', vramAvailableMb: HEARTBEAT_VRAM_MB },
      ramTotalMb: HEARTBEAT_RAM_MB,
      ramAvailableMb: HEARTBEAT_RAM_MB,
      backendCapabilities: {
        models: [MODEL_KEY],
        backends: ['llama.cpp'],
      },
      benchmarkJson: { rttMs: 2, downMbps: 1_000, upMbps: 1_000 },
    },
  });
  if (capabilities.statusCode !== 201) {
    throw new Error(
      `mock worker capabilities failed: ${capabilities.statusCode} ${capabilities.body}`,
    );
  }

  const worker: InternalWorker = {
    workerId: body.workerId,
    sessionToken: body.sessionToken,
    refreshToken: body.refreshToken,
    timer: null,
    stopped: false,
  };
  internal.workerIds.push(worker.workerId);
  internal.workers.push(worker);

  const initialStatus = await sendHeartbeat(internal, worker);
  if (initialStatus !== 200) {
    throw new Error(
      `mock worker initial heartbeat failed with ${initialStatus}`,
    );
  }
  scheduleHeartbeats(internal, worker);
  return worker;
}

function publicPool(internal: InternalPool): MockWorkerPool {
  return {
    userId: internal.userId,
    workerIds: [...internal.workerIds],
    workers: internal.workers.map((worker) => ({
      workerId: worker.workerId,
      sessionToken: worker.sessionToken,
      refreshToken: worker.refreshToken,
    })),
    stop: stopMockPool,
  };
}

/**
 * Registers `count` workers through `POST /v1/worker/register`, gives each a
 * hardware profile, writes an initial heartbeat, and keeps the heartbeat fresh
 * every 5 s (the scheduler's freshness window is 15 s).
 */
export async function spawnMockPool(count: number): Promise<MockWorkerPool> {
  if (!Number.isInteger(count) || count <= 0) {
    throw new TypeError('mock pool size must be a positive integer');
  }
  if (activePool) {
    throw new Error('mock worker pool is already running');
  }

  const app = buildApp();
  await app.ready();
  let internal: InternalPool | null = null;

  try {
    await ensureSeededModel();

    const userId = randomUUID();
    await db.insert(users).values({
      id: userId,
      email: `e2e-pool-${RUN_ID}@test.local`,
      status: 'active',
    });
    const { secret } = await mintApiKey(userId, ['chat']);

    internal = {
      userId,
      apiKeySecret: secret,
      workerIds: [],
      workers: [],
      app,
      jobIds: new Set(),
      running: true,
    };
    activePool = internal;

    for (let index = 0; index < count; index += 1) {
      await registerMockWorker(internal, index);
    }
    return publicPool(internal);
  } catch (error) {
    if (internal) {
      await stopMockPool().catch(() => undefined);
    } else {
      await app.close().catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Waits until at least `count` pool workers are eligible under the Task 6
 * scheduler filters (fresh heartbeat, matching model/backend capabilities,
 * active protocol). Returns the healthy worker ids.
 */
export async function waitForHealthyWorkers(
  count: number,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<string[]> {
  const internal = requireActivePool();
  if (!Number.isInteger(count) || count <= 0) {
    throw new TypeError('expected worker count must be a positive integer');
  }

  const wanted = new Set(internal.workerIds);
  const deadline = Date.now() + timeoutMs;
  let healthy: string[] = [];

  while (Date.now() <= deadline) {
    const eligible = await findEligibleWorkers({
      modelKey: MODEL_KEY,
      requireVramMb: 0,
    });
    healthy = eligible
      .map((worker) => worker.workerId)
      .filter((workerId) => wanted.has(workerId));
    if (healthy.length >= count) {
      return healthy;
    }
    await sleep(100);
  }

  throw new Error(
    `expected ${count} healthy mock workers, saw ${healthy.length} after ${timeoutMs} ms`,
  );
}

function parseSseEvents(rawBody: string): string[] {
  return rawBody
    .split(/\r?\n\r?\n/)
    .map((event) => event.trim())
    .filter((event) => event.length > 0);
}

function jobIdFromEvents(events: string[]): string | null {
  for (const event of events) {
    const jsonStart = event.indexOf('{');
    if (jsonStart < 0) {
      continue;
    }
    try {
      const payload = JSON.parse(event.slice(jsonStart)) as { id?: unknown };
      if (
        typeof payload.id === 'string' &&
        payload.id.startsWith('chatcmpl-')
      ) {
        return payload.id.slice('chatcmpl-'.length);
      }
    } catch {
      // Non-JSON SSE events are not chunk payloads.
    }
  }
  return null;
}

/**
 * Calls the public `POST /v1/chat/completions` endpoint with the pool's API
 * key. For `stream:true` the buffered `inject` response is split into SSE
 * events; `done` is true only when the last event is `data: [DONE]`.
 */
export async function submitChatCompletion(
  payload: ChatPayload,
  options: { stream: boolean },
): Promise<ChatCompletionResult> {
  const internal = requireActivePool();
  const response = await internal.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${internal.apiKeySecret}` },
    payload: { ...payload, stream: options.stream },
  });

  const contentType = String(response.headers['content-type'] ?? '');
  const body = contentType.includes('application/json')
    ? (response.json() as Record<string, unknown>)
    : {};
  const events = options.stream ? parseSseEvents(response.body) : [];
  const jobId =
    typeof body.jobId === 'string'
      ? body.jobId
      : jobIdFromEvents(events);

  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body,
    rawBody: response.body,
    events,
    done: events.at(-1) === 'data: [DONE]',
    jobId,
  };
}

/** Credit account + append-only ledger for the pool's user. */
export async function getE2eAccount(): Promise<E2eAccount> {
  const internal = requireActivePool();
  const [account] = await db
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'user'),
        eq(creditAccounts.ownerId, internal.userId),
      ),
    )
    .limit(1);
  if (!account) {
    throw new Error('e2e credit account has not been created yet');
  }

  const rows = await db
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.accountId, account.id))
    .orderBy(creditTransactions.createdAt);

  return {
    accountId: account.id,
    userId: internal.userId,
    availableUnits: Number(account.availableUnits),
    reservedUnits: Number(account.reservedUnits),
    transactions: rows.map((row) => ({
      id: row.id,
      transactionType: row.transactionType,
      amountUnits: Number(row.amountUnits),
      referenceType: row.referenceType,
      referenceId: row.referenceId,
    })),
  };
}

/**
 * Submits a job, rejects one stage through the authenticated worker endpoint,
 * then resumes execution. The Task 7 prepare path sees the rejected assignment
 * and replans before streaming, so the job still completes.
 */
export async function runWorkerRejectScenario(
  payload: ChatPayload,
): Promise<WorkerRejectOutcome> {
  const internal = requireActivePool();
  const submitted = await submitJob({
    userId: internal.userId,
    model: payload.model,
    messages: payload.messages,
    maxTokens: payload.maxTokens ?? payload.max_tokens,
  });
  internal.jobIds.add(submitted.jobId);

  const first = [...submitted.assignments].sort(
    (left, right) => left.stageIndex - right.stageIndex,
  )[0];
  if (!first) {
    throw new Error('submitted job has no assignments');
  }
  const worker = internal.workers.find(
    (candidate) => candidate.workerId === first.workerId,
  );
  if (!worker) {
    throw new Error('assignment was not placed on a pool worker');
  }

  const rejected = await internal.app.inject({
    method: 'POST',
    url: `/v1/worker/assignments/${first.id}/reject`,
    headers: { authorization: `Bearer ${worker.sessionToken}` },
    payload: { reason: 'OVER_BUDGET_VRAM' },
  });

  const execution = await executeJob(submitted);
  const rows = await db
    .select()
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, submitted.jobId))
    .orderBy(jobAssignments.attempt, jobAssignments.stageIndex);

  return {
    status: execution.status,
    jobId: submitted.jobId,
    rejectStatusCode: rejected.statusCode,
    attempts: [...new Set(rows.map((row) => row.attempt))].sort(
      (left, right) => left - right,
    ),
    oldStatuses: rows
      .filter((row) => row.attempt === 0)
      .map((row) => row.status),
    newStatuses: rows
      .filter((row) => row.attempt === 1)
      .map((row) => row.status),
    output: execution.output,
  };
}

async function deletePoolRows(internal: InternalPool): Promise<void> {
  const ownedJobs = await db
    .select({ id: inferenceJobs.id })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, internal.userId));
  const jobIds = [
    ...new Set([...internal.jobIds, ...ownedJobs.map((row) => row.id)]),
  ];

  if (jobIds.length > 0) {
    const assignments = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, jobIds));
    const redis = await getRedis();
    await Promise.all(
      [
        ...assignments.map((row) => redis.del(leaseKey(row.id))),
        ...jobIds.map((jobId) => redis.del(cancelKey(jobId))),
      ].map((operation) => operation.catch(() => undefined)),
    );
    await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, jobIds));
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.jobId, jobIds));
    await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobIds));
  }

  if (internal.workerIds.length > 0) {
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.workerId, internal.workerIds));
    await db
      .delete(hardwareProfiles)
      .where(inArray(hardwareProfiles.workerId, internal.workerIds));
    await db
      .delete(workerSessions)
      .where(inArray(workerSessions.workerId, internal.workerIds));
    await db
      .delete(workers)
      .where(inArray(workers.id, internal.workerIds));

    const redis = await getRedis();
    await Promise.all(
      internal.workerIds
        .flatMap((workerId) => [hbKey(workerId), capacityKey(workerId)])
        .map((key) => redis.del(key).catch(() => undefined)),
    );
  }

  await db.delete(apiKeys).where(eq(apiKeys.userId, internal.userId));
  await db.delete(users).where(eq(users.id, internal.userId));

  // credit_transactions is append-only by design; the account/ledger rows are
  // intentionally retained like the Task 7 scenarios.
}

/** Stops heartbeat timers, closes the Fastify app, and removes test rows. */
export async function stopMockPool(): Promise<void> {
  const internal = activePool;
  if (!internal) {
    return;
  }
  activePool = null;
  internal.running = false;

  for (const worker of internal.workers) {
    worker.stopped = true;
    if (worker.timer) {
      clearTimeout(worker.timer);
      worker.timer = null;
    }
  }

  let closeError: unknown;
  try {
    await internal.app.close();
  } catch (error) {
    closeError = error;
  }

  await deletePoolRows(internal);
  if (closeError) {
    throw closeError;
  }
}
