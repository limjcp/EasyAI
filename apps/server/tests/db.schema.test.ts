import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client.js';
import {
  apiKeys,
  executionPlans,
  jobAssignments,
  models,
  users,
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
