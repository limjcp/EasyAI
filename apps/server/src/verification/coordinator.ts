/**
 * Verification coordinator (trust-verification slice, C1).
 *
 * After a user job completes, a deterministic sample of single-stage jobs is
 * re-executed on another worker as an unpaid shadow job. This module owns the
 * eligibility gate, the shadow's prompt holds and submission, the durable
 * `verification_jobs` row, and the verdict coordinator that waits for the
 * shadow, compares outputs, and records reputation/quarantine.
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
import {
  executeJob,
  estimateTokens,
  submitPreparedJob,
} from '../jobs/service.js';
import { STREAM_EOF, StreamTokenExecutor } from '../jobs/tokenStream.js';
import type { SubmittedJob } from '../jobs/types.js';
import { promptHoldKey, tokensKey } from '../redis/keys.js';
import { getRedis } from '../redis/client.js';
import { compareOutputs, type Verdict } from './compare.js';
import { isSampled, verificationSampleRate } from './sampling.js';
import { recordVerdict } from './verdict.js';

/** Minimum estimated output tokens worth re-executing; short replies are noise. */
export const MIN_VERIFICATION_OUTPUT_TOKENS = 8;

/** Prompt holds outlive the longest shadow job, then expire on their own. */
export const VERIFICATION_PROMPT_TTL_SECONDS = 600;

/** Shadow status poll cadence and hard deadline (design §5.6 / Task 5). */
export const VERIFICATION_POLL_INTERVAL_MS = 500;
export const VERIFICATION_POLL_TIMEOUT_MS = 90_000;

/** Backends whose greedy runs are reproducible; anything else is inconclusive. */
const DETERMINISTIC_BACKENDS: ReadonlySet<string> = new Set([
  'canned',
  'llamacpp',
]);

const TERMINAL_SHADOW_STATUSES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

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

interface ShadowJobState {
  status: string;
  failureCode: string | null;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
 * Best-effort durable row for the verdict coordinator. It is inserted outside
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

async function loadShadowJobState(
  shadowJobId: string,
): Promise<ShadowJobState | null> {
  const [row] = await db
    .select({
      status: inferenceJobs.status,
      failureCode: inferenceJobs.failureCode,
    })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, shadowJobId))
    .limit(1);
  return row ?? null;
}

/** Poll until the shadow is terminal; `null` when the 90 s deadline passes. */
async function waitForShadowTerminal(
  shadowJobId: string,
): Promise<ShadowJobState | null> {
  const deadline = Date.now() + VERIFICATION_POLL_TIMEOUT_MS;
  for (;;) {
    let state: ShadowJobState | null = null;
    try {
      state = await loadShadowJobState(shadowJobId);
    } catch {
      // A transient database error must not turn into a thrown coordinator.
      state = null;
    }
    if (state !== null && TERMINAL_SHADOW_STATUSES.has(state.status)) {
      return state;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await sleep(VERIFICATION_POLL_INTERVAL_MS);
  }
}

/**
 * Read the shadow's worker output the same way `executeJob` builds a user
 * job's output: collect streamed token chunks in index order, drop the EOF
 * sentinel, and join with single spaces.
 */
async function readShadowOutput(shadowJobId: string): Promise<string> {
  const [assignment] = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, shadowJobId))
    .orderBy(desc(jobAssignments.attempt), jobAssignments.stageIndex)
    .limit(1);
  if (!assignment) {
    return '';
  }

  const redis = await getRedis();
  const entries = await redis.xRead(tokensKey(assignment.id), '0', 1);
  if (entries === null) {
    return '';
  }

  return entries
    .filter(
      (entry) =>
        typeof entry.fields.token === 'string' &&
        entry.fields.token !== STREAM_EOF,
    )
    .map((entry) => ({
      index: Number(entry.fields.index),
      token: entry.fields.token,
    }))
    .filter((entry) => Number.isFinite(entry.index))
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.token)
    .join(' ');
}

/**
 * Design §5.7 / Task 5 brief: only `canned` and `llamacpp` are deterministic.
 * A missing capability (or a failed lookup) counts as non-deterministic and
 * therefore cannot penalise the worker.
 */
async function sourceBackendIsDeterministic(
  sourceWorkerId: string,
): Promise<boolean> {
  const [profile] = await db
    .select({ backendCapabilities: hardwareProfiles.backendCapabilities })
    .from(hardwareProfiles)
    .where(eq(hardwareProfiles.workerId, sourceWorkerId))
    .orderBy(desc(hardwareProfiles.observedAt), desc(hardwareProfiles.id))
    .limit(1);
  const backend = stringCapability(
    profile?.backendCapabilities ?? null,
    'backend',
  );
  return backend !== undefined && DETERMINISTIC_BACKENDS.has(backend);
}

/**
 * Delete every verification artefact: both prompt keys and the shadow's token
 * stream(s). Redis is best effort; a failure here must not hide the verdict.
 */
async function deleteVerificationState(
  sourceJobId: string,
  shadowJobId: string | null,
): Promise<void> {
  try {
    const redis = await getRedis();
    const keys: string[] = [verificationPromptKey(sourceJobId)];
    if (shadowJobId !== null) {
      keys.push(promptHoldKey(shadowJobId));
      try {
        const assignments = await db
          .select({ id: jobAssignments.id })
          .from(jobAssignments)
          .where(eq(jobAssignments.jobId, shadowJobId));
        keys.push(...assignments.map((assignment) => tokensKey(assignment.id)));
      } catch {
        // Prompt keys still get deleted even if the assignment lookup fails.
      }
    }
    await Promise.all(keys.map((key) => redis.del(key).catch(() => undefined)));
  } catch {
    // Redis is unavailable: keys expire on their own.
  }
}

interface ResolveVerificationInput {
  sourceJobId: string;
  sourceOutput: string;
  sourceWorkerId: string;
  shadowJobId: string | null;
  /** Present only when dispatch succeeded; drives the shadow to completion. */
  submitted: SubmittedJob | null;
}

/**
 * Wait for the shadow job to reach a terminal state, compute the verdict, and
 * persist it. This function never throws: the caller only needs to await it so
 * test drains observe completion.
 */
async function resolveVerification(
  input: ResolveVerificationInput,
): Promise<void> {
  let verdict: Verdict = 'INCONCLUSIVE';
  let reason: string | undefined = 'NO_WORKER';
  let agreement: number | undefined;
  let tokenCountRatio: number | undefined;

  try {
    const initial =
      input.shadowJobId === null
        ? null
        : await loadShadowJobState(input.shadowJobId);

    // R-C1-10: a missing shadow id or row means the shadow never reached a
    // worker, which is observable as NO_WORKER.
    if (input.shadowJobId !== null && initial !== null) {
      const alreadyTerminal = TERMINAL_SHADOW_STATUSES.has(initial.status);

      if (input.submitted !== null && !alreadyTerminal) {
        // Drive the shadow exactly like a worker-routed chat job: executeJob
        // consumes the worker's token stream and transitions the job terminal.
        void executeJob(input.submitted, {
          executor: new StreamTokenExecutor(),
        }).catch(() => undefined);
      }

      const terminal = alreadyTerminal
        ? initial
        : await waitForShadowTerminal(input.shadowJobId);

      if (terminal === null) {
        reason = 'TIMEOUT';
      } else if (terminal.status === 'COMPLETED') {
        try {
          if (!(await sourceBackendIsDeterministic(input.sourceWorkerId))) {
            reason = 'NON_DETERMINISTIC_BACKEND';
          } else {
            const shadowOutput = await readShadowOutput(input.shadowJobId);
            const comparison = compareOutputs(input.sourceOutput, shadowOutput);
            verdict = comparison.verdict;
            reason = comparison.reason;
            agreement = comparison.agreement;
            tokenCountRatio = comparison.tokenCountRatio;
          }
        } catch {
          reason = 'INTERNAL';
        }
      } else if (terminal.failureCode === 'NO_CAPACITY') {
        reason = 'NO_WORKER';
      } else {
        reason = 'SHADOW_FAILED';
      }
    }
  } catch {
    verdict = 'INCONCLUSIVE';
    reason = 'INTERNAL';
  }

  try {
    await recordVerdict({
      sourceJobId: input.sourceJobId,
      verdict,
      ...(reason === undefined ? {} : { reason }),
      ...(agreement === undefined ? {} : { agreement }),
      ...(tokenCountRatio === undefined ? {} : { tokenCountRatio }),
    });
  } catch {
    // A verdict write failure must never escape the detached hook.
  }

  await deleteVerificationState(input.sourceJobId, input.shadowJobId);
}

/**
 * Eligibility + dispatch + verdict. Always resolves: the single outer catch
 * logs one structured event (never the prompt or output).
 */
async function runVerification(args: JobCompletedArgs): Promise<void> {
  let candidate: VerificationCandidate | null = null;
  let submitted: SubmittedJob | null = null;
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
      submitted = await submitPreparedJob({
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

  if (candidate === null) {
    return;
  }

  await insertVerificationJob(args.jobId, candidate);

  try {
    await resolveVerification({
      sourceJobId: args.jobId,
      sourceOutput: args.output,
      sourceWorkerId: candidate.workerId,
      shadowJobId: candidate.shadowJobId,
      submitted,
    });
  } catch {
    logVerificationFailure(args.jobId);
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
