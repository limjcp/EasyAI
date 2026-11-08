/**
 * Verdict recording and worker quarantine (trust-verification, C1).
 *
 * A verdict completes the durable `verification_jobs` row and upserts the
 * source worker's reputation counters. Only the source worker is penalised: the
 * shadow proved that this worker's output disagreed with an independent
 * re-execution. INCONCLUSIVE never moves a counter (design §6).
 *
 * A completed shadow also earns `verified_compute_units` for the worker that
 * ran it (R-C1-4). That credit is awarded in the same transaction as the
 * verdict but never touches the source worker's counter and never writes a
 * credit-ledger row.
 */

import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  inferenceJobs,
  jobAssignments,
  verificationJobs,
  workerReputation,
} from '../db/schema.js';
import type { Verdict } from './compare.js';

export type { Verdict } from './compare.js';

/** Mismatches needed before a worker can be quarantined. */
export const QUARANTINE_MISMATCH_COUNT = 3;

/** Mismatch share of all verdicts needed before quarantine. */
export const QUARANTINE_MISMATCH_RATE = 0.5;

export const QUARANTINE_REASON_VERIFICATION_MISMATCH = 'VERIFICATION_MISMATCH';

function outputTokens(usageMetrics: Record<string, unknown> | null): number {
  const value = usageMetrics?.outputTokens;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * Completes the verification row for `sourceJobId` and updates the source
 * worker's reputation. The update is guarded by `verdict = 'PENDING'`, so a
 * duplicate delivery is a no-op: counters cannot double and quarantine cannot
 * re-fire. Returns whether this call recorded the verdict.
 *
 * When `shadowJobId` is supplied (the shadow reached `COMPLETED`), the latest
 * shadow assignment's worker receives the shadow's output tokens as
 * `verified_compute_units`, in the same transaction. Failed/cancelled/timed-out
 * shadows must pass `undefined`.
 */
export async function recordVerdict(v: {
  sourceJobId: string;
  verdict: Verdict;
  reason?: string;
  agreement?: number;
  tokenCountRatio?: number;
  shadowJobId?: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [verification] = await tx
      .update(verificationJobs)
      .set({
        verdict: v.verdict,
        reason: v.reason ?? null,
        agreement: v.agreement ?? null,
        tokenCountRatio: v.tokenCountRatio ?? null,
        completedAt: sql`now()`,
      })
      .where(
        and(
          eq(verificationJobs.sourceJobId, v.sourceJobId),
          eq(verificationJobs.verdict, 'PENDING'),
          isNull(verificationJobs.completedAt),
        ),
      )
      .returning({ workerId: verificationJobs.workerId });

    if (!verification) {
      return false;
    }

    const matchIncrement = v.verdict === 'MATCH' ? 1 : 0;
    const mismatchIncrement = v.verdict === 'MISMATCH' ? 1 : 0;

    // Insert-or-increment so a worker that predates a reputation row still
    // counts; INCONCLUSIVE only stamps `last_verified_at`.
    await tx
      .insert(workerReputation)
      .values({
        workerId: verification.workerId,
        verificationMatches: matchIncrement,
        verificationMismatches: mismatchIncrement,
        lastVerifiedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: workerReputation.workerId,
        set: {
          verificationMatches: sql`${workerReputation.verificationMatches} + ${matchIncrement}`,
          verificationMismatches: sql`${workerReputation.verificationMismatches} + ${mismatchIncrement}`,
          lastVerifiedAt: sql`now()`,
          updatedAt: sql`now()`,
        },
      });

    if (v.verdict === 'MISMATCH') {
      // Quarantine only after three mismatches that are at least half of all
      // verdicts, and never overwrite an existing quarantine (an operator
      // release stays released until new activity warrants another).
      await tx
        .update(workerReputation)
        .set({
          quarantinedAt: sql`now()`,
          quarantineReason: QUARANTINE_REASON_VERIFICATION_MISMATCH,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(workerReputation.workerId, verification.workerId),
            gte(
              workerReputation.verificationMismatches,
              QUARANTINE_MISMATCH_COUNT,
            ),
            sql`(${workerReputation.verificationMismatches} * 2) >= (${workerReputation.verificationMatches} + ${workerReputation.verificationMismatches})`,
            isNull(workerReputation.quarantinedAt),
          ),
        );
    }

    if (v.shadowJobId !== undefined) {
      const [shadow] = await tx
        .select({
          status: inferenceJobs.status,
          usageMetrics: inferenceJobs.usageMetrics,
        })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, v.shadowJobId))
        .limit(1);

      if (shadow?.status === 'COMPLETED') {
        const [assignment] = await tx
          .select({ workerId: jobAssignments.workerId })
          .from(jobAssignments)
          .where(eq(jobAssignments.jobId, v.shadowJobId))
          .orderBy(
            desc(jobAssignments.attempt),
            jobAssignments.stageIndex,
          )
          .limit(1);

        const tokens = outputTokens(shadow.usageMetrics ?? null);
        if (assignment && tokens > 0) {
          // The shadow worker's contribution is compute, not a verdict: this
          // never changes match/mismatch counters and never touches credits.
          await tx
            .insert(workerReputation)
            .values({
              workerId: assignment.workerId,
              verifiedComputeUnits: tokens,
            })
            .onConflictDoUpdate({
              target: workerReputation.workerId,
              set: {
                verifiedComputeUnits: sql`${workerReputation.verifiedComputeUnits} + ${tokens}`,
                updatedAt: sql`now()`,
              },
            });
        }
      }
    }

    return true;
  });
}
