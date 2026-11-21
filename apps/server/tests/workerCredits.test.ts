import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  creditAccounts,
  creditTransactions,
  inferenceJobs,
  jobAssignments,
} from '../src/db/schema.js';
import {
  accrueUptimeBonus,
  creditContributorsForJob,
  ensureWorkerCreditAccount,
  loadWorkerWallet,
} from '../src/credits/workerCredits.js';
import { closeRedis } from '../src/redis/client.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Worker credit ledger integration tests. They run against the real Postgres
 * and Redis used by the rest of the server suite.
 *
 * `credit_transactions` is append-only by database trigger, so ledger history
 * is retained exactly like production. Cleanup only removes worker credit
 * accounts that never recorded a transaction; the rest stay behind with their
 * unique idempotency keys.
 */

let scenario: JobsScenario;

beforeEach(async () => {
  scenario = await createJobsScenario({ workerCount: 3, stageCount: 3 });
});

afterEach(async () => {
  await cleanupWorkerCreditRows(scenario.workerIds);
  await scenario.cleanup();
});

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

async function insertJob(
  overrides: { purpose?: string; status?: string } = {},
): Promise<string> {
  const [row] = await db
    .insert(inferenceJobs)
    .values({
      userId: scenario.userId,
      modelId: scenario.modelId,
      purpose: overrides.purpose ?? 'user',
      status: overrides.status ?? 'COMPLETED',
      completedAt:
        (overrides.status ?? 'COMPLETED') === 'COMPLETED' ? new Date() : null,
    })
    .returning({ id: inferenceJobs.id });
  if (!row) {
    throw new Error('failed to insert inference job');
  }
  return scenario.trackJob(row.id);
}

async function insertAssignment(
  jobId: string,
  workerId: string,
  stageIndex: number,
  attempt = 0,
): Promise<void> {
  await db.insert(jobAssignments).values({
    jobId,
    workerId,
    executionPlanId: scenario.planId,
    stageIndex,
    attempt,
    status: 'COMPLETED',
  });
}

/**
 * POST a mock-path chat completion for this scenario. The app is closed before
 * returning so no in-process server survives the assertion block.
 */
async function postChatCompletion(
  scenario: JobsScenario,
  body: Record<string, unknown>,
) {
  const app = buildApp();
  try {
    return await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${scenario.apiKeySecret}` },
      payload: body,
    });
  } finally {
    await app.close();
  }
}

async function cleanupWorkerCreditRows(workerIds: string[]): Promise<void> {
  if (workerIds.length === 0) {
    return;
  }
  const accounts = await db
    .select({ id: creditAccounts.id })
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'worker'),
        inArray(creditAccounts.ownerId, workerIds),
      ),
    );
  for (const account of accounts) {
    const [ledgerRow] = await db
      .select({ id: creditTransactions.id })
      .from(creditTransactions)
      .where(eq(creditTransactions.accountId, account.id))
      .limit(1);
    // The append-only trigger rejects deletes once the account has history.
    if (ledgerRow) {
      continue;
    }
    await db
      .delete(creditAccounts)
      .where(eq(creditAccounts.id, account.id));
  }
}

describe('worker credits', () => {
  it('creates a zero-balance worker account once', async () => {
    const workerId = scenario.workerIds[0]!;
    const first = await db.transaction((tx) =>
      ensureWorkerCreditAccount(tx, workerId),
    );
    const second = await db.transaction((tx) =>
      ensureWorkerCreditAccount(tx, workerId),
    );
    expect(first.id).toBe(second.id);
    await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
      currency: 'credits',
      spendable: false,
      beta: true,
      balanceUnits: 0,
      recent: [],
    });
  });

  it('pays 10 + output tokens to a one-stage worker', async () => {
    const jobId = await insertJob();
    await insertAssignment(jobId, scenario.workerIds[0]!, 0);
    await creditContributorsForJob(jobId, 2);
    const wallet = await loadWorkerWallet(scenario.workerIds[0]!);
    expect(wallet.balanceUnits).toBe(12);
    expect(wallet.todayEarnedUnits).toBe(12);
    expect(wallet.lifetimeEarnedUnits).toBe(12);
    const [reward] = await db
      .select()
      .from(creditTransactions)
      .where(
        eq(
          creditTransactions.idempotencyKey,
          `worker-reward:${jobId}:${scenario.workerIds[0]}`,
        ),
      );
    expect(reward).toMatchObject({
      transactionType: 'JOB_REWARD',
      amountUnits: 12,
      referenceId: jobId,
    });
  });

  it('pays 38 / 36 / 36 when stage 0 is the RPC host', async () => {
    const jobId = await insertJob();
    await insertAssignment(jobId, scenario.workerIds[2]!, 0);
    await insertAssignment(jobId, scenario.workerIds[0]!, 1);
    await insertAssignment(jobId, scenario.workerIds[1]!, 2);
    await creditContributorsForJob(jobId, 100);
    await expect(
      loadWorkerWallet(scenario.workerIds[2]!),
    ).resolves.toMatchObject({ balanceUnits: 38 });
    await expect(
      loadWorkerWallet(scenario.workerIds[0]!),
    ).resolves.toMatchObject({ balanceUnits: 36 });
    await expect(
      loadWorkerWallet(scenario.workerIds[1]!),
    ).resolves.toMatchObject({ balanceUnits: 36 });
  });

  it('pays only the latest attempt', async () => {
    const jobId = await insertJob();
    await insertAssignment(jobId, scenario.workerIds[0]!, 0, 0);
    await insertAssignment(jobId, scenario.workerIds[1]!, 0, 1);
    await creditContributorsForJob(jobId, 2);
    await expect(
      loadWorkerWallet(scenario.workerIds[0]!),
    ).resolves.toMatchObject({ balanceUnits: 0 });
    await expect(
      loadWorkerWallet(scenario.workerIds[1]!),
    ).resolves.toMatchObject({ balanceUnits: 12 });
  });

  it('pays nothing for verification, failed, cancelled, or unassigned jobs', async () => {
    const workerId = scenario.workerIds[0]!;
    const verification = await insertJob({ purpose: 'verification' });
    await insertAssignment(verification, workerId, 0);
    await creditContributorsForJob(verification, 2);
    const failed = await insertJob({ status: 'FAILED' });
    await insertAssignment(failed, workerId, 0);
    await creditContributorsForJob(failed, 2);
    const cancelled = await insertJob({ status: 'CANCELLED' });
    await insertAssignment(cancelled, workerId, 0);
    await creditContributorsForJob(cancelled, 2);
    const completedWithoutAssignments = await insertJob();
    await creditContributorsForJob(completedWithoutAssignments, 2);

    const rewards = await db
      .select({ id: creditTransactions.id })
      .from(creditTransactions)
      .where(
        inArray(creditTransactions.idempotencyKey, [
          `worker-reward:${verification}:${workerId}`,
          `worker-reward:${failed}:${workerId}`,
          `worker-reward:${cancelled}:${workerId}`,
          `worker-reward:${completedWithoutAssignments}:${workerId}`,
        ]),
      );
    expect(rewards).toHaveLength(0);
    await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
      balanceUnits: 0,
      todayEarnedUnits: 0,
      lifetimeEarnedUnits: 0,
      recent: [],
    });
  });

  it('is idempotent and safe under concurrency', async () => {
    const jobId = await insertJob();
    const workerId = scenario.workerIds[0]!;
    await insertAssignment(jobId, workerId, 0);
    await Promise.all([
      creditContributorsForJob(jobId, 5),
      creditContributorsForJob(jobId, 5),
    ]);
    await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
      balanceUnits: 15,
      lifetimeEarnedUnits: 15,
    });

    // A third sequential call is a no-op: the unique key already recorded.
    await creditContributorsForJob(jobId, 5);
    await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
      balanceUnits: 15,
      lifetimeEarnedUnits: 15,
    });

    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(
        and(
          eq(creditAccounts.ownerType, 'worker'),
          eq(creditAccounts.ownerId, workerId),
        ),
      );
    if (!account) {
      throw new Error('expected a worker credit account');
    }
    const rewards = await db
      .select()
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.accountId, account.id),
          eq(creditTransactions.transactionType, 'JOB_REWARD'),
        ),
      );
    expect(rewards).toHaveLength(1);
    expect(rewards[0]!.amountUnits).toBe(15);
  });

  it('pays one unit per 10-minute bucket and caps at 72 per day', async () => {
    const workerId = scenario.workerIds[0]!;
    const day = new Date('2026-11-21T00:00:00.000Z');
    await accrueUptimeBonus(workerId, new Date('2026-11-21T00:05:00.000Z'));
    await accrueUptimeBonus(workerId, new Date('2026-11-21T00:09:00.000Z'));
    await accrueUptimeBonus(workerId, new Date('2026-11-21T00:15:00.000Z'));
    await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
      balanceUnits: 2,
    });
    for (let i = 0; i < 73; i += 1) {
      await accrueUptimeBonus(workerId, new Date(day.getTime() + i * 600_000));
    }
    const wallet = await loadWorkerWallet(workerId);
    expect(wallet.balanceUnits).toBe(72);
    expect(wallet.lifetimeEarnedUnits).toBe(72);
    expect(wallet.recent.every((event) => event.kind === 'uptime_bonus')).toBe(
      true,
    );

    // The cap resets at 00:00 UTC, so the next day's first bucket pays again.
    await accrueUptimeBonus(
      workerId,
      new Date('2026-11-22T00:05:00.000Z'),
    );

    // "Today" in the wallet is the real clock; freeze it at the accrual date.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-22T00:05:00.000Z'));
      const nextDay = await loadWorkerWallet(workerId);
      expect(nextDay.balanceUnits).toBe(73);
      expect(nextDay.todayEarnedUnits).toBe(1);
      expect(nextDay.lifetimeEarnedUnits).toBe(73);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns recent job metadata and respects the recent limit', async () => {
    const jobId = await insertJob();
    await insertAssignment(jobId, scenario.workerIds[0]!, 0);
    await creditContributorsForJob(jobId, 2);
    const wallet = await loadWorkerWallet(scenario.workerIds[0]!, 1);
    expect(wallet.recent).toHaveLength(1);
    expect(wallet.todayEarnedUnits).toBe(12);
    expect(wallet.recent[0]).toMatchObject({
      kind: 'job_reward',
      amountUnits: 12,
      jobId,
      modelKey: scenario.modelKey,
    });
    await expect(loadWorkerWallet(randomUUID())).resolves.toMatchObject({
      balanceUnits: 0,
      todayEarnedUnits: 0,
      lifetimeEarnedUnits: 0,
      recent: [],
    });
  });

  it('does not pay mock-executor jobs', async () => {
    const mockScenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    const previousWorkerExecutedJobs = process.env.WORKER_EXECUTED_JOBS;
    delete process.env.WORKER_EXECUTED_JOBS;
    try {
      const response = await postChatCompletion(mockScenario, {
        model: mockScenario.modelKey,
        messages: [{ role: 'user', content: 'mock job' }],
      });
      expect(response.statusCode).toBe(200);
      // The mock path bypasses `executeWorkerJob`, so even a completed job
      // must leave no worker JOB_REWARD. Scope by the actual job id: user
      // billing rows for the same job are expected and must not satisfy the
      // assertion.
      const jobId = response.json().jobId as string;
      const rows = await db
        .select()
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.transactionType, 'JOB_REWARD'),
            eq(creditTransactions.referenceType, 'job'),
            eq(creditTransactions.referenceId, jobId),
          ),
        );
      expect(rows).toHaveLength(0);
    } finally {
      if (previousWorkerExecutedJobs === undefined) {
        delete process.env.WORKER_EXECUTED_JOBS;
      } else {
        process.env.WORKER_EXECUTED_JOBS = previousWorkerExecutedJobs;
      }
      await mockScenario.cleanup();
    }
  });
});
