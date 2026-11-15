import { and, eq, isNull } from 'drizzle-orm';
import {
  API_KEY_SECRET_PREFIX,
  generateApiKeySecret,
  hashApiKeySecret,
} from '../auth/keys.js';
import { db } from '../db/client.js';
import { workerEnrollTokens } from '../db/schema.js';

/** Public enrollment token namespace: `enr_` + 32 base62 characters. */
export const WORKER_ENROLL_TOKEN_PREFIX = 'enr_';
/** Prefix length persisted for display/identification: `enr_` + 8 chars. */
export const WORKER_ENROLL_TOKEN_DISPLAY_PREFIX_LENGTH = 12;
/** Public tokens are single-use and valid for 30 minutes. */
export const WORKER_ENROLL_TOKEN_TTL_MS = 30 * 60 * 1000;

const WORKER_ENROLL_TOKEN_PATTERN = /^enr_[0-9A-Za-z]{32}$/;

/** Caller-provided Drizzle transaction, so locking and writes share one tx. */
export type WorkerEnrollTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

export interface IssuedWorkerEnrollToken {
  /** Full token. Returned exactly once; only the hash is persisted. */
  token: string;
  expiresAt: Date;
}

/**
 * True for a syntactically valid public token. Shape is checked before any
 * database lookup so malformed values cannot reach Postgres.
 */
export function isPublicEnrollToken(token: string): boolean {
  return WORKER_ENROLL_TOKEN_PATTERN.test(token);
}

/**
 * Generates `enr_` + 32 base62 characters using the API-key generator, so the
 * public token alphabet stays identical without duplicating randomness code.
 */
export function generateWorkerEnrollToken(): string {
  return (
    WORKER_ENROLL_TOKEN_PREFIX +
    generateApiKeySecret().slice(API_KEY_SECRET_PREFIX.length)
  );
}

/** Peppered SHA-256 of the raw token; the only representation persisted. */
export function hashWorkerEnrollToken(token: string): string {
  return hashApiKeySecret(token);
}

/**
 * Mints a single-use public enrollment token and stores only its peppered
 * hash. The raw token is returned once and never written to the database.
 */
export async function issueWorkerEnrollToken(
  now = new Date(),
): Promise<IssuedWorkerEnrollToken> {
  const token = generateWorkerEnrollToken();
  const expiresAt = new Date(now.getTime() + WORKER_ENROLL_TOKEN_TTL_MS);

  await db.insert(workerEnrollTokens).values({
    tokenHash: hashWorkerEnrollToken(token),
    tokenPrefix: token.slice(0, WORKER_ENROLL_TOKEN_DISPLAY_PREFIX_LENGTH),
    expiresAt,
  });

  return { token, expiresAt };
}

export type LockedWorkerEnrollToken =
  | { status: 'active'; tokenHash: string }
  | { status: 'invalid' }
  | { status: 'expired' }
  | { status: 'used' };

/**
 * Locks (SELECT ... FOR UPDATE) and classifies a public token inside the
 * caller's transaction. Holding the row lock through worker creation makes
 * concurrent redemptions serialize: the first transaction consumes the token,
 * and every later one observes `consumed_at` and returns `used`.
 *
 * `invalid` covers both malformed tokens and unknown hashes so callers can
 * return one indistinguishable 401.
 */
export async function lockWorkerEnrollToken(
  tx: WorkerEnrollTransaction,
  token: string,
  now = new Date(),
): Promise<LockedWorkerEnrollToken> {
  if (!isPublicEnrollToken(token)) {
    return { status: 'invalid' };
  }

  const tokenHash = hashWorkerEnrollToken(token);
  const [row] = await tx
    .select({
      expiresAt: workerEnrollTokens.expiresAt,
      consumedAt: workerEnrollTokens.consumedAt,
    })
    .from(workerEnrollTokens)
    .where(eq(workerEnrollTokens.tokenHash, tokenHash))
    .for('update')
    .limit(1);

  if (!row) {
    return { status: 'invalid' };
  }
  // A consumed token reports "used" even after its expiry: a replay is still
  // a replay, and this matches the seed-token 403 contract.
  if (row.consumedAt !== null) {
    return { status: 'used' };
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { status: 'expired' };
  }
  return { status: 'active', tokenHash };
}

/**
 * Marks a locked token consumed by the worker created in the same transaction.
 * The lookup is by peppered hash (the raw token is never persisted) and the
 * `consumed_at IS NULL` predicate fails closed if the lock invariant is ever
 * violated.
 */
export async function consumeWorkerEnrollToken(
  tx: WorkerEnrollTransaction,
  tokenHash: string,
  workerId: string,
  now = new Date(),
): Promise<void> {
  const [updated] = await tx
    .update(workerEnrollTokens)
    .set({ consumedAt: now, consumedWorkerId: workerId })
    .where(
      and(
        eq(workerEnrollTokens.tokenHash, tokenHash),
        isNull(workerEnrollTokens.consumedAt),
      ),
    )
    .returning({ id: workerEnrollTokens.id });

  if (!updated) {
    throw new Error('enroll token consumption lost its row lock');
  }
}
