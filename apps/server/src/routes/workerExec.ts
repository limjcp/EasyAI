/**
 * Worker execution routes (`/v1/worker/assignments*`, worker-execution plan
 * Task 2).
 *
 * Poll → accept → tokens → complete is the worker-side half of the execution
 * protocol:
 * - poll lists the worker's claimable assignments for each job's current
 *   attempt;
 * - accept is the only place the prompt is returned, and it comes from the
 *   ephemeral Redis hold (never Postgres);
 * - tokens appends `{token,index}` chunks to the assignment's Redis Stream
 *   after validating request-level caps and index continuity;
 * - complete marks the assignment done and appends the imported `STREAM_EOF`
 *   marker at the next contiguous index so `StreamTokenExecutor` can end.
 *
 * Privacy: token text and prompt text are execution payload. This module
 * never logs chunk contents and never persists either value.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateWorker } from '../auth/middleware.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../jobs/service.js';
import { readPromptHold } from '../jobs/promptHold.js';
import { STREAM_EOF, appendTokenChunks } from '../jobs/tokenStream.js';
import { getRedis } from '../redis/client.js';
import { tokensKey } from '../redis/keys.js';
import {
  acceptAssignment,
  completeAssignment,
  listClaimableAssignments,
  requireAcceptableAssignment,
  requireExecutableAssignment,
} from '../workers/registry.js';
import {
  assignmentParamsSchema,
  correlationId,
  handleRouteError,
  parse,
  rejectIncompatibleProtocol,
  requireWorker,
  sendError,
} from './workerHttp.js';

/** Request-level chunk cap; Task 4 batches generation output in this size. */
export const TOKEN_BATCH_MAX = 128;

/**
 * Grace period for the gateway's submit → hold-write window. `submitJob`
 * makes the assignment READY before `executeWorkerJob` writes the prompt hold,
 * so a fast worker can poll and accept a few milliseconds too early. Waiting
 * briefly turns that into a successful accept instead of a 409 + reject.
 */
export const PROMPT_HOLD_GRACE_MS = 500;
const PROMPT_HOLD_POLL_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPromptHoldWithGrace(
  jobId: string,
): Promise<string | null> {
  const deadline = Date.now() + PROMPT_HOLD_GRACE_MS;
  let prompt = await readPromptHold(jobId);
  while (prompt === null && Date.now() < deadline) {
    await sleep(PROMPT_HOLD_POLL_MS);
    prompt = await readPromptHold(jobId);
  }
  return prompt;
}

const tokensBodySchema = z
  .object({
    chunks: z.array(
      z.object({
        token: z.string(),
        index: z.number().int().min(0),
      }),
    ),
  })
  .passthrough();

/**
 * Index of the last entry currently in the assignment's stream, or `null`
 * when the stream is empty. `XREVRANGE ... COUNT 1` keeps this O(1); the
 * value is authoritative for continuity checks because the transport has no
 * counter of its own.
 */
async function lastTokenIndex(assignmentId: string): Promise<number | null> {
  const redis = await getRedis();
  const entry = await redis.xLastEntry(tokensKey(assignmentId));
  if (!entry) {
    return null;
  }
  const raw = entry.fields.index;
  const index = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(index) || index < 0) {
    // Never include the token text: only entry/index shape is loggable.
    throw new Error('malformed token stream entry');
  }
  return index;
}

export function registerWorkerExecRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.addHook('onSend', async (request, reply, payload) => {
        reply.header('x-request-id', correlationId(request));
        return payload;
      });

      scope.get(
        '/assignments',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const assignments = await listClaimableAssignments(
              request.worker.id,
            );
            return reply.code(200).send({ assignments });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/accept',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }

            const pending = await requireAcceptableAssignment(
              request.worker.id,
              params.id,
            );
            // Read the hold BEFORE the conditional update: an expired/missing
            // hold must fail closed without leaving the row ACCEPTED (which
            // would force a /reject + replan on the retry). The short grace
            // window absorbs the submit → hold-write race. The residual
            // check-then-act window is acceptable: a concurrent accept still
            // loses the conditional update and gets 409.
            const prompt = await readPromptHoldWithGrace(pending.jobId);
            if (prompt === null) {
              request.log.warn(
                {
                  assignmentId: pending.assignmentId,
                  jobId: pending.jobId,
                },
                'prompt hold missing or expired',
              );
              return sendError(reply, 409, 'ASSIGNMENT_NOT_READY');
            }

            const accepted = await acceptAssignment(
              request.worker.id,
              params.id,
            );
            return reply.code(200).send({
              assignmentId: accepted.assignmentId,
              jobId: accepted.jobId,
              prompt,
              maxTokens: accepted.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
            });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/tokens',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }
            const body = parse(tokensBodySchema, request.body, reply);
            if (!body) {
              return reply;
            }
            // 413 is the contract for an over-cap batch; a zod `.max()` here
            // would surface as 400 instead.
            if (body.chunks.length > TOKEN_BATCH_MAX) {
              return sendError(reply, 413, 'PAYLOAD_TOO_LARGE');
            }

            await requireExecutableAssignment(
              request.worker.id,
              params.id,
            );

            const last = await lastTokenIndex(params.id);
            let expected = last === null ? 0 : last + 1;
            for (const chunk of body.chunks) {
              if (chunk.index !== expected) {
                return sendError(reply, 409, 'INVALID_CHUNKS');
              }
              expected += 1;
            }

            await appendTokenChunks(params.id, body.chunks);
            return reply.code(200).send({ accepted: body.chunks.length });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/complete',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const params = parse(
              assignmentParamsSchema,
              request.params,
              reply,
            );
            if (!params) {
              return reply;
            }

            await completeAssignment(request.worker.id, params.id);
            // The terminator is appended at the next contiguous index; the
            // executor validates it exactly like a data chunk.
            const last = await lastTokenIndex(params.id);
            await appendTokenChunks(params.id, [
              { token: STREAM_EOF, index: last === null ? 0 : last + 1 },
            ]);
            return reply.code(200).send({ ok: true });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );
    },
    { prefix: '/v1/worker' },
  );
}
