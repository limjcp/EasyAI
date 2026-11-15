import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { issueWorkerEnrollToken } from '../workers/enrollTokens.js';
import { checkWorkerEnrollRateLimit } from '../workers/enrollRateLimit.js';

/**
 * Public worker enrollment-token issuance.
 *
 * `POST /v1/worker/enroll-token` requires no authentication: the token it
 * returns is itself the enrollment credential. The response contains the raw
 * token exactly once and it is never logged. Rate limiting is per-IP and
 * in-memory, so the fourth request in an hour receives 429.
 */
export function registerWorkerEnrollRoutes(app: FastifyInstance): void {
  app.post(
    '/v1/worker/enroll-token',
    {
      // The default request log records the client IP; enrollment is public
      // and token-bearing, so keep only warnings/errors here.
      logLevel: 'warn',
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkWorkerEnrollRateLimit(request.ip)) {
        return reply.code(429).send({ error: { code: 'RATE_LIMITED' } });
      }

      try {
        const issued = await issueWorkerEnrollToken();
        reply.header('cache-control', 'no-store');
        return reply.code(201).send({
          token: issued.token,
          expiresAt: issued.expiresAt,
        });
      } catch {
        // Never log the token or the client address. The driver error can
        // contain connection details, so log only route and status.
        request.log.error(
          { route: 'worker-enroll-token', status: 503 },
          'worker enrollment unavailable',
        );
        return reply
          .code(503)
          .send({ error: { code: 'ENROLL_UNAVAILABLE' } });
      }
    },
  );
}
