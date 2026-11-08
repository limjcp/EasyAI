import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { pino, symbols as pinoSymbols } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { mintSessionToken } from '../src/auth/workerAuth.js';
import { loadConfig } from '../src/config.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { jobAssignments } from '../src/db/schema.js';
import { loggerOptions } from '../src/logger.js';
import {
  decryptPrompt,
  encryptPrompt,
  promptCipherReady,
} from '../src/jobs/promptCipher.js';
import { readPromptHold, writePromptHold } from '../src/jobs/promptHold.js';
import {
  closeRedis,
  getRedis,
  type RedisStore,
} from '../src/redis/client.js';
import { promptHoldKey, tokensKey } from '../src/redis/keys.js';
import { createJobsScenario } from './helpers/jobsScenario.js';

/**
 * Prompt privacy (trust-verification slice, C1 Task 7).
 *
 * The prompt is execution payload: it must be ciphertext in every Redis hold,
 * absent from every Postgres column, absent from logs, and its token stream
 * must not outlive the job. The worker below is simulated through the real
 * worker HTTP routes (minted session token), so the production
 * reserve → accept → tokens → complete path is exercised end to end.
 */

const PROMPT_KEY_ENV = 'PROMPT_ENCRYPTION_KEY';
/** Deterministic 32-byte AES key for this suite. */
const TEST_PROMPT_KEY = Buffer.alloc(32, 3).toString('base64');
const WORKER_MODE_ENV = 'WORKER_EXECUTED_JOBS';
const SAMPLE_ENV = 'VERIFICATION_SAMPLE_RATE';

let previousPromptKey: string | undefined;
let previousWorkerMode: string | undefined;
let previousSampleEnv: string | undefined;

beforeAll(() => {
  previousPromptKey = process.env[PROMPT_KEY_ENV];
  process.env[PROMPT_KEY_ENV] = TEST_PROMPT_KEY;
  previousWorkerMode = process.env[WORKER_MODE_ENV];
  process.env[WORKER_MODE_ENV] = 'true';
  // Detached verification would delete the same keys and race the assertions.
  previousSampleEnv = process.env[SAMPLE_ENV];
  process.env[SAMPLE_ENV] = '0';
});

afterAll(async () => {
  restoreEnv(PROMPT_KEY_ENV, previousPromptKey);
  restoreEnv(WORKER_MODE_ENV, previousWorkerMode);
  restoreEnv(SAMPLE_ENV, previousSampleEnv);
  try {
    await closeRedis();
    await closeDb();
  } catch {
    // Nothing to close when the suite failed before opening a connection.
  }
});

function restoreEnv(name: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previous;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll a fixture until it produces a value or the timeout expires. */
async function waitFor<T>(
  read: () => Promise<T | null>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(25);
  }
}

/**
 * Exhaustive Postgres check: every text-shaped column of every base table in
 * the current schema is searched for `needle`.
 */
async function markerInPostgres(needle: string): Promise<string | null> {
  const columns = await pool.query<{
    table_name: string;
    column_name: string;
  }>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = current_schema()
        AND t.table_type = 'BASE TABLE'
        AND c.data_type IN
          ('character varying', 'text', 'character', 'json', 'jsonb', 'uuid')`,
  );
  const byTable = new Map<string, string[]>();
  for (const column of columns.rows) {
    const existing = byTable.get(column.table_name) ?? [];
    existing.push(column.column_name);
    byTable.set(column.table_name, existing);
  }
  for (const [table, names] of byTable) {
    const predicates = names
      .map((name) => `"${name.replace(/"/gu, '""')}"::text LIKE $1`)
      .join(' OR ');
    const result = await pool.query(
      `SELECT 1 FROM "${table.replace(/"/gu, '""')}" WHERE ${predicates} LIMIT 1`,
      [`%${needle}%`],
    );
    if ((result.rowCount ?? 0) > 0) {
      return table;
    }
  }
  return null;
}

/** Every Redis key whose string value contains `needle` (streams skipped). */
async function keysContaining(
  redis: RedisStore,
  needle: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const key of await redis.scanKeys('*')) {
    try {
      const value = await redis.get(key);
      if (value !== null && value.includes(needle)) {
        found.push(key);
      }
    } catch {
      // Streams and other non-string types reject GET; they never hold the
      // prompt, and the token streams are asserted separately.
    }
  }
  return found;
}

describe('prompt cipher', () => {
  it('round-trips a prompt bound to its job id', () => {
    const jobId = randomUUID();
    const ciphertext = encryptPrompt('secret prompt 🚀', jobId);
    expect(ciphertext).toMatch(/^v1:/);
    expect(ciphertext).not.toContain('secret prompt');
    expect(decryptPrompt(ciphertext, jobId)).toBe('secret prompt 🚀');
  });

  it('fails authentication when the ciphertext moves to another job id', () => {
    const ciphertext = encryptPrompt('bound prompt', randomUUID());
    expect(() => decryptPrompt(ciphertext, randomUUID())).toThrow(
      /decryption failed/,
    );
  });

  it('throws on malformed values', () => {
    const jobId = randomUUID();
    for (const value of ['', 'plain text', 'v1:only:three', 'v2:a:b:c']) {
      expect(() => decryptPrompt(value, jobId)).toThrow(/malformed/);
    }
    // Right shape, wrong IV/tag lengths.
    expect(() => decryptPrompt('v1:AAAA:AAAA:AAAA', jobId)).toThrow(
      /malformed/,
    );
  });

  it('encrypts new holds, decrypts them, and passes legacy plaintext through', async () => {
    const redis = await getRedis();
    const legacyJob = randomUUID();
    const encryptedJob = randomUUID();
    try {
      await redis.setWithTtl(promptHoldKey(legacyJob), 'legacy prompt', 30);
      expect(await readPromptHold(legacyJob)).toBe('legacy prompt');

      await writePromptHold(encryptedJob, 'new prompt', 30);
      const raw = await redis.get(promptHoldKey(encryptedJob));
      expect(raw).toMatch(/^v1:/);
      expect(raw).not.toContain('new prompt');
      expect(await readPromptHold(encryptedJob)).toBe('new prompt');
    } finally {
      await redis.del(promptHoldKey(legacyJob));
      await redis.del(promptHoldKey(encryptedJob));
    }
  });

  it('reports readiness from the configured key', () => {
    const previous = process.env[PROMPT_KEY_ENV];
    try {
      delete process.env[PROMPT_KEY_ENV];
      expect(promptCipherReady()).toBe(false);
      process.env[PROMPT_KEY_ENV] = TEST_PROMPT_KEY;
      expect(promptCipherReady()).toBe(true);
      process.env[PROMPT_KEY_ENV] = 'not-a-valid-key';
      expect(() => promptCipherReady()).toThrow(/PROMPT_ENCRYPTION_KEY/);
    } finally {
      restoreEnv(PROMPT_KEY_ENV, previous);
    }
  });
});

describe('log hygiene', () => {
  it('redacts prompts, tokens, and chunks in nested log fields', () => {
    const lines: string[] = [];
    const logger = pino(loggerOptions, {
      write(chunk: string): void {
        lines.push(chunk);
      },
    });
    const secrets = [
      'root-prompt',
      'root-message',
      'error-prompt',
      'error-message',
      'body-prompt',
      'body-message',
      'token-text',
      'chunk-text',
    ];
    logger.info(
      {
        prompt: secrets[0],
        messages: [secrets[1]],
        err: { prompt: secrets[2], messages: [secrets[3]] },
        req: { body: { prompt: secrets[4], messages: [secrets[5]] } },
        event: { token: secrets[6], chunk: secrets[7] },
      },
      'privacy redaction',
    );

    const output = lines.join('');
    expect(output).toContain('privacy redaction');
    expect(output).toContain('[REDACTED]');
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });
});

describe('prompt cipher startup validation', () => {
  it('refuses production without a key, naming the variable', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
    };
    delete env[PROMPT_KEY_ENV];
    expect(() => loadConfig(env)).toThrow(
      /PROMPT_ENCRYPTION_KEY is required in production/,
    );
  });

  it('refuses to build the server in production without a key', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousKey = process.env[PROMPT_KEY_ENV];
    delete process.env[PROMPT_KEY_ENV];
    process.env.NODE_ENV = 'production';
    try {
      expect(() => buildApp()).toThrow(
        /PROMPT_ENCRYPTION_KEY is required in production/,
      );
    } finally {
      restoreEnv(PROMPT_KEY_ENV, previousKey);
      restoreEnv('NODE_ENV', previousNodeEnv);
    }
  });

  it('refuses a malformed key in development too', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'development',
      [PROMPT_KEY_ENV]: 'definitely-not-a-key',
    };
    expect(() => loadConfig(env)).toThrow(/PROMPT_ENCRYPTION_KEY/);
  });

  it('accepts development without a key and with a valid key', () => {
    const withoutKey: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'development',
    };
    delete withoutKey[PROMPT_KEY_ENV];
    expect(loadConfig(withoutKey).PROMPT_ENCRYPTION_KEY).toBeUndefined();
    expect(
      loadConfig({ ...process.env, [PROMPT_KEY_ENV]: TEST_PROMPT_KEY })
        .PROMPT_ENCRYPTION_KEY,
    ).toBe(TEST_PROMPT_KEY);
  });
});

describe('redis scanKeys', () => {
  it('matches seeded keys in memory mode and returns no unrelated keys', async () => {
    const previousRedisUrl = process.env.REDIS_URL;
    const previousFallback = process.env.REDIS_ALLOW_MEMORY_FALLBACK;
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    delete process.env.REDIS_ALLOW_MEMORY_FALLBACK;
    vi.resetModules();
    try {
      const memory = await import('../src/redis/client.js');
      const store = await memory.getRedis();
      await store.setWithTtl('privacy:scan:a', '1', 60);
      await store.setWithTtl('privacy:scan:b', '2', 60);
      await store.setWithTtl('privacy:other:c', '3', 60);
      await store.xAdd('privacy:scan:stream', { token: 'x' }, 10);

      const matching = await store.scanKeys('privacy:scan:*');
      expect(matching.sort()).toEqual(
        ['privacy:scan:a', 'privacy:scan:b', 'privacy:scan:stream'].sort(),
      );
      expect(await store.scanKeys('*')).toEqual(
        expect.arrayContaining([
          'privacy:scan:a',
          'privacy:scan:b',
          'privacy:other:c',
        ]),
      );
      expect(await store.scanKeys('privacy:scan:a')).toEqual([
        'privacy:scan:a',
      ]);
      expect(matching).not.toContain('privacy:other:c');

      await memory.closeRedis();
    } finally {
      restoreEnv('REDIS_URL', previousRedisUrl);
      restoreEnv('REDIS_ALLOW_MEMORY_FALLBACK', previousFallback);
      vi.resetModules();
    }
  });
});

describe('worker-executed prompt privacy', () => {
  it('keeps the prompt ciphertext-only and deletes the hold and streams on completion', async () => {
    const marker = `PRIVACY-MARKER-${randomUUID()}`;
    const tokenTexts = Array.from(
      { length: 3 },
      (_, index) => `PRIVACY-TOKEN-${randomUUID()}-${index}`,
    );

    const scenario = await createJobsScenario({
      workerCount: 1,
      stageCount: 1,
    });
    const redis = await getRedis();
    const keysToClean = new Set<string>();
    const app = buildApp();
    const logLines: string[] = [];
    const logStream = (
      app.log as unknown as Record<
        symbol,
        { write: (chunk: string) => boolean }
      >
    )[pinoSymbols.streamSym];
    const originalWrite = logStream.write;
    logStream.write = (chunk: string) => {
      logLines.push(chunk);
      return true;
    };

    let jobId: string | null = null;
    try {
      const workerId = scenario.workerIds[0]!;
      const workerToken = await mintSessionToken(workerId);
      const workerHeaders = {
        authorization: `Bearer ${workerToken}`,
        'x-protocol-version': '1.0',
      };

      const chatPromise = app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: {
          authorization: `Bearer ${scenario.apiKeySecret}`,
        },
        payload: {
          model: scenario.modelKey,
          messages: [{ role: 'user', content: marker }],
          max_tokens: 16,
        },
      });

      const assignment = await waitFor(
        async () => {
          const response = await app.inject({
            method: 'GET',
            url: '/v1/worker/assignments',
            headers: workerHeaders,
          });
          if (response.statusCode !== 200) {
            throw new Error(
              `assignments poll failed: ${response.statusCode} ${response.body}`,
            );
          }
          const body = response.json() as {
            assignments: Array<{ assignmentId: string; jobId: string }>;
          };
          return body.assignments[0] ?? null;
        },
        'the scheduler to assign the job',
      );
      jobId = assignment.jobId;
      scenario.trackJob(jobId);
      const assignmentId = assignment.assignmentId;
      keysToClean.add(promptHoldKey(jobId));
      keysToClean.add(tokensKey(assignmentId));

      const accept = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/accept`,
        headers: workerHeaders,
      });
      expect(accept.statusCode).toBe(200);
      expect((accept.json() as { prompt: string }).prompt).toContain(marker);

      // At rest the hold is ciphertext: only the accept response returns the
      // prompt in the clear.
      const rawHold = await redis.get(promptHoldKey(jobId));
      expect(rawHold).toMatch(/^v1:/);
      expect(rawHold).not.toContain(marker);

      // While the job runs the marker is nowhere durable.
      expect(await markerInPostgres(marker)).toBeNull();
      expect(await keysContaining(redis, marker)).toEqual([]);

      const tokens = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/tokens`,
        headers: workerHeaders,
        payload: {
          chunks: tokenTexts.map((token, index) => ({ token, index })),
        },
      });
      expect(tokens.statusCode).toBe(200);
      // The stream exists mid-flight; cleanup below must remove it.
      expect(await redis.xLastEntry(tokensKey(assignmentId))).not.toBeNull();
      expect(await markerInPostgres(marker)).toBeNull();
      expect(await keysContaining(redis, marker)).toEqual([]);

      const complete = await app.inject({
        method: 'POST',
        url: `/v1/worker/assignments/${assignmentId}/complete`,
        headers: workerHeaders,
      });
      expect(complete.statusCode).toBe(200);

      const response = await chatPromise;
      expect(response.statusCode).toBe(200);
      expect(
        (response.json() as { output: string }).output,
      ).toBe(tokenTexts.join(' '));

      // Terminal cleanup: hold and every assignment stream are gone.
      expect(await readPromptHold(jobId)).toBeNull();
      expect(await redis.ttl(promptHoldKey(jobId))).toBe(-2);
      const assignments = await db
        .select({ id: jobAssignments.id })
        .from(jobAssignments)
        .where(eq(jobAssignments.jobId, jobId));
      expect(assignments.length).toBeGreaterThan(0);
      for (const row of assignments) {
        expect(await redis.ttl(tokensKey(row.id))).toBe(-2);
        keysToClean.add(tokensKey(row.id));
      }

      // Log hygiene: neither the prompt nor any token text reaches pino.
      const logs = logLines.join('');
      expect(logs.length).toBeGreaterThan(0);
      expect(logs).not.toContain(marker);
      for (const token of tokenTexts) {
        expect(logs).not.toContain(token);
      }
    } finally {
      logStream.write = originalWrite;
      await app.close().catch(() => undefined);
      for (const key of keysToClean) {
        await redis.del(key).catch(() => undefined);
      }
      await scenario.cleanup();
      if (jobId !== null) {
        await redis.del(promptHoldKey(jobId)).catch(() => undefined);
      }
    }
  }, 30_000);
});
