import { createHash, timingSafeEqual } from 'node:crypto';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { db } from '../db/client.js';
import { workerReputation, workers } from '../db/schema.js';

/**
 * Operator-only worker administration routes (`/v1/admin/workers/*`).
 *
 * Unlike the API-key based model registry admin routes, operator actions here
 * authenticate with the deployment's `ADMIN_TOKEN` only: an operator holds the
 * token, not a user's API key. The token is optional so local/dev deployments
 * that never run verification can start; releasing then answers 503 instead of
 * silently accepting any request.
 */

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Constant-time token comparison. Both sides are hashed first so the compare
 * never leaks the token length through `timingSafeEqual`'s equal-length
 * precondition (same pattern as the worker sidecar's launch token).
 */
function tokenMatches(expected: string, presented: string | null): boolean {
  if (presented === null) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const presentedDigest = createHash('sha256').update(presented).digest();
  return timingSafeEqual(expectedDigest, presentedDigest);
}

function bearerToken(header: string | undefined): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  return BEARER_PATTERN.exec(header.trim())?.[1] ?? null;
}

export function registerAdminWorkersRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.post<{ Params: { id: string } }>(
        '/workers/:id/release',
        async (request, reply) => {
          const adminToken = config.ADMIN_TOKEN;
          if (adminToken === undefined || adminToken.length === 0) {
            return reply
              .code(503)
              .send({ error: { code: 'ADMIN_TOKEN_UNSET' } });
          }

          if (
            !tokenMatches(
              adminToken,
              bearerToken(request.headers.authorization),
            )
          ) {
            return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } });
          }

          const workerId = request.params.id;
          if (!UUID_PATTERN.test(workerId)) {
            return reply.code(404).send({ error: { code: 'WORKER_NOT_FOUND' } });
          }

          try {
            const [worker] = await db
              .select({ id: workers.id })
              .from(workers)
              .where(eq(workers.id, workerId))
              .limit(1);
            if (!worker) {
              return reply
                .code(404)
                .send({ error: { code: 'WORKER_NOT_FOUND' } });
            }

            // Only an actually quarantined row changes: releasing an
            // unquarantined worker is an idempotent no-op and must not bump
            // updated_at or any counter.
            await db
              .update(workerReputation)
              .set({
                quarantinedAt: null,
                quarantineReason: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(workerReputation.workerId, workerId),
                  isNotNull(workerReputation.quarantinedAt),
                ),
              );

            request.log.info(
              { event: 'quarantine_released', workerId },
              'worker quarantine released',
            );
            return reply.code(200).send({ workerId, released: true });
          } catch (error) {
            request.log.error({ err: error }, 'worker release failed');
            return reply.code(500).send({ error: { code: 'INTERNAL' } });
          }
        },
      );
    },
    { prefix: '/v1/admin' },
  );
}
