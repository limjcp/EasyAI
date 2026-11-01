import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateUser } from '../auth/middleware.js';
import { formatChunk, formatDone, formatError } from '../gateway/sse.js';
import {
  JobError,
  requestCancellation,
  runChatCompletion,
  streamChatCompletion,
  type ChatCompletionInput,
} from '../jobs/service.js';

/**
 * Public OpenAI-compatible chat gateway (Task 8).
 *
 * `stream:false` returns a `chat.completion` envelope (plus the Task 7
 * `jobId/status/output` fields for existing callers). `stream:true` returns
 * `text/event-stream`: one `chat.completion.chunk` per executor token and a
 * final `data: [DONE]`. Execution and accounting stay in the jobs service; this
 * route is only transport + validation + the in-memory rate-limit stub.
 */

export const RATE_LIMIT_PER_MINUTE = 60;
export const RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Bounded input context. No per-model context window is stored yet, so this
 * follows the design's default `max_input_tokens=2048` (plan Review Focus:
 * estimated input over 2048 tokens must be rejected before any reservation).
 */
export const CONTEXT_LIMIT_TOKENS = 2_048;

interface RateBucket {
  windowStartMs: number;
  count: number;
}

const rateBuckets = new Map<string, RateBucket>();

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
}

/**
 * Fixed-window, per-API-key limiter. Process-local by design: the Task 8 brief
 * calls for a stub, not a distributed quota service.
 */
export function consumeRateLimit(
  key: string,
  limit = RATE_LIMIT_PER_MINUTE,
  now = Date.now(),
): RateLimitDecision {
  if (limit <= 0) {
    return {
      allowed: false,
      remaining: 0,
      resetAtMs: now + RATE_LIMIT_WINDOW_MS,
    };
  }

  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.windowStartMs >= RATE_LIMIT_WINDOW_MS) {
    bucket = { windowStartMs: now, count: 0 };
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 10_000) {
      for (const [candidate, value] of rateBuckets) {
        if (now - value.windowStartMs >= RATE_LIMIT_WINDOW_MS) {
          rateBuckets.delete(candidate);
        }
      }
    }
  }

  bucket.count += 1;
  return {
    allowed: bucket.count <= limit,
    remaining: Math.max(0, limit - bucket.count),
    resetAtMs: bucket.windowStartMs + RATE_LIMIT_WINDOW_MS,
  };
}

/** Test/ops hook; omit `key` to clear every window. */
export function resetRateLimit(key?: string): void {
  if (key === undefined) {
    rateBuckets.clear();
    return;
  }
  rateBuckets.delete(key);
}

const chatMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(100_000),
});

const chatCompletionSchema = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(chatMessageSchema).min(1).max(64),
    maxTokens: z.number().int().min(1).max(4_096).optional(),
    max_tokens: z.number().int().min(1).max(4_096).optional(),
    stream: z.boolean().optional(),
  })
  .passthrough();

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

/** Whitespace estimate required by the plan: `ceil(chars / 4)` per message. */
export function estimateMessageTokens(
  messages: ReadonlyArray<{ content: string }>,
): number {
  return messages.reduce(
    (total, message) => total + Math.ceil(message.content.length / 4),
    0,
  );
}

function exceedsContextLimit(
  messages: ReadonlyArray<{ content: string }>,
): boolean {
  return estimateMessageTokens(messages) > CONTEXT_LIMIT_TOKENS;
}

function toJobInput(
  request: FastifyRequest,
  body: z.infer<typeof chatCompletionSchema>,
): ChatCompletionInput {
  if (!request.user) {
    throw new JobError(401, 'UNAUTHORIZED');
  }
  return {
    userId: request.user.id,
    model: body.model,
    messages: body.messages,
    maxTokens: body.maxTokens ?? body.max_tokens,
  };
}

function sseError(error: unknown): { code: string; message: string } {
  if (error instanceof JobError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'INTERNAL', message: 'execution failed' };
}

function writeSse(raw: ServerResponse, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    raw.write(payload, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function streamCompletion(
  reply: FastifyReply,
  input: ChatCompletionInput,
  remaining: number,
): Promise<void> {
  const created = Math.floor(Date.now() / 1000);
  let completionId = `chatcmpl-${randomUUID()}`;
  let jobId: string | null = null;
  let clientGone = false;
  let finished = false;
  let raw: ServerResponse | null = null;

  const currentRaw = (): ServerResponse | null => raw;

  const onClose = (): void => {
    if (finished) {
      return;
    }
    clientGone = true;
    if (jobId) {
      void requestCancellation(jobId);
    }
  };

  // Headers are written only after `submitJob` succeeds: quota/capacity/
  // validation failures still get a normal JSON HTTP error, while failures
  // after the first byte use `formatError` + close.
  const startStream = (): void => {
    reply.hijack();
    const response = reply.raw;
    raw = response;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-RateLimit-Remaining': String(remaining),
    });
    response.flushHeaders();
    response.on('close', onClose);
  };

  try {
    await streamChatCompletion(input, {
      onSubmitted: (submitted) => {
        jobId = submitted.jobId;
        completionId = `chatcmpl-${submitted.jobId}`;
        startStream();
      },
      onToken: async (chunk) => {
        if (clientGone || !raw) {
          return;
        }
        try {
          await writeSse(
            raw,
            formatChunk({
              id: completionId,
              created,
              model: input.model,
              content: chunk.token,
              index: 0,
            }),
          );
        } catch {
          // A failed write means the client disconnected; stop generating at
          // the next cancel poll rather than failing the job with INTERNAL.
          clientGone = true;
          if (jobId) {
            void requestCancellation(jobId);
          }
        }
      },
    });
    if (raw && !clientGone) {
      await writeSse(raw, formatDone());
    }
  } catch (error) {
    if (!raw) {
      // Submission failed before any SSE byte was written.
      throw error;
    }
    if (!clientGone) {
      const failure = sseError(error);
      try {
        await writeSse(raw, formatError(failure.code, failure.message));
      } catch {
        clientGone = true;
      }
    }
  } finally {
    const response = currentRaw();
    if (response) {
      finished = true;
      response.off('close', onClose);
      if (!clientGone) {
        response.end();
      }
    }
  }
}

export function registerChatRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.post(
        '/chat/completions',
        { preHandler: authenticateUser },
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (!request.user) {
            return sendError(reply, 401, 'UNAUTHORIZED');
          }

          const key = request.apiKey?.id ?? request.user.id;
          const decision = consumeRateLimit(key);
          reply.header('X-RateLimit-Remaining', String(decision.remaining));
          if (!decision.allowed) {
            return sendError(reply, 429, 'RATE_LIMITED');
          }

          const parsed = chatCompletionSchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            return sendError(reply, 400, 'VALIDATION_FAILED');
          }

          // Context precheck precedes submission on both paths: oversized
          // requests must not create a job, reservation, or credit hold.
          if (exceedsContextLimit(parsed.data.messages)) {
            return sendError(reply, 413, 'CONTEXT_LIMIT');
          }

          const input = toJobInput(request, parsed.data);

          if (parsed.data.stream === true) {
            try {
              await streamCompletion(reply, input, decision.remaining);
              return reply;
            } catch (error) {
              if (error instanceof JobError) {
                return sendError(reply, error.statusCode, error.code);
              }
              request.log.error({ err: error }, 'chat stream failed');
              return sendError(reply, 500, 'INTERNAL');
            }
          }

          try {
            const result = await runChatCompletion(input);
            return reply.code(200).send({
              id: `chatcmpl-${result.jobId}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: input.model,
              choices: [
                {
                  message: { role: 'assistant', content: result.output },
                  index: 0,
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: result.inputTokens,
                completion_tokens: result.outputTokens,
                total_tokens: result.inputTokens + result.outputTokens,
              },
              // Task 7 compatibility: existing clients key off these fields.
              jobId: result.jobId,
              status: result.status,
              output: result.output,
            });
          } catch (error) {
            if (error instanceof JobError) {
              return sendError(reply, error.statusCode, error.code);
            }
            request.log.error({ err: error }, 'chat completion failed');
            return sendError(reply, 500, 'INTERNAL');
          }
        },
      );
    },
    { prefix: '/v1' },
  );
}
