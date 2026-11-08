import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  runWorker,
  type InferenceBackend,
  type WorkerConfig,
  type WorkerLogger,
} from '@easyai/worker';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import {
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  verificationJobs,
  workerReputation,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import {
  cancelKey,
  capacityKey,
  hbKey,
  leaseKey,
  promptHoldKey,
  tokensKey,
} from '../src/redis/keys.js';
import { findEligibleWorkers } from '../src/scheduler/eligibility.js';
import {
  awaitVerificationIdle,
  onJobCompleted,
  setVerificationDrainForTests,
  verificationPromptKey,
  type JobCompletedArgs,
} from '../src/verification/coordinator.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * End-to-end worker trust verification (trust-verification slice, C1, Task 8).
 *
 * Two real `@easyai/worker` loops run against the gateway. Worker A advertises
 * the deterministic `canned` backend (the unchanged `startWorker` config) but
 * its injected backend streams a wrong answer, which is exactly the lying
 * source the coordinator must catch. Worker B streams the honest deterministic
 * answer and serves every shadow.
 *
 * The chat route is not allowed to sample early here because A serves the
 * source jobs: `VERIFICATION_SAMPLE_RATE=0` keeps the detached hook inert until
 * the sources exist, then the coordinator is invoked directly with the payload
 * shape the route passes. Three sampled completions are required to cross the
 * production quarantine threshold (`QUARANTINE_MISMATCH_COUNT = 3`); each one
 * is re-executed live by B. After the third MISMATCH the source worker is
 * quarantined, disappears from `findEligibleWorkers`, and the operator release
 * route restores it. The shadow worker is never penalised.
 *
 * Infrastructure: migrated Postgres and the compose Redis. Device keys go to
 * throwaway temp files, prompt text stays in memory/ephemeral Redis, and every
 * row this suite creates is removed in `finally`.
 */

const SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';
const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';

/**
 * `ADMIN_TOKEN` must exist when `config.ts` is first imported: the parsed
 * config is a module-level singleton. `vi.hoisted` runs before imports, so the
 * release route sees the token without mutating production config at runtime.
 * The value is restored in `afterAll`.
 */
const adminEnv = vi.hoisted(() => {
  const previous = process.env.ADMIN_TOKEN;
  const token = `admin-token-e2e-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
  process.env.ADMIN_TOKEN = token;
  return { previous, token };
});
const ADMIN_TOKEN = adminEnv.token;
const previousEnvAdminToken = adminEnv.previous;
/** Captured after the hoisted env write; restored in `afterAll`. */
const previousConfigAdminToken = config.ADMIN_TOKEN;

/** Worker VRAM budget declared in `startWorker`; the fake GPU reports it free. */
const E2E_VRAM_MB = 2_000;
const E2E_GPU_ROW = `EasyAI Test GPU, 000.00, 8192, ${E2E_VRAM_MB}`;

/**
 * Ten words so the source output clears the eight-token verification floor and
 * the LCS has enough signal to reach MISMATCH against the honest phrase below.
 */
const GARBAGE_WORDS = [
  'wrong',
  'alpha',
  'wrong',
  'bravo',
  'wrong',
  'charlie',
  'wrong',
  'delta',
  'wrong',
  'echo',
] as const;
const HONEST_WORDS = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
] as const;

const SOURCE_OUTPUT = GARBAGE_WORDS.join(' ');
const SOURCE_PROMPT =
  'Explain why a sampled completion is re-executed on another worker before it is trusted.';

/**
 * A single MISMATCH never quarantines: the production threshold is three
 * mismatches at a >= 50% rate. Three live source/shadow rounds reach it without
 * weakening that rule or seeding reputation counters.
 */
const SOURCE_JOB_COUNT = 3;

const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

let app: FastifyInstance;
let baseUrl = '';
let previousSampleRate: string | undefined;
let previousWorkerMode: string | undefined;

const tempDirs: string[] = [];
const registeredWorkerIds: string[] = [];
const trackedJobIds: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs: number,
  intervalMs = 50,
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
  const dir = await mkdtemp(path.join(tmpdir(), 'easyai-verification-e2e-'));
  tempDirs.push(dir);
  return path.join(dir, 'device-key.json');
}

/**
 * Deterministic word backend for both roles. A's words are wrong; B's are the
 * honest answer. Neither talks to the control plane.
 */
function scriptedBackend(words: readonly string[]): InferenceBackend {
  return {
    async generate(_prompt, { maxTokens }, onToken) {
      const limit = Math.min(words.length, Math.max(0, Math.trunc(maxTokens)));
      for (let index = 0; index < limit; index += 1) {
        onToken({ token: words[index]!, index });
      }
    },
  };
}

interface RunningWorker {
  workerId: Promise<string>;
  stopped: Promise<void>;
  abort(): void;
  warnings: string[];
}

/**
 * `runWorker` with a deterministic abort signal and an operational log filter.
 *
 * The config keeps `backend: 'canned'` for both workers: A intentionally
 * advertises the deterministic backend while its injected backend lies, which
 * is the misbehaviour the verifier must detect. B's honest output is what the
 * shadow re-execution returns.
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

  const workerConfig: WorkerConfig = {
    controlPlaneUrl: baseUrl,
    enrollToken: `seed-enroll-e2e-${runId}-${label}`,
    deviceKeyPath: await makeDeviceKeyPath(),
    backend: 'canned',
    role: 'single',
    modelKeys: [scenario.modelKey],
    vramMb: E2E_VRAM_MB,
  };

  const stopped = runWorker(workerConfig, backend, undefined, {
    signal: controller.signal,
    pollIntervalMs: 50,
    // Frequent enough that the scheduler's 15 s heartbeat freshness window
    // survives a slow test machine without extra fixture writes.
    heartbeatIntervalMs: 5_000,
    logger,
    profileDeps: { execSmi: () => E2E_GPU_ROW },
  });
  // The loop may fail before registering; `workerIdOrFailure` reports it.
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

async function waitForHeartbeat(workerId: string): Promise<void> {
  const redis = await getRedis();
  await waitFor(
    async () => (await redis.get(hbKey(workerId))) !== null,
    `worker ${workerId} heartbeat`,
    15_000,
  );
}

/**
 * Heartbeat lands after the first capabilities report; the background GPU
 * probe then posts the resolved profile. Scheduler eligibility needs the
 * resolved profile (VRAM budget, model inventory, backend), so wait for it
 * before relying on the worker.
 */
async function waitForWorkerReady(
  workerId: string,
  modelKey: string,
): Promise<void> {
  await waitForHeartbeat(workerId);
  await waitFor(
    async () => {
      const [profile] = await db
        .select()
        .from(hardwareProfiles)
        .where(eq(hardwareProfiles.workerId, workerId))
        .orderBy(
          desc(hardwareProfiles.observedAt),
          desc(hardwareProfiles.id),
        )
        .limit(1);
      const gpu = profile?.gpuJson as Record<string, unknown> | undefined;
      const backend = profile?.backendCapabilities as
        | Record<string, unknown>
        | undefined;
      const models = backend?.models;
      return (
        profile !== undefined &&
        gpu?.telemetry === 'available' &&
        gpu.vramAvailableMb === E2E_VRAM_MB &&
        backend?.backend === 'canned' &&
        Array.isArray(models) &&
        models.includes(modelKey)
      )
        ? profile
        : null;
    },
    `worker ${workerId} resolved profile`,
    15_000,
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

async function stopWorker(worker: RunningWorker | null): Promise<void> {
  if (worker === null) {
    return;
  }
  worker.abort();
  await worker.stopped.catch(() => undefined);
}

/** Every ephemeral key this suite can have produced, deleted before Postgres. */
async function deleteJobRedisKeys(jobIds: readonly string[]): Promise<void> {
  if (jobIds.length === 0) {
    return;
  }
  const assignments = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(inArray(jobAssignments.jobId, [...jobIds]));
  const redis = await getRedis();
  const keys = [
    ...jobIds.flatMap((jobId) => [
      cancelKey(jobId),
      promptHoldKey(jobId),
      verificationPromptKey(jobId),
    ]),
    ...assignments.flatMap((assignment) => [
      tokensKey(assignment.id),
      leaseKey(assignment.id),
    ]),
    ...registeredWorkerIds.flatMap((workerId) => [
      hbKey(workerId),
      capacityKey(workerId),
    ]),
  ];
  await Promise.all(keys.map((key) => redis.del(key).catch(() => undefined)));
}

/**
 * Brief's mandatory deletion order. `verification_jobs` references both the
 * source job (cascade) and the workers, so it is removed after the jobs and
 * before the worker rows; `worker_reputation` precedes `workers` for the same
 * reason.
 */
async function deleteRows(
  jobIds: readonly string[],
  workerIds: readonly string[],
): Promise<void> {
  if (jobIds.length > 0) {
    await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, [...jobIds]));
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.jobId, [...jobIds]));
    await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, [...jobIds]));
    await db
      .delete(verificationJobs)
      .where(inArray(verificationJobs.sourceJobId, [...jobIds]));
  }
  if (workerIds.length > 0) {
    await db
      .delete(hardwareProfiles)
      .where(inArray(hardwareProfiles.workerId, [...workerIds]));
    await db
      .delete(workerSessions)
      .where(inArray(workerSessions.workerId, [...workerIds]));
    await db
      .delete(workerReputation)
      .where(inArray(workerReputation.workerId, [...workerIds]));
    await db.delete(workers).where(inArray(workers.id, [...workerIds]));
  }
}

beforeAll(async () => {
  // A serves the source chats; sampling must not fire before the coordinator
  // deliberately runs against a source that already exists.
  previousSampleRate = process.env[SAMPLE_ENV];
  process.env[SAMPLE_ENV] = '0';

  previousWorkerMode = process.env[WORKER_MODE_ENV];
  process.env[WORKER_MODE_ENV] = 'true';

  // `vi.hoisted` already set ADMIN_TOKEN before `config.ts` was imported; this
  // assertion documents the requirement instead of relying on it implicitly.
  expect(config.ADMIN_TOKEN).toBe(ADMIN_TOKEN);

  setVerificationDrainForTests(true);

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
    setVerificationDrainForTests(false);

    if (previousSampleRate === undefined) {
      delete process.env[SAMPLE_ENV];
    } else {
      process.env[SAMPLE_ENV] = previousSampleRate;
    }
    if (previousWorkerMode === undefined) {
      delete process.env[WORKER_MODE_ENV];
    } else {
      process.env[WORKER_MODE_ENV] = previousWorkerMode;
    }
    if (previousEnvAdminToken === undefined) {
      delete process.env.ADMIN_TOKEN;
    } else {
      process.env.ADMIN_TOKEN = previousEnvAdminToken;
    }
    config.ADMIN_TOKEN = previousConfigAdminToken;

    if (app) {
      await app.close();
    }

    // A failed assertion may have skipped the in-test cleanup; remove the
    // leftovers in the same FK-safe order before closing the connections.
    try {
      const redis = await getRedis();
      await Promise.all(
        registeredWorkerIds.flatMap((workerId) => [
          redis.del(hbKey(workerId)).catch(() => undefined),
          redis.del(capacityKey(workerId)).catch(() => undefined),
        ]),
      );
      if (trackedJobIds.length > 0) {
        try {
          await deleteJobRedisKeys(trackedJobIds);
          await deleteRows(trackedJobIds, registeredWorkerIds);
        } catch {
          // Best effort: a failed assertion already owns the real test
          // failure, and the in-test `finally` normally did this cleanup.
        }
      }
    } catch {
      // Redis/db already unavailable: nothing left to clean.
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

describe('verification end-to-end quarantine', () => {
  it('quarantines a lying source worker and releases it after operator action', async () => {
    const scenario = await createJobsScenario({
      workerCount: 0,
      stageCount: 1,
    });
    const jobIds: string[] = [];
    let sourceWorker: RunningWorker | null = null;
    let shadowWorker: RunningWorker | null = null;

    try {
      // 1. Only the lying source worker is running, and sampling is pinned off
      //    so the route's detached hook cannot verify before the test decides.
      sourceWorker = await startWorker({
        scenario,
        label: 'garbage-source',
        backend: scriptedBackend(GARBAGE_WORDS),
      });
      const sourceWorkerId = await workerIdOrFailure(sourceWorker);
      await waitForWorkerReady(sourceWorkerId, scenario.modelKey);

      for (let index = 0; index < SOURCE_JOB_COUNT; index += 1) {
        const response = await postChatCompletion(
          scenario,
          {
            messages: [{ role: 'user', content: SOURCE_PROMPT }],
            max_tokens: 64,
          },
          30_000,
        );
        expect(response.statusCode).toBe(200);
        expect(response.body.status).toBe('completed');
        expect(response.body.output).toBe(SOURCE_OUTPUT);
        expect(response.body.choices).toMatchObject([
          { message: { role: 'assistant', content: SOURCE_OUTPUT } },
        ]);

        const jobId =
          typeof response.body.jobId === 'string' ? response.body.jobId : null;
        expect(jobId).toEqual(expect.any(String));
        scenario.trackJob(jobId!);
        jobIds.push(jobId!);
        trackedJobIds.push(jobId!);
      }

      // 2. The honest shadow worker joins only after every source completed, so
      //    it can never serve a source job.
      shadowWorker = await startWorker({
        scenario,
        label: 'honest-shadow',
        backend: scriptedBackend(HONEST_WORDS),
      });
      const shadowWorkerId = await workerIdOrFailure(shadowWorker);
      await waitForWorkerReady(shadowWorkerId, scenario.modelKey);

      // 3. From here every completed source is sampled at 100%.
      process.env[SAMPLE_ENV] = '1';

      for (const jobId of jobIds) {
        // Exactly the payload shape `executeWorkerJob` passes to the hook.
        const completed: JobCompletedArgs = {
          jobId,
          userId: scenario.userId,
          modelId: scenario.modelId,
          planId: scenario.planId,
          prompt: `user: ${SOURCE_PROMPT}`,
          maxOutputTokens: 64,
          output: SOURCE_OUTPUT,
        };
        // The coordinator inserts the PENDING row, dispatches the shadow, waits
        // for B to finish, then records the verdict and quarantine.
        await onJobCompleted(completed);
        await awaitVerificationIdle();
      }

      // 4. Verdicts: every source was re-executed by the honest worker and
      //    mismatched the garbage output. Quarantine is attributed to the
      //    SOURCE worker, never the shadow.
      const verifications = await db
        .select()
        .from(verificationJobs)
        .where(inArray(verificationJobs.sourceJobId, jobIds));
      expect(verifications).toHaveLength(SOURCE_JOB_COUNT);

      for (const verification of verifications) {
        expect(verification.verdict).toBe('MISMATCH');
        expect(verification.workerId).toBe(sourceWorkerId);
        expect(verification.completedAt).not.toBeNull();
        expect(verification.shadowJobId).toEqual(expect.any(String));

        const shadowJobId = verification.shadowJobId!;
        jobIds.push(shadowJobId);
        trackedJobIds.push(shadowJobId);

        const [shadowJob] = await db
          .select({
            purpose: inferenceJobs.purpose,
            verificationOfJobId: inferenceJobs.verificationOfJobId,
          })
          .from(inferenceJobs)
          .where(eq(inferenceJobs.id, shadowJobId))
          .limit(1);
        expect(shadowJob?.purpose).toBe('verification');
        expect(shadowJob?.verificationOfJobId).toBe(verification.sourceJobId);

        const [shadowAssignment] = await db
          .select()
          .from(jobAssignments)
          .where(eq(jobAssignments.jobId, shadowJobId))
          .limit(1);
        expect(shadowAssignment?.workerId).toBe(shadowWorkerId);
        expect(shadowAssignment?.status).toBe('COMPLETED');
      }

      const [sourceReputation] = await db
        .select()
        .from(workerReputation)
        .where(eq(workerReputation.workerId, sourceWorkerId))
        .limit(1);
      expect(sourceReputation?.verificationMismatches).toBe(SOURCE_JOB_COUNT);
      expect(sourceReputation?.verificationMatches).toBe(0);
      expect(sourceReputation?.quarantinedAt).not.toBeNull();
      expect(sourceReputation?.quarantineReason).toBe('VERIFICATION_MISMATCH');

      const [shadowReputation] = await db
        .select()
        .from(workerReputation)
        .where(eq(workerReputation.workerId, shadowWorkerId))
        .limit(1);
      expect(shadowReputation?.quarantinedAt).toBeNull();
      expect(shadowReputation?.quarantineReason).toBeNull();
      expect(shadowReputation?.verificationMismatches).toBe(0);
      expect(shadowReputation?.verificationMatches).toBe(0);
      // R-C1-4: a completed shadow earns compute for the worker that ran it.
      expect(shadowReputation?.verifiedComputeUnits).toBe(
        HONEST_WORDS.length * SOURCE_JOB_COUNT,
      );

      // 5. A quarantined worker is invisible to the scheduler; the honest
      //    shadow stays eligible.
      const beforeRelease = await findEligibleWorkers({
        modelKey: scenario.modelKey,
        requireVramMb: 0,
      });
      const eligibleBefore = beforeRelease.map((row) => row.workerId);
      expect(eligibleBefore).not.toContain(sourceWorkerId);
      expect(eligibleBefore).toContain(shadowWorkerId);

      // 6. The operator release route clears the quarantine and A is eligible
      //    again, with its audit counters intact.
      const release = await fetch(
        `${baseUrl}/v1/admin/workers/${sourceWorkerId}/release`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        },
      );
      expect(release.status).toBe(200);
      await expect(release.json()).resolves.toEqual({
        workerId: sourceWorkerId,
        released: true,
      });

      const afterRelease = await findEligibleWorkers({
        modelKey: scenario.modelKey,
        requireVramMb: 0,
      });
      expect(afterRelease.map((row) => row.workerId)).toContain(sourceWorkerId);

      const [releasedReputation] = await db
        .select()
        .from(workerReputation)
        .where(eq(workerReputation.workerId, sourceWorkerId))
        .limit(1);
      expect(releasedReputation?.quarantinedAt).toBeNull();
      expect(releasedReputation?.quarantineReason).toBeNull();
      expect(releasedReputation?.verificationMismatches).toBe(SOURCE_JOB_COUNT);
    } finally {
      await stopWorker(sourceWorker);
      await stopWorker(shadowWorker);
      // A failed assertion can run before shadow ids are tracked; recover them
      // from the verification rows so assignment rows are deleted before the
      // inference_jobs cascade.
      try {
        const shadowRows = await db
          .select({ shadowJobId: verificationJobs.shadowJobId })
          .from(verificationJobs)
          .where(inArray(verificationJobs.sourceJobId, jobIds));
        for (const row of shadowRows) {
          if (row.shadowJobId && !jobIds.includes(row.shadowJobId)) {
            jobIds.push(row.shadowJobId);
            trackedJobIds.push(row.shadowJobId);
          }
        }
      } catch {
        // Best-effort cleanup only.
      }
      await deleteJobRedisKeys(jobIds);
      await deleteRows(jobIds, registeredWorkerIds);
      await scenario.cleanup();
    }
  }, 120_000);
});
