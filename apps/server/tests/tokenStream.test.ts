import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  STREAM_EOF,
  StreamTokenExecutor,
  appendTokenChunks,
  readTokenStream,
} from '../src/jobs/tokenStream.js';
import { JobError, type TokenChunk } from '../src/jobs/types.js';
import { closeRedis, getRedis } from '../src/redis/client.js';
import { tokensKey } from '../src/redis/keys.js';

/**
 * Redis Streams token transport and `StreamTokenExecutor` tests. They use the
 * real Redis dev service (docker compose) exactly like the worker/scheduler
 * suites. Every stream is namespaced by a random job UUID and removed in
 * `afterEach`; token text is never logged by the implementation under test.
 */
const jobIds = new Set<string>();

function newJobId(): string {
  const jobId = randomUUID();
  jobIds.add(jobId);
  return jobId;
}

function executorFor(jobId: string): StreamTokenExecutor {
  return new StreamTokenExecutor({
    resolveJobId: async () => jobId,
    readTimeoutMs: 100,
  });
}

async function collect(executor: StreamTokenExecutor): Promise<TokenChunk[]> {
  const chunks: TokenChunk[] = [];
  for await (const chunk of executor.streamTokens(
    randomUUID(),
    'redacted prompt',
  )) {
    chunks.push(chunk);
  }
  return chunks;
}

afterEach(async () => {
  const redis = await getRedis();
  await Promise.all(
    [...jobIds].map((jobId) => redis.del(tokensKey(jobId))),
  );
  jobIds.clear();
});

afterAll(async () => {
  await closeRedis();
});

describe('token stream transport', () => {
  it('appends three chunks and reads them back in order', async () => {
    const jobId = newJobId();
    const chunks: TokenChunk[] = [
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: 'worker', index: 2 },
    ];

    await appendTokenChunks(jobId, chunks);

    const readBack: TokenChunk[] = [];
    let lastId = '0';
    for (const expected of chunks) {
      const entry = await readTokenStream(jobId, lastId, 100);
      expect(entry).not.toBeNull();
      expect(entry?.id).toMatch(/^\d+-\d+$/);
      expect(entry?.chunk).toEqual(expected);
      readBack.push(entry!.chunk);
      lastId = entry!.id;
    }

    expect(readBack).toEqual(chunks);
    await expect(readTokenStream(jobId, lastId, 50)).resolves.toBeNull();
  });

  it('stops the executor at the EOF marker without yielding it', async () => {
    const jobId = newJobId();
    await appendTokenChunks(jobId, [
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
      { token: STREAM_EOF, index: 2 },
    ]);

    await expect(collect(executorFor(jobId))).resolves.toEqual([
      { token: 'Hello', index: 0 },
      { token: 'from', index: 1 },
    ]);
  });

  it('throws INTERNAL when chunks arrive out of order', async () => {
    const jobId = newJobId();
    await appendTokenChunks(jobId, [
      { token: 'Hello', index: 0 },
      { token: 'worker', index: 2 },
    ]);
    await appendTokenChunks(jobId, [{ token: 'from', index: 1 }]);

    await expect(collect(executorFor(jobId))).rejects.toMatchObject({
      name: 'JobError',
      code: 'INTERNAL',
      statusCode: 500,
    });
  });

  it('maps an unknown assignment to ASSIGNMENT_NOT_FOUND', async () => {
    const executor = new StreamTokenExecutor();
    const iterator = executor
      .streamTokens(randomUUID(), 'redacted prompt')
      [Symbol.asyncIterator]();

    const failure = await iterator.next().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(JobError);
    expect(failure).toMatchObject({ statusCode: 404, code: 'ASSIGNMENT_NOT_FOUND' });
  });
});
