/**
 * Shared HTTP conventions for `/v1/worker/*` routes.
 *
 * These helpers encode cross-task contracts that must stay identical across
 * worker-control and worker-execution endpoints: the `x-request-id` echo, the
 * exact `{error:{code}}` body, protocol downgrade rejection, and the worker
 * auth guard. They live here (rather than in either route module) so the
 * execution routes never fork a second, subtly different implementation.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { errorSummary } from '../logger.js';
import {
  WorkerRegistryError,
  isProtocolCompatible,
} from '../workers/registry.js';

export const requestIdField = z.string().min(1).max(256).optional();

export const assignmentParamsSchema = z.object({
  id: z.string().uuid(),
});

export function headerValue(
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
export function correlationId(request: FastifyRequest): string {
  const candidate =
    headerValue(request, 'x-request-id') ?? bodyRequestId(request);
  // Never reflect arbitrary bytes into a response header.
  if (candidate !== undefined && REQUEST_ID_PATTERN.test(candidate)) {
    return candidate;
  }
  return request.id;
}

export function sendError(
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
export function rejectIncompatibleProtocol(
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

export function parse<T>(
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

export function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (error instanceof WorkerRegistryError) {
    if (error.statusCode >= 500) {
      request.log.error(
        { err: errorSummary(error) },
        'worker registry failure',
      );
    }
    return sendError(reply, error.statusCode, error.code);
  }
  if (error instanceof ZodError) {
    return sendError(reply, 400, 'VALIDATION_FAILED');
  }
  request.log.error({ err: errorSummary(error) }, 'worker route failed');
  return sendError(reply, 500, 'INTERNAL');
}

export function requireWorker(
  request: FastifyRequest,
  reply: FastifyReply,
): request is FastifyRequest & { worker: NonNullable<FastifyRequest['worker']> } {
  if (!request.worker) {
    sendError(reply, 401, 'UNAUTHORIZED');
    return false;
  }
  return true;
}
