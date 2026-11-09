import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CannedBackend,
  LlamacppBackend,
  RpcBackendHost,
  runWorker,
  type AcceptedFrontAssignment,
  type FrontPipelineBackend,
  type RpcPipelineHost,
  type WorkerConfig,
  type WorkerLogger,
} from '@easyai/worker';
import { buildApp } from '../src/app.js';
import { mintApiKey } from '../src/auth/keys.js';
import { closeDb, db } from '../src/db/client.js';
import {
  apiKeys,
  creditAccounts,
  creditTransactions,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  users,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import {
  PIPELINE_STAGE_BASE_MS,
  PIPELINE_STAGE_PER_GB_MS,
  JOB_DEADLINE_MS,
  stageBudgetMs,
} from '../src/jobs/service.js';
import {
  SEED_PIPELINE_PLAN_JSON,
  SEED_PIPELINE_SHARDS,
  seed,
  sha256Hex,
} from '../src/db/seed.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { capacityKey, hbKey } from '../src/redis/keys.js';
import { stageEligibleWorkers } from '../src/scheduler/eligibility.js';

/**
 * Pipeline-parallel end-to-end (pipeline-parallel plan, Task 5).
 *
 * One real front worker (`WORKER_ROLE=front`, llama.cpp backend) and two real
 * RPC workers (`WORKER_ROLE=rpc`) enroll, report capabilities, heartbeat,
 * accept, and run the whole `m-pp` job through the public chat gateway. The
 * "binaries" are Node fixtures: a stub llama-server that speaks SSE and probes
 * `--rpc` dial addresses, and a stub ggml-rpc-server that records every byte a
 * client sends it. Nothing is downloaded and nothing leaves loopback.
 *
 * The second case pins the residual dead-peer behaviour: RPC rows were accepted
 * while the backend listened, then the *advertised dial address* went dead (a
 * peer that died after accept). The front's llama-server refuses to load, the
 * worker rejects fail-closed (`REJECTED` kept for audit), and the job settles at
 * the front stage budget (`STAGE_TIMEOUT`) with the remaining participant rows
 * released for replan.
 */

const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';
const MODEL_KEY = 'm-pp';
const MODEL_REFERENCE = 'm-pp/r1';
const LLAMACPP_BUILD = 'test-build';
const WORKER_VRAM_MB = 1_024;

/** The modifier the stub llama-server sends over every RPC dial. */
const RPC_HANDSHAKE = 'ggml-rpc-test-handshake';

const fixturesDir = path.dirname(
  fileURLToPath(new URL('./fixtures/fake-llama-server.mjs', import.meta.url)),
);
const LLAMA_FIXTURE = path.join(fixturesDir, 'fake-llama-server.mjs');
const RPC_FIXTURE = path.join(fixturesDir, 'fake-rpc-server.mjs');

const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
let workerSequence = 0;

let app: FastifyInstance;
let baseUrl = '';
let previousWorkerMode: string | undefined;

const tempDirs: string[] = [];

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

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-pipeline-e2e-'));
  tempDirs.push(dir);
  return dir;
}

async function makeDeviceKeyPath(): Promise<string> {
  return path.join(await makeTempDir(), 'device-key.json');
}

const usedPorts = new Set<number>();

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address() as AddressInfo;
        server.close(() => resolve(address.port));
      });
    });
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
}

/**
 * Runs the fixture as the child's first argument while keeping the production
 * spawn code path (binary + argv) unchanged. Environment overrides are passed
 * per child so two workers in the same process never race on process.env.
 */
function fixtureSpawn(
  fixture: string,
  env: Record<string, string>,
): typeof nodeSpawn {
  return ((
    file: string,
    args: readonly string[],
    options: SpawnOptions,
  ) =>
    nodeSpawn(file, [fixture, ...args], {
      ...options,
      env: { ...process.env, ...env },
    })) as unknown as typeof nodeSpawn;
}

const silentLogger = (warnings: string[]): WorkerLogger => ({
  info: () => {},
  warn: (message) => warnings.push(message),
  error: (message) => warnings.push(message),
});

interface RunningWorker {
  workerId: Promise<string>;
  stopped: Promise<void>;
  abort(): void;
  warnings: string[];
}

async function startWorker(
  config: WorkerConfig,
  options: {
    createFrontBackend?: (
      accepted: AcceptedFrontAssignment,
    ) => FrontPipelineBackend;
    createRpcHost?: () => RpcPipelineHost;
  } = {},
): Promise<RunningWorker> {
  const controller = new AbortController();
  const warnings: string[] = [];
  let resolveWorkerId: (workerId: string) => void = () => {};
  const workerId = new Promise<string>((resolve) => {
    resolveWorkerId = resolve;
  });

  const logger = silentLogger(warnings);
  const logging: WorkerLogger = {
    info: (message) => {
      const matched = /^\[worker\] registered (\S+)$/.exec(message);
      if (matched?.[1]) {
        resolveWorkerId(matched[1]);
      }
      logger.info(message);
    },
    warn: logger.warn,
    error: logger.error,
  };

  const stopped = runWorker(config, new CannedBackend(), undefined, {
    signal: controller.signal,
    pollIntervalMs: 25,
    heartbeatIntervalMs: 10_000,
    logger: logging,
    ...(options.createFrontBackend === undefined
      ? {}
      : { createFrontBackend: options.createFrontBackend }),
    ...(options.createRpcHost === undefined
      ? {}
      : { createRpcHost: options.createRpcHost }),
  });
  stopped.catch(() => undefined);

  return {
    workerId,
    stopped,
    abort: () => controller.abort(),
    warnings,
  };
}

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

interface WorkerSet {
  front: RunningWorker;
  rpc: RunningWorker[];
  workerIds: string[];
}

async function startPipelineWorkers(options: {
  frontModelDir: string;
  frontEnv: Record<string, string>;
  rpc: Array<{ listenPort: number; advertiseAddr: string; bytesFile: string }>;
}): Promise<WorkerSet> {
  const frontBase = {
    controlPlaneUrl: baseUrl,
    enrollToken: `seed-enroll-pp-${runId}-front-${(workerSequence += 1)}`,
    deviceKeyPath: await makeDeviceKeyPath(),
    backend: 'llamacpp' as const,
    role: 'front' as const,
    modelKeys: [MODEL_KEY],
    vramMb: WORKER_VRAM_MB,
    llamaServerBin: process.execPath,
    modelDir: options.frontModelDir,
    llamacppBuild: LLAMACPP_BUILD,
  };

  const front = await startWorker(frontBase, {
    createFrontBackend: (accepted) =>
      new LlamacppBackend({
        serverBin: process.execPath,
        modelDir: options.frontModelDir,
        ggufSha256: accepted.pipeline.ggufSha256,
        rpcPeers: accepted.pipeline.rpcPeers.map((peer) => peer.address),
        spawn: fixtureSpawn(LLAMA_FIXTURE, options.frontEnv),
      }),
  });

  const rpcWorkers: RunningWorker[] = [];
  for (const [index, peer] of options.rpc.entries()) {
    const config: WorkerConfig = {
      controlPlaneUrl: baseUrl,
      enrollToken: `seed-enroll-pp-${runId}-rpc${index}-${(workerSequence += 1)}`,
      deviceKeyPath: await makeDeviceKeyPath(),
      backend: 'canned',
      role: 'rpc',
      modelKeys: [MODEL_KEY],
      vramMb: WORKER_VRAM_MB,
      rpcServerBin: process.execPath,
      rpcPort: peer.listenPort,
      rpcAdvertiseAddr: peer.advertiseAddr,
      llamacppBuild: LLAMACPP_BUILD,
    };
    rpcWorkers.push(
      await startWorker(config, {
        createRpcHost: () =>
          new RpcBackendHost({
            serverBin: process.execPath,
            port: peer.listenPort,
            spawn: fixtureSpawn(RPC_FIXTURE, {
              STUB_RPC_BYTES_FILE: peer.bytesFile,
            }),
          }),
      }),
    );
  }

  const ids = [
    await workerIdOrFailure(front),
    ...(await Promise.all(rpcWorkers.map(workerIdOrFailure))),
  ];
  return { front, rpc: rpcWorkers, workerIds: ids };
}

/**
 * Waits until every pipeline stage has at least `expectedPerStage` eligible
 * workers and the union of all stage-eligible worker ids is exactly
 * `expectedWorkerIds`. Under parallel worker startup the stages become ready
 * at different times; returning on per-stage counts alone can observe a stale
 * set where one worker is eligible for two stages and another for none.
 */
async function waitForExactStageEligibility(
  stages: ReadonlyArray<{
    workerGroup: string;
    backend: string;
    requiredVramMb: number;
    requiredRamMb?: number;
    llamacppBuild?: string;
  }>,
  expectedWorkerIds: readonly string[],
  expectedPerStage = 1,
  timeoutMs = 20_000,
): Promise<string[]> {
  const expected = new Set(expectedWorkerIds);
  const eligible = await waitFor(
    async () => {
      const results = await Promise.all(
        stages.map((stage) => stageEligibleWorkers(stage, MODEL_KEY)),
      );
      if (!results.every((rows) => rows.length >= expectedPerStage)) {
        return null;
      }
      const union = new Set(results.flat().map((row) => row.workerId));
      if (
        union.size !== expected.size ||
        [...expected].some((workerId) => !union.has(workerId))
      ) {
        return null;
      }
      return results;
    },
    `pipeline stages covering exactly ${expected.size} eligible worker(s)`,
    timeoutMs,
    100,
  );
  return [...new Set(eligible.flat().map((row) => row.workerId))];
}

interface ScenarioUser {
  userId: string;
  apiKeySecret: string;
}

async function createScenarioUser(): Promise<ScenarioUser> {
  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `pipeline-${runId}-${userId.slice(0, 8)}@test.local`,
    status: 'active',
  });
  const { secret } = await mintApiKey(userId, ['chat']);
  return { userId, apiKeySecret: secret };
}

interface ChatResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

function postChat(
  user: ScenarioUser,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<ChatResponse> {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${user.apiKeySecret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: MODEL_REFERENCE, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async (response) => ({
    statusCode: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }));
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

async function accountFor(userId: string) {
  const [row] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.ownerId, userId))
    .limit(1);
  return row ?? null;
}

async function cleanupScenario(
  user: ScenarioUser | null,
  workerSet: WorkerSet | null,
): Promise<void> {
  if (workerSet) {
    for (const worker of [workerSet.front, ...workerSet.rpc]) {
      worker.abort();
    }
    await Promise.all(
      [workerSet.front, ...workerSet.rpc].map((worker) =>
        worker.stopped.catch(() => undefined),
      ),
    );
  }

  const redis = await getRedis();
  if (workerSet) {
    await Promise.all(
      workerSet.workerIds.flatMap((workerId) => [
        redis.del(hbKey(workerId)).catch(() => undefined),
        redis.del(capacityKey(workerId)).catch(() => undefined),
      ]),
    );
  }

  if (user) {
    const ownedJobs = await db
      .select({ id: inferenceJobs.id })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.userId, user.userId));
    const jobIds = ownedJobs.map((row) => row.id);
    if (jobIds.length > 0) {
      await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, jobIds));
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.jobId, jobIds));
      await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobIds));
    }
  }

  if (workerSet) {
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.workerId, workerSet.workerIds));
    await db
      .delete(hardwareProfiles)
      .where(inArray(hardwareProfiles.workerId, workerSet.workerIds));
    await db
      .delete(workerSessions)
      .where(inArray(workerSessions.workerId, workerSet.workerIds));
    await db.delete(workers).where(inArray(workers.id, workerSet.workerIds));
  }

  if (user) {
    await db.delete(apiKeys).where(eq(apiKeys.userId, user.userId));
    await db.delete(users).where(eq(users.id, user.userId));
  }
}

/** A fresh MODEL_DIR containing the seeded front shard under `<sha>.gguf`. */
async function writeFrontModel(): Promise<{ modelDir: string; sha256: string }> {
  const modelDir = await makeTempDir();
  const frontShard = SEED_PIPELINE_SHARDS[SEED_PIPELINE_SHARDS.length - 1]!;
  const sha256 = sha256Hex(frontShard.content);
  await writeFile(path.join(modelDir, `${sha256}.gguf`), frontShard.content);
  return { modelDir, sha256 };
}

/** Two RPC peers: a real listen port and the address advertised to the front. */
async function rpcPeers(options: { deadAdvertisedAddress: boolean }): Promise<
  Array<{ listenPort: number; advertiseAddr: string; bytesFile: string }>
> {
  const peers: Array<{
    listenPort: number;
    advertiseAddr: string;
    bytesFile: string;
  }> = [];
  for (let index = 0; index < 2; index += 1) {
    const listenPort = await freePort();
    const advertisedPort = options.deadAdvertisedAddress
      ? await freePort()
      : listenPort;
    peers.push({
      listenPort,
      advertiseAddr: `127.0.0.1:${advertisedPort}`,
      bytesFile: path.join(await makeTempDir(), `rpc-${index}.bin`),
    });
  }
  return peers;
}

const PIPELINE_STAGES = SEED_PIPELINE_PLAN_JSON.stages;

beforeAll(async () => {
  process.env.VERIFICATION_SAMPLE_RATE = '0';
  previousWorkerMode = process.env[WORKER_MODE_ENV];
  process.env[WORKER_MODE_ENV] = 'true';
  await seed();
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
  } finally {
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true }),
      ),
    );
    try {
      await closeRedis();
      await closeDb();
    } catch {
      // Nothing to close when the suite failed before opening a connection.
    }
  }
});

describe('pipeline-parallel end-to-end', () => {
  it('streams a completion through front + 2 rpc workers and bills it without exposing the prompt to RPC', async () => {
    const user = await createScenarioUser();
    let workers: WorkerSet | null = null;
    const { modelDir } = await writeFrontModel();
    const peers = await rpcPeers({ deadAdvertisedAddress: false });
    const promptMarker = `pp-privacy-${randomUUID()}`;

    try {
      workers = await startPipelineWorkers({
        frontModelDir: modelDir,
        frontEnv: {
          STUB_LLAMA_CONTENT: 'pipeline words from the stub',
        },
        rpc: peers,
      });
      const eligibleWorkerIds = await waitForExactStageEligibility(
        PIPELINE_STAGES,
        workers.workerIds,
      );
      expect(new Set(eligibleWorkerIds)).toEqual(new Set(workers.workerIds));

      const response = await postChat(
        user,
        {
          messages: [
            { role: 'user', content: `${promptMarker} explain pipeline-parallel` },
          ],
          max_tokens: 64,
        },
        60_000,
      );

      expect(response.statusCode).toBe(200);
      expect(response.body.status).toBe('completed');
      expect(response.body.output).toBe('pipeline words from the stub');

      const jobId = response.body.jobId;
      expect(typeof jobId).toBe('string');
      const job = await jobRow(jobId as string);
      expect(job.status).toBe('COMPLETED');
      expect(job.failureCode).toBeNull();
      expect(job.usageMetrics).toMatchObject({ outputTokens: 5 });

      // One distinct participant per stage; the tail stage is the front.
      const rows = await assignmentsFor(job.id);
      expect(rows.map((row) => row.stageIndex)).toEqual([0, 1, 2]);
      expect(rows.map((row) => row.status)).toEqual([
        'COMPLETED',
        'COMPLETED',
        'COMPLETED',
      ]);
      expect(new Set(rows.map((row) => row.workerId)).size).toBe(3);
      expect([workers.workerIds[1], workers.workerIds[2]]).toContain(
        rows[0]?.workerId,
      );
      expect([workers.workerIds[1], workers.workerIds[2]]).toContain(
        rows[1]?.workerId,
      );
      expect(rows[2]?.workerId).toBe(workers.workerIds[0]);

      // Billing settled: five output tokens at one unit each, hold released.
      const account = await accountFor(user.userId);
      expect(account).not.toBeNull();
      expect(Number(account?.reservedUnits)).toBe(0);
      expect(Number(account?.availableUnits)).toBe(100_000 - 5);
      const transactions = await db
        .select()
        .from(creditTransactions)
        .where(eq(creditTransactions.accountId, account!.id));
      expect(
        transactions.find(
          (row) =>
            row.referenceId === job.id && row.transactionType === 'USAGE',
        )?.amountUnits,
      ).toBe(-5);
      expect(
        transactions.some(
          (row) =>
            row.referenceId === job.id &&
            row.transactionType === 'HOLD_RELEASE',
        ),
      ).toBe(true);

      // Privacy: the RPC stubs received the fixed handshake (so the assertion
      // is not vacuous) and never the prompt marker.
      for (const peer of peers) {
        const received = await readFile(peer.bytesFile, 'utf8');
        expect(received).toContain(RPC_HANDSHAKE);
        expect(received).not.toContain(promptMarker);
        expect(received).not.toContain('explain pipeline-parallel');
      }
      const durable = JSON.stringify({ job, assignments: rows });
      expect(durable).not.toContain(promptMarker);

      // Carried fix B: the front stage budget divides by GiB, not decimal GB.
      // `m-pp` totals 100 MB, where the two formulas differ by 412 ms; the
      // exact equality pins the divisor even though the job-deadline assertion
      // below is tolerant of DB clock skew.
      const modelBytes = SEED_PIPELINE_SHARDS.reduce(
        (total, shard) => total + shard.sizeBytes,
        0,
      );
      const gibBudget =
        PIPELINE_STAGE_BASE_MS +
        Math.ceil((modelBytes / 1024 ** 3) * PIPELINE_STAGE_PER_GB_MS);
      const decimalGbBudget =
        PIPELINE_STAGE_BASE_MS +
        Math.ceil((modelBytes / 1_000_000_000) * PIPELINE_STAGE_PER_GB_MS);
      expect(gibBudget).not.toBe(decimalGbBudget);
      const frontStage = PIPELINE_STAGES[PIPELINE_STAGES.length - 1]!;
      expect(stageBudgetMs(frontStage, modelBytes)).toBe(gibBudget);

      const remaining =
        (job.deadlineAt as Date).getTime() - job.createdAt.getTime();
      expect(remaining).toBeGreaterThan(gibBudget + JOB_DEADLINE_MS - 5_000);
      expect(remaining).toBeLessThanOrEqual(
        gibBudget + JOB_DEADLINE_MS + 5_000,
      );
    } finally {
      await cleanupScenario(user, workers);
    }
  }, 90_000);

  it('fails closed at the front stage budget when an accepted RPC peer address has nothing listening (STAGE_TIMEOUT; front REJECTED, group released for replan)', async () => {
    const user = await createScenarioUser();
    let workers: WorkerSet | null = null;
    const { modelDir } = await writeFrontModel();
    // The RPC backends listen on one port but advertise another with nothing
    // behind it: the group is accepted, then the front's dial fails.
    const peers = await rpcPeers({ deadAdvertisedAddress: true });

    try {
      workers = await startPipelineWorkers({
        frontModelDir: modelDir,
        frontEnv: {
          STUB_LLAMA_REQUIRE_RPC: '1',
          STUB_LLAMA_RPC_CONNECT_TIMEOUT_MS: '2000',
          // Let the gateway enter streaming before the worker rejects.
          STUB_LLAMA_RPC_FAIL_DELAY_MS: '750',
        },
        rpc: peers,
      });
      const eligibleWorkerIds = await waitForExactStageEligibility(
        PIPELINE_STAGES,
        workers.workerIds,
      );
      expect(new Set(eligibleWorkerIds)).toEqual(new Set(workers.workerIds));

      const modelBytes = SEED_PIPELINE_SHARDS.reduce(
        (total, shard) => total + shard.sizeBytes,
        0,
      );
      const frontStage = PIPELINE_STAGES[PIPELINE_STAGES.length - 1]!;
      const frontBudgetMs = stageBudgetMs(frontStage, modelBytes);

      const startedAt = Date.now();
      const response = await postChat(
        user,
        {
          messages: [
            { role: 'user', content: `dead-peer ${randomUUID()} please fail` },
          ],
          max_tokens: 64,
        },
        frontBudgetMs + 30_000,
      );
      const elapsedMs = Date.now() - startedAt;

      // The front worker rejected the assignment; the job's only way out is
      // the weight-scaled front stage budget, which must bound the wait.
      expect(response.statusCode).toBe(504);
      expect(response.body).toEqual({
        error: { code: 'STAGE_TIMEOUT' },
      });
      expect(elapsedMs).toBeGreaterThan(frontBudgetMs - 5_000);
      expect(elapsedMs).toBeLessThanOrEqual(frontBudgetMs + 15_000);

      const jobIds = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.userId, user.userId));
      expect(jobIds).toHaveLength(1);
      const job = await jobRow(jobIds[0]!.id);
      expect(job.status).toBe('FAILED');
      expect(job.failureCode).toBe('STAGE_TIMEOUT');

      const rows = await assignmentsFor(job.id);
      // The front stage rejected fail-closed (its REJECTED status is kept for
      // audit); the rest of the group is released as one unit so a later
      // `replanJob` can reserve a fresh attempt.
      expect(rows.map((row) => row.stageIndex)).toEqual([0, 1, 2]);
      expect(rows.map((row) => row.status)).toEqual([
        'RELEASED',
        'RELEASED',
        'REJECTED',
      ]);
      expect(rows[2]?.failureCode).toBe('front backend failed to start');
      const account = await accountFor(user.userId);
      expect(Number(account?.reservedUnits)).toBe(0);
      expect(Number(account?.availableUnits)).toBe(100_000);
    } finally {
      await cleanupScenario(user, workers);
    }
  }, 120_000);
});
