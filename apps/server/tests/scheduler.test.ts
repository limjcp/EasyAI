import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import {
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  models,
  users,
  workerReputation,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { dispatchJob } from '../src/jobs/service.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { hbKey, leaseKey } from '../src/redis/keys.js';
import {
  findEligibleWorkers,
  stageEligibleWorkers,
} from '../src/scheduler/eligibility.js';
import {
  LEASE_TTL_SECONDS,
  ReservationError,
  reservePlan,
} from '../src/scheduler/reserver.js';
import { scorePlan } from '../src/scheduler/scorer.js';
import { STAGE_TEMPLATES } from '../src/scheduler/templates.js';

/**
 * Scheduler integration tests. The hard-filter tests use the real Postgres and
 * Redis dev services (docker compose), exactly like the worker suite. Every
 * fixture is namespaced by `runId` and removed in `afterAll`.
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

const userIds: string[] = [];
const workerIds: string[] = [];
const modelIds: string[] = [];
const planIds: string[] = [];
const jobIds: string[] = [];
const redisKeys: string[] = [];

let ownerId: string;
let defaultModelId: string;
let defaultPlanId: string;

const defaultModelKey = `sched-model-${runId}`;

function uniqueModelKey(label: string): string {
  return `${defaultModelKey}-${label}`;
}

async function insertUser(): Promise<string> {
  const id = randomUUID();
  await db.insert(users).values({
    id,
    email: `scheduler-${runId}-${id}@test.local`,
    status: 'active',
  });
  userIds.push(id);
  return id;
}

async function insertModel(modelKey: string): Promise<string> {
  const id = randomUUID();
  await db.insert(models).values({
    id,
    modelKey,
    revision: 'r1',
    architecture: 'scheduler-test',
    status: 'active',
  });
  modelIds.push(id);
  return id;
}

async function insertPlan(modelId: string): Promise<string> {
  const id = randomUUID();
  await db.insert(executionPlans).values({
    id,
    modelId,
    modelRevision: 'r1',
    // One plan hash per fixture: production enforces UNIQUE(model_id, plan_hash).
    planHash: id.replaceAll('-', '').repeat(2),
    planJson: {
      modelKey: defaultModelKey,
      revision: 'r1',
      stages: [
        { stageIndex: 0, firstLayer: 0, lastLayer: 14 },
        { stageIndex: 1, firstLayer: 15, lastLayer: 30 },
        { stageIndex: 2, firstLayer: 31, lastLayer: 45 },
      ],
    },
  });
  planIds.push(id);
  return id;
}

async function insertJob(
  userId: string,
  modelId: string,
  status = 'QUEUED',
): Promise<string> {
  const id = randomUUID();
  await db.insert(inferenceJobs).values({
    id,
    userId,
    modelId,
    status,
  });
  jobIds.push(id);
  return id;
}

interface WorkerFixture {
  modelKey?: string;
  protocolVersion?: string;
  status?: string;
  backends?: string[] | null;
  capabilities?: Record<string, unknown>;
  ramAvailableMb?: number;
  benchmarkJson?: Record<string, unknown> | null;
  gpuJson?: Record<string, unknown> | null;
  insertProfile?: boolean;
}

async function insertWorker(fixture: WorkerFixture = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(workers).values({
    id,
    ownerUserId: ownerId,
    devicePublicKey: Buffer.from(`scheduler-test-worker-${id}`, 'utf8'),
    status: fixture.status ?? 'active',
    protocolVersion: fixture.protocolVersion ?? '1.0',
    lastSeenAt: new Date(),
  });
  workerIds.push(id);

  if (fixture.insertProfile !== false) {
    let backendCapabilities: Record<string, unknown>;
    if (fixture.capabilities) {
      backendCapabilities = fixture.capabilities;
    } else {
      backendCapabilities = {
        models: [fixture.modelKey ?? defaultModelKey],
      };
      if (fixture.backends !== null) {
        backendCapabilities.backends = fixture.backends ?? ['llama.cpp'];
      }
    }
    await db.insert(hardwareProfiles).values({
      workerId: id,
      ramAvailableMb: fixture.ramAvailableMb ?? 32_000,
      backendCapabilities,
      benchmarkJson: fixture.benchmarkJson ?? null,
      gpuJson: fixture.gpuJson ?? null,
    });
  }

  return id;
}

interface HeartbeatFixture {
  availableRamMb?: number;
  availableVramMb?: number;
  /** Positive = old by that many ms; negative = in the future. */
  ageMs?: number;
}

async function seedHeartbeat(
  workerId: string,
  fixture: HeartbeatFixture = {},
): Promise<void> {
  const observedAt = new Date(
    Date.now() - (fixture.ageMs ?? 0),
  ).toISOString();
  const redis = await getRedis();
  const key = hbKey(workerId);
  await redis.setWithTtl(
    key,
    JSON.stringify({
      workerId,
      availableRamMb: fixture.availableRamMb ?? 32_000,
      availableVramMb: fixture.availableVramMb ?? 30_000,
      gpuUtilization: 0,
      temperatureC: 40,
      observedAt,
    }),
    30,
  );
  redisKeys.push(key);
}

async function eligibleIds(
  modelKey: string,
  requireVramMb: number,
  requireRamMb?: number,
): Promise<string[]> {
  const rows = await findEligibleWorkers({
    modelKey,
    requireVramMb,
    ...(requireRamMb === undefined ? {} : { requireRamMb }),
  });
  return rows.map((row) => row.workerId);
}

async function seedFailedAssignments(
  workerId: string,
  counts: { recent: number; old: number },
): Promise<void> {
  const jobId = await insertJob(ownerId, defaultModelId);
  const values = [];
  let stageIndex = 0;
  for (let index = 0; index < counts.recent; index += 1) {
    values.push({
      jobId,
      workerId,
      executionPlanId: defaultPlanId,
      stageIndex: stageIndex++,
      attempt: 0,
      status: 'FAILED',
      releasedAt: new Date(),
    });
  }
  for (let index = 0; index < counts.old; index += 1) {
    values.push({
      jobId,
      workerId,
      executionPlanId: defaultPlanId,
      stageIndex: stageIndex++,
      attempt: 0,
      status: 'FAILED',
      releasedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
  }
  if (values.length > 0) {
    await db.insert(jobAssignments).values(values);
  }
}

beforeAll(async () => {
  ownerId = await insertUser();
  defaultModelId = await insertModel(defaultModelKey);
  defaultPlanId = await insertPlan(defaultModelId);
  // Establish the shared connection (and fail fast if Redis is unavailable).
  await getRedis();
});

afterAll(async () => {
  try {
    const redis = await getRedis();
    await Promise.all(
      redisKeys.map((key) => redis.del(key).catch(() => undefined)),
    );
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
    if (workerIds.length > 0) {
      await db
        .delete(hardwareProfiles)
        .where(inArray(hardwareProfiles.workerId, workerIds));
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, workerIds));
    }
    if (planIds.length > 0) {
      await db
        .delete(executionPlans)
        .where(inArray(executionPlans.id, planIds));
    }
    if (workerIds.length > 0) {
      await db.delete(workers).where(inArray(workers.id, workerIds));
    }
    if (modelIds.length > 0) {
      await db.delete(models).where(inArray(models.id, modelIds));
    }
    if (userIds.length > 0) {
      await db.delete(users).where(inArray(users.id, userIds));
    }
  } finally {
    await closeRedis();
    await closeDb();
  }
});

describe('scheduler', () => {
  it('balanced group beats fast-worker+slow-neighbor', () => {
    const balanced = scorePlan({
      compute: [1, 1, 1],
      transfer: [0.2, 0.2],
      unreliable: 0,
      relay: 0,
    });
    const skewed = scorePlan({
      compute: [0.2, 0.2, 3],
      transfer: [2.5, 2.5],
      unreliable: 0,
      relay: 1,
    });
    expect(balanced.cost).toBeLessThan(skewed.cost);
  });

  it('hard filter never compensated by score', async () => {
    const { findEligibleWorkers } = await import(
      '../src/scheduler/eligibility.js'
    );
    const rows = await findEligibleWorkers({
      modelKey: 'm27',
      requireVramMb: 99999999,
    });
    expect(rows).toEqual([]);
  });
});

describe('scorer', () => {
  it('uses the contract cost formula and exposes its breakdown', () => {
    const result = scorePlan({
      compute: [1, 2],
      transfer: [0.5],
      unreliable: 1,
      relay: 2,
    });

    expect(result.breakdown).toEqual({
      computeSeconds: 3,
      transferSeconds: 0.5,
      queueSeconds: 0,
      unreliablePenalty: 30,
      relayPenalty: 120,
    });
    expect(result.cost).toBe(153.5);
  });

  it('rejects non-finite or negative inputs rather than scoring garbage', () => {
    expect(() =>
      scorePlan({ compute: [Number.NaN], transfer: [], unreliable: 0, relay: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      scorePlan({ compute: [], transfer: [-1], unreliable: 0, relay: 0 }),
    ).toThrow(TypeError);
  });
});

describe('templates', () => {
  it('ships exactly the fixed 46-layer placeholder template', () => {
    expect(STAGE_TEMPLATES).toEqual([
      {
        stages: [
          { stageIndex: 0, firstLayer: 0, lastLayer: 14 },
          { stageIndex: 1, firstLayer: 15, lastLayer: 30 },
          { stageIndex: 2, firstLayer: 31, lastLayer: 45 },
        ],
      },
    ]);
  });
});

describe('eligibility', () => {
  it('returns an active, fresh, compatible worker inside the memory budget', async () => {
    const modelKey = uniqueModelKey('eligible');
    const workerId = await insertWorker({ modelKey });
    await seedHeartbeat(workerId, {
      availableVramMb: 10_000,
      availableRamMb: 32_000,
    });

    expect(await eligibleIds(modelKey, 8_000)).toEqual([workerId]);
  });

  it('applies the 15% safety margin and the contributor RAM budget', async () => {
    const modelKey = uniqueModelKey('memory');
    const workerId = await insertWorker({
      modelKey,
      ramAvailableMb: 6_000,
    });
    await seedHeartbeat(workerId, {
      availableVramMb: 10_000,
      availableRamMb: 20_000,
    });

    // 8695 * 1.15 = 9999.25 <= 10000, 8700 * 1.15 = 10005 > 10000.
    expect(await eligibleIds(modelKey, 8_695)).toEqual([workerId]);
    expect(await eligibleIds(modelKey, 8_700)).toEqual([]);

    // Budget is min(heartbeat RAM, hardware profile contributor budget).
    expect(await eligibleIds(modelKey, 1_000, 5_000)).toEqual([workerId]);
    expect(await eligibleIds(modelKey, 1_000, 6_000)).toEqual([]);
  });

  it('excludes workers without a heartbeat or with a stale heartbeat', async () => {
    const modelKey = uniqueModelKey('freshness');
    const fresh = await insertWorker({ modelKey });
    const stale = await insertWorker({ modelKey });
    const missing = await insertWorker({ modelKey });
    const future = await insertWorker({ modelKey });
    await seedHeartbeat(fresh, { ageMs: 5_000 });
    await seedHeartbeat(stale, { ageMs: 16_000 });
    await seedHeartbeat(future, { ageMs: -30_000 });

    expect(await eligibleIds(modelKey, 1_000)).toEqual([fresh]);
    expect(await eligibleIds(modelKey, 1_000)).not.toContain(missing);
  });

  it('excludes incompatible protocol versions and non-active workers', async () => {
    const modelKey = uniqueModelKey('protocol');
    const compatible = await insertWorker({ modelKey });
    const incompatible = await insertWorker({
      modelKey,
      protocolVersion: '2.0',
    });
    const draining = await insertWorker({ modelKey, status: 'draining' });
    for (const workerId of [compatible, incompatible, draining]) {
      await seedHeartbeat(workerId);
    }

    expect(await eligibleIds(modelKey, 1_000)).toEqual([compatible]);
  });

  it('requires a latest capability profile with matching model and a backend', async () => {
    const modelKey = uniqueModelKey('capability');
    const match = await insertWorker({ modelKey });
    const compactBackend = await insertWorker({
      capabilities: { modelKeys: [modelKey], cuda: '12.4' },
    });
    const backendOnly = await insertWorker({
      capabilities: { cuda: '12.4' },
    });
    const wrongModel = await insertWorker({
      modelKey: uniqueModelKey('other-model'),
    });
    const missingProfile = await insertWorker({ modelKey, insertProfile: false });
    const missingBackend = await insertWorker({
      modelKey,
      backends: null,
    });
    for (const workerId of [
      match,
      compactBackend,
      backendOnly,
      wrongModel,
      missingProfile,
      missingBackend,
    ]) {
      await seedHeartbeat(workerId);
    }

    expect((await eligibleIds(modelKey, 1_000)).sort()).toEqual(
      [match, compactBackend].sort(),
    );
  });

  it('enforces LAN RTT < 20 ms and down/up >= 100 Mbps when benchmarked', async () => {
    const modelKey = uniqueModelKey('network');
    const fast = await insertWorker({
      modelKey,
      benchmarkJson: { rttMs: 19.9, downMbps: 100, upMbps: 100 },
    });
    const noBenchmark = await insertWorker({ modelKey });
    const slowRtt = await insertWorker({
      modelKey,
      benchmarkJson: { rttMs: 20, downMbps: 100, upMbps: 100 },
    });
    const slowDown = await insertWorker({
      modelKey,
      benchmarkJson: { rttMs: 10, downMbps: 99, upMbps: 100 },
    });
    const slowUp = await insertWorker({
      modelKey,
      benchmarkJson: { rttMs: 10, downMbps: 100, upMbps: 99 },
    });
    const malformed = await insertWorker({
      modelKey,
      benchmarkJson: { rttMs: '10' },
    });
    for (const workerId of [
      fast,
      noBenchmark,
      slowRtt,
      slowDown,
      slowUp,
      malformed,
    ]) {
      await seedHeartbeat(workerId);
    }

    const ids = await eligibleIds(modelKey, 1_000);
    expect(ids.sort()).toEqual([fast, noBenchmark].sort());
  });

  it('quarantines a worker at 5 failed assignments in the last hour', async () => {
    const modelKey = uniqueModelKey('abuse');
    const underThreshold = await insertWorker({ modelKey });
    const atThreshold = await insertWorker({ modelKey });
    await seedHeartbeat(underThreshold);
    await seedHeartbeat(atThreshold);

    await seedFailedAssignments(underThreshold, { recent: 4, old: 5 });
    await seedFailedAssignments(atThreshold, { recent: 5, old: 0 });

    expect(await eligibleIds(modelKey, 1_000)).toEqual([underThreshold]);
  });

  it('excludes workers by field, by positional argument, and by both', async () => {
    const modelKey = uniqueModelKey('exclude');
    const kept = await insertWorker({ modelKey });
    const fieldOnly = await insertWorker({ modelKey });
    const argumentOnly = await insertWorker({ modelKey });
    for (const workerId of [kept, fieldOnly, argumentOnly]) {
      await seedHeartbeat(workerId);
    }

    const viaField = await findEligibleWorkers({
      modelKey,
      requireVramMb: 1_000,
      excludeWorkerIds: [fieldOnly],
    });
    expect(viaField.map((row) => row.workerId).sort()).toEqual(
      [kept, argumentOnly].sort(),
    );

    const viaArgument = await findEligibleWorkers(
      { modelKey, requireVramMb: 1_000 },
      [argumentOnly],
    );
    expect(viaArgument.map((row) => row.workerId).sort()).toEqual(
      [kept, fieldOnly].sort(),
    );

    const viaBoth = await findEligibleWorkers(
      { modelKey, requireVramMb: 1_000, excludeWorkerIds: [fieldOnly] },
      [argumentOnly],
    );
    expect(viaBoth.map((row) => row.workerId)).toEqual([kept]);
  });

  it('requires the exact advertised backend and build, rejecting omissions', async () => {
    const modelKey = uniqueModelKey('require-backend');
    const canned = await insertWorker({
      capabilities: { models: [modelKey], backend: 'canned' },
    });
    const llamacpp = await insertWorker({
      capabilities: { models: [modelKey], backend: 'llamacpp' },
    });
    const matchingBuild = await insertWorker({
      capabilities: {
        models: [modelKey],
        backend: 'llamacpp',
        llamacppBuild: 'b11960',
      },
    });
    const wrongBuild = await insertWorker({
      capabilities: {
        models: [modelKey],
        backend: 'llamacpp',
        llamacppBuild: 'b11900',
      },
    });
    // No explicit `backend`/`llamacppBuild` keys: a set requirement fails closed.
    const unadvertised = await insertWorker({ modelKey });
    // Advertises a build but omits the required `backend` key: also ineligible.
    const buildOnly = await insertWorker({
      capabilities: {
        models: [modelKey],
        backends: ['llama.cpp'],
        llamacppBuild: 'b11960',
      },
    });
    for (const workerId of [
      canned,
      llamacpp,
      matchingBuild,
      wrongBuild,
      unadvertised,
      buildOnly,
    ]) {
      await seedHeartbeat(workerId);
    }

    const backendMatched = await findEligibleWorkers({
      modelKey,
      requireVramMb: 1_000,
      requireBackend: 'llamacpp',
    });
    expect(backendMatched.map((row) => row.workerId).sort()).toEqual(
      [llamacpp, matchingBuild, wrongBuild].sort(),
    );

    const buildMatched = await findEligibleWorkers({
      modelKey,
      requireVramMb: 1_000,
      requireBackend: 'llamacpp',
      requireLlamacppBuild: 'b11960',
    });
    expect(buildMatched.map((row) => row.workerId)).toEqual([matchingBuild]);
  });

  it('excludes quarantined workers and keeps workers without reputation', async () => {
    const modelKey = uniqueModelKey('quarantine');
    const quarantined = await insertWorker({ modelKey });
    const healthy = await insertWorker({ modelKey });
    const noReputation = await insertWorker({ modelKey });
    for (const workerId of [quarantined, healthy, noReputation]) {
      await seedHeartbeat(workerId);
    }
    await db.insert(workerReputation).values({
      workerId: quarantined,
      quarantinedAt: new Date(),
      quarantineReason: 'verification mismatch',
    });

    const ids = await eligibleIds(modelKey, 1_000);
    expect(ids.sort()).toEqual([healthy, noReputation].sort());
  });
});

describe('dispatch exclusions', () => {
  it('reserves no assignment when the only eligible worker is excluded', async () => {
    const workerId = await insertWorker({ modelKey: defaultModelKey });
    await seedHeartbeat(workerId);

    const [model] = await db
      .select()
      .from(models)
      .where(eq(models.id, defaultModelId));
    const [plan] = await db
      .select()
      .from(executionPlans)
      .where(eq(executionPlans.id, defaultPlanId));
    if (!model || !plan) {
      throw new Error('dispatch fixture is missing its model or plan');
    }
    const context: Parameters<typeof dispatchJob>[1] = {
      model,
      plan,
      stages: [{ stageIndex: 0, requiredVramMb: 1_000, requiredRamMb: 0 }],
      requiredVramMb: 1_000,
      requiredRamMb: 0,
    };
    const jobId = await insertJob(ownerId, defaultModelId, 'PENDING');

    await expect(
      dispatchJob(jobId, context, 0, { excludeWorkerIds: [workerId] }),
    ).rejects.toMatchObject({ code: 'NO_CAPACITY' });

    const [job] = await db
      .select()
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, jobId));
    expect(job?.status).toBe('FAILED');
    expect(job?.failureCode).toBe('NO_CAPACITY');

    const assignments = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(eq(jobAssignments.jobId, jobId));
    expect(assignments).toEqual([]);
  });
});

describe('pipeline stage eligibility', () => {
  async function stageWorkerIds(
    stage: Parameters<typeof stageEligibleWorkers>[0],
    modelKey: string,
  ): Promise<string[]> {
    const rows = await stageEligibleWorkers(stage, modelKey);
    return rows.map((row) => row.workerId);
  }

  it('never matches a single-role worker to an rpc pipeline stage', async () => {
    const modelKey = uniqueModelKey('pp-role');
    const singleRole = await insertWorker({
      capabilities: {
        models: [modelKey],
        role: 'single',
        backend: 'ollama',
      },
    });
    await seedHeartbeat(singleRole, { availableVramMb: 30_000 });

    const eligible = await stageWorkerIds(
      { workerGroup: 'rpc', backend: 'rpc', requiredVramMb: 1_000 },
      modelKey,
    );

    expect(eligible).not.toContain(singleRole);
    expect(eligible).toEqual([]);
  });

  it('requires matching backend and llamacpp build for a pipeline stage', async () => {
    const modelKey = uniqueModelKey('pp-build');
    const matching = await insertWorker({
      capabilities: {
        models: [modelKey],
        role: 'rpc',
        backend: 'rpc',
        llamacppBuild: 'b11960',
      },
    });
    const staleBuild = await insertWorker({
      capabilities: {
        models: [modelKey],
        role: 'rpc',
        backend: 'rpc',
        llamacppBuild: 'b11900',
      },
    });
    const wrongBackend = await insertWorker({
      capabilities: {
        models: [modelKey],
        role: 'rpc',
        backend: 'llamacpp',
        llamacppBuild: 'b11960',
      },
    });
    const missingBuild = await insertWorker({
      capabilities: {
        models: [modelKey],
        role: 'rpc',
        backend: 'rpc',
      },
    });
    for (const workerId of [matching, staleBuild, wrongBackend, missingBuild]) {
      await seedHeartbeat(workerId, { availableVramMb: 30_000 });
    }

    const eligible = await stageWorkerIds(
      {
        workerGroup: 'rpc',
        backend: 'rpc',
        llamacppBuild: 'b11960',
        requiredVramMb: 1_000,
      },
      modelKey,
    );

    expect(eligible).toEqual([matching]);
  });

  it('applies the 1.15 VRAM margin to the stage requirement', async () => {
    const modelKey = uniqueModelKey('pp-vram');
    const justEnough = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    const justShort = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    const farShort = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    await seedHeartbeat(justEnough, { availableVramMb: 9_200 });
    await seedHeartbeat(justShort, { availableVramMb: 9_199 });
    await seedHeartbeat(farShort, { availableVramMb: 7_000 });

    const eligible = await stageWorkerIds(
      { workerGroup: 'rpc', backend: 'rpc', requiredVramMb: 8_000 },
      modelKey,
    );

    expect(eligible).toEqual([justEnough]);
  });

  it('honours excludeWorkerIds for a pipeline stage', async () => {
    const modelKey = uniqueModelKey('pp-exclude');
    const excluded = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    const kept = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    for (const workerId of [excluded, kept]) {
      await seedHeartbeat(workerId, { availableVramMb: 30_000 });
    }

    const eligible = await stageEligibleWorkers(
      { workerGroup: 'rpc', backend: 'rpc', requiredVramMb: 1_000 },
      modelKey,
      [excluded],
    );

    expect(eligible.map((row) => row.workerId)).toEqual([kept]);
  });

  it('fails closed when a pipeline stage omits its role or backend', async () => {
    const modelKey = uniqueModelKey('pp-missing');
    const workerId = await insertWorker({
      capabilities: { models: [modelKey], role: 'rpc', backend: 'rpc' },
    });
    await seedHeartbeat(workerId, { availableVramMb: 30_000 });

    expect(
      await stageWorkerIds(
        { workerGroup: '', backend: 'rpc', requiredVramMb: 1_000 },
        modelKey,
      ),
    ).toEqual([]);
    expect(
      await stageWorkerIds(
        {
          workerGroup: 'rpc',
          backend: '',
          requiredVramMb: 1_000,
        },
        modelKey,
      ),
    ).toEqual([]);
  });
});

describe('reservations', () => {
  it('claims a lease only once with SET NX semantics', async () => {
    const key = `test:lease-nx:${runId}:${randomUUID()}`;
    redisKeys.push(key);
    const redis = await getRedis();

    expect(await redis.setNxWithTtl(key, 'owner-a', LEASE_TTL_SECONDS)).toBe(
      true,
    );
    expect(await redis.setNxWithTtl(key, 'owner-b', LEASE_TTL_SECONDS)).toBe(
      false,
    );
    expect(await redis.get(key)).toBe('owner-a');
    expect(await redis.ttl(key)).toBeGreaterThan(0);
  });

  it('reserves every stage with a 30 s Redis lease and durable assignment row', async () => {
    const jobId = await insertJob(ownerId, defaultModelId);
    const planId = await insertPlan(defaultModelId);
    const stageWorkers = [
      await insertWorker(),
      await insertWorker(),
      await insertWorker(),
    ];
    const stages = STAGE_TEMPLATES[0].stages;

    const rows = await reservePlan(jobId, planId, stages, stageWorkers);

    expect(rows.map((row) => row.stageIndex)).toEqual([0, 1, 2]);
    expect(rows.map((row) => row.workerId)).toEqual(stageWorkers);
    for (const row of rows) {
      expect(row.jobId).toBe(jobId);
      expect(row.executionPlanId).toBe(planId);
      expect(row.attempt).toBe(0);
      expect(row.status).toBe('RESERVED');
      expect(row.leaseExpiresAt).toBeInstanceOf(Date);
      expect(row.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());

      const key = leaseKey(row.id);
      redisKeys.push(key);
      const ttl = await (await getRedis()).ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(LEASE_TTL_SECONDS);
    }

    const persisted = await db
      .select()
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, [jobId]));
    expect(persisted).toHaveLength(3);
    expect(persisted.every((row) => row.status === 'RESERVED')).toBe(true);
  });

  it('is idempotent on (job_id, stage_index, attempt) and returns existing rows', async () => {
    const jobId = await insertJob(ownerId, defaultModelId);
    const planId = await insertPlan(defaultModelId);
    const firstWorkers = [
      await insertWorker(),
      await insertWorker(),
      await insertWorker(),
    ];
    const alternativeWorkers = [
      await insertWorker(),
      await insertWorker(),
      await insertWorker(),
    ];
    const stages = STAGE_TEMPLATES[0].stages;

    const first = await reservePlan(jobId, planId, stages, firstWorkers);
    for (const row of first) {
      redisKeys.push(leaseKey(row.id));
    }
    const second = await reservePlan(
      jobId,
      planId,
      stages,
      alternativeWorkers,
    );

    expect(second.map((row) => row.id)).toEqual(first.map((row) => row.id));
    expect(second.map((row) => row.workerId)).toEqual(firstWorkers);

    const persisted = await db
      .select()
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, [jobId]));
    expect(persisted).toHaveLength(3);
  });

  it('converges when two schedulers race for the same stages', async () => {
    const jobId = await insertJob(ownerId, defaultModelId);
    const planId = await insertPlan(defaultModelId);
    const firstWorkers = [
      await insertWorker(),
      await insertWorker(),
      await insertWorker(),
    ];
    const secondWorkers = [
      await insertWorker(),
      await insertWorker(),
      await insertWorker(),
    ];
    const stages = STAGE_TEMPLATES[0].stages;

    const [left, right] = await Promise.all([
      reservePlan(jobId, planId, stages, firstWorkers),
      reservePlan(jobId, planId, stages, secondWorkers),
    ]);

    expect(left.map((row) => row.id).sort()).toEqual(
      right.map((row) => row.id).sort(),
    );

    const persisted = await db
      .select()
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, [jobId]));
    expect(persisted).toHaveLength(3);
    const redis = await getRedis();
    for (const row of persisted) {
      redisKeys.push(leaseKey(row.id));
      expect(await redis.ttl(leaseKey(row.id))).toBeGreaterThan(0);
    }
  });

  it('rejects malformed stage/worker lists before touching Redis or Postgres', async () => {
    const jobId = await insertJob(ownerId, defaultModelId);
    const planId = await insertPlan(defaultModelId);
    const workersForStages = [await insertWorker(), await insertWorker()];
    const duplicated = [
      { stageIndex: 0, firstLayer: 0, lastLayer: 14 },
      { stageIndex: 0, firstLayer: 15, lastLayer: 30 },
    ];

    await expect(
      reservePlan(jobId, planId, duplicated, workersForStages),
    ).rejects.toBeInstanceOf(ReservationError);
    await expect(
      reservePlan(jobId, planId, STAGE_TEMPLATES[0].stages, [
        workersForStages[0],
      ]),
    ).rejects.toBeInstanceOf(ReservationError);

    const persisted = await db
      .select()
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, [jobId]));
    expect(persisted).toEqual([]);
  });
});
