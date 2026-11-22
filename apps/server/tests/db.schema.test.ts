import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client.js';
import {
  apiKeys,
  executionPlans,
  inferenceJobs,
  jobAssignments,
  models,
  users,
  verificationJobs,
  waitlistEntries,
  workerChatUsage,
  workerEnrollTokens,
  workerReputation,
  workers,
} from '../src/db/schema.js';

/**
 * These are constraint-level integration tests: they require a migrated
 * Postgres database (see `pnpm --filter ./apps/server db:migrate`).
 *
 * Values are unique per run so the suite stays repeatable against a database
 * that already contains the seed rows (which include m27/r1).
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const userId = randomUUID();
const email = `schema-test-${runId}@example.test`;
const modelKey = `schema-test-model-${runId}`;
const keyHash = `schema-test-key-${runId}`;

beforeAll(async () => {
  await db.insert(users).values({
    id: userId,
    email,
    passwordHash: 'not-a-real-password-hash',
    status: 'active',
  });
});

afterAll(async () => {
  try {
    await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
    await db.delete(models).where(eq(models.modelKey, modelKey));
    await db.delete(users).where(eq(users.id, userId));
  } finally {
    await pool.end();
  }
});

/**
 * Drizzle wraps driver errors as `DrizzleQueryError`; the Postgres constraint
 * text lives on `cause.message`, so inspect that instead of the outer message.
 */
async function expectDatabaseError(
  run: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected the query to be rejected').toBeDefined();
  const cause = (caught as { cause?: { message?: string } }).cause;
  const message =
    cause?.message ??
    (caught instanceof Error ? caught.message : String(caught));
  expect(message).toMatch(pattern);
}

describe('schema', () => {
  it('rejects duplicate apiKeys.key_hash', async () => {
    const row = {
      userId,
      keyPrefix: 'oc_sk_ab',
      keyHash,
      scopes: ['chat'],
    };
    await db.insert(apiKeys).values(row);
    await expectDatabaseError(
      () => db.insert(apiKeys).values(row),
      /duplicate key value|unique constraint/i,
    );
  });

  it('models(model_key, revision) is unique', async () => {
    const row = {
      modelKey,
      revision: 'r1',
      architecture: 'dense-test',
      parameterCount: 27_000_000_000n,
      quantization: 'q8',
      licenseId: 'x',
      manifestUri: 'u',
      manifestHash: 'h',
      status: 'active',
    };
    await db.insert(models).values(row);
    await expectDatabaseError(
      () => db.insert(models).values(row),
      /duplicate key value|unique constraint/i,
    );
  });

  it('execution_plans(model_id, plan_hash) is unique', async () => {
    const planModelKey = `schema-plan-model-${runId}`;
    const [model] = await db
      .insert(models)
      .values({
        modelKey: planModelKey,
        revision: 'r1',
        architecture: 'dense-test',
        status: 'active',
      })
      .returning({ id: models.id });

    try {
      const plan = {
        modelId: model!.id,
        modelRevision: 'r1',
        planHash: `plan-hash-${runId}`,
        planJson: { stages: [] },
      };
      await db.insert(executionPlans).values(plan);
      await expectDatabaseError(
        () => db.insert(executionPlans).values(plan),
        /duplicate key value|unique constraint/i,
      );
    } finally {
      await db
        .delete(executionPlans)
        .where(eq(executionPlans.modelId, model!.id));
      await db.delete(models).where(eq(models.id, model!.id));
    }
  });

  it('waitlist_entries(email, audience) is unique per audience', async () => {
    const waitlistEmail = `waitlist-schema-${runId}@example.test`;
    try {
      await db.insert(waitlistEntries).values({
        email: waitlistEmail,
        audience: 'api',
        source: 'schema-test',
      });
      await expectDatabaseError(
        () =>
          db.insert(waitlistEntries).values({
            email: waitlistEmail,
            audience: 'api',
            source: 'schema-test',
          }),
        /duplicate key value|unique constraint/i,
      );

      // The same address may express interest in a different audience.
      await db.insert(waitlistEntries).values({
        email: waitlistEmail,
        audience: 'contributor',
        source: 'schema-test',
      });
    } finally {
      await db
        .delete(waitlistEntries)
        .where(eq(waitlistEntries.email, waitlistEmail));
    }
  });

  it('worker_enroll_tokens stores hashed tokens and rejects duplicate hashes', async () => {
    const tokenHash = `schema-enroll-token-${runId}`;
    const row = {
      tokenHash,
      tokenPrefix: 'enr_schema12',
      expiresAt: new Date(Date.now() + 60_000),
    };

    try {
      const [stored] = await db
        .insert(workerEnrollTokens)
        .values(row)
        .returning({
          createdAt: workerEnrollTokens.createdAt,
          consumedAt: workerEnrollTokens.consumedAt,
          consumedWorkerId: workerEnrollTokens.consumedWorkerId,
        });
      expect(stored?.createdAt).toBeInstanceOf(Date);
      expect(stored?.consumedAt).toBeNull();
      expect(stored?.consumedWorkerId).toBeNull();

      await expectDatabaseError(
        () => db.insert(workerEnrollTokens).values(row),
        /duplicate key value|unique constraint/i,
      );
    } finally {
      await db
        .delete(workerEnrollTokens)
        .where(eq(workerEnrollTokens.tokenHash, tokenHash));
    }
  });

  it('job_assignments enforces its foreign keys', async () => {
    await expectDatabaseError(
      () =>
        db.insert(jobAssignments).values({
          jobId: randomUUID(),
          workerId: randomUUID(),
          executionPlanId: randomUUID(),
          stageIndex: 0,
          status: 'ASSIGNED',
        }),
      /foreign key constraint|violates foreign key/i,
    );
  });
});

describe('trust verification schema', () => {
  async function createModel(): Promise<string> {
    const [model] = await db
      .insert(models)
      .values({
        modelKey: `schema-verify-model-${runId}-${randomUUID().slice(0, 8)}`,
        revision: 'r1',
        architecture: 'dense-test',
        status: 'active',
      })
      .returning({ id: models.id });
    return model!.id;
  }

  async function createWorker(): Promise<string> {
    const workerId = randomUUID();
    await db.insert(workers).values({
      id: workerId,
      ownerUserId: userId,
      devicePublicKey: Buffer.from(`schema-test-worker-${workerId}`, 'utf8'),
      status: 'active',
      protocolVersion: '1.0',
    });
    return workerId;
  }

  async function columnNames(tableName: string): Promise<string[]> {
    const result = await db.execute<{ column_name: string }>(sql`
      select column_name
      from information_schema.columns
      where table_schema = 'public' and table_name = ${tableName}
    `);
    return result.rows.map((row) => row.column_name);
  }

  it('inference_jobs has the verification columns and purpose defaults to user', async () => {
    const columns = await columnNames('inference_jobs');
    expect(columns).toContain('purpose');
    expect(columns).toContain('verification_of_job_id');

    const modelId = await createModel();
    try {
      const [job] = await db
        .insert(inferenceJobs)
        .values({ userId, modelId })
        .returning({ purpose: inferenceJobs.purpose });
      expect(job?.purpose).toBe('user');

      const [workerChatJob] = await db
        .insert(inferenceJobs)
        .values({ userId, modelId, purpose: 'worker_chat' })
        .returning({ purpose: inferenceJobs.purpose });
      expect(workerChatJob?.purpose).toBe('worker_chat');

      await expectDatabaseError(
        () =>
          db.insert(inferenceJobs).values({
            userId,
            modelId,
            purpose: 'bogus',
          }),
        /inference_jobs_purpose_check|violates check constraint/i,
      );
    } finally {
      await db.delete(inferenceJobs).where(eq(inferenceJobs.modelId, modelId));
      await db.delete(models).where(eq(models.id, modelId));
    }
  });

  it('worker_reputation has all verification columns with their defaults', async () => {
    const columns = await columnNames('worker_reputation');
    expect(columns).toEqual(
      expect.arrayContaining([
        'verification_matches',
        'verification_mismatches',
        'quarantined_at',
        'quarantine_reason',
        'last_verified_at',
      ]),
    );

    const workerId = await createWorker();
    try {
      const [row] = await db
        .insert(workerReputation)
        .values({ workerId })
        .returning({
          verificationMatches: workerReputation.verificationMatches,
          verificationMismatches: workerReputation.verificationMismatches,
          quarantinedAt: workerReputation.quarantinedAt,
          quarantineReason: workerReputation.quarantineReason,
          lastVerifiedAt: workerReputation.lastVerifiedAt,
        });
      expect(row).toEqual({
        verificationMatches: 0,
        verificationMismatches: 0,
        quarantinedAt: null,
        quarantineReason: null,
        lastVerifiedAt: null,
      });
    } finally {
      await db.delete(workers).where(eq(workers.id, workerId));
    }
  });

  it('verification_jobs accepts valid foreign keys and source_job_id is unique', async () => {
    const modelId = await createModel();
    const workerId = await createWorker();
    const [plan] = await db
      .insert(executionPlans)
      .values({
        modelId,
        modelRevision: 'r1',
        planHash: `schema-verify-plan-${runId}-${randomUUID().slice(0, 8)}`,
        planJson: { stages: [] },
      })
      .returning({ id: executionPlans.id });

    try {
      const [sourceJob] = await db
        .insert(inferenceJobs)
        .values({ userId, modelId })
        .returning({ id: inferenceJobs.id });
      const [shadowJob] = await db
        .insert(inferenceJobs)
        .values({
          userId,
          modelId,
          purpose: 'verification',
          verificationOfJobId: sourceJob!.id,
        })
        .returning({ id: inferenceJobs.id });
      const [assignment] = await db
        .insert(jobAssignments)
        .values({
          jobId: sourceJob!.id,
          workerId,
          executionPlanId: plan!.id,
          stageIndex: 0,
          status: 'COMPLETED',
        })
        .returning({ id: jobAssignments.id });

      const verificationJob = {
        id: randomUUID(),
        sourceJobId: sourceJob!.id,
        shadowJobId: shadowJob!.id,
        sourceAssignmentId: assignment!.id,
        workerId,
        verdict: 'PENDING',
      };

      await db.insert(verificationJobs).values(verificationJob);
      const [stored] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, sourceJob!.id));
      expect(stored?.id).toBe(verificationJob.id);
      expect(stored?.shadowJobId).toBe(shadowJob!.id);
      expect(stored?.sourceAssignmentId).toBe(assignment!.id);
      expect(stored?.verdict).toBe('PENDING');

      await expectDatabaseError(
        () =>
          db.insert(verificationJobs).values({
            ...verificationJob,
            id: randomUUID(),
          }),
        /duplicate key value|unique constraint/i,
      );
    } finally {
      await db
        .delete(verificationJobs)
        .where(eq(verificationJobs.workerId, workerId));
      await db
        .delete(jobAssignments)
        .where(eq(jobAssignments.executionPlanId, plan!.id));
      await db.delete(inferenceJobs).where(eq(inferenceJobs.modelId, modelId));
      await db.delete(executionPlans).where(eq(executionPlans.id, plan!.id));
      await db.delete(workers).where(eq(workers.id, workerId));
      await db.delete(models).where(eq(models.id, modelId));
    }
  });

  it('deleting a worker cascades its worker_reputation row', async () => {
    const workerId = await createWorker();
    await db.insert(workerReputation).values({ workerId });

    await db.delete(workers).where(eq(workers.id, workerId));

    const rows = await db
      .select()
      .from(workerReputation)
      .where(eq(workerReputation.workerId, workerId));
    expect(rows).toHaveLength(0);
  });

  it('worker_chat_usage is one row per worker/day and cascades with the worker', async () => {
    const workerId = await createWorker();
    const usageDay = '2026-11-22';
    const row = { workerId, usageDay };

    try {
      const [stored] = await db
        .insert(workerChatUsage)
        .values(row)
        .returning({
          requestCount: workerChatUsage.requestCount,
          updatedAt: workerChatUsage.updatedAt,
        });
      expect(stored?.requestCount).toBe(0);
      expect(stored?.updatedAt).toBeInstanceOf(Date);

      await expectDatabaseError(
        () => db.insert(workerChatUsage).values(row),
        /duplicate key value|unique constraint/i,
      );

      await db.delete(workers).where(eq(workers.id, workerId));
      const rows = await db
        .select()
        .from(workerChatUsage)
        .where(eq(workerChatUsage.workerId, workerId));
      expect(rows).toHaveLength(0);
    } finally {
      // The cascade normally removes the row; this keeps a failed assertion
      // from leaving rows behind.
      await db.delete(workerChatUsage).where(eq(workerChatUsage.workerId, workerId));
      await db.delete(workers).where(eq(workers.id, workerId));
    }
  });
});
