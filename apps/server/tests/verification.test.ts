import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import {
  creditTransactions,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  verificationJobs,
  workerReputation,
} from '../src/db/schema.js';
import { readPromptHold } from '../src/jobs/promptHold.js';
import { estimateTokens, submitPreparedJob } from '../src/jobs/service.js';
import { appendTokenChunks, STREAM_EOF } from '../src/jobs/tokenStream.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { promptHoldKey, tokensKey } from '../src/redis/keys.js';
import { compareOutputs } from '../src/verification/compare.js';
import {
  awaitVerificationIdle,
  onJobCompleted,
  readVerificationPrompt,
  resolveVerification,
  setVerificationDrainForTests,
  verificationPromptKey,
  type JobCompletedArgs,
} from '../src/verification/coordinator.js';
import {
  isSampled,
  verificationSampleRate,
} from '../src/verification/sampling.js';
import { recordVerdict } from '../src/verification/verdict.js';
import {
  createJobsScenario,
  type JobsScenario,
} from './helpers/jobsScenario.js';

/**
 * Verification sampling and shadow dispatch (trust-verification slice, C1).
 *
 * The coordinator is exercised directly against Postgres/Redis with seeded
 * completed jobs; the chat hook itself is covered by `workerMode.test.ts`.
 */

const SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';
const PROMPT_KEY_ENV = 'PROMPT_ENCRYPTION_KEY';
/** Deterministic 32-byte AES key; encryption is exercised, not benchmarked. */
const TEST_PROMPT_KEY = Buffer.alloc(32, 7).toString('base64');
const SOURCE_PROMPT = 'user: verify the deterministic output';
const LONG_ENOUGH_OUTPUT =
  'this output is long enough to pass the eight-token floor';

let previousSampleRate: string | undefined;
let previousPromptKey: string | undefined;

beforeEach(() => {
  previousSampleRate = process.env[SAMPLE_ENV];
  process.env[SAMPLE_ENV] = '0';
  // Every hold written by this suite is encrypted, so the raw backup value
  // must never be the plaintext prompt.
  previousPromptKey = process.env[PROMPT_KEY_ENV];
  process.env[PROMPT_KEY_ENV] = TEST_PROMPT_KEY;
  setVerificationDrainForTests(true);
});

afterEach(() => {
  if (previousSampleRate === undefined) {
    delete process.env[SAMPLE_ENV];
  } else {
    process.env[SAMPLE_ENV] = previousSampleRate;
  }
  if (previousPromptKey === undefined) {
    delete process.env[PROMPT_KEY_ENV];
  } else {
    process.env[PROMPT_KEY_ENV] = previousPromptKey;
  }
  setVerificationDrainForTests(false);
});

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when the suite failed before opening a connection.
  }
});

async function deleteKeys(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const redis = await getRedis();
  await Promise.all(keys.map((key) => redis.del(key).catch(() => undefined)));
}

/** A completed single-stage job plus its completed stage-0 assignment. */
async function seedCompletedSource(
  scenario: JobsScenario,
  workerId = scenario.workerIds[0]!,
): Promise<{ jobId: string; assignmentId: string }> {
  const [job] = await db
    .insert(inferenceJobs)
    .values({
      userId: scenario.userId,
      modelId: scenario.modelId,
      status: 'COMPLETED',
      completedAt: new Date(),
      maxOutputTokens: 64,
    })
    .returning({ id: inferenceJobs.id });
  if (!job) {
    throw new Error('source job insert failed');
  }
  scenario.trackJob(job.id);

  const [assignment] = await db
    .insert(jobAssignments)
    .values({
      jobId: job.id,
      workerId,
      executionPlanId: scenario.planId,
      stageIndex: 0,
      attempt: 0,
      status: 'COMPLETED',
    })
    .returning({ id: jobAssignments.id });
  if (!assignment) {
    throw new Error('source assignment insert failed');
  }

  return { jobId: job.id, assignmentId: assignment.id };
}

function completedArgs(
  scenario: JobsScenario,
  jobId: string,
  output = LONG_ENOUGH_OUTPUT,
): JobCompletedArgs {
  return {
    jobId,
    userId: scenario.userId,
    modelId: scenario.modelId,
    planId: scenario.planId,
    prompt: SOURCE_PROMPT,
    maxOutputTokens: 64,
    output,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Poll a test fixture until it produces a value or the timeout expires. */
async function waitFor<T>(
  read: () => Promise<T | null>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error('timed out waiting for fixture');
    }
    await sleep(20);
  }
}

/** Both fixture workers advertise the same backend/build as the source. */
async function advertiseBackend(
  scenario: JobsScenario,
  backend: string | undefined,
): Promise<void> {
  await Promise.all(
    scenario.workerIds.map((workerId) =>
      db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            ...(backend === undefined
              ? {}
              : { backend, llamacppBuild: 'test-build' }),
          },
        })
        .where(eq(hardwareProfiles.workerId, workerId)),
    ),
  );
}

interface StartedVerification {
  pending: Promise<void>;
  sourceJobId: string;
  verification: typeof verificationJobs.$inferSelect;
  shadowJobId: string;
  shadowAssignmentId: string;
}

/**
 * Start the sampled hook and wait for its durable PENDING row, leaving the
 * shadow job undispatched-to-completion so the caller can simulate the worker.
 */
async function startVerification(
  scenario: JobsScenario,
  output = LONG_ENOUGH_OUTPUT,
): Promise<StartedVerification> {
  const { jobId } = await seedCompletedSource(scenario);
  const pending = onJobCompleted(completedArgs(scenario, jobId, output));

  const verification = await waitFor(async () => {
    const [row] = await db
      .select()
      .from(verificationJobs)
      .where(eq(verificationJobs.sourceJobId, jobId))
      .limit(1);
    // The claim is visible before dispatch; wait for the attached shadow id so
    // the row is fully formed (matches the production completion order).
    return row && row.shadowJobId !== null ? row : null;
  });
  const shadowJobId = verification.shadowJobId;
  if (shadowJobId === null) {
    throw new Error('verification row has no shadow job');
  }

  const [assignment] = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, shadowJobId))
    .limit(1);
  if (!assignment) {
    throw new Error('shadow assignment missing');
  }

  return {
    pending,
    sourceJobId: jobId,
    verification,
    shadowJobId,
    shadowAssignmentId: assignment.id,
  };
}

/** Simulate a worker's token stream followed by its completion sentinel. */
async function streamShadowOutput(
  assignmentId: string,
  words: readonly string[],
): Promise<void> {
  await appendTokenChunks(
    assignmentId,
    words.map((token, index) => ({ token, index })),
  );
  await appendTokenChunks(assignmentId, [
    { token: STREAM_EOF, index: words.length },
  ]);
}

/** Insert a completed source job plus the PENDING verification row. */
async function seedVerdictSource(
  scenario: JobsScenario,
  workerId: string,
): Promise<string> {
  const [job] = await db
    .insert(inferenceJobs)
    .values({
      userId: scenario.userId,
      modelId: scenario.modelId,
      status: 'COMPLETED',
      completedAt: new Date(),
      maxOutputTokens: 64,
    })
    .returning({ id: inferenceJobs.id });
  if (!job) {
    throw new Error('source job insert failed');
  }
  scenario.trackJob(job.id);

  await db.insert(verificationJobs).values({
    id: randomUUID(),
    sourceJobId: job.id,
    workerId,
    verdict: 'PENDING',
  });

  return job.id;
}

async function reputationRow(
  workerId: string,
): Promise<typeof workerReputation.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(workerReputation)
    .where(eq(workerReputation.workerId, workerId))
    .limit(1);
  return row ?? null;
}

describe('compareOutputs', () => {
  it('returns MATCH with agreement 1 for identical text', () => {
    const text = 'the quick brown fox jumps over the lazy dog';
    const result = compareOutputs(text, text);
    expect(result).toEqual({
      verdict: 'MATCH',
      agreement: 1,
      tokenCountRatio: 1,
    });
    expect(result.reason).toBeUndefined();
  });

  it('tolerates one renamed word in forty', () => {
    const words = Array.from({ length: 40 }, (_, index) => `word${index}`);
    const changed = [...words];
    changed[20] = 'different';
    const result = compareOutputs(words.join(' '), changed.join(' '));
    expect(result.verdict).toBe('MATCH');
    expect(result.tokenCountRatio).toBe(1);
    expect(result.agreement).toBeCloseTo(39 / 40);
  });

  it('flags half the text removed as a length mismatch', () => {
    const words = Array.from({ length: 40 }, (_, index) => `word${index}`);
    const result = compareOutputs(words.join(' '), words.slice(0, 20).join(' '));
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.reason).toBe('LENGTH_MISMATCH');
    expect(result.tokenCountRatio).toBeCloseTo(0.5);
  });

  it('returns MISMATCH for completely different text of equal length', () => {
    const left = Array.from({ length: 40 }, (_, index) => `left${index}`);
    const right = Array.from({ length: 40 }, (_, index) => `right${index}`);
    const result = compareOutputs(left.join(' '), right.join(' '));
    expect(result.verdict).toBe('MISMATCH');
    expect(result.reason).toBeUndefined();
    expect(result.agreement).toBe(0);
    expect(result.tokenCountRatio).toBe(1);
  });

  it('returns EMPTY_OUTPUT when either side is empty', () => {
    const result = compareOutputs('the source output', '   ');
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.reason).toBe('EMPTY_OUTPUT');
    expect(result.agreement).toBe(0);
    expect(result.tokenCountRatio).toBe(0);
  });

  it('compares only the first 4096 words of a 5000-word output', () => {
    const head = Array.from({ length: 4_096 }, (_, index) => `word${index}`);
    const tailA = Array.from({ length: 904 }, () => 'tail-a');
    const tailB = Array.from({ length: 904 }, () => 'tail-b');
    const result = compareOutputs(
      [...head, ...tailA].join(' '),
      [...head, ...tailB].join(' '),
    );
    expect(result.verdict).toBe('MATCH');
    expect(result.agreement).toBe(1);
    expect(result.tokenCountRatio).toBe(1);
  });

  it('detects a one-word shift that positional comparison would score zero', () => {
    const left = Array.from({ length: 40 }, (_, index) => `w${index}`);
    const right = Array.from({ length: 40 }, (_, index) => `w${index + 1}`);
    const result = compareOutputs(left.join(' '), right.join(' '));
    // 39 of 40 words align after the shift; a same-index comparison sees 0/40.
    expect(result.verdict).toBe('MATCH');
    expect(result.tokenCountRatio).toBe(1);
    expect(result.agreement).toBeCloseTo(39 / 40);
  });

  it('divides agreement by the longer side, not the shorter one', () => {
    const common = Array.from({ length: 37 }, (_, index) => `c${index}`);
    const left = [...common, 'left-a', 'left-b', 'left-c'];
    const right = [...common, 'right-a'];
    const result = compareOutputs(left.join(' '), right.join(' '));
    // Correct: LCS 37 / max 40 = 0.925 -> MISMATCH. A /min score would be
    // 37 / 38 = 0.974 and incorrectly MATCH.
    expect(result.tokenCountRatio).toBeCloseTo(38 / 40);
    expect(result.verdict).toBe('MISMATCH');
    expect(result.agreement).toBeCloseTo(37 / 40);
  });

  it('clamps before computing the length ratio', () => {
    const shared = Array.from({ length: 4_000 }, (_, index) => `s${index}`);
    const left = [...shared, ...Array.from({ length: 1_000 }, (_, index) => `x${index}`)];
    const right = shared;
    const result = compareOutputs(left.join(' '), right.join(' '));
    // Unclamped 4000/5000 = 0.8 would be LENGTH_MISMATCH; clamped is
    // 4000/4096 = 0.9766 and the shared prefix matches.
    expect(result.verdict).toBe('MATCH');
    expect(result.tokenCountRatio).toBeCloseTo(4_000 / 4_096);
    expect(result.agreement).toBeCloseTo(4_000 / 4_096);
  });

  it('treats the 0.90 length ratio and 0.95 agreement boundaries as inclusive', () => {
    const ratioAtBoundary = compareOutputs(
      Array.from({ length: 36 }, (_, index) => `r${index}`).join(' '),
      Array.from({ length: 40 }, (_, index) => `q${index}`).join(' '),
    );
    // ratio is exactly 0.90: it must proceed past the length gate and be
    // graded MISMATCH, not INCONCLUSIVE/LENGTH_MISMATCH.
    expect(ratioAtBoundary.tokenCountRatio).toBeCloseTo(0.9);
    expect(ratioAtBoundary.verdict).toBe('MISMATCH');

    const common = Array.from({ length: 38 }, (_, index) => `a${index}`);
    const agreementAtBoundary = compareOutputs(
      [...common, 'left-tail', 'left-extra'].join(' '),
      [...common, 'right-tail', 'right-extra'].join(' '),
    );
    // agreement is exactly 38/40 = 0.95: MATCH, not MISMATCH.
    expect(agreementAtBoundary.agreement).toBeCloseTo(0.95);
    expect(agreementAtBoundary.verdict).toBe('MATCH');
  });
});

describe('recordVerdict', () => {
  it('records a MATCH and increments the match counter', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      const sourceJobId = await seedVerdictSource(scenario, workerId);

      await recordVerdict({
        sourceJobId,
        verdict: 'MATCH',
        agreement: 1,
        tokenCountRatio: 1,
      });

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, sourceJobId));
      expect(verification?.verdict).toBe('MATCH');
      expect(verification?.reason).toBeNull();
      expect(verification?.agreement).toBe(1);
      expect(verification?.tokenCountRatio).toBe(1);
      expect(verification?.completedAt).not.toBeNull();

      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMatches).toBe(1);
      expect(reputation?.verificationMismatches).toBe(0);
      expect(reputation?.lastVerifiedAt).not.toBeNull();
      expect(reputation?.quarantinedAt).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('does nothing when no verification row exists', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      await expect(
        recordVerdict({ sourceJobId: randomUUID(), verdict: 'MATCH' }),
      ).resolves.toBe(false);
      expect(await reputationRow(workerId)).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('quarantines only on the third mismatch with a rate of at least 50%', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      const sourceJobIds = [
        await seedVerdictSource(scenario, workerId),
        await seedVerdictSource(scenario, workerId),
        await seedVerdictSource(scenario, workerId),
      ];

      await recordVerdict({ sourceJobId: sourceJobIds[0]!, verdict: 'MISMATCH' });
      expect((await reputationRow(workerId))?.verificationMismatches).toBe(1);
      expect((await reputationRow(workerId))?.quarantinedAt).toBeNull();

      await recordVerdict({ sourceJobId: sourceJobIds[1]!, verdict: 'MISMATCH' });
      expect((await reputationRow(workerId))?.verificationMismatches).toBe(2);
      expect((await reputationRow(workerId))?.quarantinedAt).toBeNull();

      await recordVerdict({ sourceJobId: sourceJobIds[2]!, verdict: 'MISMATCH' });
      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMismatches).toBe(3);
      expect(reputation?.quarantinedAt).not.toBeNull();
      expect(reputation?.quarantineReason).toBe('VERIFICATION_MISMATCH');
    } finally {
      await scenario.cleanup();
    }
  });

  it('does not clear an existing quarantine on a later MATCH', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      const quarantinedAt = new Date();
      await db.insert(workerReputation).values({
        workerId,
        verificationMatches: 1,
        verificationMismatches: 3,
        quarantinedAt,
        quarantineReason: 'VERIFICATION_MISMATCH',
      });
      const sourceJobId = await seedVerdictSource(scenario, workerId);

      await recordVerdict({ sourceJobId, verdict: 'MATCH' });

      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMatches).toBe(2);
      expect(reputation?.verificationMismatches).toBe(3);
      expect(reputation?.quarantinedAt?.getTime()).toBe(quarantinedAt.getTime());
      expect(reputation?.quarantineReason).toBe('VERIFICATION_MISMATCH');
    } finally {
      await scenario.cleanup();
    }
  });

  it('leaves both counters unchanged for INCONCLUSIVE', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      await db.insert(workerReputation).values({
        workerId,
        verificationMatches: 2,
        verificationMismatches: 1,
      });
      const sourceJobId = await seedVerdictSource(scenario, workerId);

      await recordVerdict({
        sourceJobId,
        verdict: 'INCONCLUSIVE',
        reason: 'NON_DETERMINISTIC_BACKEND',
      });

      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMatches).toBe(2);
      expect(reputation?.verificationMismatches).toBe(1);
      expect(reputation?.lastVerifiedAt).not.toBeNull();
      expect(reputation?.quarantinedAt).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('quarantines at exactly a 50% mismatch rate', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      const sourceJobIds: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        sourceJobIds.push(await seedVerdictSource(scenario, workerId));
      }

      for (const sourceJobId of sourceJobIds.slice(0, 3)) {
        await recordVerdict({ sourceJobId, verdict: 'MATCH' });
      }
      for (const sourceJobId of sourceJobIds.slice(3, 5)) {
        await recordVerdict({ sourceJobId, verdict: 'MISMATCH' });
      }
      // 2 mismatches of 5 verdicts is below half: no quarantine yet.
      expect((await reputationRow(workerId))?.quarantinedAt).toBeNull();

      await recordVerdict({ sourceJobId: sourceJobIds[5]!, verdict: 'MISMATCH' });
      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMatches).toBe(3);
      expect(reputation?.verificationMismatches).toBe(3);
      expect(reputation?.quarantinedAt).not.toBeNull();
      expect(reputation?.quarantineReason).toBe('VERIFICATION_MISMATCH');
    } finally {
      await scenario.cleanup();
    }
  });

  it('does not quarantine below a 50% mismatch rate', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      const sourceJobIds: string[] = [];
      for (let index = 0; index < 7; index += 1) {
        sourceJobIds.push(await seedVerdictSource(scenario, workerId));
      }

      for (const sourceJobId of sourceJobIds.slice(0, 4)) {
        await recordVerdict({ sourceJobId, verdict: 'MATCH' });
      }
      for (const sourceJobId of sourceJobIds.slice(4)) {
        await recordVerdict({ sourceJobId, verdict: 'MISMATCH' });
      }

      // 3 mismatches of 7 verdicts is below half: never quarantined.
      const reputation = await reputationRow(workerId);
      expect(reputation?.verificationMatches).toBe(4);
      expect(reputation?.verificationMismatches).toBe(3);
      expect(reputation?.quarantinedAt).toBeNull();
      expect(reputation?.quarantineReason).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('is idempotent for a duplicate verdict delivery', async () => {
    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    try {
      const workerId = scenario.workerIds[0]!;
      await db.insert(workerReputation).values({
        workerId,
        verificationMismatches: 2,
      });
      const sourceJobId = await seedVerdictSource(scenario, workerId);

      await expect(
        recordVerdict({ sourceJobId, verdict: 'MISMATCH' }),
      ).resolves.toBe(true);
      const first = await reputationRow(workerId);
      expect(first?.verificationMismatches).toBe(3);
      expect(first?.quarantinedAt).not.toBeNull();
      const quarantinedAt = first!.quarantinedAt!.getTime();

      await expect(
        recordVerdict({ sourceJobId, verdict: 'MISMATCH' }),
      ).resolves.toBe(false);
      const second = await reputationRow(workerId);
      expect(second?.verificationMismatches).toBe(3);
      expect(second?.quarantinedAt?.getTime()).toBe(quarantinedAt);
      expect(second?.quarantineReason).toBe('VERIFICATION_MISMATCH');
    } finally {
      await scenario.cleanup();
    }
  });
});

describe('verification sampling', () => {
  it('is stable for the same id and exact at the rate bounds', () => {
    const jobId = `stable-${randomUUID()}`;
    expect(isSampled(jobId, 0.5)).toBe(isSampled(jobId, 0.5));
    expect(isSampled(jobId, 0)).toBe(false);
    expect(isSampled(jobId, 1)).toBe(true);

    // The hash spreads ids across the 32-bit space rather than clustering.
    let hits = 0;
    for (let index = 0; index < 1_000; index += 1) {
      if (isSampled(`spread-${index}`, 0.5)) {
        hits += 1;
      }
    }
    expect(hits).toBeGreaterThan(400);
    expect(hits).toBeLessThan(600);
  });

  it('reads the env each call, defaults, and clamps', () => {
    delete process.env[SAMPLE_ENV];
    expect(verificationSampleRate()).toBe(0.01);

    process.env[SAMPLE_ENV] = '0.25';
    expect(verificationSampleRate()).toBe(0.25);

    process.env[SAMPLE_ENV] = '7';
    expect(verificationSampleRate()).toBe(1);

    process.env[SAMPLE_ENV] = '-3';
    expect(verificationSampleRate()).toBe(0);

    // A parsed infinity is numeric, not unparseable: clamp it rather than
    // falling back to the default.
    process.env[SAMPLE_ENV] = 'Infinity';
    expect(verificationSampleRate()).toBe(1);

    process.env[SAMPLE_ENV] = '-Infinity';
    expect(verificationSampleRate()).toBe(0);

    process.env[SAMPLE_ENV] = 'not-a-number';
    expect(verificationSampleRate()).toBe(0.01);
  });
});

describe('verification coordinator', () => {
  it('dispatches exactly one unpaid shadow for a sampled completed job', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      const shadowWorkerId = scenario.workerIds[1]!;
      // Both advertise the runtime the shadow must match against.
      await advertiseBackend(scenario, 'llamacpp');

      const { jobId, assignmentId } = await seedCompletedSource(scenario);
      expect(estimateTokens(LONG_ENOUGH_OUTPUT)).toBeGreaterThanOrEqual(8);

      // Dispatch runs detached but the verification row lands before the
      // verdict path starts, so the PENDING state is observable.
      const pending = onJobCompleted(completedArgs(scenario, jobId));
      const verification = await waitFor(async () => {
        const [row] = await db
          .select()
          .from(verificationJobs)
          .where(eq(verificationJobs.sourceJobId, jobId))
          .limit(1);
        return row && row.shadowJobId !== null ? row : null;
      });

      expect(verification.verdict).toBe('PENDING');
      expect(verification.sourceJobId).toBe(jobId);
      expect(verification.sourceAssignmentId).toBe(assignmentId);
      expect(verification.workerId).toBe(sourceWorkerId);
      expect(verification.shadowJobId).toEqual(expect.any(String));
      expect(verification.completedAt).toBeNull();

      const shadowJobId = verification.shadowJobId!;
      redisKeys.push(
        promptHoldKey(shadowJobId),
        verificationPromptKey(jobId),
      );

      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(shadow?.purpose).toBe('verification');
      expect(shadow?.verificationOfJobId).toBe(jobId);
      expect([
        'PENDING',
        'RESERVED',
        'ASSIGNED',
        'READY',
        'STREAMING',
      ]).toContain(shadow?.status);

      const shadowAssignments = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, shadowJobId));
      expect(shadowAssignments).toHaveLength(1);
      expect(shadowAssignments[0]?.workerId).toBe(shadowWorkerId);
      expect(shadowAssignments[0]?.workerId).not.toBe(sourceWorkerId);

      // Exactly one shadow for the source job, and no credits moved.
      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(
          and(
            eq(inferenceJobs.userId, scenario.userId),
            eq(inferenceJobs.purpose, 'verification'),
          ),
        );
      expect(shadowRows).toEqual([{ id: shadowJobId }]);
      const transactions = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(eq(creditTransactions.referenceId, shadowJobId));
      expect(transactions).toHaveLength(0);

      // Both prompt holds exist before the worker can accept the shadow. The
      // backup is ciphertext at rest, bound to the source job id.
      expect(await readPromptHold(shadowJobId)).toBe(SOURCE_PROMPT);
      const redis = await getRedis();
      const backup = await redis.get(verificationPromptKey(jobId));
      expect(backup).toMatch(/^v1:/);
      expect(backup).not.toBe(SOURCE_PROMPT);
      expect(await readVerificationPrompt(jobId)).toBe(SOURCE_PROMPT);

      // The simulated worker re-executes the same prompt and agrees, so the
      // coordinator records MATCH and clears every verification artefact.
      const shadowAssignmentId = shadowAssignments[0]!.id;
      redisKeys.push(tokensKey(shadowAssignmentId));
      await streamShadowOutput(
        shadowAssignmentId,
        LONG_ENOUGH_OUTPUT.split(' '),
      );
      await pending;

      const [completed] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(completed?.verdict).toBe('MATCH');
      expect(completed?.agreement).toBe(1);
      expect(completed?.completedAt).not.toBeNull();
      expect(await readPromptHold(shadowJobId)).toBeNull();
      expect(await redis.get(verificationPromptKey(jobId))).toBeNull();
      expect(await redis.xLastEntry(tokensKey(shadowAssignmentId))).toBeNull();

      // R-C1-4: the completed shadow earns compute for the shadow worker; the
      // source worker's compute counter is untouched.
      expect(
        (await reputationRow(shadowWorkerId))?.verifiedComputeUnits,
      ).toBe(LONG_ENOUGH_OUTPUT.split(' ').length);
      expect(
        (await reputationRow(sourceWorkerId))?.verifiedComputeUnits ?? 0,
      ).toBe(0);

      await awaitVerificationIdle();
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('does nothing at a zero sample rate', async () => {
    process.env[SAMPLE_ENV] = '0';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);

      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips a plan with more than one stage', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 2,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);

      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips output below the eight-token floor', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      const { jobId } = await seedCompletedSource(scenario);
      const shortOutput = 'too short';
      expect(estimateTokens(shortOutput)).toBeLessThan(8);

      await onJobCompleted(completedArgs(scenario, jobId, shortOutput));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);
    } finally {
      await scenario.cleanup();
    }
  });

  it('skips a source worker that advertised no backend', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    try {
      // Design §5.2 gate: capability backends alone are not enough; the exact
      // `backend_capabilities.backend` field must be advertised.
      await Promise.all(
        scenario.workerIds.map((workerId) =>
          db
            .update(hardwareProfiles)
            .set({
              backendCapabilities: {
                models: [scenario.modelKey],
                backends: ['llama.cpp'],
              },
            })
            .where(eq(hardwareProfiles.workerId, workerId)),
        ),
      );

      const { jobId } = await seedCompletedSource(scenario);
      const redis = await getRedis();
      await onJobCompleted(completedArgs(scenario, jobId));

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);

      // The gate precedes the prompt-hold writes, so even the backup key for
      // the source cannot exist.
      expect(await redis.get(verificationPromptKey(jobId))).toBeNull();
    } finally {
      await scenario.cleanup();
    }
  });

  it('writes no verification row when shadow preparation fails before insertion', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));

      const { jobId } = await seedCompletedSource(scenario);
      redisKeys.push(verificationPromptKey(jobId));

      // An unknown model makes `loadJobContextForPlan` throw before the shadow
      // inference_jobs insert, so the existence check finds nothing and
      // R-C1-10 records no verification row.
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          onJobCompleted({
            ...completedArgs(scenario, jobId),
            modelId: randomUUID(),
          }),
        ).resolves.toBeUndefined();
      } finally {
        logged.mockRestore();
      }

      const rows = await db
        .select({ id: verificationJobs.id })
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(0);

      const shadowRows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(eq(inferenceJobs.verificationOfJobId, jobId));
      expect(shadowRows).toHaveLength(0);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  });

  it('records NO_WORKER when shadow dispatch fails after insertion', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      const sourceWorkerId = scenario.workerIds[0]!;
      const otherWorkerId = scenario.workerIds[1]!;
      // The only alternative worker advertises a different build, so the
      // backend/build pin rejects it and dispatch fails after the shadow row
      // was inserted (R-C1-10).
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
            llamacppBuild: 'build-a',
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
            backend: 'llamacpp',
            llamacppBuild: 'build-b',
          },
        })
        .where(eq(hardwareProfiles.workerId, otherWorkerId));

      const { jobId } = await seedCompletedSource(scenario);

      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      let logCalls: unknown[] = [];
      try {
        await expect(
          onJobCompleted(completedArgs(scenario, jobId)),
        ).resolves.toBeUndefined();
      } finally {
        logCalls = logged.mock.calls.map((call) => call[0]);
        logged.mockRestore();
      }
      expect(logCalls).toContain(
        JSON.stringify({ jobId, event: 'verification_failed' }),
      );

      const rows = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(1);
      const verification = rows[0]!;
      expect(verification.verdict).toBe('INCONCLUSIVE');
      expect(verification.reason).toBe('NO_WORKER');
      expect(verification.workerId).toBe(sourceWorkerId);
      expect(verification.completedAt).not.toBeNull();

      const shadowJobId = verification.shadowJobId!;
      redisKeys.push(promptHoldKey(shadowJobId), verificationPromptKey(jobId));
      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(shadow?.purpose).toBe('verification');
      expect(shadow?.status).toBe('FAILED');
      expect(shadow?.failureCode).toBe('NO_CAPACITY');

      // The verdict path deletes both prompt keys.
      expect(await readPromptHold(shadowJobId)).toBeNull();
      expect(
        await (await getRedis()).get(verificationPromptKey(jobId)),
      ).toBeNull();
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('records MISMATCH and quarantines a worker whose shadow disagrees', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const sourceWorkerId = scenario.workerIds[0]!;
      // Two prior disagreements put this verdict one short of quarantine.
      await db.insert(workerReputation).values({
        workerId: sourceWorkerId,
        verificationMismatches: 2,
      });

      const sourceOutput =
        'alpha bravo charlie delta echo foxtrot golf hotel india juliet';
      const garbageOutput =
        'kilo lima mike november oscar papa quebec romeo sierra tango';

      const started = await startVerification(scenario, sourceOutput);
      redisKeys.push(
        promptHoldKey(started.shadowJobId),
        verificationPromptKey(started.sourceJobId),
        tokensKey(started.shadowAssignmentId),
      );
      expect(started.verification.verdict).toBe('PENDING');

      await streamShadowOutput(
        started.shadowAssignmentId,
        garbageOutput.split(' '),
      );
      await started.pending;

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, started.sourceJobId));
      expect(verification?.verdict).toBe('MISMATCH');
      expect(verification?.reason).toBeNull();
      expect(verification?.agreement).toBe(0);
      expect(verification?.tokenCountRatio).toBe(1);
      expect(verification?.completedAt).not.toBeNull();

      const reputation = await reputationRow(sourceWorkerId);
      expect(reputation?.verificationMismatches).toBe(3);
      expect(reputation?.quarantinedAt).not.toBeNull();
      expect(reputation?.quarantineReason).toBe('VERIFICATION_MISMATCH');

      // R-C1-4: the shadow worker earns the shadow's 10 output tokens; the
      // penalised source worker's compute counter stays untouched.
      expect(
        (await reputationRow(scenario.workerIds[1]!))?.verifiedComputeUnits,
      ).toBe(garbageOutput.split(' ').length);
      expect(reputation?.verifiedComputeUnits ?? 0).toBe(0);

      // Verdict cleanup removes the shadow token stream and both prompt keys.
      const redis = await getRedis();
      expect(await readPromptHold(started.shadowJobId)).toBeNull();
      expect(await redis.get(verificationPromptKey(started.sourceJobId))).toBe(
        null,
      );
      expect(
        await redis.xLastEntry(tokensKey(started.shadowAssignmentId)),
      ).toBeNull();
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('records SHADOW_FAILED when the shadow job fails', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const sourceWorkerId = scenario.workerIds[0]!;
      const started = await startVerification(scenario);
      redisKeys.push(
        promptHoldKey(started.shadowJobId),
        verificationPromptKey(started.sourceJobId),
        tokensKey(started.shadowAssignmentId),
      );

      // A gap in the worker's chunk indices fails the shadow executor, which
      // finalises the job FAILED without a NO_CAPACITY dispatch code.
      await appendTokenChunks(started.shadowAssignmentId, [
        { token: 'out-of-order', index: 5 },
      ]);
      await started.pending;

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, started.sourceJobId));
      expect(verification?.verdict).toBe('INCONCLUSIVE');
      expect(verification?.reason).toBe('SHADOW_FAILED');
      expect(verification?.completedAt).not.toBeNull();

      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, started.shadowJobId));
      expect(shadow?.status).toBe('FAILED');

      const reputation = await reputationRow(sourceWorkerId);
      expect(reputation?.verificationMatches).toBe(0);
      expect(reputation?.verificationMismatches).toBe(0);
      expect(reputation?.quarantinedAt).toBeNull();

      // A failed shadow never awards compute to its worker.
      expect(
        (await reputationRow(scenario.workerIds[1]!))?.verifiedComputeUnits ??
          0,
      ).toBe(0);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('records NON_DETERMINISTIC_BACKEND when the source capability is missing', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const sourceWorkerId = scenario.workerIds[0]!;
      const started = await startVerification(scenario);
      redisKeys.push(
        promptHoldKey(started.shadowJobId),
        verificationPromptKey(started.sourceJobId),
        tokensKey(started.shadowAssignmentId),
      );

      // The source worker re-registers without a backend before the verdict:
      // a missing capability must never penalise it, even on disagreement.
      await db
        .update(hardwareProfiles)
        .set({
          backendCapabilities: {
            models: [scenario.modelKey],
            backends: ['llama.cpp'],
          },
        })
        .where(eq(hardwareProfiles.workerId, sourceWorkerId));

      await streamShadowOutput(
        started.shadowAssignmentId,
        LONG_ENOUGH_OUTPUT.split(' '),
      );
      await started.pending;

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, started.sourceJobId));
      expect(verification?.verdict).toBe('INCONCLUSIVE');
      expect(verification?.reason).toBe('NON_DETERMINISTIC_BACKEND');
      expect(verification?.agreement).toBeNull();
      expect(verification?.tokenCountRatio).toBeNull();
      expect(verification?.completedAt).not.toBeNull();

      const reputation = await reputationRow(sourceWorkerId);
      expect(reputation?.verificationMatches).toBe(0);
      expect(reputation?.verificationMismatches).toBe(0);
      expect(reputation?.quarantinedAt).toBeNull();

      // A completed shadow still earns compute on an INCONCLUSIVE verdict.
      expect(
        (await reputationRow(scenario.workerIds[1]!))?.verifiedComputeUnits,
      ).toBe(LONG_ENOUGH_OUTPUT.split(' ').length);
      expect(reputation?.verifiedComputeUnits ?? 0).toBe(0);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('is harmless when the same source job completes twice', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const shadowWorkerId = scenario.workerIds[1]!;
      const { jobId } = await seedCompletedSource(scenario);
      const args = completedArgs(scenario, jobId);

      const first = onJobCompleted(args);
      const second = onJobCompleted(args);

      const verification = await waitFor(async () => {
        const [row] = await db
          .select()
          .from(verificationJobs)
          .where(eq(verificationJobs.sourceJobId, jobId))
          .limit(1);
        return row && row.shadowJobId !== null ? row : null;
      });
      const shadowJobId = verification.shadowJobId;
      expect(shadowJobId).toEqual(expect.any(String));

      const [shadowAssignment] = await db
        .select({ id: jobAssignments.id })
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, shadowJobId!))
        .limit(1);
      if (!shadowAssignment) {
        throw new Error('shadow assignment missing');
      }
      redisKeys.push(
        promptHoldKey(shadowJobId!),
        verificationPromptKey(jobId),
        tokensKey(shadowAssignment.id),
      );

      await streamShadowOutput(
        shadowAssignment.id,
        LONG_ENOUGH_OUTPUT.split(' '),
      );
      await Promise.all([first, second]);

      const rows = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, jobId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.verdict).toBe('MATCH');

      const shadows = await db
        .select({ id: inferenceJobs.id })
        .from(inferenceJobs)
        .where(
          and(
            eq(inferenceJobs.userId, scenario.userId),
            eq(inferenceJobs.purpose, 'verification'),
          ),
        );
      expect(shadows).toEqual([{ id: shadowJobId }]);

      const shadowReputation = await reputationRow(shadowWorkerId);
      expect(shadowReputation?.verifiedComputeUnits).toBe(
        LONG_ENOUGH_OUTPUT.split(' ').length,
      );
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('finalizes a shadow whose assignment the worker already completed', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const sourceWorkerId = scenario.workerIds[0]!;
      const shadowWorkerId = scenario.workerIds[1]!;
      const sourceOutput =
        'alpha bravo charlie delta echo foxtrot golf hotel india juliet';
      const { jobId: sourceJobId } = await seedCompletedSource(scenario);

      const shadowJobId = randomUUID();
      const submitted = await submitPreparedJob({
        jobId: shadowJobId,
        userId: scenario.userId,
        modelId: scenario.modelId,
        planId: scenario.planId,
        prompt: SOURCE_PROMPT,
        maxOutputTokens: 64,
        purpose: 'verification',
        verificationOfJobId: sourceJobId,
        excludeWorkerIds: [sourceWorkerId],
        requireBackend: 'llamacpp',
        requireLlamacppBuild: 'test-build',
      });
      scenario.trackJob(shadowJobId);
      await db.insert(verificationJobs).values({
        id: randomUUID(),
        sourceJobId,
        shadowJobId,
        workerId: sourceWorkerId,
        verdict: 'PENDING',
      });

      const [shadowAssignment] = submitted.assignments;
      if (!shadowAssignment) {
        throw new Error('shadow assignment missing');
      }
      redisKeys.push(tokensKey(shadowAssignment.id));

      // The real worker streams output and calls `/complete` before the
      // coordinator's executeJob subscribes. prepareExecution must tolerate
      // the COMPLETED assignment instead of throwing ASSIGNMENT_NOT_READY.
      await streamShadowOutput(
        shadowAssignment.id,
        sourceOutput.split(' '),
      );
      await db
        .update(jobAssignments)
        .set({ status: 'COMPLETED', releasedAt: new Date() })
        .where(eq(jobAssignments.id, shadowAssignment.id));

      await resolveVerification({
        sourceJobId,
        sourceOutput,
        sourceWorkerId,
        shadowJobId,
        submitted,
      });

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, sourceJobId));
      expect(verification?.verdict).toBe('MATCH');
      expect(verification?.reason).toBeNull();
      expect(verification?.completedAt).not.toBeNull();

      const [shadow] = await db
        .select()
        .from(inferenceJobs)
        .where(eq(inferenceJobs.id, shadowJobId));
      expect(shadow?.status).toBe('COMPLETED');
      const usage = shadow?.usageMetrics as Record<string, unknown> | null;
      expect(usage?.outputTokens).toBe(sourceOutput.split(' ').length);

      expect((await reputationRow(shadowWorkerId))?.verifiedComputeUnits).toBe(
        sourceOutput.split(' ').length,
      );
      expect(
        (await reputationRow(sourceWorkerId))?.verifiedComputeUnits ?? 0,
      ).toBe(0);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);

  it('ignores token chunks appended after the EOF sentinel', async () => {
    process.env[SAMPLE_ENV] = '1';
    const scenario = await createJobsScenario({
      workerCount: 2,
      stageCount: 1,
    });
    const redisKeys: string[] = [];
    try {
      await advertiseBackend(scenario, 'llamacpp');
      const sourceOutput =
        'alpha bravo charlie delta echo foxtrot golf hotel india juliet';
      const started = await startVerification(scenario, sourceOutput);
      redisKeys.push(
        promptHoldKey(started.shadowJobId),
        verificationPromptKey(started.sourceJobId),
        tokensKey(started.shadowAssignmentId),
      );

      const words = sourceOutput.split(' ');
      await appendTokenChunks(
        started.shadowAssignmentId,
        words.map((token, index) => ({ token, index })),
      );
      await appendTokenChunks(started.shadowAssignmentId, [
        { token: STREAM_EOF, index: words.length },
      ]);
      // A broken worker keeps streaming after EOF. executeJob stops at the
      // sentinel, and the comparison reader must truncate there too, or these
      // extra words would make an identical output look like a mismatch.
      const afterEof = Array.from({ length: 10 }, (_, index) => `late${index}`);
      await appendTokenChunks(
        started.shadowAssignmentId,
        afterEof.map((token, index) => ({
          token,
          index: words.length + 1 + index,
        })),
      );

      await started.pending;

      const [verification] = await db
        .select()
        .from(verificationJobs)
        .where(eq(verificationJobs.sourceJobId, started.sourceJobId));
      expect(verification?.verdict).toBe('MATCH');
      expect(verification?.agreement).toBe(1);
      expect(verification?.tokenCountRatio).toBe(1);
    } finally {
      await deleteKeys(redisKeys);
      await scenario.cleanup();
    }
  }, 20_000);
});
