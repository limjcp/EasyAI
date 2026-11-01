import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.js';
import { jobAssignments } from '../db/schema.js';
import { getRedis, type RedisStore } from '../redis/client.js';
import { leaseKey } from '../redis/keys.js';

/**
 * Atomic, idempotent reservations.
 *
 * The durable truth is `job_assignments` keyed by
 * `(job_id, stage_index, attempt)`; Redis holds a 30 s `lease:{assignmentId}`
 * claimed with `SET NX EX`. Redis is claimed first so a concurrent scheduler
 * cannot take the same assignment, then the DB transaction persists the rows.
 * A failed transaction releases only the leases this call created.
 */

export const LEASE_TTL_SECONDS = 30;

export type AssignmentRow = typeof jobAssignments.$inferSelect;

export interface ReserveStage {
  stageIndex: number;
}

export interface ReserveOptions {
  /**
   * Replan attempt. The idempotency key is
   * `(job_id, stage_index, attempt)`, so a Task 7 replan MUST pass a bumped
   * attempt instead of reusing attempt 0 (attempt 0 is planId-blind).
   */
  attempt?: number;
}

export type ReservationErrorCode =
  | 'INVALID_RESERVATION'
  | 'LEASE_UNAVAILABLE'
  | 'RESERVATION_INCOMPLETE';

export class ReservationError extends Error {
  constructor(
    readonly code: ReservationErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ReservationError';
  }
}

type ProposedAssignment = typeof jobAssignments.$inferInsert & {
  id: string;
  leaseExpiresAt: Date;
};

function assertReservationInput(
  jobId: string,
  planId: string,
  stages: readonly ReserveStage[],
  workerIds: readonly string[],
  attempt: number,
): void {
  if (typeof jobId !== 'string' || jobId.trim().length === 0) {
    throw new ReservationError(
      'INVALID_RESERVATION',
      'jobId must be a non-empty string',
    );
  }
  if (typeof planId !== 'string' || planId.trim().length === 0) {
    throw new ReservationError(
      'INVALID_RESERVATION',
      'planId must be a non-empty string',
    );
  }
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new ReservationError(
      'INVALID_RESERVATION',
      'at least one stage is required',
    );
  }
  if (!Array.isArray(workerIds) || workerIds.length !== stages.length) {
    throw new ReservationError(
      'INVALID_RESERVATION',
      'workerIds must contain exactly one worker per stage',
    );
  }

  const stageIndices = new Set<number>();
  for (const stage of stages) {
    if (!stage || !Number.isInteger(stage.stageIndex) || stage.stageIndex < 0) {
      throw new ReservationError(
        'INVALID_RESERVATION',
        'every stage needs a non-negative integer stageIndex',
      );
    }
    if (stageIndices.has(stage.stageIndex)) {
      throw new ReservationError(
        'INVALID_RESERVATION',
        `duplicate stageIndex ${stage.stageIndex}`,
      );
    }
    stageIndices.add(stage.stageIndex);
  }

  for (const workerId of workerIds) {
    if (typeof workerId !== 'string' || workerId.trim().length === 0) {
      throw new ReservationError(
        'INVALID_RESERVATION',
        'workerIds must contain non-empty strings',
      );
    }
  }

  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new ReservationError(
      'INVALID_RESERVATION',
      'attempt must be a non-negative integer',
    );
  }
}

async function loadReservedRows(
  jobId: string,
  stageIndices: number[],
  attempt: number,
): Promise<AssignmentRow[]> {
  return db
    .select()
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.jobId, jobId),
        eq(jobAssignments.attempt, attempt),
        inArray(jobAssignments.stageIndex, stageIndices),
      ),
    );
}

function orderRows(
  rows: AssignmentRow[],
  stages: readonly ReserveStage[],
): AssignmentRow[] {
  const byStage = new Map(rows.map((row) => [row.stageIndex, row]));
  return stages.map((stage) => {
    const row = byStage.get(stage.stageIndex);
    if (!row) {
      throw new ReservationError(
        'RESERVATION_INCOMPLETE',
        `missing assignment for stage ${stage.stageIndex}`,
      );
    }
    return row;
  });
}

async function releaseLeases(
  redis: RedisStore,
  assignmentIds: readonly string[],
): Promise<void> {
  // Best effort: un-released leases still expire in LEASE_TTL_SECONDS.
  await Promise.all(
    assignmentIds.map(async (assignmentId) => {
      try {
        await redis.del(leaseKey(assignmentId));
      } catch {
        // Redis loss must not mask the original DB error.
      }
    }),
  );
}

function leasePayload(row: ProposedAssignment): string {
  return JSON.stringify({
    assignmentId: row.id,
    jobId: row.jobId,
    planId: row.executionPlanId,
    stageIndex: row.stageIndex,
    attempt: row.attempt,
    workerId: row.workerId,
    expiresAt: row.leaseExpiresAt.toISOString(),
  });
}

/**
 * Reserves every requested stage or throws. Idempotent on
 * `(job_id, stage_index, attempt)`: an existing reservation is returned
 * untouched, even if different workers or a different planId were proposed.
 * Task 7 replans must pass `{ attempt: n + 1 }`; attempt 0 is never reused.
 */
export async function reservePlan(
  jobId: string,
  planId: string,
  stages: readonly ReserveStage[],
  workerIds: readonly string[],
  options: ReserveOptions = {},
): Promise<AssignmentRow[]> {
  const attempt = options.attempt ?? 0;
  assertReservationInput(jobId, planId, stages, workerIds, attempt);

  const stageIndices = stages.map((stage) => stage.stageIndex);
  const existing = await loadReservedRows(jobId, stageIndices, attempt);
  if (existing.length === stageIndices.length) {
    return orderRows(existing, stages);
  }

  const alreadyReserved = new Set(existing.map((row) => row.stageIndex));
  const expiresAt = new Date(Date.now() + LEASE_TTL_SECONDS * 1000);
  const proposed: ProposedAssignment[] = stages.flatMap((stage, index) => {
    if (alreadyReserved.has(stage.stageIndex)) {
      return [];
    }
    return [
      {
        id: randomUUID(),
        jobId,
        workerId: workerIds[index]!,
        executionPlanId: planId,
        stageIndex: stage.stageIndex,
        attempt,
        leaseExpiresAt: expiresAt,
        status: 'RESERVED',
      },
    ];
  });

  const redis = await getRedis();
  const acquired: string[] = [];
  const insertedIds = new Set<string>();
  let committed = false;

  try {
    for (const row of proposed) {
      const claimed = await redis.setNxWithTtl(
        leaseKey(row.id),
        leasePayload(row),
        LEASE_TTL_SECONDS,
      );
      if (!claimed) {
        // A concurrent reservation may have completed while we raced for
        // leases; its durable rows win (idempotent contract).
        const raced = await loadReservedRows(jobId, stageIndices, attempt);
        if (raced.length === stageIndices.length) {
          return orderRows(raced, stages);
        }
        throw new ReservationError(
          'LEASE_UNAVAILABLE',
          `lease already held for stage ${row.stageIndex}`,
        );
      }
      acquired.push(row.id);
    }

    await db.transaction(async (tx) => {
      for (const row of proposed) {
        const [created] = await tx
          .insert(jobAssignments)
          .values(row)
          .onConflictDoNothing({
            target: [
              jobAssignments.jobId,
              jobAssignments.stageIndex,
              jobAssignments.attempt,
            ],
          })
          .returning({ id: jobAssignments.id });
        if (created) {
          insertedIds.add(created.id);
        }
      }
    });
    // The transaction committed: leases for swallowed conflicts may be
    // released, but leases for rows we inserted must survive read failures.
    committed = true;

    const rows = await loadReservedRows(jobId, stageIndices, attempt);
    if (rows.length !== stageIndices.length) {
      throw new ReservationError(
        'RESERVATION_INCOMPLETE',
        'not every requested stage has an assignment row',
      );
    }
    return orderRows(rows, stages);
  } finally {
    // On failure drop every lease we created. After a committed transaction
    // keep leases for inserted rows and drop only conflict losers.
    await releaseLeases(
      redis,
      committed
        ? acquired.filter((assignmentId) => !insertedIds.has(assignmentId))
        : acquired,
    );
  }
}
