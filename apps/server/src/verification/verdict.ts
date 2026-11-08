/**
 * Verdict recording and worker quarantine (trust-verification, C1).
 *
 * A verdict completes the durable `verification_jobs` row and upserts the
 * source worker's reputation counters. Only the source worker is penalised: the
 * shadow proved that this worker's output disagreed with an independent
 * re-execution. INCONCLUSIVE never moves a counter (design §6).
 */

import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { verificationJobs, workerReputation } from '../db/schema.js';
import type { Verdict } from './compare.js';

export type { Verdict } from './compare.js';

/** Mismatches needed before a worker can be quarantined. */
export const QUARANTINE_MISMATCH_COUNT = 3;

/** Mismatch share of all verdicts needed before quarantine. */
export const QUARANTINE_MISMATCH_RATE = 0.5;

export const QUARANTINE_REASON_VERIFICATION_MISMATCH = 'VERIFICATION_MISMATCH';

/**
 * Completes the verification row for `sourceJobId` and updates the source
 * worker's reputation. A missing verification row is a no-op (the shadow may
 * have been dropped before persistence), never an error.
 */
export async function recordVerdict(v: {
  sourceJobId: string;
  verdict: Verdict;
  reason?: string;
  agreement?: number;
  tokenCountRatio?: number;
}): Promise<void> {
  await db.transaction(async (tx) => {
    const [verification] = await tx
      .update(verificationJobs)
      .set({
        verdict: v.verdict,
        reason: v.reason ?? null,
        agreement: v.agreement ?? null,
        tokenCountRatio: v.tokenCountRatio ?? null,
        completedAt: sql`now()`,
      })
      .where(eq(verificationJobs.sourceJobId, v.sourceJobId))
      .returning({ workerId: verificationJobs.workerId });

    if (!verification) {
      return;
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

    if (v.verdict !== 'MISMATCH') {
      return;
    }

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
  });
}
