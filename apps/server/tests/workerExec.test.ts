import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  executionPlans,
  inferenceJobs,
  jobAssignments,
  models,
  users,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { readPromptHold, writePromptHold } from '../src/jobs/promptHold.js';
import { STREAM_EOF, readTokenStream } from '../src/jobs/tokenStream.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { promptHoldKey, tokensKey } from '../src/redis/keys.js';

/**
 * Worker execution endpoint tests (Task 2). They expect a migrated Postgres and
 * the docker-compose Redis exactly like the worker/scheduler suites. Prompt
 * text never leaves the ephemeral hold in these tests either: assertions
 * compare it in memory only.
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;

const workerIds: string[] = [];
const userIds: string[] = [];
const modelIds: string[] = [];
const planIds: string[] = [];
const jobIds: string[] = [];
const assignmentIds: string[] = [];

let sequence = 0;

function nextLabel(prefix: string): string {
  sequence += 1;
  return `${prefix}-${runId}-${sequence}`;
}

interface RegisteredWorker {
  workerId: string;
  sessionToken: string;
}

async function registerWorker(
  app: ReturnType<typeof buildApp>,
): Promise<RegisteredWorker> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    payload: {
      protocolVersion: '1.0',
      devicePublicKey: `ed25519:${nextLabel('worker')}`,
      enrollToken: nextLabel('seed-enroll'),
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  }
  const body = res.json();
  workerIds.push(body.workerId);
  return { workerId: body.workerId, sessionToken: body.sessionToken };
}

async function createJob(maxOutputTokens: number | null = null): Promise<{
  jobId: string;
  planId: string;
}> {
  const [owner] = await db
    .insert(users)
    .values({ email: `${nextLabel('owner')}@example.test` })
    .returning();
  userIds.push(owner!.id);

  const [model] = await db
    .insert(models)
    .values({
      modelKey: nextLabel('model'),
      revision: 'r1',
      architecture: 'test',
    })
    .returning();
  modelIds.push(model!.id);

  const [plan] = await db
    .insert(executionPlans)
    .values({
      modelId: model!.id,
      modelRevision: 'r1',
      planHash: nextLabel('hash'),
      planJson: {},
    })
    .returning();
  planIds.push(plan!.id);

  const [job] = await db
    .insert(inferenceJobs)
    .values({
      userId: owner!.id,
      modelId: model!.id,
      maxOutputTokens,
    })
    .returning();
  jobIds.push(job!.id);

  return { jobId: job!.id, planId: plan!.id };
}

async function createAssignment(input: {
  jobId: string;
  planId: string;
  workerId: string;
  status?: string;
  stageIndex?: number;
  attempt?: number;
  acceptedAt?: Date | null;
}): Promise<string> {
  const [assignment] = await db
    .insert(jobAssignments)
    .values({
      jobId: input.jobId,
      workerId: input.workerId,
      executionPlanId: input.planId,
      stageIndex: input.stageIndex ?? 0,
      attempt: input.attempt ?? 0,
      status: input.status ?? 'ASSIGNED',
      acceptedAt: input.acceptedAt ?? null,
    })
    .returning();
  assignmentIds.push(assignment!.id);
  return assignment!.id;
}

function auth(worker: RegisteredWorker): Record<string, string> {
  return { authorization: `Bearer ${worker.sessionToken}` };
}

afterAll(async () => {
  try {
    if (workerIds.length > 0) {
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, workerIds));
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.workerId, workerIds));
    } else if (assignmentIds.length > 0) {
      await db
        .delete(jobAssignments)
        .where(inArray(jobAssignments.id, assignmentIds));
    }
    if (jobIds.length > 0) {
      await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobIds));
    }
    if (planIds.length > 0) {
      await db.delete(executionPlans).where(inArray(executionPlans.id, planIds));
    }
    if (modelIds.length > 0) {
      await db.delete(models).where(inArray(models.id, modelIds));
    }
    if (workerIds.length > 0) {
      await db.delete(workers).where(inArray(workers.id, workerIds));
    }
    if (userIds.length > 0) {
      await db.delete(users).where(inArray(users.id, userIds));
    }

    const redis = await getRedis();
    await Promise.all(
      assignmentIds.map((assignmentId) => redis.del(tokensKey(assignmentId))),
    );
    await Promise.all(jobIds.map((jobId) => redis.del(promptHoldKey(jobId))));
  } finally {
    await closeRedis();
    await closeDb();
  }
});

describe('worker execution endpoints', () => {
  it('accept → tokens → complete round-trip', async () => {
    const app = buildApp();
    try {
      const worker = await registerWorker(app);
      const { jobId, planId } = await createJob();
      // Production shape: scheduleAndReserve dispatches READY rows with
      // accepted_at already set (service.ts:1024-1035).
      const dispatchedAt = new Date();
      const assignmentId = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'READY',
        acceptedAt: dispatchedAt,
      });
      const prompt = `hold-only prompt ${runId}`;
      await writePromptHold(jobId, prompt, 120);
      expect(await readPromptHold(jobId)).toBe(prompt);

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: auth(worker),
      });
      expect(poll.statusCode).toBe(200);
      expect(poll.headers['x-request-id']).toEqual(expect.any(String));
      expect(poll.json()).toEqual({
        assignments: [
          { assignmentId, jobId, stageIndex: 0, attempt: 0 },
        ],
      });

      const accept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: auth(worker),
      });
      expect(accept.statusCode).toBe(200);
      expect(accept.json()).toEqual({
        assignmentId,
        jobId,
        prompt,
        // inference_jobs.max_output_tokens is null for this job.
        maxTokens: 512,
      });

      const [acceptedRow] = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.id, assignmentId));
      expect(acceptedRow?.status).toBe('ACCEPTED');
      expect(acceptedRow?.acceptedAt?.getTime()).toBeGreaterThanOrEqual(
        dispatchedAt.getTime(),
      );

      const secondAccept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: auth(worker),
      });
      expect(secondAccept.statusCode).toBe(409);
      expect(secondAccept.json()).toEqual({
        error: { code: 'ASSIGNMENT_NOT_READY' },
      });

      const overCap = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/tokens`,
        headers: auth(worker),
        payload: {
          chunks: Array.from({ length: 129 }, (_value, index) => ({
            token: 'x',
            index,
          })),
        },
      });
      expect(overCap.statusCode).toBe(413);
      expect(overCap.json()).toMatchObject({ error: { code: expect.any(String) } });

      const gap = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/tokens`,
        headers: auth(worker),
        payload: { chunks: [{ token: 'gap', index: 1 }] },
      });
      expect(gap.statusCode).toBe(409);
      expect(gap.json()).toEqual({ error: { code: 'INVALID_CHUNKS' } });

      const tokens = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/tokens`,
        headers: auth(worker),
        payload: {
          chunks: [
            { token: 'Hello', index: 0 },
            { token: ' from', index: 1 },
            { token: ' worker', index: 2 },
          ],
        },
      });
      expect(tokens.statusCode).toBe(200);
      expect(tokens.json()).toEqual({ accepted: 3 });

      const complete = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/complete`,
        headers: { ...auth(worker), 'x-request-id': `complete-${runId}` },
      });
      expect(complete.statusCode).toBe(200);
      expect(complete.headers['x-request-id']).toBe(`complete-${runId}`);
      expect(complete.json()).toEqual({ ok: true });

      const [row] = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.id, assignmentId));
      expect(row?.status).toBe('COMPLETED');
      expect(row?.releasedAt).toBeInstanceOf(Date);

      const readNext = async (lastId: string) => {
        const entry = await readTokenStream(assignmentId, lastId, 100);
        expect(entry).not.toBeNull();
        return entry!;
      };
      const first = await readNext('0');
      const second = await readNext(first.id);
      const third = await readNext(second.id);
      expect([first.chunk, second.chunk, third.chunk]).toEqual([
        { token: 'Hello', index: 0 },
        { token: ' from', index: 1 },
        { token: ' worker', index: 2 },
      ]);
      // Completion appends the imported terminator at the next contiguous
      // index so StreamTokenExecutor validates it like any other entry.
      const eof = await readNext(third.id);
      expect(eof.chunk).toEqual({ token: STREAM_EOF, index: 3 });

      const secondComplete = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/complete`,
        headers: auth(worker),
      });
      expect(secondComplete.statusCode).toBe(409);
      expect(secondComplete.json()).toEqual({
        error: { code: 'ASSIGNMENT_NOT_READY' },
      });
    } finally {
      await app.close();
    }
  });

  it('accepts once the hold lands inside the submit → hold grace window', async () => {
    const app = buildApp();
    try {
      const worker = await registerWorker(app);
      const { jobId, planId } = await createJob();
      const assignmentId = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'READY',
        acceptedAt: new Date(),
      });
      const prompt = `late hold ${runId}`;

      // Reproduce the gateway's submit → hold-write window: the accept request
      // reaches the route before the hold exists, and the hold is written while
      // the route is inside its grace wait.
      let writeError: unknown = null;
      const lateWrite = new Promise<void>((resolve) => {
        setTimeout(() => {
          writePromptHold(jobId, prompt, 120).then(
            () => resolve(),
            (error: unknown) => {
              writeError = error;
              resolve();
            },
          );
        }, 100);
      });

      const accept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: auth(worker),
      });
      await lateWrite;
      if (writeError) {
        throw writeError;
      }

      expect(accept.statusCode).toBe(200);
      expect(accept.json()).toEqual({
        assignmentId,
        jobId,
        prompt,
        maxTokens: 512,
      });

      const [row] = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.id, assignmentId));
      expect(row?.status).toBe('ACCEPTED');
    } finally {
      await app.close();
    }
  });

  it('returns the job max-output-tokens value on accept when present', async () => {
    const app = buildApp();
    try {
      const worker = await registerWorker(app);
      const { jobId, planId } = await createJob(1024);
      const assignmentId = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'READY',
        acceptedAt: new Date(),
      });
      await writePromptHold(jobId, 'another redacted prompt', 120);

      const accept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: auth(worker),
      });
      expect(accept.statusCode).toBe(200);
      expect(accept.json()).toMatchObject({ maxTokens: 1024 });
    } finally {
      await app.close();
    }
  });

  it('leaves a production READY assignment unmutated when the prompt hold is missing', async () => {
    const app = buildApp();
    try {
      const worker = await registerWorker(app);
      const { jobId, planId } = await createJob();
      const dispatchedAt = new Date();
      const assignmentId = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'READY',
        acceptedAt: dispatchedAt,
      });
      // No writePromptHold: the hold expired or was never written.
      const startedAt = Date.now();
      const accept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: auth(worker),
      });
      const elapsedMs = Date.now() - startedAt;

      // Missing hold still fails closed with the identical 409 code (and does
      // not hang in the grace wait).
      expect(accept.statusCode).toBe(409);
      expect(accept.json()).toEqual({
        error: { code: 'ASSIGNMENT_NOT_READY' },
      });
      expect(elapsedMs).toBeLessThan(5_000);

      const [row] = await db
        .select()
        .from(jobAssignments)
        .where(eq(jobAssignments.id, assignmentId));
      // The pre-mutation hold check must not leave the row ACCEPTED.
      expect(row?.status).toBe('READY');
      expect(row?.acceptedAt?.getTime()).toBe(dispatchedAt.getTime());
    } finally {
      await app.close();
    }
  });

  it('polls only this worker’s claimable assignments from the current attempt', async () => {
    const app = buildApp();
    try {
      const worker = await registerWorker(app);
      const other = await registerWorker(app);

      const { jobId, planId } = await createJob();
      // Stale attempt 0 must not be offered while attempt 1 is current.
      await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'ASSIGNED',
        attempt: 0,
      });
      const current = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'ACCEPTED',
        attempt: 1,
      });
      // Rejected rows are not claimable.
      const rejected = await createAssignment({
        jobId,
        planId,
        workerId: worker.workerId,
        status: 'REJECTED',
        attempt: 1,
        stageIndex: 1,
      });
      // Another worker's assignment never leaks into the response.
      const foreign = await createAssignment({
        jobId,
        planId,
        workerId: other.workerId,
        status: 'READY',
        attempt: 1,
        stageIndex: 2,
      });

      const poll = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
        headers: auth(worker),
      });
      expect(poll.statusCode).toBe(200);
      const polled = poll.json().assignments as Array<{ assignmentId: string }>;
      expect(polled.map((row) => row.assignmentId)).toEqual([current]);
      expect(polled.map((row) => row.assignmentId)).not.toContain(rejected);
      expect(polled.map((row) => row.assignmentId)).not.toContain(foreign);

      const foreignAccept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${foreign}/accept`,
        headers: auth(worker),
      });
      expect(foreignAccept.statusCode).toBe(404);

      const unknown = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${randomUUID()}/accept`,
        headers: auth(worker),
      });
      expect(unknown.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('requires a worker session for every execution route', async () => {
    const app = buildApp();
    try {
      const unauthenticated = await app.inject({
        method: 'GET',
        url: '/v1/worker/assignments',
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({
        error: { code: 'UNAUTHORIZED' },
      });
    } finally {
      await app.close();
    }
  });
});
