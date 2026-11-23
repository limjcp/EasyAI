import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticateWorker } from '../auth/middleware.js';
import { loadWorkerWallet } from '../credits/workerCredits.js';
import {
  PROTOCOL_VERSION,
  appendHardwareProfile,
  recordHeartbeat,
  refreshWorkerSession,
  registerWorker,
  rejectAssignment,
  revokeWorkerSelf,
} from '../workers/registry.js';
import { HEARTBEAT_TTL_SECONDS } from '../redis/keys.js';
import { checkWorkerRegisterRateLimit } from '../workers/registerRateLimit.js';
import { checkWorkerRecoverRateLimit } from '../workers/recoverRateLimit.js';
import { recoverWorker } from '../workers/recovery.js';
import {
  assignmentParamsSchema,
  correlationId,
  handleRouteError,
  headerValue,
  parse,
  rejectIncompatibleProtocol,
  requestIdField,
  requireWorker,
  sendError,
} from './workerHttp.js';
import { registerWorkerExecRoutes } from './workerExec.js';

const registerSchema = z
  .object({
    protocolVersion: z.unknown().optional(),
    protocol_version: z.unknown().optional(),
    devicePublicKey: z.string().min(1).max(4096),
    enrollToken: z.string().min(1).max(256).optional(),
    requestId: requestIdField,
  })
  .passthrough();

const recoverySchema = z
  .object({
    protocolVersion: z.unknown().optional(),
    protocol_version: z.unknown().optional(),
    recoveryCode: z.string().min(1).max(128),
    devicePublicKey: z.string().min(1).max(4096),
    requestId: requestIdField,
  })
  .passthrough();

const refreshSchema = z
  .object({
    refreshToken: z.string().min(1).max(4096),
    requestId: requestIdField,
  })
  .passthrough();

const heartbeatSchema = z
  .object({
    availableRamMb: z.number().min(0).max(10_000_000),
    availableVramMb: z.number().min(0).max(10_000_000),
    gpuUtilization: z.number().min(0).max(100),
    temperatureC: z.number().min(-100).max(200),
    requestId: requestIdField,
  })
  .passthrough();

const capabilitiesSchema = z
  .object({
    cpuJson: z.record(z.unknown()).optional(),
    gpuJson: z.record(z.unknown()).optional(),
    ramTotalMb: z.number().int().min(0).max(10_000_000).optional(),
    ramAvailableMb: z.number().int().min(0).max(10_000_000).optional(),
    backendCapabilities: z.record(z.unknown()).optional(),
    benchmarkJson: z.record(z.unknown()).optional(),
    requestId: requestIdField,
  })
  .passthrough();

const walletQuerySchema = z.object({
  // A malformed `limit` falls back to the default instead of failing the GET.
  limit: z.coerce.number().catch(20).default(20),
});

const rejectSchema = z
  .object({
    reason: z.string().min(1).max(500),
    requestId: requestIdField,
  })
  .passthrough();

/**
 * Worker-control routes (`/v1/worker/*`). Every response carries an
 * `x-request-id` correlation header; incompatible protocol versions are
 * rejected with 410 before any state is mutated.
 */
export function registerWorkerRoutes(app: FastifyInstance): void {
  app.register(
    async (scope) => {
      scope.addHook('onSend', async (request, reply, payload) => {
        reply.header('x-request-id', correlationId(request));
        return payload;
      });

      scope.post(
        '/register',
        {
          // The default request log records the client IP. Registration is
          // public and unauthenticated, so keep only warnings/errors here.
          logLevel: 'warn',
          // `onRequest` runs before content-type negotiation and body parsing,
          // so malformed JSON, oversized bodies, and unsupported content types
          // still spend one attempt from the same per-IP budget. Denying here
          // short-circuits the lifecycle (no parser, no handler, no Postgres).
          // `request.ip` honors the app-level `trustProxy: true` setting.
          onRequest: async (request, reply) => {
            if (!checkWorkerRegisterRateLimit(request.ip)) {
              return reply.code(429).send({ error: { code: 'RATE_LIMITED' } });
            }
          },
        },
        async (request, reply) => {
          try {
            const body = parse(registerSchema, request.body, reply);
            if (!body) {
              return reply;
            }

            const protocolVersion =
              body.protocolVersion ??
              body.protocol_version ??
              headerValue(request, 'x-protocol-version');
            if (!protocolVersion) {
              return sendError(reply, 400, 'VALIDATION_FAILED');
            }

            const result = await registerWorker({
              protocolVersion,
              devicePublicKey: body.devicePublicKey,
              enrollToken: body.enrollToken,
            });
            return reply.code(201).send(result);
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/recover',
        {
          // Public and unauthenticated: keep request bodies and client IPs
          // out of the default request log.
          logLevel: 'warn',
          onRequest: async (request, reply) => {
            if (!checkWorkerRecoverRateLimit(request.ip)) {
              return reply.code(429).send({ error: { code: 'RATE_LIMITED' } });
            }
          },
        },
        async (request, reply) => {
          try {
            const body = parse(recoverySchema, request.body, reply);
            if (!body) {
              return reply;
            }

            const protocolVersion =
              body.protocolVersion ??
              body.protocol_version ??
              headerValue(request, 'x-protocol-version');
            if (!protocolVersion) {
              return sendError(reply, 400, 'VALIDATION_FAILED');
            }
            if (protocolVersion !== PROTOCOL_VERSION) {
              return reply.code(410).send({
                error: {
                  code: 'PROTOCOL_INCOMPATIBLE',
                  message: `expected protocol_version ${PROTOCOL_VERSION}`,
                },
              });
            }

            const result = await recoverWorker({
              recoveryCode: body.recoveryCode,
              devicePublicKey: body.devicePublicKey,
            });
            return reply.code(200).send(result);
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post('/session/refresh', async (request, reply) => {
        try {
          if (rejectIncompatibleProtocol(request, reply)) {
            return reply;
          }
          const body = parse(refreshSchema, request.body, reply);
          if (!body) {
            return reply;
          }
          const result = await refreshWorkerSession(body.refreshToken);
          return reply.code(200).send(result);
        } catch (error) {
          return handleRouteError(request, reply, error);
        }
      });

      scope.post(
        '/revoke-self',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const result = await revokeWorkerSelf(request.worker.id);
            return reply.code(200).send(result);
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/heartbeat',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const body = parse(heartbeatSchema, request.body, reply);
            if (!body) {
              return reply;
            }

            const workerId = request.worker.id;
            const result = await recordHeartbeat(
              workerId,
              request.workerSessionId,
              {
                availableRamMb: body.availableRamMb,
                availableVramMb: body.availableVramMb,
                gpuUtilization: body.gpuUtilization,
                temperatureC: body.temperatureC,
                requestId: correlationId(request),
              },
              {
                onUptimeError: (error) => {
                  request.log.warn(
                    { err: error, workerId },
                    'uptime bonus accrual failed',
                  );
                },
              },
            );
            return reply.code(200).send({
              ok: true,
              workerId: result.workerId,
              sessionId: result.sessionId,
              heartbeatTtlSeconds: HEARTBEAT_TTL_SECONDS,
            });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      // Read-only wallet view. A GET never creates the account; a worker
      // without one simply sees zeros. `limit` is clamped to the ledger
      // module's 1..50 recent-event range.
      scope.get(
        '/wallet',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const query = parse(walletQuerySchema, request.query, reply);
            if (!query) {
              return reply;
            }
            const limit = Math.min(
              50,
              Math.max(1, Math.trunc(Number(query.limit))),
            );
            const wallet = await loadWorkerWallet(request.worker.id, limit);
            return reply.code(200).send(wallet);
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/capabilities',
        { preHandler: authenticateWorker },
        async (request, reply) => {
          try {
            if (rejectIncompatibleProtocol(request, reply)) {
              return reply;
            }
            if (!requireWorker(request, reply)) {
              return reply;
            }
            const body = parse(capabilitiesSchema, request.body, reply);
            if (!body) {
              return reply;
            }

            const result = await appendHardwareProfile(request.worker.id, {
              cpuJson: body.cpuJson,
              gpuJson: body.gpuJson,
              ramTotalMb: body.ramTotalMb,
              ramAvailableMb: body.ramAvailableMb,
              backendCapabilities: body.backendCapabilities,
              benchmarkJson: body.benchmarkJson,
            });
            return reply.code(201).send({
              hardwareProfileId: result.hardwareProfileId,
              observedAt: result.observedAt,
            });
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );

      scope.post(
        '/assignments/:id/reject',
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
            const body = parse(rejectSchema, request.body, reply);
            if (!body) {
              return reply;
            }

            const result = await rejectAssignment(
              request.worker.id,
              params.id,
              body.reason,
            );
            return reply.code(200).send(result);
          } catch (error) {
            return handleRouteError(request, reply, error);
          }
        },
      );
    },
    { prefix: '/v1/worker' },
  );

  registerWorkerExecRoutes(app);
}
