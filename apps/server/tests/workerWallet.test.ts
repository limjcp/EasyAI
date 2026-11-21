import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { closeRedis } from '../src/redis/client.js';
import { creditAccounts, creditTransactions, workerSessions, workers } from '../src/db/schema.js';
import { accrueUptimeBonus } from '../src/credits/workerCredits.js';

const createdWorkerIds: string[] = [];
const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
let tokenSequence = 0;

async function registerWorker(app: FastifyInstance) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/worker/register',
    payload: {
      protocolVersion: '1.0',
      devicePublicKey: `ed25519:wallet-${runId}-${++tokenSequence}`,
      enrollToken: `seed-enroll-wallet-${runId}-${tokenSequence}`,
    },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as {
    workerId: string;
    sessionToken: string;
    refreshToken: string;
  };
  createdWorkerIds.push(body.workerId);
  return body;
}

afterAll(async () => {
  const accounts = createdWorkerIds.length === 0 ? [] : await db
    .select({ id: creditAccounts.id })
    .from(creditAccounts)
    .where(and(
      eq(creditAccounts.ownerType, 'worker'),
      inArray(creditAccounts.ownerId, createdWorkerIds),
    ));
  const accountIds = accounts.map((account) => account.id);
  if (accountIds.length > 0) {
    // `credit_transactions` is append-only by database trigger, so only
    // wallets without ledger history can be removed. The rest stay behind
    // exactly like production history (see workerCredits.test.ts).
    const history = await db
      .select({ accountId: creditTransactions.accountId })
      .from(creditTransactions)
      .where(inArray(creditTransactions.accountId, accountIds));
    const withHistory = new Set(history.map((row) => row.accountId));
    const removable = accountIds.filter((id) => !withHistory.has(id));
    if (removable.length > 0) {
      await db.delete(creditAccounts).where(inArray(creditAccounts.id, removable));
    }
  }
  if (createdWorkerIds.length > 0) {
    await db.delete(workerSessions).where(inArray(workerSessions.workerId, createdWorkerIds));
    await db.delete(workers).where(inArray(workers.id, createdWorkerIds));
  }
  await closeRedis();
  await closeDb();
});

describe('worker wallet', () => {
  it('returns zeros for a newly registered worker', async () => {
    const app = buildApp();
    const registered = await registerWorker(app);
    const response = await app.inject({
      method: 'GET',
      url: '/v1/worker/wallet',
      headers: { authorization: `Bearer ${registered.sessionToken}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      currency: 'credits', spendable: false, beta: true,
      balanceUnits: 0, todayEarnedUnits: 0, lifetimeEarnedUnits: 0, recent: [],
    });
    await app.close();
  });

  it('rejects missing credentials and only returns the authenticated worker wallet', async () => {
    const app = buildApp();
    const anonymous = await app.inject({ method: 'GET', url: '/v1/worker/wallet' });
    expect(anonymous.statusCode).toBe(401);

    const workerA = await registerWorker(app);
    const workerB = await registerWorker(app);
    await accrueUptimeBonus(workerA.workerId);

    const walletB = await app.inject({
      method: 'GET',
      url: '/v1/worker/wallet',
      headers: { authorization: `Bearer ${workerB.sessionToken}` },
    });
    expect(walletB.statusCode).toBe(200);
    expect(walletB.json()).toMatchObject({ balanceUnits: 0, recent: [] });

    const walletA = await app.inject({
      method: 'GET',
      url: '/v1/worker/wallet',
      headers: { authorization: `Bearer ${workerA.sessionToken}` },
    });
    expect(walletA.statusCode).toBe(200);
    expect(walletA.json()).toMatchObject({ balanceUnits: 1 });
    await app.close();
  });

  it('clamps and orders recent wallet history', async () => {
    const app = buildApp();
    const registered = await registerWorker(app);
    try {
      const [account] = await db
        .select()
        .from(creditAccounts)
        .where(
          and(
            eq(creditAccounts.ownerType, 'worker'),
            eq(creditAccounts.ownerId, registered.workerId),
          ),
        );
      if (!account) {
        throw new Error('expected registration to create a worker credit account');
      }

      // Seed 55 rewards with distinct timestamps: index 54 is the newest. The
      // ledger is append-only, so these rows stay behind after cleanup.
      const baseMs = new Date('2026-11-20T00:00:00.000Z').getTime();
      await db.insert(creditTransactions).values(
        Array.from({ length: 55 }, (_, index) => ({
          accountId: account.id,
          transactionType: 'JOB_REWARD',
          amountUnits: 1,
          referenceType: null,
          referenceId: null,
          idempotencyKey: `wallet-limit:${account.id}:${index}`,
          createdAt: new Date(baseMs + index * 1_000),
        })),
      );
      await db
        .update(creditAccounts)
        .set({ availableUnits: 55, updatedAt: new Date() })
        .where(eq(creditAccounts.id, account.id));

      const seeded = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(eq(creditTransactions.accountId, account.id))
        .orderBy(
          desc(creditTransactions.createdAt),
          desc(creditTransactions.id),
        );
      expect(seeded).toHaveLength(55);
      const newestId = seeded[0]!.id;
      const expectedDefaultIds = seeded.slice(0, 20).map((row) => row.id);

      const headers = {
        authorization: `Bearer ${registered.sessionToken}`,
      };

      const defaulted = await app.inject({
        method: 'GET',
        url: '/v1/worker/wallet',
        headers,
      });
      expect(defaulted.statusCode).toBe(200);
      const defaultBody = defaulted.json();
      expect(defaultBody.recent).toHaveLength(20);
      expect(defaultBody.recent[0].id).toBe(newestId);
      expect(defaultBody.recent.map((event: { id: string }) => event.id)).toEqual(
        expectedDefaultIds,
      );
      const timestamps = defaultBody.recent.map((event: { createdAt: string }) =>
        Date.parse(event.createdAt),
      );
      expect(timestamps).toEqual(
        [...timestamps].sort((left, right) => right - left),
      );

      const over = await app.inject({
        method: 'GET',
        url: '/v1/worker/wallet?limit=100',
        headers,
      });
      expect(over.statusCode).toBe(200);
      expect(over.json().recent).toHaveLength(50);
      expect(over.json().recent[0].id).toBe(newestId);

      const under = await app.inject({
        method: 'GET',
        url: '/v1/worker/wallet?limit=0',
        headers,
      });
      expect(under.statusCode).toBe(200);
      expect(under.json().recent).toHaveLength(1);
      expect(under.json().recent[0].id).toBe(newestId);

      // A malformed limit falls back to the default, not just to any 200.
      const bad = await app.inject({
        method: 'GET',
        url: '/v1/worker/wallet?limit=abc',
        headers,
      });
      expect(bad.statusCode).toBe(200);
      expect(bad.json()).toMatchObject({ currency: 'credits' });
      expect(bad.json().recent).toHaveLength(20);
      expect(bad.json().recent[0].id).toBe(newestId);
    } finally {
      await app.close();
    }
  });
});
