import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/client.js';
import { users, workers } from '../db/schema.js';
import {
  touchApiKeyLastUsed,
  verifyApiKey,
  type ApiKeyRow,
} from './keys.js';
import { verifySessionToken } from './workerAuth.js';

export type UserRow = typeof users.$inferSelect;
export type WorkerRow = typeof workers.$inferSelect;

declare module 'fastify' {
  interface FastifyRequest {
    /** Authenticated user, set by `authenticateUser`. */
    user?: UserRow;
    /** Verified API key, set by `authenticateUser`. */
    apiKey?: ApiKeyRow;
    /** Active worker, set by `authenticateWorker`. */
    worker?: WorkerRow;
    /** `worker_sessions.id` from the presented session token, if present. */
    workerSessionId?: string;
  }
}

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') {
    return null;
  }
  return BEARER_PATTERN.exec(header.trim())?.[1] ?? null;
}

/** Exactly `{ error: { code: 'UNAUTHORIZED' } }` per the API contract. */
function sendUnauthorized(reply: FastifyReply): void {
  reply.code(401).send({ error: { code: 'UNAUTHORIZED' } });
}

/**
 * Fastify preHandler for public/user routes. Accepts `Authorization: Bearer
 * <api key>`, rejects missing/revoked/expired keys and non-active users with
 * `401 {error:{code:'UNAUTHORIZED'}}`, and exposes `request.user` +
 * `request.apiKey` on success.
 */
export async function authenticateUser(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = bearerToken(request);
  if (!token) {
    sendUnauthorized(reply);
    return;
  }

  const apiKey = await verifyApiKey(token);
  if (!apiKey) {
    sendUnauthorized(reply);
    return;
  }

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, apiKey.userId))
    .limit(1);

  if (!user || user.status !== 'active') {
    sendUnauthorized(reply);
    return;
  }

  // Touch only after authorisation succeeds: suspended users and rejected
  // keys must leave `last_used_at` untouched.
  const lastUsedAt = await touchApiKeyLastUsed(apiKey.id);
  request.apiKey = { ...apiKey, lastUsedAt };
  request.user = user;
}

/**
 * Fastify preHandler for worker-control routes. Accepts `Authorization: Bearer
 * <worker session JWT>`, rejects missing/invalid/expired session tokens and
 * revoked workers with `401 {error:{code:'UNAUTHORIZED'}}`, and exposes
 * `request.worker` on success.
 */
export async function authenticateWorker(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = bearerToken(request);
  if (!token) {
    sendUnauthorized(reply);
    return;
  }

  let payload;
  try {
    payload = await verifySessionToken(token);
  } catch {
    sendUnauthorized(reply);
    return;
  }

  const [worker] = await db
    .select()
    .from(workers)
    .where(eq(workers.id, payload.wid))
    .limit(1);

  if (!worker || worker.revokedAt !== null || worker.status === 'revoked') {
    sendUnauthorized(reply);
    return;
  }

  request.worker = worker;
  if (typeof payload.sid === 'string' && payload.sid.length > 0) {
    request.workerSessionId = payload.sid;
  }
}
