import { and, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  creditAccounts,
  creditTransactions,
  inferenceJobs,
  jobAssignments,
  models,
} from '../db/schema.js';

/**
 * Internal contributor credits. Amounts are integer units; there is no token,
 * transfer, spend, or cash-out path. Worker wallets reuse `credit_accounts`
 * with `owner_type = 'worker'` and `owner_id = workers.id`, and every balance
 * change has a matching append-only `credit_transactions` row.
 */

export const JOB_BASE_REWARD_UNITS = 10;
export const REWARD_UNITS_PER_OUTPUT_TOKEN = 1;
export const UPTIME_BONUS_UNITS_PER_BUCKET = 1;
export const UPTIME_BUCKET_SECONDS = 600;
export const MAX_UPTIME_BONUS_UNITS_PER_DAY = 72;
export const WALLET_RECENT_LIMIT = 20;
export const WALLET_MAX_RECENT_LIMIT = 50;
export const WALLET_REFRESH_MS = 30_000;

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type WorkerWalletEvent = {
  id: string;
  kind: 'job_reward' | 'uptime_bonus';
  amountUnits: number;
  jobId?: string;
  modelKey?: string;
  createdAt: string;
};

export type WorkerWallet = {
  currency: 'credits';
  spendable: false;
  beta: true;
  balanceUnits: number;
  todayEarnedUnits: number;
  lifetimeEarnedUnits: number;
  recent: WorkerWalletEvent[];
};

export type WorkerCreditAccount = {
  id: string;
  workerId: string;
  availableUnits: number;
  reservedUnits: number;
};

/**
 * Process-local cache of the last bucket already handled per worker. A
 * heartbeat every 10 seconds must not force a ledger write every 10 seconds;
 * the unique idempotency key covers duplicates across process restarts.
 */
const lastHandledUptimeBucket = new Map<string, number>();

function walletEventKind(transactionType: string): WorkerWalletEvent['kind'] {
  return transactionType === 'JOB_REWARD' ? 'job_reward' : 'uptime_bonus';
}

function clampRecentLimit(limit: number | undefined): number {
  const requested = limit ?? WALLET_RECENT_LIMIT;
  if (!Number.isFinite(requested)) {
    return WALLET_RECENT_LIMIT;
  }
  return Math.min(
    WALLET_MAX_RECENT_LIMIT,
    Math.max(1, Math.trunc(requested)),
  );
}

function startOfUtcDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

async function incrementAvailableUnits(
  tx: DbTransaction,
  accountId: string,
  units: number,
): Promise<void> {
  if (units <= 0) {
    return;
  }
  await tx
    .update(creditAccounts)
    .set({
      availableUnits: sql`${creditAccounts.availableUnits} + ${units}`,
      updatedAt: new Date(),
    })
    .where(eq(creditAccounts.id, accountId));
}

function toWorkerCreditAccount(
  row: typeof creditAccounts.$inferSelect,
): WorkerCreditAccount {
  return {
    id: row.id,
    workerId: row.ownerId,
    availableUnits: Number(row.availableUnits),
    reservedUnits: Number(row.reservedUnits),
  };
}

/**
 * Creates the wallet on first use, starting at zero. Worker accounts never
 * receive the consumer `GRANT`. The row is locked `FOR UPDATE` so concurrent
 * reward and uptime writers serialize on the same account.
 */
export async function ensureWorkerCreditAccount(
  tx: DbTransaction,
  workerId: string,
): Promise<WorkerCreditAccount> {
  const [existing] = await tx
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'worker'),
        eq(creditAccounts.ownerId, workerId),
      ),
    )
    .for('update');
  if (existing) {
    return toWorkerCreditAccount(existing);
  }

  const [created] = await tx
    .insert(creditAccounts)
    .values({
      ownerType: 'worker',
      ownerId: workerId,
      availableUnits: 0,
      reservedUnits: 0,
    })
    .onConflictDoNothing({
      target: [creditAccounts.ownerType, creditAccounts.ownerId],
    })
    .returning();

  if (created) {
    return toWorkerCreditAccount(created);
  }

  // A concurrent writer created the account; lock and read the winner.
  const [raced] = await tx
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'worker'),
        eq(creditAccounts.ownerId, workerId),
      ),
    )
    .for('update');
  if (!raced) {
    throw new Error('failed to create worker credit account');
  }
  return toWorkerCreditAccount(raced);
}

/**
 * Splits one completed job's reward pool across the distinct workers whose
 * latest attempt per stage completed. Only user-purpose jobs pay; verification
 * jobs and anything not `COMPLETED` pay nothing.
 */
export async function creditContributorsForJob(
  jobId: string,
  outputTokens: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [job] = await tx
      .select({
        purpose: inferenceJobs.purpose,
        status: inferenceJobs.status,
      })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, jobId))
      .limit(1);
    if (!job || job.purpose !== 'user' || job.status !== 'COMPLETED') {
      return;
    }

    // Latest attempt per stage, then keep only completed assignments. Workers
    // from an abandoned attempt are not paid.
    const rows = await tx
      .select({
        workerId: jobAssignments.workerId,
        stageIndex: jobAssignments.stageIndex,
      })
      .from(jobAssignments)
      .where(
        and(
          eq(jobAssignments.jobId, jobId),
          eq(jobAssignments.status, 'COMPLETED'),
          sql`${jobAssignments.attempt} = (
            select max(latest.attempt)
            from ${jobAssignments} as latest
            where latest.job_id = ${jobAssignments.jobId}
              and latest.stage_index = ${jobAssignments.stageIndex}
          )`,
        ),
      );

    // Dedupe by worker, keeping the lowest stage the worker contributed to,
    // then order by stage and finally worker id for deterministic remainders.
    const lowestStageByWorker = new Map<string, number>();
    for (const row of rows) {
      const current = lowestStageByWorker.get(row.workerId);
      if (current === undefined || row.stageIndex < current) {
        lowestStageByWorker.set(row.workerId, row.stageIndex);
      }
    }
    const contributors = [...lowestStageByWorker.entries()]
      .map(([workerId, stageIndex]) => ({ workerId, stageIndex }))
      .sort(
        (left, right) =>
          left.stageIndex - right.stageIndex ||
          left.workerId.localeCompare(right.workerId),
      );
    if (contributors.length === 0) {
      return;
    }

    const pool =
      JOB_BASE_REWARD_UNITS +
      Math.max(0, Math.trunc(outputTokens)) * REWARD_UNITS_PER_OUTPUT_TOKEN;
    const baseUnits = Math.floor(pool / contributors.length);
    const remainderUnits = pool - baseUnits * contributors.length;

    for (const [index, contributor] of contributors.entries()) {
      const amountUnits =
        index === 0 ? baseUnits + remainderUnits : baseUnits;
      if (amountUnits <= 0) {
        continue;
      }
      const account = await ensureWorkerCreditAccount(tx, contributor.workerId);
      const [inserted] = await tx
        .insert(creditTransactions)
        .values({
          accountId: account.id,
          transactionType: 'JOB_REWARD',
          amountUnits,
          referenceType: 'job',
          referenceId: jobId,
          idempotencyKey: `worker-reward:${jobId}:${contributor.workerId}`,
        })
        .onConflictDoNothing({
          target: creditTransactions.idempotencyKey,
        })
        .returning({ id: creditTransactions.id });
      if (inserted) {
        await incrementAvailableUnits(tx, account.id, amountUnits);
      }
    }
  });
}

/**
 * Credits at most one unit per active 10-minute UTC bucket, capped at 72 units
 * per UTC day. Repeated calls in one bucket and retries across restarts are
 * absorbed by the unique `uptime:{workerId}:{bucketStartIso}` key.
 */
export async function accrueUptimeBonus(
  workerId: string,
  now: Date = new Date(),
): Promise<void> {
  const bucket = Math.floor(
    now.getTime() / (UPTIME_BUCKET_SECONDS * 1000),
  );
  if (lastHandledUptimeBucket.get(workerId) === bucket) {
    return;
  }
  const bucketStart = new Date(bucket * UPTIME_BUCKET_SECONDS * 1000);

  await db.transaction(async (tx) => {
    const account = await ensureWorkerCreditAccount(tx, workerId);

    const todaysBonuses = await tx
      .select({ amountUnits: creditTransactions.amountUnits })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.accountId, account.id),
          eq(creditTransactions.transactionType, 'UPTIME_BONUS'),
          gte(creditTransactions.createdAt, startOfUtcDay(now)),
        ),
      );
    const todayUnits = todaysBonuses.reduce(
      (sum, row) => sum + Number(row.amountUnits),
      0,
    );
    if (todayUnits >= MAX_UPTIME_BONUS_UNITS_PER_DAY) {
      return;
    }

    const [inserted] = await tx
      .insert(creditTransactions)
      .values({
        accountId: account.id,
        transactionType: 'UPTIME_BONUS',
        amountUnits: UPTIME_BONUS_UNITS_PER_BUCKET,
        referenceType: 'uptime',
        referenceId: null,
        createdAt: now,
        idempotencyKey: `uptime:${workerId}:${bucketStart.toISOString()}`,
      })
      .onConflictDoNothing({
        target: creditTransactions.idempotencyKey,
      })
      .returning({ id: creditTransactions.id });
    if (inserted) {
      await incrementAvailableUnits(
        tx,
        account.id,
        UPTIME_BONUS_UNITS_PER_BUCKET,
      );
    }
  });

  lastHandledUptimeBucket.set(workerId, bucket);
}

/**
 * Reads a worker wallet without creating it. A missing account is a zero
 * balance, not an error, and a GET never writes.
 */
export async function loadWorkerWallet(
  workerId: string,
  limit?: number,
): Promise<WorkerWallet> {
  const [account] = await db
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'worker'),
        eq(creditAccounts.ownerId, workerId),
      ),
    )
    .limit(1);

  if (!account) {
    return {
      currency: 'credits',
      spendable: false,
      beta: true,
      balanceUnits: 0,
      todayEarnedUnits: 0,
      lifetimeEarnedUnits: 0,
      recent: [],
    };
  }

  const [totals] = await db
    .select({
      todayEarnedUnits: sql<string>`coalesce(sum(
        case
          when ${creditTransactions.createdAt} >= ${startOfUtcDay(new Date())}
          then ${creditTransactions.amountUnits}
          else 0
        end
      ), 0)`,
      lifetimeEarnedUnits: sql<string>`coalesce(sum(${creditTransactions.amountUnits}), 0)`,
    })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.accountId, account.id),
        gt(creditTransactions.amountUnits, 0),
      ),
    );

  const recentRows = await db
    .select({
      id: creditTransactions.id,
      transactionType: creditTransactions.transactionType,
      amountUnits: creditTransactions.amountUnits,
      jobId: inferenceJobs.id,
      modelKey: models.modelKey,
      createdAt: creditTransactions.createdAt,
    })
    .from(creditTransactions)
    .leftJoin(
      inferenceJobs,
      eq(creditTransactions.referenceId, inferenceJobs.id),
    )
    .leftJoin(models, eq(inferenceJobs.modelId, models.id))
    .where(
      and(
        eq(creditTransactions.accountId, account.id),
        gt(creditTransactions.amountUnits, 0),
        inArray(creditTransactions.transactionType, [
          'JOB_REWARD',
          'UPTIME_BONUS',
        ]),
      ),
    )
    .orderBy(
      desc(creditTransactions.createdAt),
      desc(creditTransactions.id),
    )
    .limit(clampRecentLimit(limit));

  const recent: WorkerWalletEvent[] = recentRows.map((row) => {
    const kind = walletEventKind(row.transactionType);
    return {
      id: row.id,
      kind,
      amountUnits: Number(row.amountUnits),
      createdAt: row.createdAt.toISOString(),
      ...(kind === 'job_reward' && row.jobId
        ? {
            jobId: row.jobId,
            ...(row.modelKey ? { modelKey: row.modelKey } : {}),
          }
        : {}),
    };
  });

  return {
    currency: 'credits',
    spendable: false,
    beta: true,
    balanceUnits: Number(account.availableUnits),
    todayEarnedUnits: Number(totals?.todayEarnedUnits ?? 0),
    lifetimeEarnedUnits: Number(totals?.lifetimeEarnedUnits ?? 0),
    recent,
  };
}
