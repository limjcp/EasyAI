import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import { inferenceJobs, workers } from '../src/db/schema.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { hbKey } from '../src/redis/keys.js';
import {
  getE2eAccount,
  runWorkerRejectScenario,
  spawnMockPool,
  submitChatCompletion,
  waitForHealthyWorkers,
  type MockWorkerPool,
} from './helpers/e2e.js';

/**
 * Task 9 end-to-end contract: a real (mock) worker pool enrolls through the
 * worker API, heartbeats stay fresh, and the public OpenAI-compatible gateway
 * completes both non-streaming and SSE jobs. The reject case exercises the
 * Task 4 worker reject endpoint followed by the Task 7 automatic replan.
 *
 * Requires the migrated/seeded Postgres (`m27/r1`) and Redis from compose.
 */

const MODEL = 'm27/r1';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MESSAGES = [{ role: 'user' as const, content: 'hello' }];

let pool: MockWorkerPool | null = null;

async function jobRow(jobId: string) {
  const [row] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  if (!row) {
    throw new Error(`job ${jobId} not found`);
  }
  return row;
}

beforeAll(async () => {
  process.env.VERIFICATION_SAMPLE_RATE = '0';
  pool = await spawnMockPool(3);
  await waitForHealthyWorkers(3);
});

afterAll(async () => {
  try {
    if (pool) {
      await pool.stop();
    }
  } finally {
    try {
      await closeRedis();
      await closeDb();
    } catch {
      // Nothing to close when the suite failed before opening a connection.
    }
  }
});

describe('e2e mock worker pool', () => {
  it('registers three workers with fresh heartbeats', async () => {
    expect(pool).not.toBeNull();
    expect(pool!.workerIds).toHaveLength(3);

    const rows = await db
      .select()
      .from(workers)
      .where(inArray(workers.id, pool!.workerIds));
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.status === 'active')).toBe(true);
    expect(rows.every((row) => row.protocolVersion === '1.0')).toBe(true);
    expect(rows.every((row) => row.lastSeenAt !== null)).toBe(true);

    const redis = await getRedis();
    for (const workerId of pool!.workerIds) {
      const raw = await redis.get(hbKey(workerId));
      expect(raw).not.toBeNull();
      const heartbeat = JSON.parse(raw!) as {
        observedAt: string;
        availableVramMb: number;
      };
      const ageMs = Date.now() - Date.parse(heartbeat.observedAt);
      expect(ageMs).toBeGreaterThanOrEqual(0);
      expect(ageMs).toBeLessThan(15_000);
      expect(heartbeat.availableVramMb).toBeGreaterThan(10_000);
      const ttl = await redis.ttl(hbKey(workerId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30);
    }
  });

  it('completes a non-streaming m27/r1 request and releases the credit hold', async () => {
    const response = await submitChatCompletion(
      { model: MODEL, messages: MESSAGES },
      { stream: false },
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      object: 'chat.completion',
      model: MODEL,
      status: 'completed',
    });
    const usage = response.body.usage as {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    };
    expect(usage.total_tokens).toBeGreaterThan(0);
    expect(usage.total_tokens).toBe(
      usage.prompt_tokens + usage.completion_tokens,
    );
    expect(response.jobId).toMatch(UUID_PATTERN);

    const job = await jobRow(response.jobId!);
    expect(job.status).toBe('COMPLETED');
    expect(job.failureCode).toBeNull();

    const ledger = await getE2eAccount();
    expect(ledger.reservedUnits).toBe(0);
    expect(ledger.transactions.some((entry) => entry.transactionType === 'USAGE')).toBe(
      true,
    );

    const hold = ledger.transactions.find(
      (entry) =>
        entry.referenceId === response.jobId &&
        entry.transactionType === 'HOLD',
    );
    const release = ledger.transactions.find(
      (entry) =>
        entry.referenceId === response.jobId &&
        entry.transactionType === 'HOLD_RELEASE',
    );
    expect(hold).toBeDefined();
    expect(release).toBeDefined();
    expect(release!.amountUnits).toBe(-hold!.amountUnits);

    const balance = ledger.transactions.reduce(
      (sum, entry) => sum + entry.amountUnits,
      0,
    );
    const grant = ledger.transactions.find(
      (entry) => entry.transactionType === 'GRANT',
    );
    expect(grant?.amountUnits).toBe(100_000);
    expect(ledger.availableUnits).toBe(balance);
  });

  it('streams SSE chunks and terminates with [DONE]', async () => {
    const response = await submitChatCompletion(
      { model: MODEL, messages: MESSAGES },
      { stream: true },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/event-stream/);
    expect(response.events.length).toBeGreaterThanOrEqual(6);
    expect(response.events.at(-1)).toBe('data: [DONE]');
    expect(response.done).toBe(true);

    const chunks = response.events.slice(0, -1).map((event) => {
      expect(event.startsWith('data: ')).toBe(true);
      return JSON.parse(event.slice('data: '.length)) as {
        object: string;
        choices: Array<{ delta: { content: string } }>;
      };
    });
    expect(chunks.length).toBeGreaterThanOrEqual(5);
    for (const chunk of chunks) {
      expect(chunk.object).toBe('chat.completion.chunk');
      expect(chunk.choices[0]?.delta.content).toEqual(expect.any(String));
    }

    expect(response.jobId).toMatch(UUID_PATTERN);
    const job = await jobRow(response.jobId!);
    expect(job.status).toBe('COMPLETED');
  });

  it('recovers via replan when one worker rejects its assignment', async () => {
    const outcome = await runWorkerRejectScenario({
      model: MODEL,
      messages: MESSAGES,
    });

    expect(outcome.rejectStatusCode).toBe(200);
    expect(outcome.status).toBe('completed');
    expect(outcome.attempts).toEqual([0, 1]);
    expect(outcome.oldStatuses.every((status) => status === 'RELEASED')).toBe(
      true,
    );
    expect(outcome.newStatuses.every((status) => status === 'COMPLETED')).toBe(
      true,
    );

    const job = await jobRow(outcome.jobId);
    expect(job.status).toBe('COMPLETED');
    expect(job.failureCode).toBeNull();

    const ledger = await getE2eAccount();
    expect(ledger.reservedUnits).toBe(0);
    const heldUnits = ledger.transactions
      .filter((entry) => entry.transactionType === 'HOLD')
      .reduce((sum, entry) => sum - entry.amountUnits, 0);
    const releasedUnits = ledger.transactions
      .filter((entry) => entry.transactionType === 'HOLD_RELEASE')
      .reduce((sum, entry) => sum + entry.amountUnits, 0);
    expect(releasedUnits).toBe(heldUnits);
  });
});
