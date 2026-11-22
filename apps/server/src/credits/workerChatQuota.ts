import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { workerChatUsage } from '../db/schema.js';
import { JobError } from '../jobs/types.js';

/**
 * Free worker chat allowance. The quota is a request counter, not a credit
 * balance: it is durable per worker and UTC day, and it never moves credits.
 *
 * Admission is race-safe: `INSERT ... ON CONFLICT DO NOTHING` creates today's
 * row, then `SELECT ... FOR UPDATE` serialises concurrent requests for the same
 * worker/day before the bounded increment. Output tokens are capped per request
 * by the route; they are not part of the admission gate.
 */
export const WORKER_CHAT_DAILY_LIMIT = 10;
export const WORKER_CHAT_DEFAULT_MAX_TOKENS = 128;
export const WORKER_CHAT_MAX_OUTPUT_TOKENS = 256;

export interface WorkerChatQuotaState {
  limit: number;
  remaining: number;
  used: number;
  /** UTC `YYYY-MM-DD` captured at admission; pass it back to refund. */
  usageDay: string;
}

/** UTC day key; never uses the host's local timezone. */
export function workerChatUsageDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Reserves one request for `workerId`. Throws `429
 * WORKER_CHAT_LIMIT_REACHED` when the UTC day's allowance is exhausted, before
 * any job is created.
 */
export async function consumeWorkerChatQuota(
  workerId: string,
  now: Date = new Date(),
): Promise<WorkerChatQuotaState> {
  const usageDay = workerChatUsageDay(now);

  return db.transaction(async (tx) => {
    await tx
      .insert(workerChatUsage)
      .values({ workerId, usageDay, requestCount: 0 })
      .onConflictDoNothing({
        target: [workerChatUsage.workerId, workerChatUsage.usageDay],
      });

    const [current] = await tx
      .select({ requestCount: workerChatUsage.requestCount })
      .from(workerChatUsage)
      .where(
        and(
          eq(workerChatUsage.workerId, workerId),
          eq(workerChatUsage.usageDay, usageDay),
        ),
      )
      .for('update');

    const used = current?.requestCount ?? 0;
    if (used >= WORKER_CHAT_DAILY_LIMIT) {
      throw new JobError(
        429,
        'WORKER_CHAT_LIMIT_REACHED',
        "Today's free messages are used up. It resets at midnight UTC.",
      );
    }

    const [updated] = await tx
      .update(workerChatUsage)
      .set({
        requestCount: sql`${workerChatUsage.requestCount} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workerChatUsage.workerId, workerId),
          eq(workerChatUsage.usageDay, usageDay),
        ),
      )
      .returning({ requestCount: workerChatUsage.requestCount });

    const count = updated?.requestCount ?? used + 1;
    return {
      limit: WORKER_CHAT_DAILY_LIMIT,
      remaining: Math.max(0, WORKER_CHAT_DAILY_LIMIT - count),
      used: count,
      usageDay,
    };
  });
}

/**
 * Returns one reserved request. The matching decrement is safe because each
 * accepted request increments exactly once; the `request_count > 0` guard keeps
 * a late/duplicate failure path from underflowing the counter.
 */
export async function refundWorkerChatQuota(
  workerId: string,
  usageDay: string,
): Promise<void> {
  await db
    .update(workerChatUsage)
    .set({
      requestCount: sql`${workerChatUsage.requestCount} - 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(workerChatUsage.workerId, workerId),
        eq(workerChatUsage.usageDay, usageDay),
        gt(workerChatUsage.requestCount, 0),
      ),
    );
}
