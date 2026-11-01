import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/db/client.js';
import { STAGE_TIMEOUT_MS } from '../src/jobs/service.js';
import { closeRedis } from '../src/redis/client.js';
import {
  runCancelScenario,
  runDuplicateResultScenario,
  runDuplicateTransitionScenario,
  runFullLifecycleScenario,
  runInsufficientCreditsScenario,
  runLeaseExpiryScenario,
  runMidStreamCancelScenario,
  runNoCapacityScenario,
  runPiiRedactionScenario,
  runRejectReplanScenario,
  runRejectThenExecuteScenario,
  runReplanLimitScenario,
  runStageTimeoutScenario,
} from './helpers/jobsScenario.js';

afterAll(async () => {
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when a suite failed before opening a connection.
  }
});

describe('jobs', () => {
  it('uses the plan Global Constraints 30 s per-stage timeout by default', () => {
    expect(STAGE_TIMEOUT_MS).toBe(30_000);
  });

  it('submits a chat completion through the full lifecycle', async () => {
    const outcome = await runFullLifecycleScenario();

    expect(outcome.httpStatus).toBe(200);
    expect(outcome.response.status).toBe('completed');
    expect(outcome.response.jobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(outcome.response.output).toEqual(expect.any(String));
    expect(
      (outcome.response.output as string).split(/\s+/).length,
    ).toBeGreaterThanOrEqual(5);

    expect(outcome.jobStatus).toBe('COMPLETED');
    expect(outcome.assignmentStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
    expect(outcome.attempts).toEqual([0]);
    expect(outcome.metricsCount).toBeGreaterThanOrEqual(1);

    expect(outcome.transactionTypes).toEqual(
      expect.arrayContaining(['HOLD', 'USAGE', 'HOLD_RELEASE']),
    );
    expect(outcome.reservedUnits).toBe(0);
    expect(outcome.availableUnits).toBe(
      outcome.initialUnits - outcome.outputTokens,
    );
    expect(outcome.outputTokens).toBeGreaterThan(0);
  });

  it('cancels a job via cancelKey and releases the hold', async () => {
    const outcome = await runCancelScenario();

    expect(outcome.errorCode).toBe('CANCELLED');
    expect(outcome.jobStatus).toBe('CANCELLED');
    expect(outcome.assignmentStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.transactionTypes).toContain('HOLD_RELEASE');
    expect(outcome.transactionTypes).not.toContain('USAGE');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('cancels a job mid-stream and keeps the partial tokens private', async () => {
    const outcome = await runMidStreamCancelScenario();

    expect(outcome.errorCode).toBe('CANCELLED');
    expect(outcome.tokensSeen).toBeGreaterThanOrEqual(1);
    expect(outcome.jobStatus).toBe('CANCELLED');
    expect(outcome.assignmentStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.reservedUnits).toBe(0);
  });

  it('releases a rejected assignment and replans with attempt+1', async () => {
    const outcome = await runRejectReplanScenario();

    expect(outcome.status).toBe('completed');
    expect(outcome.output.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(outcome.attempt).toBe(1);
    expect(outcome.attempts).toEqual([0, 1]);
    expect(outcome.oldStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.newStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
    expect(outcome.taskTokenCount).toBe(3);
    expect(outcome.taskClaims).toHaveLength(3);
    expect(new Set(outcome.taskClaims.map((claim) => claim.stageIndex))).toEqual(
      new Set([0, 1, 2]),
    );
    for (const claim of outcome.taskClaims) {
      expect(claim.jobId).toEqual(expect.any(String));
      expect(claim.planId).toEqual(expect.any(String));
    }
  });

  it('auto-replans when execution resumes after a worker reject', async () => {
    const outcome = await runRejectThenExecuteScenario();

    expect(outcome.status).toBe('completed');
    expect(outcome.output.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(outcome.attempts).toEqual([0, 1]);
    expect(outcome.oldStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.newStatuses).toEqual([
      'COMPLETED',
      'COMPLETED',
      'COMPLETED',
    ]);
  });

  it('fails after two replans (worker reject path)', async () => {    const outcome = await runReplanLimitScenario();

    expect(outcome.statuses).toEqual(['READY', 'READY', 'FAILED']);
    expect(outcome.attemptCount).toBe(3);
    expect(outcome.status).toBe('FAILED');
    expect(outcome.failureCode).toBe('WORKER_LOST');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('lease expiry replans then fails after 2 attempts', async () => {
    const outcome = await runLeaseExpiryScenario();

    expect(outcome.attempts).toBe(3);
    expect(outcome.status).toBe('FAILED');
    expect(outcome.failureCode).toBe('LEASE_EXPIRED');
  });

  it('stage timeout fails the job with STAGE_TIMEOUT', async () => {
    const outcome = await runStageTimeoutScenario();

    expect(outcome.errorCode).toBe('STAGE_TIMEOUT');
    expect(outcome.jobStatus).toBe('FAILED');
    expect(outcome.failureCode).toBe('STAGE_TIMEOUT');
    expect(outcome.assignmentStatuses).toContain('FAILED');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('fails closed when no worker is eligible', async () => {
    const outcome = await runNoCapacityScenario();

    expect(outcome.httpStatus).toBe(503);
    expect(outcome.errorCode).toBe('NO_CAPACITY');
    expect(outcome.jobStatus).toBe('FAILED');
    expect(outcome.failureCode).toBe('NO_CAPACITY');
    expect(outcome.reservedUnits).toBe(0);
  });

  it('rejects insufficient credits before creating a job', async () => {
    const outcome = await runInsufficientCreditsScenario();

    expect(outcome.httpStatus).toBe(402);
    expect(outcome.errorCode).toBe('INSUFFICIENT_CREDITS');
    expect(outcome.jobCount).toBe(0);
    expect(outcome.reservedUnits).toBe(0);
  });

  it('redacts email and phone before the executor sees the prompt', async () => {
    const outcome = await runPiiRedactionScenario();

    expect(outcome.prompts.length).toBeGreaterThanOrEqual(1);
    for (const prompt of outcome.prompts) {
      expect(prompt).toContain('[EMAIL_REDACTED]');
      expect(prompt).toContain('[PHONE_REDACTED]');
      expect(prompt).not.toContain('alice@example.com');
      expect(prompt).not.toContain('555');
    }
    expect(outcome.output).toContain('word0');
    expect(outcome.usageJson).not.toContain('alice@example.com');
    expect(outcome.usageJson).not.toContain('555');
    expect(outcome.rowJson).not.toContain('alice@example.com');
    expect(outcome.rowJson).not.toContain('555');
  });

  it('duplicate READY transition is ignored', async () => {
    expect(await runDuplicateTransitionScenario()).toBe('ignored');
  });

  it('duplicate stage result ignored', async () => {
    expect(await runDuplicateResultScenario()).toBe('ignored');
  });
});
