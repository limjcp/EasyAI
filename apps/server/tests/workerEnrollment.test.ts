import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  users,
  workerEnrollTokens,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { hashWorkerEnrollToken } from '../src/workers/enrollTokens.js';
import { resetWorkerEnrollRateLimit } from '../src/workers/enrollRateLimit.js';
import { resetWorkerRegisterRateLimit } from '../src/workers/registerRateLimit.js';

/**
 * Public worker enrollment integration tests. They expect a migrated Postgres
 * database (docker compose) and use unique values per run. Redis is not
 * touched: registration only writes Postgres and mints JWTs.
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const app = buildApp();
const createdTokenHashes = new Set<string>();
const createdWorkerIds = new Set<string>();

const BASE62 =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

beforeEach(() => {
  resetWorkerEnrollRateLimit();
  resetWorkerRegisterRateLimit();
});

afterAll(async () => {
  try {
    if (createdTokenHashes.size > 0) {
      await db
        .delete(workerEnrollTokens)
        .where(
          inArray(workerEnrollTokens.tokenHash, [...createdTokenHashes]),
        );
    }
    if (createdWorkerIds.size > 0) {
      await db
        .delete(workerSessions)
        .where(inArray(workerSessions.workerId, [...createdWorkerIds]));
      await db
        .delete(workers)
        .where(inArray(workers.id, [...createdWorkerIds]));
    }
  } finally {
    await app.close();
    await closeDb();
  }
});

async function issueToken(headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/worker/enroll-token',
    // Issuance requires a JSON request; the empty object is intentional.
    headers: { 'content-type': 'application/json', ...headers },
    payload: '{}',
  });
  if (res.statusCode === 201) {
    createdTokenHashes.add(hashWorkerEnrollToken(res.json().token));
  }
  return res;
}

async function register(
  enrollToken: string,
  protocolVersion: unknown = '1.0',
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    headers,
    payload: {
      protocolVersion,
      devicePublicKey: `ed25519:enrollment-test-${runId}-${randomUUID()}`,
      enrollToken,
    },
  });
  if (res.statusCode === 201) {
    createdWorkerIds.add(res.json().workerId);
  }
  return res;
}

function randomToken(): string {
  let suffix = '';
  for (let index = 0; index < 32; index += 1) {
    suffix += BASE62[Math.floor(Math.random() * BASE62.length)];
  }
  return `enr_${suffix}`;
}

describe('POST /v1/worker/enroll-token', () => {
  it('issues an enr_ token with a 30-minute expiry and stores only its hash', async () => {
    const before = Date.now();
    const res = await issueToken();
    expect(res.statusCode).toBe(201);

    const body = res.json() as { token: string; expiresAt: string };
    expect(body.token).toMatch(/^enr_[0-9A-Za-z]{32}$/);
    const expiresAtMs = Date.parse(body.expiresAt);
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + 29 * 60_000);
    expect(expiresAtMs).toBeLessThanOrEqual(before + 31 * 60_000);

    const [row] = await db
      .select()
      .from(workerEnrollTokens)
      .where(eq(workerEnrollTokens.tokenHash, hashWorkerEnrollToken(body.token)));
    expect(row).toBeDefined();
    expect(row!.tokenHash).not.toBe(body.token);
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.tokenPrefix).toBe(body.token.slice(0, 12));
    expect(row!.consumedAt).toBeNull();
    expect(row!.consumedWorkerId).toBeNull();
  });

  it('returns 429 on the fourth issuance per IP within an hour', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const allowed = await issueToken();
      expect(allowed.statusCode).toBe(201);
    }

    const limited = await issueToken();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: { code: 'RATE_LIMITED' } });
  });

  it('rejects non-JSON requests with 415 without spending quota', async () => {
    const headers = { 'x-forwarded-for': '198.51.100.12' };

    // Alternate missing and non-JSON content types. None may mint a token,
    // and none may charge the victim IP's budget.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res =
        attempt % 2 === 0
          ? await app.inject({
              method: 'POST',
              url: '/v1/worker/enroll-token',
              headers,
            })
          : await app.inject({
              method: 'POST',
              url: '/v1/worker/enroll-token',
              headers: { 'content-type': 'text/plain', ...headers },
              payload: 'please issue a token',
            });
      expect(res.statusCode).toBe(415);
      expect(res.json()).toEqual({
        error: { code: 'UNSUPPORTED_MEDIA_TYPE' },
      });
    }

    // Five rejected non-JSON attempts did not consume the three-per-hour
    // budget: a valid JSON request from the same address still succeeds.
    const valid = await issueToken(headers);
    expect(valid.statusCode).toBe(201);
  });

  it('counts malformed JSON requests and 429s before issuance', async () => {
    const headers = { 'x-forwarded-for': '198.51.100.13' };

    // Malformed JSON reaches the parser only after the limiter hook spends an
    // attempt. Three parser failures exhaust the same budget as valid calls.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/worker/enroll-token',
        headers: { 'content-type': 'application/json', ...headers },
        payload: '{"token":',
      });
      expect(res.statusCode).toBe(400);
    }

    // The fourth JSON request is denied by the hook before body parsing.
    const overLimit = await app.inject({
      method: 'POST',
      url: '/v1/worker/enroll-token',
      headers: { 'content-type': 'application/json', ...headers },
      payload: '{}',
    });
    expect(overLimit.statusCode).toBe(429);
    expect(overLimit.json()).toEqual({ error: { code: 'RATE_LIMITED' } });

    // A well-formed request from the same address is still limited: the
    // malformed JSON attempts consumed the shared per-IP budget.
    const stillLimited = await issueToken(headers);
    expect(stillLimited.statusCode).toBe(429);
    expect(stillLimited.json()).toEqual({ error: { code: 'RATE_LIMITED' } });
  });
});

describe('POST /v1/worker/register with a public enr_ token', () => {
  it('registers once, marks the token consumed, and uses the seed owner', async () => {
    const issued = await issueToken();
    const token = issued.json().token as string;

    const res = await register(token);
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      workerId: string;
      sessionToken: string;
      refreshToken: string;
    };
    expect(body.workerId).toBeTruthy();
    expect(body.sessionToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();

    const [row] = await db
      .select()
      .from(workerEnrollTokens)
      .where(eq(workerEnrollTokens.tokenHash, hashWorkerEnrollToken(token)));
    expect(row!.consumedAt).toBeInstanceOf(Date);
    expect(row!.consumedWorkerId).toBe(body.workerId);

    const [worker] = await db
      .select()
      .from(workers)
      .where(eq(workers.id, body.workerId));
    expect(worker).toBeDefined();
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, 'seed@easyai.local'));
    expect(worker!.ownerUserId).toBe(owner!.id);
  });

  it('rejects a second use with 403 ENROLL_TOKEN_USED', async () => {
    const issued = await issueToken();
    const token = issued.json().token as string;

    const first = await register(token);
    expect(first.statusCode).toBe(201);

    const second = await register(token);
    expect(second.statusCode).toBe(403);
    expect(second.json()).toEqual({ error: { code: 'ENROLL_TOKEN_USED' } });
  });

  it('rejects an expired token with 401 INVALID_ENROLL_TOKEN', async () => {
    const issued = await issueToken();
    const token = issued.json().token as string;
    await db
      .update(workerEnrollTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(workerEnrollTokens.tokenHash, hashWorkerEnrollToken(token)));

    const res = await register(token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'INVALID_ENROLL_TOKEN' } });
  });

  it('rejects an unknown token with 401 INVALID_ENROLL_TOKEN', async () => {
    const res = await register(randomToken());
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'INVALID_ENROLL_TOKEN' } });
  });

  it('allows exactly one of two concurrent redemptions', async () => {
    const issued = await issueToken();
    const token = issued.json().token as string;

    const [first, second] = await Promise.all([
      register(token),
      register(token),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([201, 403]);
    const rejected = first.statusCode === 403 ? first : second;
    expect(rejected.json()).toEqual({ error: { code: 'ENROLL_TOKEN_USED' } });
  });

  it('returns 410 for an incompatible protocol before token errors', async () => {
    const issued = await issueToken();
    const token = issued.json().token as string;
    // Consuming the token first proves the 410 does not depend on token state.
    expect((await register(token)).statusCode).toBe(201);

    const res = await register(token, '0.1');
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ error: { code: 'PROTOCOL_INCOMPATIBLE' } });
  });
});

describe('POST /v1/worker/register rate limit', () => {
  it('returns 429 on the 31st registration per IP within an hour', async () => {
    const headers = { 'x-forwarded-for': '198.51.100.9' };

    // Invalid tokens still count: the route-level `onRequest` limiter runs
    // before body parsing and before any database work, so an attacker gains
    // nothing by failing auth.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await register(randomToken(), '1.0', headers);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'INVALID_ENROLL_TOKEN' } });
    }

    const limited = await register(randomToken(), '1.0', headers);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: { code: 'RATE_LIMITED' } });

    // A different address is unaffected.
    const other = await register(randomToken(), '1.0', {
      'x-forwarded-for': '198.51.100.10',
    });
    expect(other.statusCode).toBe(401);
  });

  it('counts malformed JSON bodies and 429s before the parser on the 31st', async () => {
    const headers = {
      'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.11',
    };
    const malformed = '{"devicePublicKey":';

    // The JSON parser rejects each body with 400, but the limiter hook has
    // already spent one attempt, so a malformed body cannot reset the budget.
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/worker/register',
        headers,
        payload: malformed,
      });
      expect(res.statusCode).toBe(400);
    }

    // The 31st request is denied by the hook before the body is parsed.
    const overLimit = await app.inject({
      method: 'POST',
      url: '/v1/worker/register',
      headers,
      payload: malformed,
    });
    expect(overLimit.statusCode).toBe(429);
    expect(overLimit.json()).toEqual({ error: { code: 'RATE_LIMITED' } });

    // A well-formed registration from the same address is still rate limited:
    // malformed bodies consumed the shared per-IP budget.
    const valid = await register(randomToken(), '1.0', {
      'x-forwarded-for': '198.51.100.11',
    });
    expect(valid.statusCode).toBe(429);
    expect(valid.json()).toEqual({ error: { code: 'RATE_LIMITED' } });
  });
});

describe('seed enrollment tokens', () => {
  it('still registers with a seed-enroll token and keeps single-use semantics', async () => {
    const token = `seed-enroll-public-beta-${runId}`;

    const first = await register(token);
    expect(first.statusCode).toBe(201);

    const second = await register(token);
    expect(second.statusCode).toBe(403);
    expect(second.json()).toEqual({ error: { code: 'ENROLL_TOKEN_USED' } });
  });
});
