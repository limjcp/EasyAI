import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { issueWorkerEnrollToken } from '../workers/enrollTokens.js';
import { checkWorkerEnrollRateLimit } from '../workers/enrollRateLimit.js';

/** True only for `application/json` (parameters such as charset are ignored). */
function isJsonContentType(value: string | string[] | undefined): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) {
    return false;
  }
  return raw.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/**
 * Public worker enrollment-token issuance.
 *
 * `POST /v1/worker/enroll-token` requires no authentication: the token it
 * returns is itself the enrollment credential. The response contains the raw
 * token exactly once and it is never logged. Issuance requires a JSON request;
 * anything else receives 415 before any quota is spent, so a cross-site
 * `no-cors` form post cannot exhaust the victim IP's token budget. The per-IP
 * in-memory limiter runs after that gate and before body parsing, so each JSON
 * attempt is counted even when the body is malformed. The fourth JSON request
 * in an hour receives 429.
 */
export function registerWorkerEnrollRoutes(app: FastifyInstance): void {
  app.post(
    '/v1/worker/enroll-token',
    {
      // The default request log records the client IP; enrollment is public
      // and token-bearing, so keep only warnings/errors here.
      logLevel: 'warn',
      onRequest: async (request, reply) => {
        // Reject non-JSON before spending quota: a cross-site simple request
        // can never mint a token, so charging it would only let an attacker
        // exhaust the victim IP's budget. Requiring `application/json` needs a
        // CORS preflight cross-site.
        if (!isJsonContentType(request.headers['content-type'])) {
          return reply
            .code(415)
            .send({ error: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
        }
        // Count each JSON attempt before parsing, so malformed bodies still
        // spend one attempt and cannot reset or dodge the per-IP budget.
        if (!checkWorkerEnrollRateLimit(request.ip)) {
          return reply.code(429).send({ error: { code: 'RATE_LIMITED' } });
        }
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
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
