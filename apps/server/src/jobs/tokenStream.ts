/**
 * Redis Streams transport for worker-produced tokens (worker-execution plan,
 * Task 1). A worker appends `{token, index}` chunks to `job:tokens:{jobId}`;
 * `StreamTokenExecutor` implements the unchanged `ExecutorPort` seam so
 * `executeJob` can consume a real worker exactly like the in-process mock.
 *
 * Privacy: chunk text is execution payload. This module never logs it and
 * never writes it to Postgres.
 */

import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { jobAssignments } from '../db/schema.js';
import { getRedis } from '../redis/client.js';
import { tokensKey } from '../redis/keys.js';
import {
  JobError,
  type ExecutorPort,
  type TokenChunk,
} from './types.js';

export { tokensKey } from '../redis/keys.js';

/**
 * Reserved token marking the end of a job's token stream. It is never yielded
 * to consumers; seeing it completes the async iteration.
 */
export const STREAM_EOF = '\u0004<EOF>';

/**
 * Per-job stream cap: a 4_096-token max-output job plus headroom. Older
 * entries are trimmed by `MAXLEN ~` on every `XADD`.
 */
export const TOKEN_STREAM_MAX_LEN = 8_192;

/**
 * Default `XREAD BLOCK` window. Short windows keep the shared Redis
 * connection responsive for cancel polling and heartbeats; `executeJob`
 * enforces the real per-stage deadline.
 */
export const TOKEN_STREAM_READ_TIMEOUT_MS = 500;

export interface TokenStreamEntry {
  id: string;
  chunk: TokenChunk;
}

export interface StreamTokenExecutorOptions {
  /**
   * Test seam for the assignment → job lookup. Production uses the
   * `job_assignments` row (see `resolveJobIdFromAssignment`).
   */
  resolveJobId?: (assignmentId: string) => Promise<string>;
  /** `XREAD BLOCK` timeout in milliseconds (default 500). */
  readTimeoutMs?: number;
}

async function resolveJobIdFromAssignment(
  assignmentId: string,
): Promise<string> {
  const rows = await db
    .select({ jobId: jobAssignments.jobId })
    .from(jobAssignments)
    .where(eq(jobAssignments.id, assignmentId))
    .limit(1);
  const jobId = rows[0]?.jobId;
  if (!jobId) {
    throw new JobError(404, 'ASSIGNMENT_NOT_FOUND', 'assignment not found');
  }
  return jobId;
}

/**
 * Append worker chunks to the job's stream in the given order. The caller
 * (the tokens route, Task 2) is responsible for request-level caps and index
 * continuity; this transport only enforces the stream length cap.
 */
export async function appendTokenChunks(
  jobId: string,
  chunks: TokenChunk[],
): Promise<void> {
  if (chunks.length === 0) {
    return;
  }
  const redis = await getRedis();
  const key = tokensKey(jobId);
  for (const chunk of chunks) {
    await redis.xAdd(
      key,
      { token: chunk.token, index: String(chunk.index) },
      TOKEN_STREAM_MAX_LEN,
    );
  }
}

function parseChunk(entry: {
  id: string;
  fields: Record<string, string>;
}): TokenStreamEntry {
  const token = entry.fields.token;
  const rawIndex = entry.fields.index;
  if (token === undefined || rawIndex === undefined || rawIndex.trim() === '') {
    throw new JobError(500, 'INTERNAL', 'malformed token stream entry');
  }
  const index = Number(rawIndex);
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new JobError(500, 'INTERNAL', 'malformed token stream index');
  }
  return { id: entry.id, chunk: { token, index } };
}

/**
 * Read the next entry after `lastId`, blocking up to `timeoutMs`.
 *
 * Returns `null` when the block times out, so callers can re-check their own
 * deadline/cancellation between reads. Redis may deliver several buffered
 * entries at once; each returned id is a valid resume cursor, so handing back
 * one entry per call is sufficient and keeps ordering in one place.
 */
export async function readTokenStream(
  jobId: string,
  lastId: string,
  timeoutMs: number,
): Promise<TokenStreamEntry | null> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('timeoutMs must be a non-negative integer');
  }
  const redis = await getRedis();
  const entries = await redis.xRead(tokensKey(jobId), lastId, timeoutMs);
  if (!entries || entries.length === 0) {
    return null;
  }
  return parseChunk(entries[0]!);
}

/**
 * `ExecutorPort` backed by a worker's Redis Stream.
 *
 * The assignment id is resolved to its job id from `job_assignments`; the
 * prompt is intentionally ignored (worker output is produced out of process).
 * Chunks must arrive with contiguous indices starting at 0; a gap or reorder
 * raises `JobError(500, 'INTERNAL')` instead of silently reordering, because
 * malformed streams indicate a broken worker.
 */
export class StreamTokenExecutor implements ExecutorPort {
  private readonly resolveJobId: (assignmentId: string) => Promise<string>;
  private readonly readTimeoutMs: number;

  constructor(options: StreamTokenExecutorOptions = {}) {
    this.resolveJobId = options.resolveJobId ?? resolveJobIdFromAssignment;
    this.readTimeoutMs =
      options.readTimeoutMs ?? TOKEN_STREAM_READ_TIMEOUT_MS;
    if (!Number.isInteger(this.readTimeoutMs) || this.readTimeoutMs <= 0) {
      throw new TypeError('readTimeoutMs must be a positive integer');
    }
  }

  async *streamTokens(
    assignmentId: string,
    _prompt: string,
  ): AsyncIterable<TokenChunk> {
    const jobId = await this.resolveJobId(assignmentId);
    let lastId = '0';
    let expectedIndex = 0;
    while (true) {
      const entry = await readTokenStream(jobId, lastId, this.readTimeoutMs);
      if (!entry) {
        continue;
      }
      lastId = entry.id;
      if (entry.chunk.token === STREAM_EOF) {
        return;
      }
      if (entry.chunk.index !== expectedIndex) {
        throw new JobError(
          500,
          'INTERNAL',
          'token chunk index gap or reorder',
        );
      }
      expectedIndex += 1;
      yield entry.chunk;
    }
  }
}
