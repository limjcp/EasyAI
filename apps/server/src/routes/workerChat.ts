import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateWorker } from '../auth/middleware.js';
import {
  consumeWorkerChatQuota,
  refundWorkerChatQuota,
  WORKER_CHAT_DEFAULT_MAX_TOKENS,
  WORKER_CHAT_MAX_OUTPUT_TOKENS,
  type WorkerChatQuotaState,
} from '../credits/workerChatQuota.js';
import { db } from '../db/client.js';
import { hardwareProfiles, models } from '../db/schema.js';
import { JobError } from '../jobs/types.js';
import { getRedis } from '../redis/client.js';
import { hbKey } from '../redis/keys.js';
import {
  CONTEXT_LIMIT_TOKENS,
  estimateMessageTokens,
  executeWorkerJob,
  workerExecutedJobsEnabled,
} from './chat.js';
import {
  rejectIncompatibleProtocol,
  requireWorker,
} from './workerHttp.js';

/**
 * Free daily worker chat (`POST /v1/worker/chat/completions`).
 *
 * The caller is authenticated by its worker session, never by a user API key
 * and never by a worker/user id in the body. The endpoint is non-streaming and
 * non-billable: it consumes one request from `worker_chat_usage`, creates
 * `purpose='worker_chat'` with no credit hold, and refunds the request when no
 * output was produced.
 *
 * Privacy: prompts, output, tokens, device keys, and IPs are never logged here;
 * the only logged fields are worker id, job id, status, and error code.
 */

const workerChatMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(8_000),
});

/**
 * Bounded input, no extra fields. In particular `model`, `stream`, `userId`,
 * and `workerId` are rejected rather than silently ignored: the server chooses
 * the model from the worker's own capabilities and the worker identity from
 * the session.
 */
const workerChatRequestSchema = z
  .object({
    messages: z.array(workerChatMessageSchema).min(1).max(32),
    maxTokens: z.number().int().min(1).optional(),
    // Optional sampling, clamped silently downstream by `resolveSampling`
    // (same contract as the public gateway); still strict about anything else.
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    top_k: z.number().optional(),
    repetition_penalty: z.number().optional(),
    repetitionPenalty: z.number().optional(),
    stop: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .strict();

export type WorkerChatRequest = z.infer<typeof workerChatRequestSchema>;

function sendChatError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message?: string,
): FastifyReply {
  return reply
    .code(statusCode)
    .send({ error: message === undefined ? { code } : { code, message } });
}

/** Requested output tokens, defaulted to 128 and hard-capped at 256. */
export function workerChatMaxTokens(requested: number | undefined): number {
  return Math.min(
    requested ?? WORKER_CHAT_DEFAULT_MAX_TOKENS,
    WORKER_CHAT_MAX_OUTPUT_TOKENS,
  );
}

/**
 * Hard cap on keys accepted from one worker profile. The advertised inventory
 * is contributor-controlled, so it must not be able to widen the model query
 * or the in-process match loop without bound.
 */
export const WORKER_CHAT_MAX_MODEL_KEYS = 16;

/** Trims, drops empties/duplicates, and caps worker-advertised model keys. */
function normalizeModelKeys(values: readonly string[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const key = value.trim();
    if (key.length === 0 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    keys.push(key);
    if (keys.length >= WORKER_CHAT_MAX_MODEL_KEYS) {
      break;
    }
  }
  return keys;
}

/**
 * Model keys advertised by a worker's latest hardware profile. Arrays of
 * strings are the documented shape; object maps are accepted like the
 * scheduler's capability matcher. The result is normalized (trimmed, deduped,
 * empties dropped) and capped at `WORKER_CHAT_MAX_MODEL_KEYS`.
 */
export function extractAdvertisedModelKeys(
  capabilities: Record<string, unknown> | null | undefined,
): string[] {
  if (!capabilities) {
    return [];
  }
  for (const field of ['models', 'modelKeys', 'supportedModels'] as const) {
    const value = capabilities[field];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'string') {
      return normalizeModelKeys([value]);
    }
    if (Array.isArray(value)) {
      return normalizeModelKeys(
        value.filter((item): item is string => typeof item === 'string'),
      );
    }
    if (typeof value === 'object') {
      return normalizeModelKeys(Object.keys(value));
    }
  }
  return [];
}

function modelReference(model: {
  modelKey: string;
  revision: string;
}): string {
  return `${model.modelKey}/${model.revision}`;
}

/**
 * Resolves the worker's latest advertised model inventory to an active model
 * row. Returns null when the worker advertises no active model; the route then
 * fails closed with `503 WORKER_CHAT_UNAVAILABLE`.
 *
 * Advertised keys are normalized and capped by `extractAdvertisedModelKeys`,
 * then resolved with a single `model_key IN (...)` query. The worker's
 * advertised order is the priority order; within one key the newest active
 * revision wins (`created_at DESC`, first row per key).
 */
export async function resolveWorkerChatModel(
  workerId: string,
): Promise<string | null> {
  const [profile] = await db
    .select({ backendCapabilities: hardwareProfiles.backendCapabilities })
    .from(hardwareProfiles)
    .where(eq(hardwareProfiles.workerId, workerId))
    .orderBy(desc(hardwareProfiles.observedAt), desc(hardwareProfiles.id))
    .limit(1);

  const modelKeys = extractAdvertisedModelKeys(
    profile?.backendCapabilities ?? null,
  );
  if (modelKeys.length === 0) {
    return null;
  }

  const rows = await db
    .select({ modelKey: models.modelKey, revision: models.revision })
    .from(models)
    .where(
      and(inArray(models.modelKey, modelKeys), eq(models.status, 'active')),
    )
    .orderBy(desc(models.createdAt));

  const newestByKey = new Map<
    string,
    { modelKey: string; revision: string }
  >();
  for (const row of rows) {
    if (!newestByKey.has(row.modelKey)) {
      newestByKey.set(row.modelKey, row);
    }
  }
  for (const key of modelKeys) {
    const match = newestByKey.get(key);
    if (match) {
      return modelReference(match);
    }
  }
  return null;
}

interface MappedWorkerChatError {
  statusCode: number;
  code: string;
  message?: string;
  unexpected: boolean;
}

/**
 * Fail-closed mapping for service errors. A free request must never surface a
 * billing error (`402`) to the worker: it is a server bug, so log it and reply
 * `503` without charging anything. Capacity is normalised to `503`; timeouts
 * and other structured errors pass through with their status/code.
 */
export function mapWorkerChatError(error: unknown): MappedWorkerChatError {
  if (error instanceof JobError) {
    if (error.code === 'WORKER_CHAT_LIMIT_REACHED') {
      return {
        statusCode: 429,
        code: error.code,
        message: error.message,
        unexpected: false,
      };
    }
    if (error.code === 'INSUFFICIENT_CREDITS') {
      return {
        statusCode: 503,
        code: 'WORKER_CHAT_UNAVAILABLE',
        message: 'Free chat is not available right now. No credits were used.',
        unexpected: true,
      };
    }
    if (error.code === 'NO_CAPACITY') {
      return {
        statusCode: 503,
        code: 'NO_CAPACITY',
        message: 'No contributor is available right now.',
        unexpected: false,
      };
    }
    if (error.code === 'VALIDATION_FAILED') {
      // The only service validation after the route's own schema is an unknown
      // model or missing execution plan (a race with a model status change).
      return {
        statusCode: 503,
        code: 'WORKER_CHAT_UNAVAILABLE',
        unexpected: true,
      };
    }
    return {
      statusCode: error.statusCode,
      code: error.code,
      unexpected: false,
    };
  }
  return { statusCode: 500, code: 'INTERNAL', unexpected: true };
}

async function workerHasHeartbeat(workerId: string): Promise<boolean> {
  const redis = await getRedis();
  return (await redis.get(hbKey(workerId))) !== null;
}

export function registerWorkerChatRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.post(
        '/worker/chat/completions',
        { preHandler: authenticateWorker },
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (rejectIncompatibleProtocol(request, reply)) {
            return reply;
          }
          if (!requireWorker(request, reply)) {
            return reply;
          }

          const worker = request.worker;

          // Never fall back to the in-process mock executor: a fake model reply
          // is worse than an honest unavailable state. Checked before consuming
          // quota so a disabled feature never costs a free message.
          if (!workerExecutedJobsEnabled()) {
            return sendChatError(
              reply,
              503,
              'WORKER_CHAT_UNAVAILABLE',
              'Free chat is not available on this server right now.',
            );
          }

          if (worker.status !== 'active') {
            return sendChatError(
              reply,
              503,
              'WORKER_CHAT_UNAVAILABLE',
              'This worker is not active on the network.',
            );
          }

          try {
            if (!(await workerHasHeartbeat(worker.id))) {
              return sendChatError(
                reply,
                503,
                'WORKER_NOT_ONLINE',
                'This worker is not online. Start contributing, then try again.',
              );
            }
          } catch {
            request.log.warn(
              {
                event: 'worker_chat_heartbeat_check_failed',
                workerId: worker.id,
                code: 'WORKER_CHAT_UNAVAILABLE',
              },
              'worker chat heartbeat check failed',
            );
            return sendChatError(
              reply,
              503,
              'WORKER_CHAT_UNAVAILABLE',
              'Free chat is not available right now.',
            );
          }

          const parsed = workerChatRequestSchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            return sendChatError(reply, 400, 'VALIDATION_FAILED');
          }

          // The same context precheck as the public gateway: oversized input is
          // rejected before quota or job creation.
          if (
            estimateMessageTokens(parsed.data.messages) > CONTEXT_LIMIT_TOKENS
          ) {
            return sendChatError(reply, 413, 'CONTEXT_LIMIT');
          }

          let model: string | null;
          try {
            model = await resolveWorkerChatModel(worker.id);
          } catch {
            request.log.warn(
              {
                event: 'worker_chat_model_resolution_failed',
                workerId: worker.id,
                code: 'WORKER_CHAT_UNAVAILABLE',
              },
              'worker chat model resolution failed',
            );
            return sendChatError(
              reply,
              503,
              'WORKER_CHAT_UNAVAILABLE',
              'Free chat is not available right now.',
            );
          }
          if (!model) {
            return sendChatError(
              reply,
              503,
              'WORKER_CHAT_UNAVAILABLE',
              'This worker does not advertise a model available for chat.',
            );
          }

          let quota: WorkerChatQuotaState;
          try {
            quota = await consumeWorkerChatQuota(worker.id);
          } catch (error) {
            const mapped = mapWorkerChatError(error);
            if (mapped.unexpected) {
              request.log.warn(
                {
                  event: 'worker_chat_quota_failed',
                  workerId: worker.id,
                  code: mapped.code,
                },
                'worker chat quota failed',
              );
            }
            return sendChatError(
              reply,
              mapped.statusCode,
              mapped.code,
              mapped.message,
            );
          }

          let refund = true;
          let jobId: string | null = null;
          try {
            const outcome = await executeWorkerJob(
              {
                userId: worker.ownerUserId,
                model,
                messages: parsed.data.messages,
                maxTokens: workerChatMaxTokens(parsed.data.maxTokens),
                sampling: {
                  temperature: parsed.data.temperature,
                  top_p: parsed.data.top_p,
                  top_k: parsed.data.top_k,
                  repetitionPenalty:
                    parsed.data.repetitionPenalty ??
                    parsed.data.repetition_penalty,
                  stop:
                    parsed.data.stop === undefined
                      ? undefined
                      : Array.isArray(parsed.data.stop)
                        ? parsed.data.stop
                        : [parsed.data.stop],
                },
                purpose: 'worker_chat',
              },
              {
                onSubmitted: (submitted) => {
                  jobId = submitted.jobId;
                },
              },
              request.log,
              { verify: false },
            );

            if (
              outcome.status !== 'completed' ||
              outcome.outputTokens === 0 ||
              outcome.output.trim().length === 0
            ) {
              request.log.warn(
                {
                  event: 'worker_chat_empty_output',
                  workerId: worker.id,
                  jobId: outcome.jobId,
                  code: 'EMPTY_RESPONSE',
                },
                'worker chat produced no output',
              );
              return sendChatError(
                reply,
                502,
                'EMPTY_RESPONSE',
                'The worker returned no text. Your free message was not used.',
              );
            }

            // A real response was produced: keep the consumed request even if
            // sending the reply fails.
            refund = false;
            return reply.code(200).send({
              id: `chatcmpl-${outcome.jobId}`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [
                {
                  message: { role: 'assistant', content: outcome.output },
                  index: 0,
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: outcome.inputTokens,
                completion_tokens: outcome.outputTokens,
                total_tokens: outcome.inputTokens + outcome.outputTokens,
              },
              jobId: outcome.jobId,
              status: outcome.status,
              output: outcome.output,
              workerChat: {
                limit: quota.limit,
                remaining: quota.remaining,
                used: quota.used,
              },
            });
          } catch (error) {
            const mapped = mapWorkerChatError(error);
            request.log.warn(
              {
                event: 'worker_chat_failed',
                workerId: worker.id,
                ...(jobId === null ? {} : { jobId }),
                code: mapped.code,
              },
              'worker chat failed',
            );
            return sendChatError(
              reply,
              mapped.statusCode,
              mapped.code,
              mapped.message,
            );
          } finally {
            if (refund) {
              await refundWorkerChatQuota(worker.id, quota.usageDay).catch(
                () => {
                  // A failed refund must not mask the original response. The
                  // request stays consumed rather than failing the client.
                  request.log.warn(
                    {
                      event: 'worker_chat_refund_failed',
                      workerId: worker.id,
                      usageDay: quota.usageDay,
                    },
                    'worker chat refund failed',
                  );
                },
              );
            }
          }
        },
      );
    },
    { prefix: '/v1' },
  );
}
