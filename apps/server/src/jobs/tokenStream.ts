/**
 * Redis Streams transport for worker-produced tokens (worker-execution plan,
 * Task 1). A worker appends `{token, index}` chunks to
 * `job:tokens:{assignmentId}`; `StreamTokenExecutor` implements the unchanged
 * `ExecutorPort` seam so `executeJob` can consume a real worker exactly like
 * the in-process mock.
 *
 * Privacy: chunk text is execution payload. This module never logs it and
 * never writes it to Postgres.
 */

import { getRedis, getStreamReader } from '../redis/client.js';
import { tokensKey } from '../redis/keys.js';
import {
  JobError,
  type ExecutorPort,
  type TokenChunk,
} from './types.js';

export { tokensKey } from '../redis/keys.js';

/**
 * Reserved token marking the end of an assignment's token stream. It is never
 * yielded to consumers; seeing it completes the async iteration.
 */
export const STREAM_EOF = '\u0004<EOF>';

/**
 * Per-assignment stream cap: a 4_096-token max-output job plus headroom.
 * Older entries are trimmed by `MAXLEN ~` on every `XADD`.
 */
export const TOKEN_STREAM_MAX_LEN = 8_192;

/**
 * Default `XREAD BLOCK` window. Reads run on a dedicated connection so they
 * never stall heartbeats, cancels or `XADD`; the short window bounds how
 * quickly the executor observes cancellation between reads. `executeJob`
 * enforces the real per-stage deadline.
 */
export const TOKEN_STREAM_READ_TIMEOUT_MS = 500;

export interface TokenStreamEntry {
  id: string;
  chunk: TokenChunk;
}

export interface StreamTokenExecutorOptions {
  /** `XREAD BLOCK` timeout in milliseconds (default 500). */
  readTimeoutMs?: number;
}

/**
 * Append worker chunks to the assignment's stream in the given order. The
 * caller (the tokens route, Task 2) is responsible for request-level caps and
 * index continuity; this transport only enforces the stream length cap.
 *
 * Task 2 must append a `STREAM_EOF` chunk with the next contiguous index
 * after the last token chunk so readers can validate the terminator too.
 */
export async function appendTokenChunks(
  assignmentId: string,
  chunks: TokenChunk[],
): Promise<void> {
  if (chunks.length === 0) {
    return;
  }
  const redis = await getRedis();
  const key = tokensKey(assignmentId);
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
 * Read the next entry after `lastId`, blocking up to `timeoutMs`. This is the
 * only blocking call in the control plane, so it uses the dedicated stream
 * reader connection rather than the shared store.
 *
 * Returns `null` when the block times out, so callers can re-check their own
 * deadline/cancellation between reads. Redis may deliver several buffered
 * entries at once; each returned id is a valid resume cursor, so handing back
 * one entry per call is sufficient and keeps ordering in one place.
 */
export async function readTokenStream(
  assignmentId: string,
  lastId: string,
  timeoutMs: number,
): Promise<TokenStreamEntry | null> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('timeoutMs must be a non-negative integer');
  }
  const redis = await getStreamReader();
  const entries = await redis.xRead(tokensKey(assignmentId), lastId, timeoutMs);
  if (!entries || entries.length === 0) {
    return null;
  }
  return parseChunk(entries[0]!);
}

/**
 * `ExecutorPort` backed by a worker's per-assignment Redis Stream.
 *
 * `assignmentId` is used directly as the stream scope; the prompt is
 * intentionally ignored (worker output is produced out of process). An
 * unknown assignment has an empty stream, so iteration simply blocks until
 * the caller's stage deadline or cancellation aborts it — the accept endpoint
 * (Task 2) is responsible for rejecting unknown assignment ids.
 *
 * Chunks must arrive with contiguous indices starting at 0; a gap or reorder
 * raises `JobError(500, 'INTERNAL')` instead of silently reordering, because
 * malformed streams indicate a broken worker. The EOF terminator must carry
 * the next contiguous index (Task 2 appends it that way) and is validated
 * before iteration ends.
 */
export class StreamTokenExecutor implements ExecutorPort {
  private readonly readTimeoutMs: number;

  constructor(options: StreamTokenExecutorOptions = {}) {
    this.readTimeoutMs =
      options.readTimeoutMs ?? TOKEN_STREAM_READ_TIMEOUT_MS;
    if (!Number.isInteger(this.readTimeoutMs) || this.readTimeoutMs <= 0) {
      throw new TypeError('readTimeoutMs must be a positive integer');
    }
  }

  async *streamTokens(
    assignmentId: string,
    _prompt: string,
    signal?: AbortSignal,
  ): AsyncIterable<TokenChunk> {
    let lastId = '0';
    let expectedIndex = 0;
    while (true) {
      // The stage deadline aborts the signal. Checking it between blocking
      // reads bounds `iterator.return()` by one read window; without it a
      // stream that never receives its EOF sentinel would hang cleanup.
      if (signal?.aborted) {
        return;
      }
      const entry = await readTokenStream(
        assignmentId,
        lastId,
        this.readTimeoutMs,
      );
      if (signal?.aborted) {
        return;
      }
      if (!entry) {
        continue;
      }
      lastId = entry.id;
      if (entry.chunk.index !== expectedIndex) {
        throw new JobError(
          500,
          'INTERNAL',
          'token chunk index gap or reorder',
        );
      }
      if (entry.chunk.token === STREAM_EOF) {
        return;
      }
      expectedIndex += 1;
      yield entry.chunk;
    }
  }
}
