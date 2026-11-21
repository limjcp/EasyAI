import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  creditAccounts,
  creditTransactions,
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  models,
  users,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import {
  cancelKey,
  capacityKey,
  hbKey,
  leaseKey,
} from '../src/redis/keys.js';
import { findEligibleWorkers } from '../src/scheduler/eligibility.js';

/**
 * Worker registry integration tests. They expect a migrated database and a
 * reachable Redis (docker compose). Values are unique per run; seam cleanup
 * happens in `afterAll`.
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const createdWorkerIds: string[] = [];
const createdJobIds: string[] = [];
const createdModelIds: string[] = [];
const createdPlanIds: string[] = [];
const createdUserIds: string[] = [];

let tokenSequence = 0;

function enrollToken(label = 'default'): string {
  tokenSequence += 1;
  return `seed-enroll-${label}-${runId}-${tokenSequence}`;
}

function trackWorker(workerId: string): string {
  createdWorkerIds.push(workerId);
  return workerId;
}

async function register(
  app = buildApp(),
  token = enrollToken(),
): Promise<{
  statusCode: number;
  workerId: string;
  sessionToken: string;
  refreshToken: string;
}> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    payload: {
      protocolVersion: '1.0',
      devicePublicKey: `ed25519:test-${runId}`,
      enrollToken: token,
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json();
  trackWorker(body.workerId);
  return {
    statusCode: res.statusCode,
    workerId: body.workerId,
    sessionToken: body.sessionToken,
    refreshToken: body.refreshToken,
  };
}

/**
 * Registration now creates a worker wallet, and heartbeats may accrue uptime
 * units. `credit_transactions` is append-only by database trigger, so only
 * wallets without ledger history can be removed; the others stay behind like
 * production history.
 */
async function cleanupWorkerCreditRows(workerIds: string[]): Promise<void> {
  const accounts = await db
    .select({ id: creditAccounts.id })
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'worker'),
        inArray(creditAccounts.ownerId, workerIds),
      ),
    );
  const accountIds = accounts.map((account) => account.id);
  if (accountIds.length === 0) {
    return;
  }
  const history = await db
    .select({ accountId: creditTransactions.accountId })
    .from(creditTransactions)
    .where(inArray(creditTransactions.accountId, accountIds));
  const withHistory = new Set(history.map((row) => row.accountId));
  const removable = accountIds.filter((id) => !withHistory.has(id));
  if (removable.length > 0) {
    await db
      .delete(creditAccounts)
      .where(inArray(creditAccounts.id, removable));
  }
}

beforeAll(async () => {
  // The registration path resolves the seed owner; make sure it exists even
  // when `db:seed` has not been run in this environment.
  await db
    .insert(users)
    .values({ id: '01900000-0000-7000-8000-000000000001', email: 'seed@easyai.local' })
    .onConflictDoNothing();
});

afterAll(async () => {
  try {
    if (createdWorkerIds.length > 0) {
      await cleanupWorkerCreditRows(createdWorkerIds);
      await db
        .delete(hardwareProfiles)
        .where(inArray(hardwareProfiles.workerId, createdWorkerIds));
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, createdWorkerIds));
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.workerId, createdWorkerIds));
    }
    if (createdJobIds.length > 0) {
      await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, createdJobIds));
    }
    if (createdPlanIds.length > 0) {
      await db
        .delete(executionPlans)
        .where(inArray(executionPlans.id, createdPlanIds));
    }
    if (createdModelIds.length > 0) {
      await db.delete(models).where(inArray(models.id, createdModelIds));
    }
    if (createdWorkerIds.length > 0) {
      await db.delete(workers).where(inArray(workers.id, createdWorkerIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
  } finally {
    await closeRedis();
    await closeDb();
  }
});

describe('worker registry', () => {
  it('uses the scheduler-contracted redis key names', () => {
    expect(hbKey('w1')).toBe('worker:heartbeat:w1');
    expect(capacityKey('w1')).toBe('worker:capacity:w1');
    expect(leaseKey('a1')).toBe('lease:a1');
    expect(cancelKey('j1')).toBe('job:cancel:j1');
  });

  it('register→heartbeat→capabilities roundtrip', async () => {
    const app = buildApp();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: '1.0',
          devicePublicKey: 'ed25519:abc',
          enrollToken: 'seed-enroll-1',
        },
      });
      expect(reg.statusCode).toBe(201);
      const { workerId, sessionToken, refreshToken } = reg.json();
      trackWorker(workerId);
      expect(workerId).toMatch(/^[0-9a-f-]{36}$/);
      expect(sessionToken).toEqual(expect.any(String));
      expect(refreshToken).toEqual(expect.any(String));

      // Registration opens the worker's zero-balance ledger wallet in the
      // same transaction as the device/session rows.
      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(
          and(
            eq(creditAccounts.ownerType, 'worker'),
            eq(creditAccounts.ownerId, workerId),
          ),
        );
      expect(account).toMatchObject({ availableUnits: 0, reservedUnits: 0 });

      const hbPayload = {
        availableRamMb: 16000,
        availableVramMb: 12000,
        gpuUtilization: 0.1,
        temperatureC: 55,
      };
      const hb = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: hbPayload,
      });
      expect(hb.statusCode).toBe(200);

      const redis = await getRedis();
      const heartbeatRaw = await redis.get(hbKey(workerId));
      expect(heartbeatRaw).not.toBeNull();
      expect(JSON.parse(heartbeatRaw!)).toMatchObject(hbPayload);
      const heartbeatTtl = await redis.ttl(hbKey(workerId));
      expect(heartbeatTtl).toBeGreaterThan(0);
      expect(heartbeatTtl).toBeLessThanOrEqual(30);

      const capacityRaw = await redis.get(capacityKey(workerId));
      expect(capacityRaw).not.toBeNull();
      expect(JSON.parse(capacityRaw!)).toMatchObject(hbPayload);

      const [worker] = await db
        .select()
        .from(workers)
        .where(eq(workers.id, workerId));
      expect(worker?.lastSeenAt).toBeInstanceOf(Date);

      const [openSession] = await db
        .select()
        .from(workerSessions)
        .where(eq(workerSessions.workerId, workerId));
      expect(openSession?.endedAt).toBeNull();

      const capabilities = await app.inject({
        method: 'POST',
        url: '/v1/worker/capabilities',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: {
          cpuJson: { arch: 'x86_64', cores: 16 },
          gpuJson: { model: 'RTX 4090', vramMb: 24576 },
          ramTotalMb: 65536,
          backendCapabilities: { cuda: '12.4' },
          benchmarkJson: { tokensPerSecond: 42.5 },
        },
      });
      expect(capabilities.statusCode).toBe(201);

      const secondCapabilities = await app.inject({
        method: 'POST',
        url: '/v1/worker/capabilities',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: {
          cpuJson: { arch: 'x86_64', cores: 20 },
          gpuJson: { model: 'RTX 4090', vramMb: 24576 },
          ramTotalMb: 65536,
          backendCapabilities: { cuda: '12.4' },
          benchmarkJson: { tokensPerSecond: 50 },
        },
      });
      expect(secondCapabilities.statusCode).toBe(201);

      const profiles = await db
        .select()
        .from(hardwareProfiles)
        .where(eq(hardwareProfiles.workerId, workerId));
      expect(profiles).toHaveLength(2);
      expect(profiles.map((row) => row.cpuJson?.cores).sort()).toEqual([16, 20]);
    } finally {
      await app.close();
    }
  });

  it('revoke-self kills the session and removes the worker from scheduling', async () => {
    const app = buildApp();
    try {
      const reg = await register(app, enrollToken('revoke'));
      const modelKey = `revoke-model-${runId}`;

      const capabilities = await app.inject({
        method: 'POST',
        url: '/v1/worker/capabilities',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: {
          ramAvailableMb: 32_000,
          backendCapabilities: { models: [modelKey], backend: 'canned' },
        },
      });
      expect(capabilities.statusCode).toBe(201);

      const heartbeat = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: {
          availableRamMb: 32_000,
          availableVramMb: 30_000,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(heartbeat.statusCode).toBe(200);

      const before = await findEligibleWorkers({
        modelKey,
        requireVramMb: 0,
      });
      expect(before.map((row) => row.workerId)).toContain(reg.workerId);

      const revoke = await app.inject({
        method: 'POST',
        url: '/v1/worker/revoke-self',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
      });
      expect(revoke.statusCode).toBe(200);
      expect(revoke.headers['x-request-id']).toEqual(expect.any(String));
      expect(revoke.json()).toMatchObject({
        workerId: reg.workerId,
        status: 'revoked',
        revokedAt: expect.any(String),
      });

      const [row] = await db
        .select()
        .from(workers)
        .where(eq(workers.id, reg.workerId));
      expect(row?.status).toBe('revoked');
      expect(row?.revokedAt).toBeInstanceOf(Date);

      const afterHeartbeat = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: {
          availableRamMb: 32_000,
          availableVramMb: 30_000,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(afterHeartbeat.statusCode).toBe(401);
      expect(afterHeartbeat.json()).toEqual({
        error: { code: 'UNAUTHORIZED' },
      });

      const refresh = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: reg.refreshToken },
      });
      expect(refresh.statusCode).toBe(401);

      const secondRevoke = await app.inject({
        method: 'POST',
        url: '/v1/worker/revoke-self',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
      });
      expect(secondRevoke.statusCode).toBe(401);

      const after = await findEligibleWorkers({
        modelKey,
        requireVramMb: 0,
      });
      expect(after.map((entry) => entry.workerId)).not.toContain(reg.workerId);
    } finally {
      await app.close();
    }
  });

  it('rejects bad protocol with 410 PROTOCOL_INCOMPATIBLE', async () => {
    const app = buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: '0.1',
          devicePublicKey: 'x',
          enrollToken: 'seed-enroll-1',
        },
      });
      expect(res.statusCode).toBe(410);
      expect(res.json()).toMatchObject({
        error: { code: 'PROTOCOL_INCOMPATIBLE' },
      });

      const numeric = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: 1,
          devicePublicKey: 'x',
          enrollToken: enrollToken('numeric'),
        },
      });
      expect(numeric.statusCode).toBe(410);
      expect(numeric.json()).toMatchObject({
        error: { code: 'PROTOCOL_INCOMPATIBLE' },
      });
    } finally {
      await app.close();
    }
  });

  it('rejects missing, invalid, and reused enroll tokens', async () => {
    const app = buildApp();
    try {
      const missing = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: { protocolVersion: '1.0', devicePublicKey: 'ed25519:missing' },
      });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toMatchObject({
        error: { code: 'INVALID_ENROLL_TOKEN' },
      });

      const invalid = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: '1.0',
          devicePublicKey: 'ed25519:invalid',
          enrollToken: 'not-a-real-token',
        },
      });
      expect(invalid.statusCode).toBe(401);

      const token = enrollToken('reuse');
      const first = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: '1.0',
          devicePublicKey: 'ed25519:reuse',
          enrollToken: token,
        },
      });
      expect(first.statusCode).toBe(201);
      trackWorker(first.json().workerId);

      const reused = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        payload: {
          protocolVersion: '1.0',
          devicePublicKey: 'ed25519:reuse-2',
          enrollToken: token,
        },
      });
      expect(reused.statusCode).toBe(403);
      expect(reused.json()).toMatchObject({ error: { code: 'ENROLL_TOKEN_USED' } });
    } finally {
      await app.close();
    }
  });

  it('refreshes a worker session with a rotating refresh token', async () => {
    const app = buildApp();
    try {
      const reg = await register(app);

      const refreshed = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: reg.refreshToken },
      });
      expect(refreshed.statusCode).toBe(200);
      const body = refreshed.json();
      expect(body.sessionToken).toEqual(expect.any(String));
      expect(body.refreshToken).toEqual(expect.any(String));
      expect(body.refreshToken).not.toBe(reg.refreshToken);

      const hb = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${body.sessionToken}` },
        payload: {
          availableRamMb: 8000,
          availableVramMb: 4000,
          gpuUtilization: 0.2,
          temperatureC: 60,
        },
      });
      expect(hb.statusCode).toBe(200);

      // A session token is not a refresh token.
      const wrongKind = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: body.sessionToken },
      });
      expect(wrongKind.statusCode).toBe(401);

      const garbage = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: 'not-a-jwt' },
      });
      expect(garbage.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('denies refresh for revoked workers and ended sessions', async () => {
    const app = buildApp();
    try {
      const reg = await register(app);
      const [session] = await db
        .select()
        .from(workerSessions)
        .where(eq(workerSessions.workerId, reg.workerId));
      await db
        .update(workerSessions)
        .set({ endedAt: new Date(), disconnectReason: 'test-ended' })
        .where(eq(workerSessions.id, session!.id));
      const ended = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: reg.refreshToken },
      });
      expect(ended.statusCode).toBe(401);

      const second = await register(app);
      await db
        .update(workers)
        .set({ revokedAt: new Date(), status: 'revoked' })
        .where(eq(workers.id, second.workerId));
      const revoked = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: second.refreshToken },
      });
      expect(revoked.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('heartbeat requires a valid worker session and compatible protocol', async () => {
    const app = buildApp();
    try {
      const unauthenticated = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        payload: {
          availableRamMb: 1,
          availableVramMb: 1,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(unauthenticated.statusCode).toBe(401);

      const reg = await register(app);
      const incompatible = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: {
          authorization: `Bearer ${reg.sessionToken}`,
          'x-protocol-version': '0.1',
        },
        payload: {
          availableRamMb: 1,
          availableVramMb: 1,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(incompatible.statusCode).toBe(410);
      expect(incompatible.json()).toMatchObject({
        error: { code: 'PROTOCOL_INCOMPATIBLE' },
      });
    } finally {
      await app.close();
    }
  });

  it('rejects an assignment and clears its lease', async () => {
    const app = buildApp();
    try {
      const reg = await register(app);
      const [owner] = await db
        .insert(users)
        .values({ email: `worker-owner-${runId}@example.test` })
        .returning();
      createdUserIds.push(owner!.id);
      const [model] = await db
        .insert(models)
        .values({
          modelKey: `worker-test-${runId}`,
          revision: 'r1',
          architecture: 'test',
        })
        .returning();
      createdModelIds.push(model!.id);
      const [plan] = await db
        .insert(executionPlans)
        .values({
          modelId: model!.id,
          modelRevision: 'r1',
          planHash: `hash-${runId}`,
          planJson: {},
        })
        .returning();
      createdPlanIds.push(plan!.id);
      const [job] = await db
        .insert(inferenceJobs)
        .values({ userId: owner!.id, modelId: model!.id })
        .returning();
      createdJobIds.push(job!.id);
      const [assignment] = await db
        .insert(jobAssignments)
        .values({
          jobId: job!.id,
          workerId: reg.workerId,
          executionPlanId: plan!.id,
          stageIndex: 0,
          status: 'ASSIGNED',
        })
        .returning();

      const redis = await getRedis();
      await redis.setWithTtl(leaseKey(assignment!.id), 'reserved', 30);

      const rejected = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignment!.id}/reject`,
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: { reason: 'OVER_BUDGET_VRAM' },
      });
      expect(rejected.statusCode).toBe(200);

      const [row] = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.id, assignment!.id));
      expect(row?.status).toBe('REJECTED');
      expect(row?.failureCode).toBe('OVER_BUDGET_VRAM');
      expect(row?.releasedAt).toBeInstanceOf(Date);
      expect(await redis.get(leaseKey(assignment!.id))).toBeNull();

      const unknown = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${randomUUID()}/reject`,
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: { reason: 'OVER_BUDGET_VRAM' },
      });
      expect(unknown.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('echoes or generates a request id on every worker response', async () => {
    const app = buildApp();
    try {
      const reg = await register(app);
      const explicit = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: {
          authorization: `Bearer ${reg.sessionToken}`,
          'x-request-id': `req-${runId}`,
        },
        payload: {
          availableRamMb: 1,
          availableVramMb: 1,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(explicit.headers['x-request-id']).toBe(`req-${runId}`);

      const generated = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: {
          availableRamMb: 1,
          availableVramMb: 1,
          gpuUtilization: 0,
          temperatureC: 40,
        },
      });
      expect(generated.headers['x-request-id']).toEqual(expect.any(String));
      expect(generated.headers['x-request-id']).not.toBe('');

      const unsafe = await app.inject({
        method: 'POST',
        url: '/v1/worker/heartbeat',
        headers: { authorization: `Bearer ${reg.sessionToken}` },
        payload: {
          availableRamMb: 1,
          availableVramMb: 1,
          gpuUtilization: 0,
          temperatureC: 40,
          requestId: 'bad\r\nx-injected: 1',
        },
      });
      expect(unsafe.headers['x-injected']).toBeUndefined();
      expect(unsafe.headers['x-request-id']).toMatch(/^req-\d+$/);
    } finally {
      await app.close();
    }
  });
});
