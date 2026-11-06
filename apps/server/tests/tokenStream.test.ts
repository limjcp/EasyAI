import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  STREAM_EOF,
  StreamTokenExecutor,
  appendTokenChunks,
  readTokenStream,
} from '../src/jobs/tokenStream.js';
import type { TokenChunk } from '../src/jobs/types.js';
import {
  closeRedis,
  closeStreamReader,
  getRedis,
  getStreamReader,
  isUsingMemoryRedis,
} from '../src/redis/client.js';
import { tokensKey } from '../src/redis/keys.js';

/**
 * Redis Streams token transport and `StreamTokenExecutor` tests. They use the
 * real Redis dev service (docker compose) exactly like the worker/scheduler
 * suites. Streams are scoped per assignment and namespaced by a random UUID,
 * removed in `afterEach`; token text is never logged by the implementation
 * under test.
 */
const assignmentIds = new Set<string>();

function newAssignmentId(): string {
  const assignmentId = randomUUID();
  assignmentIds.add(assignmentId);
  return assignmentId;
}

function executorFor(readTimeoutMs = 100): StreamTokenExecutor {
  return new StreamTokenExecutor({ readTimeoutMs });
}

async function collect(
  executor: StreamTokenExecutor,
  assignmentId: string,
): Promise<TokenChunk[]> {
  const chunks: TokenChunk[] = [];
  for await (const chunk of executor.streamTokens(
    assignmentId,
    'redacted prompt',
  )) {
    chunks.push(chunk);
  }
  return chunks;
}

afterEach(async () => {
  const redis = await getRedis();
  await Promise.all(
    [...assignmentIds].map((assignmentId) =>
      redis.del(tokensKey(assignmentId)),
    ),
  );
  assignmentIds.clear();
});

afterAll(async () => {
  await closeRedis();
});

describe('token stream transport', () => {
  it('appends three chunks and reads them back in order', async () => {
    const assignmentId = newAssignmentId();
    const chunks: TokenChunk[] = [
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: 'worker', index: 2 },
    ];

    await appendTokenChunks(assignmentId, chunks);

    const readBack: TokenChunk[] = [];
    let lastId = '0';
    for (const expected of chunks) {
      const entry = await readTokenStream(assignmentId, lastId, 100);
      expect(entry).not.toBeNull();
      expect(entry?.id).toMatch(/^\d+-\d+$/);
      expect(entry?.chunk).toEqual(expected);
      readBack.push(entry!.chunk);
      lastId = entry!.id;
    }

    expect(readBack).toEqual(chunks);
    await expect(
      readTokenStream(assignmentId, lastId, 50),
    ).resolves.toBeNull();
  });

  it('scopes streams per assignment', async () => {
    const firstAssignment = newAssignmentId();
    const secondAssignment = newAssignmentId();
    await appendTokenChunks(firstAssignment, [
      { token: 'Hello', index: 0 },
      { token: STREAM_EOF, index: 1 },
    ]);
    await appendTokenChunks(secondAssignment, [
      { token: 'from', index: 0 },
      { token: STREAM_EOF, index: 1 },
    ]);

    await expect(
      collect(executorFor(), firstAssignment),
    ).resolves.toEqual([{ token: 'Hello', index: 0 }]);
    await expect(
      collect(executorFor(), secondAssignment),
    ).resolves.toEqual([{ token: 'from', index: 0 }]);
  });

  it('stops the executor at the EOF marker without yielding it', async () => {
    const assignmentId = newAssignmentId();
    await appendTokenChunks(assignmentId, [
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: STREAM_EOF, index: 2 },
    ]);

    await expect(collect(executorFor(), assignmentId)).resolves.toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
    ]);
  });

  it('throws INTERNAL when chunks arrive out of order', async () => {
    const assignmentId = newAssignmentId();
    await appendTokenChunks(assignmentId, [
      { token: 'Hello', index: 0 },
      { token: 'worker', index: 2 },
    ]);
    await appendTokenChunks(assignmentId, [{ token: 'from', index: 1 }]);

    await expect(
      collect(executorFor(), assignmentId),
    ).rejects.toMatchObject({
      name: 'JobError',
      code: 'INTERNAL',
      statusCode: 500,
    });
  });

  it('throws INTERNAL when the EOF marker skips an index', async () => {
    const assignmentId = newAssignmentId();
    await appendTokenChunks(assignmentId, [
      { token: 'Hello', index: 0 },
      { token: STREAM_EOF, index: 2 },
    ]);

    await expect(
      collect(executorFor(), assignmentId),
    ).rejects.toMatchObject({
      name: 'JobError',
      code: 'INTERNAL',
      statusCode: 500,
    });
  });
});

describe('stream reader connection', () => {
  it('uses a distinct connection for blocking reads in real-redis mode', async () => {
    const reader = await getStreamReader();
    const shared = await getRedis();
    if (isUsingMemoryRedis()) {
      // One store: streams live in the in-memory instance's maps, so a second
      // instance would silently read nothing.
      expect(reader).toBe(shared);
    } else {
      expect(reader).not.toBe(shared);
    }
  });

  it('routes executor blocking reads through the dedicated reader', async () => {
    const assignmentId = newAssignmentId();
    await appendTokenChunks(assignmentId, [
      { token: 'Hello', index: 0 },
      { token: STREAM_EOF, index: 1 },
    ]);

    const reader = await getStreamReader();
    const shared = await getRedis();
    const readerSpy = vi.spyOn(reader, 'xRead');
    // In memory mode the reader *is* the shared store, so only the real-redis
    // path can tell the two apart. Reverting readTokenStream() to getRedis()
    // leaves readerSpy uncalled and calls the shared store instead.
    const sharedSpy = reader === shared ? null : vi.spyOn(shared, 'xRead');

    try {
      await expect(collect(executorFor(), assignmentId)).resolves.toEqual([
        { token: 'Hello', index: 0 },
      ]);
      expect(readerSpy).toHaveBeenCalled();
      if (sharedSpy) {
        expect(sharedSpy).not.toHaveBeenCalled();
      }
    } finally {
      readerSpy.mockRestore();
      sharedSpy?.mockRestore();
    }
  });

  it('still terminates on STREAM_EOF after the switch', async () => {
    const assignmentId = newAssignmentId();
    await appendTokenChunks(assignmentId, [
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: STREAM_EOF, index: 2 },
    ]);

    // Writes go through the shared store, reads through the dedicated reader.
    await expect(collect(executorFor(), assignmentId)).resolves.toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
    ]);
  });

  it('closes both connections idempotently and reconnects afterwards', async () => {
    const readerBefore = await getStreamReader();
    await closeStreamReader();
    await closeStreamReader();
    const readerAfter = await getStreamReader();
    if (isUsingMemoryRedis()) {
      // In memory mode the reader is the shared store by design.
      expect(readerAfter).toBe(readerBefore);
    } else {
      // A no-op closeStreamReader() would hand back the same closed client.
      expect(readerAfter).not.toBe(readerBefore);
    }

    await closeRedis();
    await closeRedis();

    const reader = await getStreamReader();
    await expect(reader.ping()).resolves.toBe('PONG');
    const shared = await getRedis();
    await expect(shared.ping()).resolves.toBe('PONG');
  });

  it('retries after a production reader failure instead of memoizing it', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalRedisUrl = process.env.REDIS_URL;
    const originalFallback = process.env.REDIS_ALLOW_MEMORY_FALLBACK;

    vi.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    delete process.env.REDIS_ALLOW_MEMORY_FALLBACK;

    try {
      const { getStreamReader: getProductionReader } = await import(
        '../src/redis/client.js'
      );

      async function captureRejection(
        promise: Promise<unknown>,
      ): Promise<unknown> {
        try {
          await promise;
        } catch (error) {
          return error;
        }
        throw new Error('expected the reader connect to reject');
      }

      const first = await captureRejection(getProductionReader());
      const second = await captureRejection(getProductionReader());

      expect(first).toBeInstanceOf(Error);
      expect(second).toBeInstanceOf(Error);
      expect((first as Error).message).toMatch(/stream reader unavailable/);
      expect((second as Error).message).toMatch(/stream reader unavailable/);
      // A memoized rejection would resolve both calls to the same Error.
      expect(second).not.toBe(first);
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
      if (originalRedisUrl === undefined) {
        delete process.env.REDIS_URL;
      } else {
        process.env.REDIS_URL = originalRedisUrl;
      }
      if (originalFallback === undefined) {
        delete process.env.REDIS_ALLOW_MEMORY_FALLBACK;
      } else {
        process.env.REDIS_ALLOW_MEMORY_FALLBACK = originalFallback;
      }
      vi.resetModules();
    }
  });
});
