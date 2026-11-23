import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import {
  hardwareProfiles,
  workerRecoveryCodes,
  workerSessions,
  workers,
} from '../src/db/schema.js';
import { closeRedis } from '../src/redis/client.js';

/**
 * Wallet recovery: a saved `krc_` code rebinds the same worker row (and its
 * credit wallet) to a new install, while every old refresh token stops working.
 */

const createdWorkerIds: string[] = [];

function deviceKey(label: string): string {
  return `ed25519:${label}-${randomUUID()}`;
}

async function register(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    payload: {
      protocolVersion: '1.0',
      devicePublicKey: deviceKey('old'),
      enrollToken: `seed-enroll-recovery-${randomUUID()}`,
    },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as {
    workerId: string;
    sessionToken: string;
    refreshToken: string;
    recoveryCode?: string;
  };
  createdWorkerIds.push(body.workerId);
  return body;
}

afterAll(async () => {
  if (createdWorkerIds.length > 0) {
    await db
      .delete(workerRecoveryCodes)
      .where(inArray(workerRecoveryCodes.workerId, createdWorkerIds));
    await db
      .delete(workerSessions)
      .where(inArray(workerSessions.workerId, createdWorkerIds));
    await db
      .delete(hardwareProfiles)
      .where(inArray(hardwareProfiles.workerId, createdWorkerIds));
    await db.delete(workers).where(inArray(workers.id, createdWorkerIds));
  }
  await closeRedis();
  await closeDb();
});

describe('worker wallet recovery', () => {
  it('returns a recovery code at registration', async () => {
    const app = buildApp();
    try {
      const registered = await register(app);
      expect(registered.recoveryCode).toMatch(/^krc_[0-9A-Za-z]{32}$/);
    } finally {
      await app.close();
    }
  });

  it('rebinds the same worker and invalidates old refresh tokens', async () => {
    const app = buildApp();
    try {
      const registered = await register(app);
      const recoveryCode = registered.recoveryCode;
      expect(recoveryCode).toBeDefined();

      const recovered = await app.inject({
        method: 'POST',
        url: '/v1/worker/recover',
        payload: {
          protocolVersion: '1.0',
          recoveryCode,
          devicePublicKey: deviceKey('new'),
        },
      });
      expect(recovered.statusCode).toBe(200);
      const body = recovered.json() as {
        workerId: string;
        sessionToken: string;
        refreshToken: string;
      };
      expect(body.workerId).toBe(registered.workerId);
      expect(body.sessionToken).not.toBe(registered.sessionToken);
      expect(body.refreshToken).not.toBe(registered.refreshToken);

      const oldRefresh = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: registered.refreshToken },
      });
      expect(oldRefresh.statusCode).toBe(401);

      const newRefresh = await app.inject({
        method: 'POST',
        url: '/v1/worker/session/refresh',
        payload: { refreshToken: body.refreshToken },
      });
      expect(newRefresh.statusCode).toBe(200);

      const wallet = await app.inject({
        method: 'GET',
        url: '/v1/worker/wallet',
        headers: { authorization: `Bearer ${body.sessionToken}` },
      });
      expect(wallet.statusCode).toBe(200);
      expect(wallet.json()).toMatchObject({
        currency: 'credits',
        balanceUnits: 0,
        spendable: false,
        beta: true,
      });

      const [stored] = await db
        .select({ devicePublicKey: workers.devicePublicKey })
        .from(workers)
        .where(eq(workers.id, registered.workerId))
        .limit(1);
      expect(stored?.devicePublicKey.toString('utf8')).toContain('ed25519:new-');
    } finally {
      await app.close();
    }
  });

  it('rejects an invalid code and an incompatible protocol', async () => {
    const app = buildApp();
    try {
      const invalid = await app.inject({
        method: 'POST',
        url: '/v1/worker/recover',
        payload: {
          protocolVersion: '1.0',
          recoveryCode: 'krc_not-a-real-code',
          devicePublicKey: deviceKey('new'),
        },
      });
      expect(invalid.statusCode).toBe(401);
      expect(invalid.json()).toEqual({
        error: { code: 'INVALID_RECOVERY_CODE' },
      });

      const incompatible = await app.inject({
        method: 'POST',
        url: '/v1/worker/recover',
        payload: {
          protocolVersion: '0.9',
          recoveryCode: 'krc_not-a-real-code',
          devicePublicKey: deviceKey('new'),
        },
      });
      expect(incompatible.statusCode).toBe(410);
      expect(incompatible.json()).toMatchObject({
        error: { code: 'PROTOCOL_INCOMPATIBLE' },
      });
    } finally {
      await app.close();
    }
  });
});
