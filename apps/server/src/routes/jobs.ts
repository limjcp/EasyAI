import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateUser } from '../auth/middleware.js';
import {
  JobError,
  runChatCompletion,
  type ChatCompletionInput,
} from '../jobs/service.js';

const chatMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string().min(1).max(100_000),
});

/**
 * OpenAI-compatible subset for the non-streaming vertical slice. `stream` is
 * accepted (passthrough) but SSE is Task 8's responsibility.
 */
const chatCompletionSchema = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(chatMessageSchema).min(1).max(64),
    maxTokens: z.number().int().min(1).max(4_096).optional(),
    max_tokens: z.number().int().min(1).max(4_096).optional(),
  })
  .passthrough();

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

/**
 * Public job routes (`/v1/*`). The gateway (Task 8) owns SSE, quotas, and the
 * OpenAI response envelope; this route is the synchronous path through the
 * Task 7 jobs service.
 */
export function registerJobRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.post(
        '/chat/completions',
        { preHandler: authenticateUser },
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (!request.user) {
            return sendError(reply, 401, 'UNAUTHORIZED');
          }

          const parsed = chatCompletionSchema.safeParse(request.body ?? {});
          if (!parsed.success) {
            return sendError(reply, 400, 'VALIDATION_FAILED');
          }

          const input: ChatCompletionInput = {
            userId: request.user.id,
            model: parsed.data.model,
            messages: parsed.data.messages,
            maxTokens: parsed.data.maxTokens ?? parsed.data.max_tokens,
          };

          try {
            const result = await runChatCompletion(input);
            return reply.code(200).send({
              jobId: result.jobId,
              status: 'completed',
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
