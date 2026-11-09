import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import { waitlistEntries } from '../db/schema.js';
import {
  loadPublicStatus,
  publicStatusUnavailable,
  type PublicStatusResult,
} from '../status/publicStatus.js';
import { checkWaitlistRateLimit } from '../waitlist/rateLimit.js';

/**
 * Public website endpoints that do not require a user API key.
 *
 * `POST /v1/waitlist` records an invite request only. It never creates a
 * user, API key, enrollment token, or invite, and it never stores a raw IP.
 *
 * `GET /v1/public/status` exposes aggregate capacity only. `PublicSiteDeps`
 * lets tests inject a deterministic status result without touching Postgres.
 */
export interface PublicSiteDeps {
  /** Task 8 status loader; production uses the module-scope 30 s cache. */
  loadStatus?: typeof loadPublicStatus;
  /** Reserved clock injection for deterministic status tests. */
  now?: () => Date;
}

/**
 * Weak ETag derived only from public aggregate values. `generatedAt` changes
 * with each cache fill, so a cached body keeps the same validator for its
 * whole 30 s lifetime.
 */
function statusEtag(body: PublicStatusResult['body']): string {
  return `W/"${body.generatedAt}-${body.workers.active}-${body.models.length}"`;
}

function ifNoneMatchMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (typeof header !== 'string') {
    return false;
  }
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === etag || value === '*');
}

/**
 * Shape check runs before email syntax is judged separately. That split is what
 * lets a malformed payload report `INVALID_REQUEST` while a well-formed request
 * with an unusable address reports the more specific `INVALID_EMAIL`.
 */
const waitlistSchema = z.object({
  email: z.string().max(254),
  audience: z.enum(['api', 'contributor', 'both']),
  tier: z.string().optional(),
  os: z.string().optional(),
  gpu: z.string().max(120).optional(),
  note: z.string().max(500).optional(),
  source: z.string().max(200),
  consent: z.boolean().optional().default(false),
  website: z.string().max(200).optional().default(''),
});

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254);

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
): FastifyReply {
  return reply.code(statusCode).send({ error: { code } });
}

/**
 * Drizzle wraps driver failures; inspect both the outer error and its cause.
 * A unique violation can still surface despite `onConflictDoNothing()` under
 * concurrent inserts, and it is the same success outcome for the caller.
 */
function isUniqueViolation(error: unknown): boolean {
  const direct = (error as { code?: unknown } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return direct === '23505' || cause === '23505';
}

/** Log-safe correlation value; the address itself is never logged. */
function emailHash(email: string): string {
  return createHash('sha256').update(email).digest('hex').slice(0, 8);
}

export function registerPublicSiteRoutes(
  app: FastifyInstance,
  deps: PublicSiteDeps = {},
): void {
  app.get(
    '/v1/public/status',
    {
      // The default request log records the client IP; the public status route
      // is deliberately aggregate-only, so keep only warnings/errors here.
      logLevel: 'warn',
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const now = deps.now?.();
      const loadStatus = deps.loadStatus ?? loadPublicStatus;

      let result: PublicStatusResult;
      try {
        result = await loadStatus(now);
      } catch {
        // The loader owns the documented 503 body. Log no error details: a
        // driver message can contain connection strings or other internals.
        request.log.error(
          { route: 'public-status', status: 503 },
          'public status unavailable',
        );
        result = publicStatusUnavailable(now ?? new Date());
      }

      if (result.httpStatus === 503) {
        return reply
          .code(503)
          .header('cache-control', 'no-store')
          .send(result.body);
      }

      const etag = statusEtag(result.body);
      reply.header(
        'cache-control',
        'public, max-age=30, stale-while-revalidate=30',
      );
      reply.header('etag', etag);

      if (ifNoneMatchMatches(request.headers['if-none-match'], etag)) {
        return reply.code(304).send();
      }
      return reply.code(200).send(result.body);
    },
  );

  app.post(
    '/v1/waitlist',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;

      // Honeypot first: bots that fill the hidden `website` field get the same
      // silent success as humans, and nothing is validated, limited, or stored.
      if (
        body.website !== undefined &&
        body.website !== null &&
        body.website !== ''
      ) {
        return reply.code(200).send({ ok: true });
      }

      const parsed = waitlistSchema.safeParse(body);
      if (!parsed.success) {
        return sendError(reply, 400, 'INVALID_REQUEST');
      }

      const parsedEmail = emailSchema.safeParse(parsed.data.email);
      if (!parsedEmail.success) {
        return sendError(reply, 400, 'INVALID_EMAIL');
      }

      if (!parsed.data.consent) {
        return sendError(reply, 400, 'CONSENT_REQUIRED');
      }

      if (!checkWaitlistRateLimit(request.ip)) {
        return sendError(reply, 429, 'RATE_LIMITED');
      }

      const email = parsedEmail.data;
      try {
        await db
          .insert(waitlistEntries)
          .values({
            email,
            audience: parsed.data.audience,
            tier: parsed.data.tier,
            os: parsed.data.os,
            gpu: parsed.data.gpu,
            note: parsed.data.note,
            source: parsed.data.source,
          })
          .onConflictDoNothing();
      } catch (error) {
        if (!isUniqueViolation(error)) {
          // Never log the payload (email, note, GPU, or other PII).
          request.log.error(
            { route: 'waitlist', status: 503 },
            'waitlist unavailable',
          );
          return sendError(reply, 503, 'WAITLIST_UNAVAILABLE');
        }
      }

      request.log.info(
        { route: 'waitlist', status: 200, emailHash: emailHash(email) },
        'waitlist request accepted',
      );
      return reply.code(200).send({ ok: true });
    },
  );
}
