import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { authenticateWorker } from '../auth/middleware.js';
import {
  PROTOCOL_VERSION,
  WorkerRegistryError,
  appendHardwareProfile,
  isProtocolCompatible,
  recordHeartbeat,
  refreshWorkerSession,
  registerWorker,
  rejectAssignment,
} from '../workers/registry.js';
import { HEARTBEAT_TTL_SECONDS } from '../redis/keys.js';

const requestIdField = z.string().min(1).max(256).optional();

const registerSchema = z
  .object({
    protocolVersion: z.unknown().optional(),
    protocol_version: z.unknown().optional(),
    devicePublicKey: z.string().min(1).max(4096),
    enrollToken: z.string().min(1).max(256).optional(),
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

const rejectSchema = z
  .object({
    reason: z.string().min(1).max(500),
    requestId: requestIdField,
  })
  .passthrough();

const assignmentParamsSchema = z.object({
  id: z.string().uuid(),
});

function headerValue(
  request: FastifyRequest,
  name: string,
): string | undefined {
  const raw = request.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function bodyRecord(request: FastifyRequest): Record<string, unknown> | null {
  const body = request.body;
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return null;
}

function bodyRequestId(request: FastifyRequest): string | undefined {
  const value = bodyRecord(request)?.requestId;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function bodyProtocolVersion(request: FastifyRequest): string | undefined {
  const body = bodyRecord(request);
  const value = body?.protocolVersion ?? body?.protocol_version;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:/+=@-]{1,256}$/;

/** Correlation ID: explicit header, body field, or Fastify's generated id. */
function correlationId(request: FastifyRequest): string {
  const candidate =
    headerValue(request, 'x-request-id') ?? bodyRequestId(request);
  // Never reflect arbitrary bytes into a response header.
  if (candidate !== undefined && REQUEST_ID_PATTERN.test(candidate)) {
    return candidate;
  }
  return request.id;
}

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

/**
 * Downgrade protection for every worker route except registration (which
 * requires its version in the body). A missing version is accepted for
 * backward-compatible session traffic; a present, mismatched version is not.
 */
function rejectIncompatibleProtocol(
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  const version =
    headerValue(request, 'x-protocol-version') ??
    bodyProtocolVersion(request) ??
    headerValue(request, 'protocol-version');
  if (version !== undefined && !isProtocolCompatible(version)) {
    sendError(reply, 410, 'PROTOCOL_INCOMPATIBLE');
    return true;
  }
  return false;
}

function parse<T>(
  schema: z.ZodType<T>,
  value: unknown,
  reply: FastifyReply,
): T | null {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    sendError(reply, 400, 'VALIDATION_FAILED');
    return null;
  }
  return result.data;
}

function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof WorkerRegistryError) {
    if (error.statusCode >= 500) {
      request.log.error({ err: error }, 'worker registry failure');
    }
    return sendError(reply, error.statusCode, error.code);
  }
  if (error instanceof ZodError) {
    return sendError(reply, 400, 'VALIDATION_FAILED');
  }
  request.log.error({ err: error }, 'worker route failed');
  return sendError(reply, 500, 'INTERNAL');
}

function requireWorker(
  request: FastifyRequest,
  reply: FastifyReply,
): request is FastifyRequest & { worker: NonNullable<FastifyRequest['worker']> } {
  if (!request.worker) {
    sendError(reply, 401, 'UNAUTHORIZED');
    return false;
  }
  return true;
}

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

      scope.post('/register', async (request, reply) => {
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
      });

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

            const result = await recordHeartbeat(
              request.worker.id,
              request.workerSessionId,
              {
                availableRamMb: body.availableRamMb,
                availableVramMb: body.availableVramMb,
                gpuUtilization: body.gpuUtilization,
                temperatureC: body.temperatureC,
                requestId: correlationId(request),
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
}
