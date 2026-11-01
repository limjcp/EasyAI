import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticateUser } from '../auth/middleware.js';
import { db } from '../db/client.js';
import { inferenceJobs, jobMetrics, models } from '../db/schema.js';

/**
 * Public catalogue and job-status endpoints (Task 9 contract).
 *
 * Both routes reuse the same user API-key auth as chat. Prompt content is
 * never stored, so the job view can only expose lifecycle status, timestamps,
 * usage counters, and per-metric row counts.
 */

const jobIdSchema = z.string().uuid();

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function registerPublicRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.get(
        '/models',
        { preHandler: authenticateUser },
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (!request.user) {
            return sendError(reply, 401, 'UNAUTHORIZED');
          }

          const rows = await db
            .select({
              modelKey: models.modelKey,
              revision: models.revision,
              architecture: models.architecture,
              quantization: models.quantization,
              status: models.status,
              createdAt: models.createdAt,
            })
            .from(models)
            .where(eq(models.status, 'active'))
            .orderBy(models.modelKey, models.revision);

          return reply.code(200).send({ object: 'list', data: rows });
        },
      );

      scope.get(
        '/jobs/:id',
        { preHandler: authenticateUser },
        async (request: FastifyRequest, reply: FastifyReply) => {
          if (!request.user) {
            return sendError(reply, 401, 'UNAUTHORIZED');
          }

          const parsed = jobIdSchema.safeParse(
            (request.params as { id?: string }).id,
          );
          if (!parsed.success) {
            return sendError(reply, 404, 'JOB_NOT_FOUND');
          }

          // Owner-scoped read: another user's job is indistinguishable from a
          // missing job.
          const [job] = await db
            .select({
              id: inferenceJobs.id,
              modelId: inferenceJobs.modelId,
              status: inferenceJobs.status,
              failureCode: inferenceJobs.failureCode,
              usageMetrics: inferenceJobs.usageMetrics,
              deadlineAt: inferenceJobs.deadlineAt,
              startedAt: inferenceJobs.startedAt,
              completedAt: inferenceJobs.completedAt,
              createdAt: inferenceJobs.createdAt,
            })
            .from(inferenceJobs)
            .where(
              and(
                eq(inferenceJobs.id, parsed.data),
                eq(inferenceJobs.userId, request.user.id),
              ),
            )
            .limit(1);

          if (!job) {
            return sendError(reply, 404, 'JOB_NOT_FOUND');
          }

          const metricRows = await db
            .select({ metricName: jobMetrics.metricName })
            .from(jobMetrics)
            .where(eq(jobMetrics.jobId, job.id));
          const metricCounts: Record<string, number> = {};
          for (const row of metricRows) {
            metricCounts[row.metricName] =
              (metricCounts[row.metricName] ?? 0) + 1;
          }

          const usage =
            job.usageMetrics && typeof job.usageMetrics === 'object'
              ? (job.usageMetrics as Record<string, unknown>)
              : {};

          return reply.code(200).send({
            jobId: job.id,
            status: job.status,
            modelId: job.modelId,
            failureCode: job.failureCode,
            createdAt: job.createdAt.toISOString(),
            startedAt: job.startedAt?.toISOString() ?? null,
            completedAt: job.completedAt?.toISOString() ?? null,
            deadlineAt: job.deadlineAt?.toISOString() ?? null,
            usage: {
              inputTokens: numeric(usage.inputTokens),
              outputTokens: numeric(usage.outputTokens),
              stageCount: numeric(usage.stageCount),
              attempt: numeric(usage.attempt),
            },
            metrics: {
              total: metricRows.length,
              counts: metricCounts,
            },
          });
        },
      );
    },
    { prefix: '/v1' },
  );
}
