/**
 * Verification coordinator (trust-verification slice, C1).
 *
 * After a user job completes, a deterministic sample of single-stage jobs is
 * re-executed on another worker as an unpaid shadow job. This module owns the
 * eligibility gate, the shadow's prompt holds and submission, and the durable
 * `verification_jobs` row consumed by the Task 5 verdict coordinator.
 *
 * Nothing here may affect the chat response: the route calls `onJobCompleted`
 * detached, and every failure path is swallowed here.
 */

import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  verificationJobs,
} from '../db/schema.js';
import { writePromptHold } from '../jobs/promptHold.js';
import { estimateTokens, submitPreparedJob } from '../jobs/service.js';
import { getRedis } from '../redis/client.js';
import { isSampled, verificationSampleRate } from './sampling.js';

/** Minimum estimated output tokens worth re-executing; short replies are noise. */
export const MIN_VERIFICATION_OUTPUT_TOKENS = 8;

/** Prompt holds outlive the longest shadow job, then expire on their own. */
export const VERIFICATION_PROMPT_TTL_SECONDS = 600;

/**
 * Backup copy of the source prompt, keyed by the source job, for the verdict
 * comparison path. Execution payload: never logged or persisted.
 */
export function verificationPromptKey(sourceJobId: string): string {
  return `job:verify-prompt:${sourceJobId}`;
}

export interface JobCompletedArgs {
  jobId: string;
  userId: string;
  modelId: string;
  planId: string;
  prompt: string;
  maxOutputTokens: number;
  output: string;
}

interface VerificationCandidate {
  shadowJobId: string;
  sourceAssignmentId: string;
  workerId: string;
}

const activeVerifications = new Set<Promise<void>>();
let drainEnabled = false;

/**
 * Test-only drain switch. With drain enabled `onJobCompleted` registers its
 * pending work so `awaitVerificationIdle` can wait for it; production keeps
 * the hook fire-and-forget.
 */
export function setVerificationDrainForTests(enabled: boolean): void {
  drainEnabled = enabled;
  if (!enabled) {
    activeVerifications.clear();
  }
}

/** Resolves once every verification started while drain was enabled settles. */
export async function awaitVerificationIdle(): Promise<void> {
  if (!drainEnabled) {
    return;
  }
  await Promise.allSettled([...activeVerifications]);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** A plan is eligible only when `stages` parses to exactly one stage. */
function singleStagePlan(planJson: unknown): boolean {
  const stages = asRecord(planJson)?.stages;
  return Array.isArray(stages) && stages.length === 1;
}

function stringCapability(
  capabilities: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  const value = capabilities?.[key];
  return typeof value === 'string' ? value : undefined;
}

async function shadowJobRowExists(shadowJobId: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({ id: inferenceJobs.id })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, shadowJobId))
      .limit(1);
    return row !== undefined;
  } catch {
    // R-C1-10 inserts only when the row is confirmed: a failed lookup is not
    // confirmation, so the caller records nothing.
    return false;
  }
}

/**
 * Best-effort durable row for the Task 5 coordinator. It is inserted outside
 * the main catch so a logging failure cannot undo it; an insert failure is
 * ignored because the shadow job is already dispatched.
 */
async function insertVerificationJob(
  sourceJobId: string,
  candidate: VerificationCandidate,
): Promise<void> {
  try {
    await db.insert(verificationJobs).values({
      id: randomUUID(),
      sourceJobId,
      shadowJobId: candidate.shadowJobId,
      sourceAssignmentId: candidate.sourceAssignmentId,
      workerId: candidate.workerId,
      verdict: 'PENDING',
    });
  } catch {
    // Best effort: the chat path must never see verification failures.
  }
}

function logVerificationFailure(jobId: string): void {
  try {
    console.error(JSON.stringify({ jobId, event: 'verification_failed' }));
  } catch {
    // A broken console must not rethrow into the request path.
  }
}

/**
 * Eligibility + dispatch. Always resolves: the single outer catch logs one
 * structured event (never the prompt or output).
 */
async function runVerification(args: JobCompletedArgs): Promise<void> {
  let candidate: VerificationCandidate | null = null;
  try {
    if (!isSampled(args.jobId, verificationSampleRate())) {
      return;
    }
    if (estimateTokens(args.output) < MIN_VERIFICATION_OUTPUT_TOKENS) {
      return;
    }

    const [plan] = await db
      .select({ planJson: executionPlans.planJson })
      .from(executionPlans)
      .where(eq(executionPlans.id, args.planId))
      .limit(1);
    if (!plan || !singleStagePlan(plan.planJson)) {
      return;
    }

    // The latest attempt's first stage produced the output being verified;
    // only completed output is worth sampling.
    const [assignment] = await db
      .select({
        id: jobAssignments.id,
        workerId: jobAssignments.workerId,
        status: jobAssignments.status,
      })
      .from(jobAssignments)
      .where(eq(jobAssignments.jobId, args.jobId))
      .orderBy(desc(jobAssignments.attempt), jobAssignments.stageIndex)
      .limit(1);
    if (!assignment || assignment.status !== 'COMPLETED') {
      return;
    }

    const [profile] = await db
      .select({ backendCapabilities: hardwareProfiles.backendCapabilities })
      .from(hardwareProfiles)
      .where(eq(hardwareProfiles.workerId, assignment.workerId))
      .orderBy(desc(hardwareProfiles.observedAt), desc(hardwareProfiles.id))
      .limit(1);
    const capabilities = profile?.backendCapabilities ?? null;
    // Design §5.2: only a worker that advertised a backend can feed the
    // shadow. Reuse the profile lookup above rather than querying again.
    const requireBackend = stringCapability(capabilities, 'backend');
    if (requireBackend === undefined || requireBackend.length === 0) {
      return;
    }
    const requireLlamacppBuild = stringCapability(
      capabilities,
      'llamacppBuild',
    );

    const shadowJobId = randomUUID();
    // The accept endpoint requires the hold before dispatch; the backup copy
    // lets the verdict path compare against the exact source prompt.
    await writePromptHold(
      shadowJobId,
      args.prompt,
      VERIFICATION_PROMPT_TTL_SECONDS,
    );
    const redis = await getRedis();
    await redis.setWithTtl(
      verificationPromptKey(args.jobId),
      args.prompt,
      VERIFICATION_PROMPT_TTL_SECONDS,
    );

    candidate = {
      shadowJobId,
      sourceAssignmentId: assignment.id,
      workerId: assignment.workerId,
    };

    try {
      await submitPreparedJob({
        jobId: shadowJobId,
        userId: args.userId,
        modelId: args.modelId,
        planId: args.planId,
        prompt: args.prompt,
        maxOutputTokens: args.maxOutputTokens,
        purpose: 'verification',
        verificationOfJobId: args.jobId,
        excludeWorkerIds: [assignment.workerId],
        ...(requireBackend === undefined ? {} : { requireBackend }),
        ...(requireLlamacppBuild === undefined ? {} : { requireLlamacppBuild }),
      });
    } catch (error) {
      // R-C1-10: `submitPreparedJob` inserts the shadow row before dispatch, so
      // a dispatch failure (for example NO_CAPACITY) still gets a durable
      // PENDING row. A pre-insert failure leaves nothing to record.
      if (!(await shadowJobRowExists(shadowJobId))) {
        candidate = null;
      }
      throw error;
    }
  } catch {
    logVerificationFailure(args.jobId);
  }

  if (candidate !== null) {
    await insertVerificationJob(args.jobId, candidate);
  }
}

/**
 * Public fire-and-forget hook called after a chat job completes. With drain
 * enabled (tests only) the pending promise is registered before the caller
 * returns, so idle waits are deterministic.
 */
export async function onJobCompleted(args: JobCompletedArgs): Promise<void> {
  if (!drainEnabled) {
    await runVerification(args);
    return;
  }

  const task = runVerification(args);
  activeVerifications.add(task);
  void task.then(
    () => activeVerifications.delete(task),
    () => activeVerifications.delete(task),
  );
  await task;
}
