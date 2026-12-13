import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { eq } from 'drizzle-orm';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { z } from 'zod';
import { authenticateUser } from '../auth/middleware.js';
import { assertPromptCipherConfigured } from '../config.js';
import { creditContributorsForJob } from '../credits/workerCredits.js';
import { db } from '../db/client.js';
import { jobAssignments } from '../db/schema.js';
import { formatChunk, formatDone, formatError } from '../gateway/sse.js';
import { errorSummary } from '../logger.js';
import { writePromptHold } from '../jobs/promptHold.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  JobError,
  cancelJob,
  executeJob,
  requestCancellation,
  runChatCompletion,
  streamChatCompletion,
  submitJob,
  type ChatCompletionInput,
  type ChatSampling,
  type JobDeps,
  type JobOutcome,
} from '../jobs/service.js';
import { StreamTokenExecutor } from '../jobs/tokenStream.js';
import { getRedis } from '../redis/client.js';
import { promptHoldKey, tokensKey } from '../redis/keys.js';
import { onJobCompleted } from '../verification/coordinator.js';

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
    // Sampling is declared explicitly so it survives validation, but carries
    // no zod ranges: out-of-range values are clamped silently downstream by
    // `resolveSampling`, never rejected on this public API.
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    top_k: z.number().optional(),
    repetition_penalty: z.number().optional(),
    repetitionPenalty: z.number().optional(),
    stop: z.union([z.string(), z.array(z.string())]).optional(),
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

/**
 * Opt-in flag for worker-executed jobs. The default stays the in-process mock
 * (plan scope ruling) until a real model backend exists; Task 5's e2e suite
 * enables this mode.
 */
const WORKER_EXECUTED_ENV = 'WORKER_EXECUTED_JOBS';

/**
 * Prompt-hold TTL. It must outlive the 120 s job deadline
 * (`JOB_DEADLINE_MS`); normal completion deletes the hold much earlier, so
 * this is only the backstop when the gateway dies mid-job.
 */
export const PROMPT_HOLD_TTL_SECONDS = 120;

export function workerExecutedJobsEnabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return environment[WORKER_EXECUTED_ENV] === 'true';
}

/**
 * Best-effort `DEL` of the prompt hold once `executeJob` has settled. The TTL
 * is the safety net, and a Redis hiccup must not turn a completed job into an
 * HTTP 500. Prompt text is never logged.
 */
async function releasePromptHold(jobId: string): Promise<void> {
  try {
    const redis = await getRedis();
    await redis.del(promptHoldKey(jobId));
  } catch {
    // TTL expiry removes the residual key; there is no payload to report.
  }
}

/**
 * Terminal token-stream cleanup. Worker-produced chunks are execution payload
 * and must not outlive the job, so every assignment row's stream is deleted.
 * The assignment ids come from Postgres (never `SCAN job:tokens:*`, which
 * would walk unrelated keys); failures are logged without payload and never
 * fail the response.
 */
async function releaseTokenStreams(
  jobId: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  try {
    const assignments = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(eq(jobAssignments.jobId, jobId));
    if (assignments.length === 0) {
      return;
    }
    const redis = await getRedis();
    await Promise.all(
      assignments.map((assignment) => redis.del(tokensKey(assignment.id))),
    );
  } catch {
    log.warn({ jobId, event: 'token_stream_cleanup_failed' });
  }
}

export interface WorkerJobOptions {
  /**
   * Run the detached verification sampling hook after completion. Defaults to
   * true, preserving consumer chat. Worker chat sets `false`: a free request
   * must not create a second prompt copy or a shadow job.
   */
  verify?: boolean;
}

/**
 * Worker-executed variant of `runChatCompletion`/`streamChatCompletion`.
 *
 * Ordering is the contract: the prompt hold is written before `executeJob`
 * starts consuming, because the worker accept endpoint returns
 * `409 ASSIGNMENT_NOT_READY` without it. Tokens then come from the worker's
 * per-assignment Redis stream via `StreamTokenExecutor` instead of the
 * in-process mock, and the hold is deleted in a `finally` once the job
 * settles.
 */
export async function executeWorkerJob(
  input: ChatCompletionInput,
  deps: JobDeps,
  log: Pick<FastifyBaseLogger, 'warn'>,
  options: WorkerJobOptions = {},
): Promise<JobOutcome> {
  const submitted = await submitJob(input, deps);
  deps.onSubmitted?.(submitted);
  try {
    await writePromptHold(
      submitted.jobId,
      submitted.prompt,
      PROMPT_HOLD_TTL_SECONDS,
    );
  } catch {
    // Submission already reserved credits. Without a prompt hold no worker can
    // accept the job, so cancel it durably (which releases the hold) before
    // replying. A cancel failure must not mask the 503.
    log.warn({ jobId: submitted.jobId, event: 'prompt_hold_failed' });
    await cancelJob(submitted.jobId).catch(() => {});
    throw new JobError(503, 'PROMPT_HOLD_UNAVAILABLE');
  }
  try {
    const outcome = await executeJob(submitted, {
      ...deps,
      executor: new StreamTokenExecutor(),
    });
    // Verification sampling is a detached side effect: it must not delay the
    // response (or the SSE `[DONE]`), and its failures never surface here.
    if (options.verify !== false) {
      void onJobCompleted({
        jobId: submitted.jobId,
        userId: submitted.userId,
        modelId: submitted.modelId,
        planId: submitted.planId,
        prompt: submitted.prompt,
        maxOutputTokens: input.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        output: outcome.output,
      }).catch(() => {});
    }
    // Contributor payout is awaited so the wallet reflects a completed job by
    // the time the client sees the response. Only worker-executed jobs pay:
    // the in-process mock path bypasses this function entirely. A ledger
    // failure is logged and never turns a completed job into an error.
    if (outcome.status === 'completed') {
      await creditContributorsForJob(
        outcome.jobId,
        outcome.outputTokens,
      ).catch((error) => {
        log.warn(
          { err: error, jobId: outcome.jobId },
          'contributor credit payout failed',
        );
      });
    }
    return outcome;
  } finally {
    await releasePromptHold(submitted.jobId);
    await releaseTokenStreams(submitted.jobId, log);
  }
}

function toJobInput(
  request: FastifyRequest,
  body: z.infer<typeof chatCompletionSchema>,
): ChatCompletionInput {
  if (!request.user) {
    throw new JobError(401, 'UNAUTHORIZED');
  }
  const sampling: ChatSampling = {
    temperature: body.temperature,
    top_p: body.top_p,
    top_k: body.top_k,
    repetitionPenalty: body.repetitionPenalty ?? body.repetition_penalty,
    stop:
      body.stop === undefined
        ? undefined
        : Array.isArray(body.stop)
          ? body.stop
          : [body.stop],
  };
  const hasSampling = Object.values(sampling).some(
    (value) => value !== undefined,
  );
  return {
    userId: request.user.id,
    model: body.model,
    messages: body.messages,
    maxTokens: body.maxTokens ?? body.max_tokens,
    ...(hasSampling ? { sampling } : {}),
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

  let emittedToken = false;

  try {
    const deps: JobDeps = {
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
          const content =
            emittedToken && !/^\s/.test(chunk.token)
              ? ` ${chunk.token}`
              : chunk.token;
          emittedToken = true;
          await writeSse(
            raw,
            formatChunk({
              id: completionId,
              created,
              model: input.model,
              content,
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
    };
    if (workerExecutedJobsEnabled()) {
      await executeWorkerJob(input, deps, reply.log);
    } else {
      await streamChatCompletion(input, deps);
    }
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
  // Server boot check: production must not run with plaintext prompt holds.
  assertPromptCipherConfigured(process.env);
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
              request.log.error(
                { err: errorSummary(error) },
                'chat stream failed',
              );
              return sendError(reply, 500, 'INTERNAL');
            }
          }

          try {
            const result = workerExecutedJobsEnabled()
              ? await executeWorkerJob(input, {}, request.log)
              : await runChatCompletion(input);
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
            request.log.error(
              { err: errorSummary(error) },
              'chat completion failed',
            );
            return sendError(reply, 500, 'INTERNAL');
          }
        },
      );
    },
    { prefix: '/v1' },
  );
}
