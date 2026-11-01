/**
 * Database side of the packaged-sidecar e2e (Task 6).
 *
 * Run with the server package's tsx so the control plane's own modules (and
 * its drizzle/`pg` dependencies) resolve exactly as they do in production:
 *
 *   node apps/server/node_modules/tsx/dist/cli.mjs \
 *     apps/server/tests/helpers/workerUiE2eDb.ts <mode>
 *
 * Modes:
 * - `setup <runId>`   creates an isolated user/API key/model/one-stage plan
 *                     and prints one JSON line the test consumes.
 * - `ledger <jobId> <accountId>` prints the account balance, the job's billed
 *                     units, and the ledger rows for that job.
 * - `worker <workerId>` prints the worker row's status and last heartbeat.
 * - `cleanup <file>`  deletes the rows and Redis keys named in a JSON file.
 *
 * `credit_transactions`/`credit_accounts` are append-only/retained by database
 * trigger (same invariant the server test helpers keep).
 */

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { mintApiKey } from '../../src/auth/keys.js';
import { closeDb, db } from '../../src/db/client.js';
import {
  apiKeys,
  creditAccounts,
  creditTransactions,
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  models,
  users,
  workerSessions,
  workers,
} from '../../src/db/schema.js';
import { closeRedis, getRedis } from '../../src/redis/client.js';
import {
  capacityKey,
  cancelKey,
  hbKey,
  leaseKey,
  tokensKey,
} from '../../src/redis/keys.js';

const INITIAL_UNITS = 100_000;

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function setup(runId: string): Promise<void> {
  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `worker-ui-e2e-${runId}@test.local`,
    status: 'active',
  });
  const { secret } = await mintApiKey(userId, ['chat']);

  const modelKey = `e2e-ui-${runId}`;
  const modelId = randomUUID();
  await db.insert(models).values({
    id: modelId,
    modelKey,
    revision: 'r1',
    architecture: 'worker-ui-e2e',
    status: 'active',
  });

  // The desktop app supervises one sidecar, so the e2e plan has exactly one
  // stage (the seeded m27 plan needs three workers; see README).
  const planId = randomUUID();
  await db.insert(executionPlans).values({
    id: planId,
    modelId,
    modelRevision: 'r1',
    planHash: `worker-ui-e2e-plan-${runId}`,
    planJson: {
      modelKey,
      revision: 'r1',
      layerCount: 16,
      stages: [
        {
          stageIndex: 0,
          shardKey: 's0',
          firstLayer: 0,
          lastLayer: 15,
          requiredVramMb: 1_000,
          requiredRamMb: 2_000,
        },
      ],
    },
  });

  const accountId = randomUUID();
  await db.insert(creditAccounts).values({
    id: accountId,
    ownerType: 'user',
    ownerId: userId,
    availableUnits: INITIAL_UNITS,
    reservedUnits: 0,
  });

  write({
    userId,
    apiKeySecret: secret,
    modelKey,
    modelId,
    planId,
    accountId,
    initialUnits: INITIAL_UNITS,
  });
}

async function ledger(jobId: string, accountId: string): Promise<void> {
  const [account] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.id, accountId))
    .limit(1);
  const [job] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  const transactions = await db
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.accountId, accountId));

  write({
    availableUnits: account ? Number(account.availableUnits) : null,
    reservedUnits: account ? Number(account.reservedUnits) : null,
    jobStatus: job?.status ?? null,
    usageMetrics: job?.usageMetrics ?? null,
    transactions: transactions
      .filter((row) => row.referenceId === jobId)
      .map((row) => ({
        type: row.transactionType,
        amountUnits: Number(row.amountUnits),
      })),
  });
}

async function workerState(workerId: string): Promise<void> {
  const [row] = await db
    .select({
      status: workers.status,
      lastSeenAt: workers.lastSeenAt,
      revokedAt: workers.revokedAt,
    })
    .from(workers)
    .where(eq(workers.id, workerId))
    .limit(1);
  write({
    status: row?.status ?? null,
    lastSeenAt: row?.lastSeenAt?.toISOString() ?? null,
    revokedAt: row?.revokedAt?.toISOString() ?? null,
  });
}

interface CleanupPayload {
  userId: string;
  modelId: string;
  planId: string;
  workerIds: string[];
  jobIds: string[];
}

async function cleanup(file: string): Promise<void> {
  const payload = JSON.parse(
    readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
  ) as CleanupPayload;
  const redis = await getRedis();

  // Include jobs the test did not get to track (e.g. after a failed request).
  const ownedJobs = await db
    .select({ id: inferenceJobs.id })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.userId, payload.userId));
  const jobIds = [...new Set([...payload.jobIds, ...ownedJobs.map((row) => row.id)])];

  if (jobIds.length > 0) {
    const assignments = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(inArray(jobAssignments.jobId, jobIds));
    await Promise.all(
      [
        ...assignments.map((row) => redis.del(leaseKey(row.id))),
        ...assignments.map((row) => redis.del(tokensKey(row.id))),
        ...jobIds.map((jobId) => redis.del(cancelKey(jobId))),
        ...jobIds.map((jobId) => redis.del(`job:prompt:${jobId}`)),
      ].map((operation) => operation.catch(() => undefined)),
    );
    await db.delete(jobMetrics).where(inArray(jobMetrics.jobId, jobIds));
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.jobId, jobIds));
    await db.delete(inferenceJobs).where(inArray(inferenceJobs.id, jobIds));
  }

  // Include workers the test did not record (e.g. failure before log parsing).
  const ownedWorkers = await db
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.ownerUserId, payload.userId));
  const workerIds = [
    ...new Set([...payload.workerIds, ...ownedWorkers.map((row) => row.id)]),
  ];

  if (workerIds.length > 0) {
    await db
      .delete(jobAssignments)
      .where(inArray(jobAssignments.workerId, workerIds));
    await db
      .delete(hardwareProfiles)
      .where(inArray(hardwareProfiles.workerId, workerIds));
    await db
      .delete(workerSessions)
      .where(inArray(workerSessions.workerId, workerIds));
    await db.delete(workers).where(inArray(workers.id, workerIds));
    await Promise.all(
      workerIds
        .flatMap((workerId) => [hbKey(workerId), capacityKey(workerId)])
        .map((key) => redis.del(key).catch(() => undefined)),
    );
  }
  await db.delete(apiKeys).where(eq(apiKeys.userId, payload.userId));
  // `credit_accounts` and `credit_transactions` are intentionally retained:
  // the ledger is append-only by database trigger (same invariant the server
  // test helpers keep), so the account row cannot be deleted while its
  // transactions reference it.
  await db
    .delete(executionPlans)
    .where(eq(executionPlans.id, payload.planId));
  await db.delete(models).where(eq(models.id, payload.modelId));
  await db.delete(users).where(eq(users.id, payload.userId));

  write({ cleaned: true });
}

async function main(): Promise<void> {
  const [mode, ...args] = process.argv.slice(2);
  switch (mode) {
    case 'setup':
      await setup(args[0] ?? `${Date.now()}`);
      break;
    case 'ledger': {
      const [jobId, accountId] = args;
      if (!jobId || !accountId) {
        throw new Error('ledger requires <jobId> <accountId>');
      }
      await ledger(jobId, accountId);
      break;
    }
    case 'worker': {
      if (!args[0]) {
        throw new Error('worker requires <workerId>');
      }
      await workerState(args[0]);
      break;
    }
    case 'cleanup':
      if (!args[0]) {
        throw new Error('cleanup requires a JSON file path');
      }
      await cleanup(args[0]);
      break;
    default:
      throw new Error(`unknown mode: ${mode ?? '<none>'}`);
  }
}

main()
  .catch((error: unknown) => {
    console.error(
      `[e2e-db] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await closeRedis();
      await closeDb();
    } catch {
      // The failure above is the useful one.
    }
  });
