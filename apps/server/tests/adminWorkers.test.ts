import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import { workerReputation } from '../src/db/schema.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { hbKey } from '../src/redis/keys.js';
import { registerAdminWorkersRoutes } from '../src/routes/adminWorkers.js';
import { findEligibleWorkers } from '../src/scheduler/eligibility.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Operator release endpoint (trust-verification slice, C1, Task 6).
 *
 * A worker quarantined by a verification false positive must be releasable by
 * an operator holding `ADMIN_TOKEN`, while every counter that explains the
 * quarantine stays intact for audit. The scheduler eligibility assertion uses
 * the same fixture shape as `scheduler.test.ts` (active worker, fresh
 * heartbeat, model inventory).
 */

const ADMIN_TOKEN = `admin-token-${randomUUID()}`;
const originalAdminToken = config.ADMIN_TOKEN;
const originalEnvAdminToken = process.env.ADMIN_TOKEN;

let scenario: JobsScenario;
let workerId: string;
let app: ReturnType<typeof buildApp>;

function releaseUrl(id: string): string {
  return `/v1/admin/workers/${id}/release`;
}

/** The route reads `config.ADMIN_TOKEN`; tests keep env and config aligned. */
function setAdminToken(token: string | undefined): void {
  if (token === undefined) {
    delete process.env.ADMIN_TOKEN;
    config.ADMIN_TOKEN = undefined;
  } else {
    process.env.ADMIN_TOKEN = token;
    config.ADMIN_TOKEN = token;
  }
}

async function seedReputation(
  values: Partial<typeof workerReputation.$inferInsert>,
): Promise<void> {
  await db.insert(workerReputation).values({ workerId, ...values });
}

async function reputationRow(): Promise<
  typeof workerReputation.$inferSelect | null
> {
  const [row] = await db
    .select()
    .from(workerReputation)
    .where(eq(workerReputation.workerId, workerId))
    .limit(1);
  return row ?? null;
}

/** Refresh the scenario heartbeat so the eligibility check cannot see it stale. */
async function refreshHeartbeat(): Promise<void> {
  const redis = await getRedis();
  await redis.setWithTtl(
    hbKey(workerId),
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

beforeAll(async () => {
  scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
  workerId = scenario.workerIds[0]!;
  app = buildApp();
});

beforeEach(async () => {
  await db.delete(workerReputation).where(eq(workerReputation.workerId, workerId));
});

afterEach(() => {
  setAdminToken(originalAdminToken);
  if (originalEnvAdminToken === undefined) {
    delete process.env.ADMIN_TOKEN;
  } else {
    process.env.ADMIN_TOKEN = originalEnvAdminToken;
  }
});

afterAll(async () => {
  try {
    if (app) {
      await app.close();
    }
    if (scenario) {
      await scenario.cleanup();
    }
  } finally {
    try {
      await closeRedis();
      await closeDb();
    } catch {
      // Nothing to close when the suite failed before opening a connection.
    }
  }
});

describe('POST /v1/admin/workers/:id/release', () => {
  it('answers 503 ADMIN_TOKEN_UNSET when no operator token is configured', async () => {
    setAdminToken(undefined);

    const response = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: { code: 'ADMIN_TOKEN_UNSET' } });
  });

  it('rejects a missing or wrong token and accepts the configured one', async () => {
    setAdminToken(ADMIN_TOKEN);

    const missing = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

    const wrong = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: 'Bearer not-the-admin-token' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

    const accepted = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ workerId, released: true });
  });

  it('answers 404 WORKER_NOT_FOUND for an unknown worker id', async () => {
    setAdminToken(ADMIN_TOKEN);

    const response = await app.inject({
      method: 'POST',
      url: releaseUrl(randomUUID()),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'WORKER_NOT_FOUND' } });
  });

  it('clears the quarantine and preserves every reputation counter', async () => {
    setAdminToken(ADMIN_TOKEN);
    await seedReputation({
      successfulJobs: 11,
      failedJobs: 3,
      verificationMatches: 7,
      verificationMismatches: 2,
      verifiedComputeUnits: 900,
      rollingUptimeSeconds: 120,
      quarantinedAt: new Date('2026-01-01T00:00:00.000Z'),
      quarantineReason: 'verification mismatch',
      lastVerifiedAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    const response = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ workerId, released: true });

    const reputation = await reputationRow();
    expect(reputation).not.toBeNull();
    expect(reputation?.quarantinedAt).toBeNull();
    expect(reputation?.quarantineReason).toBeNull();
    expect(reputation?.successfulJobs).toBe(11);
    expect(reputation?.failedJobs).toBe(3);
    expect(reputation?.verificationMatches).toBe(7);
    expect(reputation?.verificationMismatches).toBe(2);
    expect(reputation?.verifiedComputeUnits).toBe(900);
    expect(reputation?.rollingUptimeSeconds).toBe(120);
    expect(reputation?.lastVerifiedAt?.getTime()).toBe(
      new Date('2026-01-02T00:00:00.000Z').getTime(),
    );
  });

  it('makes a previously quarantined worker eligible for scheduling again', async () => {
    setAdminToken(ADMIN_TOKEN);
    await seedReputation({
      quarantinedAt: new Date(),
      quarantineReason: 'verification mismatch',
    });
    await refreshHeartbeat();

    const before = await findEligibleWorkers({
      modelKey: scenario.modelKey,
      requireVramMb: 0,
    });
    expect(before.map((row) => row.workerId)).not.toContain(workerId);

    const response = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);

    const after = await findEligibleWorkers({
      modelKey: scenario.modelKey,
      requireVramMb: 0,
    });
    expect(after.map((row) => row.workerId)).toContain(workerId);
  });

  it('is idempotent for a worker that is not quarantined', async () => {
    setAdminToken(ADMIN_TOKEN);
    await seedReputation({
      successfulJobs: 5,
      failedJobs: 1,
      verificationMatches: 4,
      verificationMismatches: 0,
    });
    const before = await reputationRow();

    const response = await app.inject({
      method: 'POST',
      url: releaseUrl(workerId),
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ workerId, released: true });

    const after = await reputationRow();
    expect(after?.quarantinedAt).toBeNull();
    expect(after?.quarantineReason).toBeNull();
    expect(after?.successfulJobs).toBe(before?.successfulJobs);
    expect(after?.failedJobs).toBe(before?.failedJobs);
    expect(after?.verificationMatches).toBe(before?.verificationMatches);
    expect(after?.verificationMismatches).toBe(
      before?.verificationMismatches,
    );
    // The conditional update must not touch metadata on a no-op release.
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
  });

  it('writes exactly one quarantine_released audit line without the token', async () => {
    setAdminToken(ADMIN_TOKEN);
    await seedReputation({
      verificationMatches: 6,
      verificationMismatches: 2,
      quarantinedAt: new Date(),
      quarantineReason: 'verification mismatch',
    });

    const logLines: string[] = [];
    const auditApp = Fastify({
      logger: {
        level: 'info',
        stream: { write: (line: string) => logLines.push(line) },
      },
    });
    registerAdminWorkersRoutes(auditApp);
    try {
      const response = await auditApp.inject({
        method: 'POST',
        url: releaseUrl(workerId),
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ workerId, released: true });
    } finally {
      await auditApp.close();
    }

    const entries = logLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is Record<string, unknown> => entry !== null);
    const releases = entries.filter(
      (entry) => entry.event === 'quarantine_released',
    );
    expect(releases).toHaveLength(1);
    expect(releases[0]?.workerId).toBe(workerId);
    expect(logLines.join('')).not.toContain(ADMIN_TOKEN);
  });
});
