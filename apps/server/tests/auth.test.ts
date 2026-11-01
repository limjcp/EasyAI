import { createHash, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { mintApiKey, verifyApiKey, hashPassword, verifyPassword } from '../src/auth/keys.js';
import { authenticateUser, authenticateWorker } from '../src/auth/middleware.js';
import {
  mintSessionToken,
  mintTaskToken,
  verifySessionToken,
  verifyTaskToken,
} from '../src/auth/workerAuth.js';
import { config } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import { apiKeys, users, workers } from '../src/db/schema.js';

/**
 * Auth integration tests. Like the schema suite they expect a migrated
 * database (see `pnpm --filter ./apps/server db:migrate`); values are unique
 * per run so the suite is repeatable.
 */
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const userId = randomUUID();
const workerId = randomUUID();
const revokedWorkerId = randomUUID();
const email = `auth-test-${runId}@example.test`;

function buildAuthApp() {
  const app = buildApp();
  app.get(
    '/test/user',
    { preHandler: authenticateUser },
    async (request) => ({ userId: request.user?.id }),
  );
  app.get(
    '/test/worker',
    { preHandler: authenticateWorker },
    async (request) => ({ workerId: request.worker?.id }),
  );
  return app;
}

beforeAll(async () => {
  await db.insert(users).values({
    id: userId,
    email,
    passwordHash: await hashPassword('not-a-real-password'),
    status: 'active',
  });
  await db.insert(workers).values([
    {
      id: workerId,
      ownerUserId: userId,
      devicePublicKey: Buffer.from(`auth-test-worker-${runId}`, 'utf8'),
      status: 'active',
      protocolVersion: '1.0',
    },
    {
      id: revokedWorkerId,
      ownerUserId: userId,
      devicePublicKey: Buffer.from(`auth-test-revoked-${runId}`, 'utf8'),
      status: 'revoked',
      protocolVersion: '1.0',
      revokedAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  try {
    await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
    await db.delete(workers).where(inArray(workers.id, [workerId, revokedWorkerId]));
    await db.delete(users).where(eq(users.id, userId));
  } finally {
    await closeDb();
  }
});

describe('auth', () => {
  it('minted key verifies, wrong secret does not', async () => {
    const { secret, prefix, keyHash } = await mintApiKey(userId, ['chat']);
    expect(secret.startsWith('oc_sk_')).toBe(true);
    expect(secret).toMatch(/^oc_sk_[0-9A-Za-z]{32}$/);
    expect(prefix).toBe(secret.slice(0, 12));
    expect(keyHash).toBe(
      createHash('sha256').update(`${config.API_KEY_PEPPER}${secret}`).digest('hex'),
    );
    expect((await verifyApiKey(secret))?.userId).toBe(userId);
    expect(await verifyApiKey('oc_sk_wrong')).toBeNull();
  });

  it('revoked key is rejected', async () => {
    const { secret } = await mintApiKey(userId, ['chat']);
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, hashOf(secret)));
    expect(row).toBeDefined();
    await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, row!.id));
    expect(await verifyApiKey(secret)).toBeNull();
  });

  it('expired key is rejected', async () => {
    const { secret } = await mintApiKey(userId, ['chat']);
    await db
      .update(apiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(apiKeys.keyHash, hashOf(secret)));
    expect(await verifyApiKey(secret)).toBeNull();
  });

  it('expired task token rejected', async () => {
    const t = await mintTaskToken('job1', 'plan1', 0, '-10s');
    await expect(
      (await import('../src/auth/workerAuth.js')).verifyTaskToken(t),
    ).rejects.toThrow(/expired/i);
  });

  it('task token round-trips its claims', async () => {
    const token = await mintTaskToken('job1', 'plan1', 2);
    const payload = await verifyTaskToken(token);
    expect(payload.job_id).toBe('job1');
    expect(payload.plan_id).toBe('plan1');
    expect(payload.stage_index).toBe(2);
    expect(payload.exp! - payload.iat!).toBe(300);
  });

  it('rejects task-shaped tokens whose typ is not task', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const sign = (typ?: string) =>
      new SignJWT({
        job_id: 'job1',
        plan_id: 'plan1',
        stage_index: 0,
        ...(typ === undefined ? {} : { typ }),
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + 60)
        .sign(new TextEncoder().encode(config.WORKER_JWT_SECRET));

    await expect(verifyTaskToken(await sign('worker_session'))).rejects.toThrow(
      /invalid/i,
    );
    await expect(verifyTaskToken(await sign())).rejects.toThrow(/invalid/i);
  });

  it('session token round-trips wid with a 15 minute TTL', async () => {
    const token = await mintSessionToken(workerId);
    const payload = await verifySessionToken(token);
    expect(payload.wid).toBe(workerId);
    expect(payload.exp! - payload.iat!).toBe(900);
  });

  it('task token is not accepted as a worker session token', async () => {
    const taskToken = await mintTaskToken('job1', 'plan1', 0);
    await expect(verifySessionToken(taskToken)).rejects.toThrow(/invalid/i);
  });

  it('hashPassword/verifyPassword use scrypt', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('wrong password', hash)).toBe(false);
    expect(await verifyPassword('anything', 'not-a-valid-hash')).toBe(false);
  });

  it('authenticateUser accepts a valid Bearer key', async () => {
    const { secret } = await mintApiKey(userId, ['chat']);
    const app = buildAuthApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/test/user',
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ userId });
    } finally {
      await app.close();
    }
  });

  it('touches last_used_at only after successful active-user auth', async () => {
    const { secret } = await mintApiKey(userId, ['chat']);
    expect((await keyRowBySecret(secret))?.lastUsedAt).toBeNull();

    const app = buildAuthApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/test/user',
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }

    expect((await keyRowBySecret(secret))?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('does not touch last_used_at when the owner is suspended', async () => {
    const suspendedId = randomUUID();
    await db.insert(users).values({
      id: suspendedId,
      email: `suspended-${runId}@example.test`,
      status: 'suspended',
    });
    const { secret } = await mintApiKey(suspendedId, ['chat']);

    try {
      const app = buildAuthApp();
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/test/user',
          headers: { authorization: `Bearer ${secret}` },
        });
        expect(res.statusCode).toBe(401);
      } finally {
        await app.close();
      }

      expect((await keyRowBySecret(secret))?.lastUsedAt).toBeNull();
    } finally {
      await db.delete(apiKeys).where(eq(apiKeys.userId, suspendedId));
      await db.delete(users).where(eq(users.id, suspendedId));
    }
  });

  it('does not touch last_used_at for revoked or expired keys', async () => {
    const revoked = await mintApiKey(userId, ['chat']);
    const expired = await mintApiKey(userId, ['chat']);
    await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(apiKeys.keyHash, hashOf(revoked.secret)));
    await db
      .update(apiKeys)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(apiKeys.keyHash, hashOf(expired.secret)));

    const app = buildAuthApp();
    try {
      for (const secret of [revoked.secret, expired.secret]) {
        const res = await app.inject({
          method: 'GET',
          url: '/test/user',
          headers: { authorization: `Bearer ${secret}` },
        });
        expect(res.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }

    expect((await keyRowBySecret(revoked.secret))?.lastUsedAt).toBeNull();
    expect((await keyRowBySecret(expired.secret))?.lastUsedAt).toBeNull();
  });

  it('authenticateUser rejects a missing, malformed, or revoked key with 401', async () => {
    const app = buildAuthApp();
    try {
      const missing = await app.inject({ method: 'GET', url: '/test/user' });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

      const malformed = await app.inject({
        method: 'GET',
        url: '/test/user',
        headers: { authorization: 'Basic abc' },
      });
      expect(malformed.statusCode).toBe(401);
      expect(malformed.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

      const { secret } = await mintApiKey(userId, ['chat']);
      await db
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(eq(apiKeys.keyHash, hashOf(secret)));
      const revoked = await app.inject({
        method: 'GET',
        url: '/test/user',
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(revoked.statusCode).toBe(401);
      expect(revoked.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    } finally {
      await app.close();
    }
  });

  it('authenticateWorker accepts a valid session token', async () => {
    const token = await mintSessionToken(workerId);
    const app = buildAuthApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/test/worker',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ workerId });
    } finally {
      await app.close();
    }
  });

  it('authenticateWorker rejects a missing, invalid, or revoked worker with 401', async () => {
    const app = buildAuthApp();
    try {
      const missing = await app.inject({ method: 'GET', url: '/test/worker' });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

      const invalid = await app.inject({
        method: 'GET',
        url: '/test/worker',
        headers: { authorization: 'Bearer not-a-jwt' },
      });
      expect(invalid.statusCode).toBe(401);
      expect(invalid.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });

      const revokedToken = await mintSessionToken(revokedWorkerId);
      const revoked = await app.inject({
        method: 'GET',
        url: '/test/worker',
        headers: { authorization: `Bearer ${revokedToken}` },
      });
      expect(revoked.statusCode).toBe(401);
      expect(revoked.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    } finally {
      await app.close();
    }
  });
});

function hashOf(secret: string): string {
  return createHash('sha256')
    .update(`${config.API_KEY_PEPPER}${secret}`)
    .digest('hex');
}

async function keyRowBySecret(secret: string) {
  const [row] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashOf(secret)));
  return row;
}
