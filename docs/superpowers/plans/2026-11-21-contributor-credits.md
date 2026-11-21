# Contributor Credits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-device contributor credit wallet that earns credits for completed inference work and a small capped availability bonus, and show the balance in the worker app.

**Architecture:** Reuse the existing append-only `credit_accounts` / `credit_transactions` ledger with `owner_type='worker'` and `owner_id=workers.id`. A new server module owns account creation, job payouts, uptime accrual, and wallet reads. The sidecar fetches its own wallet over the existing worker session, and the Tauri shell forwards it to a new Credits tab. No database migration, blockchain, transfer, spending, or KONX rebrand.

**Tech Stack:** Fastify 5, Drizzle ORM, PostgreSQL, Redis, Zod, Vitest, TypeScript, Tauri 2, Rust, vanilla TypeScript UI, Playwright for the public site.

**Spec:** `docs/superpowers/specs/2026-11-21-contributor-credits-design.md`

## Global Constraints

- No database migration. Use the existing `credit_accounts` and `credit_transactions` tables.
- Worker wallets use `owner_type = 'worker'` and `owner_id = workers.id`; never `ownerUserId`.
- Worker accounts start at 0 and never receive the consumer `GRANT` of 100,000 units.
- No KONX rebrand, crypto token, wallet address, blockchain, exchange, transfer, cash-out, or spending in this release.
- Job rewards only for completed user-purpose jobs. Never pay verification, failed, cancelled, or mock-executor jobs.
- The only job payout call site is `executeWorkerJob` in `apps/server/src/routes/chat.ts`, after `executeJob` returns and only when `outcome.status === 'completed'`. Never put it in `executeJob`.
- `WORKER_EXECUTED_JOBS=true` is required for payouts; deployment must assert it before accepting work.
- Count only the latest attempt per `(jobId, stageIndex)` and only `status='COMPLETED'` assignments.
- All units are positive integers. Use idempotency keys and increment balances only when the transaction insert returned a row.
- Job reward pool: `10 + max(0, outputTokens)`. Split equally across distinct completed workers; remainder to the lowest `stage_index`, ties by ascending `workerId`.
- Uptime: 1 unit per active 10-minute UTC bucket, maximum 72 units per UTC day.
- Wallet GET is side-effect free. It returns zeros for an absent account and never creates one.
- Wallet reads are authenticated by the worker session and scoped to `request.worker.id`; no worker-id parameter, no public route.
- Never log raw session tokens, device keys, prompts, IPs, emails, or token output.
- Node >=22, pnpm 10.34.9. Public API remains invite-only.
- The beta control plane deletes around **2026-12-01T04:59:59Z**; do not make financial or permanent-credit promises.
- Rebuild both the Windows installer and macOS DMGs because the Rust/UI shell changes. The macOS GUI still is not launched by CI.

## Review Focus

1. **Double payout under retries or concurrency.** A worker must never receive the same job reward twice; duplicate calls and simultaneous payouts must leave one `JOB_REWARD` row per worker/job and a correct balance.
2. **Paying the wrong work.** Mock jobs, verification jobs, failed/cancelled jobs, stale attempts, and non-completed assignments must pay zero.
3. **Wallet identity leakage.** A worker must never read another worker's balance; missing or invalid session tokens must return 401, and `GET` must not create accounts.
4. **Uptime cap bypass.** Replayed heartbeats in one bucket must not pay twice, 73 buckets must cap at 72, and a new UTC day must reset the cap.
5. **Rust bridge dropping the wallet.** The Tauri `StatusView` must forward `wallet`, clear it on `DOWN`, and the shipped installer must contain the new bridge.

---

### Task 1: Server credit domain module

**Files:**
- Create: `apps/server/src/credits/workerCredits.ts`
- Test: `apps/server/tests/workerCredits.test.ts`

**Interfaces:**
- Consumes: `db`/`DbTransaction`, `creditAccounts`, `creditTransactions`, `inferenceJobs`, `jobAssignments`, `models`, and `workers` from the existing schema.
- Produces:
  - `JOB_BASE_REWARD_UNITS = 10`
  - `REWARD_UNITS_PER_OUTPUT_TOKEN = 1`
  - `UPTIME_BONUS_UNITS_PER_BUCKET = 1`
  - `UPTIME_BUCKET_SECONDS = 600`
  - `MAX_UPTIME_BONUS_UNITS_PER_DAY = 72`
  - `WALLET_RECENT_LIMIT = 20`
  - `WALLET_MAX_RECENT_LIMIT = 50`
  - `WALLET_REFRESH_MS = 30_000`
  - `type WorkerWalletEvent`
  - `type WorkerWallet`
  - `ensureWorkerCreditAccount(tx: DbTransaction, workerId: string): Promise<{ id: string; workerId: string; availableUnits: number; reservedUnits: number }>`
  - `creditContributorsForJob(jobId: string, outputTokens: number): Promise<void>`
  - `accrueUptimeBonus(workerId: string, now?: Date): Promise<void>`
  - `loadWorkerWallet(workerId: string, limit?: number): Promise<WorkerWallet>`

**Implementation notes:**
- `type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]`.
- `ensureWorkerCreditAccount` must select the account `FOR UPDATE`; insert with `onConflictDoNothing` on `(ownerType, ownerId)`; re-select on conflict. Do not write a `GRANT`.
- `creditContributorsForJob` must:
  - open one `db.transaction`;
  - select the job and return early unless `purpose === 'user'` and `status === 'COMPLETED'`;
  - select only the latest attempt per stage, then join to `status='COMPLETED'`;
  - dedupe by `workerId`, keeping the lowest `stageIndex`;
  - sort by `stageIndex` ascending, then `workerId` ascending;
  - split `pool = JOB_BASE_REWARD_UNITS + max(0, outputTokens)` with integer division; give the remainder to index 0;
  - for each worker: `ensureWorkerCreditAccount`, insert `JOB_REWARD` with `referenceType:'job'`, `referenceId: jobId`, `idempotencyKey: \`worker-reward:${jobId}:${workerId}\``, `onConflictDoNothing` returning `id`, and increment `availableUnits` only when a row was returned.
- `accrueUptimeBonus` must:
  - compute `bucket = Math.floor(now.getTime() / (UPTIME_BUCKET_SECONDS * 1000))` and `bucketStart = new Date(bucket * 600_000)`;
  - keep a module-level `Map<string, number>` of the last successfully handled bucket per worker;
  - return immediately when the cache already holds that bucket;
  - open a transaction, ensure/lock the account, sum today's `UPTIME_BONUS` rows, and return if `>= MAX_UPTIME_BONUS_UNITS_PER_DAY`;
  - insert `UPTIME_BONUS` with `amountUnits:1`, `referenceType:'uptime'`, `referenceId:null`, `createdAt: now`, `idempotencyKey: \`uptime:${workerId}:${bucketStart.toISOString()}\``, `onConflictDoNothing` returning `id`;
  - increment the balance only when inserted; set the cache after the transaction succeeds.
- `loadWorkerWallet` must:
  - not create an account;
  - return zeros and `recent: []` when absent;
  - calculate `balanceUnits` from `availableUnits`;
  - calculate `todayEarnedUnits` from positive transactions since 00:00 UTC;
  - calculate `lifetimeEarnedUnits` from all positive transactions;
  - select recent positive transactions newest first, limited to `clamp(limit ?? 20, 1, 50)`;
  - left-join `inference_jobs` and `models` to include `jobId` and `modelKey` for job rewards;
  - map `JOB_REWARD` to `kind:'job_reward'` and `UPTIME_BONUS` to `kind:'uptime_bonus'`;
  - include `currency:'credits'`, `spendable:false`, `beta:true`.

- [ ] **Step 1: Write the failing test file**

Create `apps/server/tests/workerCredits.test.ts` with a `createJobsScenario({ workerCount: 3, stageCount: 3 })` per test, helpers `insertJob`, `insertAssignment`, and cleanup for worker accounts/transactions. Include these cases:

```ts
it('creates a zero-balance worker account once', async () => {
  const workerId = scenario.workerIds[0];
  const first = await db.transaction((tx) => ensureWorkerCreditAccount(tx, workerId));
  const second = await db.transaction((tx) => ensureWorkerCreditAccount(tx, workerId));
  expect(first.id).toBe(second.id);
  await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({
    currency: 'credits',
    spendable: false,
    beta: true,
    balanceUnits: 0,
    recent: [],
  });
});

it('pays 10 + output tokens to a one-stage worker', async () => {
  const jobId = await insertJob();
  await insertAssignment(jobId, scenario.workerIds[0], 0);
  await creditContributorsForJob(jobId, 2);
  const wallet = await loadWorkerWallet(scenario.workerIds[0]);
  expect(wallet.balanceUnits).toBe(12);
  expect(wallet.lifetimeEarnedUnits).toBe(12);
  const [reward] = await db.select().from(creditTransactions)
    .where(eq(creditTransactions.idempotencyKey, `worker-reward:${jobId}:${scenario.workerIds[0]}`));
  expect(reward).toMatchObject({ transactionType: 'JOB_REWARD', amountUnits: 12, referenceId: jobId });
});

it('pays 38 / 36 / 36 when stage 0 is the RPC host', async () => {
  const jobId = await insertJob();
  await insertAssignment(jobId, scenario.workerIds[2], 0);
  await insertAssignment(jobId, scenario.workerIds[0], 1);
  await insertAssignment(jobId, scenario.workerIds[1], 2);
  await creditContributorsForJob(jobId, 100);
  await expect(loadWorkerWallet(scenario.workerIds[2])).resolves.toMatchObject({ balanceUnits: 38 });
  await expect(loadWorkerWallet(scenario.workerIds[0])).resolves.toMatchObject({ balanceUnits: 36 });
  await expect(loadWorkerWallet(scenario.workerIds[1])).resolves.toMatchObject({ balanceUnits: 36 });
});

it('pays only the latest attempt', async () => {
  const jobId = await insertJob();
  await insertAssignment(jobId, scenario.workerIds[0], 0, 0);
  await insertAssignment(jobId, scenario.workerIds[1], 0, 1);
  await creditContributorsForJob(jobId, 2);
  await expect(loadWorkerWallet(scenario.workerIds[0])).resolves.toMatchObject({ balanceUnits: 0 });
  await expect(loadWorkerWallet(scenario.workerIds[1])).resolves.toMatchObject({ balanceUnits: 12 });
});

it('pays nothing for verification or failed jobs', async () => {
  const verification = await insertJob({ purpose: 'verification' });
  await insertAssignment(verification, scenario.workerIds[0], 0);
  await creditContributorsForJob(verification, 2);
  const failed = await insertJob({ status: 'FAILED' });
  await insertAssignment(failed, scenario.workerIds[0], 0);
  await creditContributorsForJob(failed, 2);
  await expect(loadWorkerWallet(scenario.workerIds[0])).resolves.toMatchObject({ balanceUnits: 0, recent: [] });
});

it('is idempotent and safe under concurrency', async () => {
  const jobId = await insertJob();
  await insertAssignment(jobId, scenario.workerIds[0], 0);
  await Promise.all([
    creditContributorsForJob(jobId, 5),
    creditContributorsForJob(jobId, 5),
  ]);
  const [account] = await db.select().from(creditAccounts)
    .where(and(eq(creditAccounts.ownerType, 'worker'), eq(creditAccounts.ownerId, scenario.workerIds[0])));
  const rewards = await db.select().from(creditTransactions)
    .where(and(eq(creditTransactions.accountId, account.id), eq(creditTransactions.transactionType, 'JOB_REWARD')));
  expect(rewards).toHaveLength(1);
  expect(rewards[0].amountUnits).toBe(15);
});

it('pays one unit per 10-minute bucket and caps at 72 per day', async () => {
  const workerId = scenario.workerIds[0];
  const day = new Date('2026-11-21T00:00:00.000Z');
  await accrueUptimeBonus(workerId, new Date('2026-11-21T00:05:00.000Z'));
  await accrueUptimeBonus(workerId, new Date('2026-11-21T00:09:00.000Z'));
  await accrueUptimeBonus(workerId, new Date('2026-11-21T00:15:00.000Z'));
  await expect(loadWorkerWallet(workerId)).resolves.toMatchObject({ balanceUnits: 2 });
  for (let i = 0; i < 73; i += 1) {
    await accrueUptimeBonus(workerId, new Date(day.getTime() + i * 600_000));
  }
  const wallet = await loadWorkerWallet(workerId);
  expect(wallet.lifetimeEarnedUnits).toBe(72);
  expect(wallet.recent.every((event) => event.kind === 'uptime_bonus')).toBe(true);
});

it('returns recent job metadata and respects the recent limit', async () => {
  const jobId = await insertJob();
  await insertAssignment(jobId, scenario.workerIds[0], 0);
  await creditContributorsForJob(jobId, 2);
  const wallet = await loadWorkerWallet(scenario.workerIds[0], 1);
  expect(wallet.recent).toHaveLength(1);
  expect(wallet.recent[0]).toMatchObject({ kind: 'job_reward', amountUnits: 12, jobId, modelKey: scenario.modelKey });
  await expect(loadWorkerWallet(randomUUID())).resolves.toMatchObject({
    balanceUnits: 0,
    todayEarnedUnits: 0,
    lifetimeEarnedUnits: 0,
    recent: [],
  });
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm --filter @easyai/server test -- workerCredits`
Expected: FAIL because `apps/server/src/credits/workerCredits.ts` does not exist.

- [ ] **Step 3: Implement `workerCredits.ts`**

Use the constants and signatures in the Interfaces block. Use `sql` templates for the latest-attempt subquery and balance increments. Use `clamp` with `Math.min(50, Math.max(1, Math.trunc(limit)))` in `loadWorkerWallet`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `pnpm --filter @easyai/server test -- workerCredits`
Expected: all cases pass. Run `pnpm --filter @easyai/server typecheck` and expect 0 errors.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/credits/workerCredits.ts apps/server/tests/workerCredits.test.ts
git commit -m "feat(server): add worker credit ledger"
```

---

### Task 2: Server integration — registration, heartbeat, wallet route, payout hook

**Files:**
- Modify: `apps/server/src/workers/registry.ts`
- Modify: `apps/server/src/routes/worker.ts`
- Modify: `apps/server/src/routes/chat.ts`
- Modify: `apps/server/tests/worker.test.ts`
- Modify: `apps/server/tests/workerMode.test.ts`
- Test: `apps/server/tests/workerWallet.test.ts`

**Interfaces:**
- Consumes: `ensureWorkerCreditAccount`, `accrueUptimeBonus`, `loadWorkerWallet`, `creditContributorsForJob` from Task 1.
- Produces:
  - Worker registration creates the wallet account in the same transaction.
  - `recordHeartbeat(workerId, sessionId, input, options?: { onUptimeError?: (error: unknown) => void })` accrues uptime best-effort.
  - `GET /v1/worker/wallet?limit=20` returns the authenticated worker's `WorkerWallet`.
  - Completed worker-executed jobs create `JOB_REWARD` rows.

- [ ] **Step 1: Write the failing registration and route tests**

In `apps/server/tests/worker.test.ts`, extend the existing registration test after the 201 response:

```ts
const [account] = await db.select().from(creditAccounts)
  .where(and(eq(creditAccounts.ownerType, 'worker'), eq(creditAccounts.ownerId, workerId)));
expect(account).toMatchObject({ availableUnits: 0, reservedUnits: 0 });
```

Add cleanup for `creditAccounts`/`creditTransactions` using `createdWorkerIds`.

Create `apps/server/tests/workerWallet.test.ts`:

```ts
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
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
    await db.delete(creditTransactions).where(inArray(creditTransactions.accountId, accountIds));
    await db.delete(creditAccounts).where(inArray(creditAccounts.id, accountIds));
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

  it('clamps the recent limit', async () => {
    const app = buildApp();
    const registered = await registerWorker(app);
    const over = await app.inject({
      method: 'GET', url: '/v1/worker/wallet?limit=100',
      headers: { authorization: `Bearer ${registered.sessionToken}` },
    });
    expect(over.statusCode).toBe(200);
    expect(over.json().recent.length).toBeLessThanOrEqual(50);
    const bad = await app.inject({
      method: 'GET', url: '/v1/worker/wallet?limit=abc',
      headers: { authorization: `Bearer ${registered.sessionToken}` },
    });
    expect(bad.statusCode).toBe(200);
    await app.close();
  });
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `pnpm --filter @easyai/server test -- workerWallet worker.test`
Expected: FAIL because the wallet route and registration ledger account do not exist.

- [ ] **Step 3: Implement the integration**

1. In `registry.ts`, import `ensureWorkerCreditAccount` and `accrueUptimeBonus`.
2. In `insertWorkerAndSession`, after the worker/session inserts and before `return`, call `await ensureWorkerCreditAccount(tx, worker.id)`.
3. Extend `recordHeartbeat` with `options?: { onUptimeError?: (error: unknown) => void }`. After `ensureOpenSession`, run `try { await accrueUptimeBonus(workerId); } catch (error) { options.onUptimeError?.(error); }`.
4. In `routes/worker.ts`, add:
```ts
const walletQuerySchema = z.object({
  limit: z.coerce.number().catch(20).default(20),
});

scope.get('/wallet', { preHandler: authenticateWorker }, async (request, reply) => {
  try {
    if (rejectIncompatibleProtocol(request, reply)) return reply;
    if (!requireWorker(request, reply)) return reply;
    const query = parse(walletQuerySchema, request.query, reply);
    if (!query) return reply;
    const limit = Math.min(50, Math.max(1, Math.trunc(query.limit)));
    const wallet = await loadWorkerWallet(request.worker.id, limit);
    return reply.code(200).send(wallet);
  } catch (error) {
    return handleRouteError(request, reply, error);
  }
});
```
Place it after the heartbeat handler and before `registerWorkerExecRoutes(app)`. Pass `onUptimeError` from the heartbeat route with `request.log.warn` and only `{ err, workerId }`.
5. In `routes/chat.ts`, import `creditContributorsForJob`. In `executeWorkerJob`, after `const outcome = await executeJob(...)` and before `return outcome`, add:
```ts
if (outcome.status === 'completed') {
  await creditContributorsForJob(outcome.jobId, outcome.outputTokens).catch((error) => {
    log.warn({ err: error, jobId: outcome.jobId }, 'contributor credit payout failed');
  });
}
```
Do not add it to `executeJob`, `runChatCompletion`, or `streamChatCompletion`.

- [ ] **Step 4: Add payout and mock-path tests**

In `apps/server/tests/workerMode.test.ts`, extend the success case at line 470 after the assignment assertion:

```ts
const [account] = await db.select().from(creditAccounts)
  .where(and(eq(creditAccounts.ownerType, 'worker'), eq(creditAccounts.ownerId, assignments[0].workerId)));
const [reward] = await db.select().from(creditTransactions)
  .where(and(eq(creditTransactions.accountId, account.id), eq(creditTransactions.transactionType, 'JOB_REWARD')));
expect(reward).toMatchObject({
  amountUnits: 12,
  referenceId: jobId,
  idempotencyKey: `worker-reward:${jobId}:${assignments[0].workerId}`,
});
expect(account.availableUnits).toBe(12);
```

Add to `workerCredits.test.ts`:

```ts
it('does not pay mock-executor jobs', async () => {
  const scenario = await createJobsScenario({ workerCount: 1, stageCount: 1 });
  const app = buildApp();
  delete process.env.WORKER_EXECUTED_JOBS;
  const response = await postChatCompletion(scenario, {
    model: scenario.modelKey,
    messages: [{ role: 'user', content: 'mock job' }],
  });
  expect(response.statusCode).toBe(200);
  const jobId = response.json().id as string;
  const rows = await db.select().from(creditTransactions)
    .where(and(
      eq(creditTransactions.referenceType, 'job'),
      eq(creditTransactions.referenceId, jobId),
    ));
  expect(rows).toHaveLength(0);
  await app.close();
  await scenario.cleanup();
});
```

- [ ] **Step 5: Run tests and typecheck**

Run: `pnpm --filter @easyai/server test -- workerCredits workerWallet workerMode worker`
Expected: PASS. Run `pnpm --filter @easyai/server typecheck`; expect 0 errors.

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/workers/registry.ts apps/server/src/routes/worker.ts apps/server/src/routes/chat.ts apps/server/tests/worker.test.ts apps/server/tests/workerWallet.test.ts apps/server/tests/workerMode.test.ts apps/server/tests/workerCredits.test.ts
git commit -m "feat(server): credit contributors for completed jobs"
```

---

### Task 3: Sidecar wallet sync

**Files:**
- Modify: `apps/worker/src/status.ts`
- Modify: `apps/worker/src/client.ts`
- Modify: `apps/worker/src/index.ts`
- Modify: `apps/worker/tests/status.test.ts`

**Interfaces:**
- Consumes: `GET /v1/worker/wallet` from Task 2.
- Produces:
  - `WalletEvent`, `WalletSnapshot`, `SidecarStatus.wallet?: WalletSnapshot` in `status.ts`.
  - `WorkerClient.getWallet(limit = 20): Promise<WalletSnapshot>`.
  - `WorkerLoopClient.getWallet` for test stubs.
  - `runWorker` publishes `wallet` in its status snapshot.

- [ ] **Step 1: Write failing sidecar tests**

In `apps/worker/tests/status.test.ts`:
- Add `getWallet` to `StubLoopClient`.
- Add a `startStatusServer` test that reports a status with a wallet and asserts `GET /status` returns the same wallet.
- Add an omitted-wallet test.
- Add a `WorkerClient` test using injected `fetch`:
```ts
const wallet = {
  currency: 'credits', spendable: false, beta: true,
  balanceUnits: 12, todayEarnedUnits: 12, lifetimeEarnedUnits: 12,
  recent: [{ id: 't1', kind: 'job_reward', amountUnits: 12, jobId: 'j1', modelKey: 'lfm3', createdAt: '2026-11-21T12:00:00.000Z' }],
};
const calls: Array<{ url: string; init: RequestInit }> = [];
const client = new WorkerClient(testConfig(), {
  requestTimeoutMs: 1_000,
  fetch: async (url, init) => {
    const href = String(url);
    if (href.endsWith('/v1/worker/session/refresh')) {
      return new Response(
        JSON.stringify({ sessionToken: 'session-1', refreshToken: 'refresh-2' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (!href.includes('/v1/worker/wallet')) {
      throw new Error(`unexpected request ${href}`);
    }
    calls.push({ url: href, init: init ?? {} });
    return new Response(JSON.stringify(wallet), { status: 200, headers: { 'content-type': 'application/json' } });
  },
});
await client.resumeSession('refresh-1');
await expect(client.getWallet(20)).resolves.toEqual(wallet);
const walletCall = calls.find((call) => call.url.includes('/v1/worker/wallet'));
if (!walletCall) throw new Error('wallet request was not made');
expect(walletCall.url).toBe('https://control.test/v1/worker/wallet?limit=20');
expect((walletCall.init.headers as Record<string, string>).authorization).toBe('Bearer session-1');
```
- Add a malformed-wallet rejection test.

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm --filter @easyai/worker test -- status`
Expected: FAIL because `getWallet` and wallet status fields do not exist.

- [ ] **Step 3: Implement sidecar types and client**

In `status.ts`, add:
```ts
export type WalletEvent = {
  id: string;
  kind: 'job_reward' | 'uptime_bonus';
  amountUnits: number;
  jobId?: string;
  modelKey?: string;
  createdAt: string;
};

export type WalletSnapshot = {
  currency: 'credits';
  spendable: false;
  beta: true;
  balanceUnits: number;
  todayEarnedUnits: number;
  lifetimeEarnedUnits: number;
  recent: WalletEvent[];
};
```
Add `wallet?: WalletSnapshot` to `SidecarStatus` and include it in `snapshot()` only when defined.

In `client.ts`, add `getWallet(limit = 20)` using `this.request` with authenticated GET and a validation function that checks every field and event. Throw `new Error('wallet response is invalid')` on malformed data.

- [ ] **Step 4: Implement loop refresh**

In `index.ts`:
- Add `let wallet: WalletSnapshot | undefined` near the status counters.
- Include `wallet` in `publishStatus()` when defined.
- Add `refreshWallet()` that calls `client.getWallet(20)`, stores the snapshot, and publishes; catch and log, never throw.
- Add `let walletTimer: NodeJS.Timeout | undefined`.
- After the successful registration log, call `void refreshWallet()`.
- After every successful `client.complete`, call `void refreshWallet()`.
- After registration, start `walletTimer = setInterval(() => { void refreshWallet(); }, 30_000); walletTimer.unref();`.
- In the shutdown `finally`, clear `walletTimer` alongside `heartbeatTimer`.

- [ ] **Step 5: Run tests and typecheck**

Run: `pnpm --filter @easyai/worker test -- status; pnpm --filter @easyai/worker typecheck`
Expected: PASS and 0 errors.

- [ ] **Step 6: Commit**

```bash
git add apps/worker/src/status.ts apps/worker/src/client.ts apps/worker/src/index.ts apps/worker/tests/status.test.ts
git commit -m "feat(worker): sync contributor wallet status"
```

---

### Task 4: Rust supervisor wallet bridge

**Files:**
- Modify: `apps/worker-ui/src-tauri/core/src/status.rs`
- Modify: `apps/worker-ui/src/api.ts`

**Interfaces:**
- Consumes: the sidecar wire shape from Task 3.
- Produces: `WalletSnapshot`, `WalletEvent`, `StatusView.wallet`, serde forwarding, and TypeScript `StatusView.wallet?`.

- [ ] **Step 1: Write failing Rust tests**

In `status.rs` tests, add:
```rust
#[test]
fn forwards_wallet_from_sidecar() {
    let status: SidecarStatus = serde_json::from_value(serde_json::json!({
        "state": "IDLE",
        "jobsCompleted": 1,
        "tokensProduced": 12,
        "uptimeMs": 1000,
        "wallet": {
            "currency": "credits",
            "spendable": false,
            "beta": true,
            "balanceUnits": 12,
            "todayEarnedUnits": 12,
            "lifetimeEarnedUnits": 12,
            "recent": [{
                "id": "t1",
                "kind": "job_reward",
                "amountUnits": 12,
                "jobId": "j1",
                "modelKey": "lfm3",
                "createdAt": "2026-11-21T12:00:00.000Z"
            }]
        }
    })).unwrap();
    let view = StatusView::from_sidecar(status, 0);
    assert_eq!(view.wallet.unwrap().balance_units, 12);
}

#[test]
fn down_clears_wallet() {
    let view = StatusView::down(0, None);
    assert!(view.wallet.is_none());
}
```

- [ ] **Step 2: Run and confirm failure**

Run: `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml`
Expected: FAIL because the wallet fields do not exist.

- [ ] **Step 3: Implement the Rust bridge**

Add `#[serde(rename_all = "camelCase")]` structs with `i64` units and an optional `job_id`/`model_key`. Add `wallet: Option<WalletSnapshot>` to `SidecarStatus` and `StatusView`; copy it in `from_sidecar`; set `None` in `down`/`lifecycle`.

In `api.ts`, add matching interfaces and `wallet?: WalletSnapshot` on `StatusView`.

- [ ] **Step 4: Run tests and typecheck**

Run: `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml; pnpm --filter @easyai/worker-ui typecheck`
Expected: PASS and 0 errors.

- [ ] **Step 5: Commit**

```bash
git add apps/worker-ui/src-tauri/core/src/status.rs apps/worker-ui/src/api.ts
git commit -m "feat(worker-ui): expose wallet in supervisor status"
```

---

### Task 5: Worker UI Credits tab

**Files:**
- Create: `apps/worker-ui/src/screens/credits.ts`
- Test: `apps/worker-ui/tests/credits.test.ts`
- Modify: `apps/worker-ui/index.html`
- Modify: `apps/worker-ui/src/main.ts`
- Modify: `apps/worker-ui/src/screens/status.ts`
- Modify: `apps/worker-ui/src/styles.css`

**Interfaces:**
- Consumes: `StatusSnapshot` and `StatusView.wallet` from Task 4.
- Produces:
  - `type CreditsView` with `balance`, `today`, `lifetime`, `recent`, `empty`, `stopped`, `error`.
  - `buildCreditsView(snapshot: StatusSnapshot): CreditsView`.
  - `mountCredits(controller: WorkerController): void`.

- [ ] **Step 1: Write failing view-model tests**

Create `apps/worker-ui/tests/credits.test.ts`:
```ts
it('formats a wallet into balance, totals, and recent events', () => {
  const view = buildCreditsView({
    status: {
      state: 'IDLE',
      jobsCompleted: 1,
      tokensProduced: 2,
      uptimeMs: 1000,
      restarts: 0,
      wallet: {
        currency: 'credits', spendable: false, beta: true,
        balanceUnits: 12, todayEarnedUnits: 12, lifetimeEarnedUnits: 12,
        recent: [{ id: 't1', kind: 'job_reward', amountUnits: 12, jobId: 'j1', modelKey: 'lfm3', createdAt: '2026-11-21T12:00:00.000Z' }],
      },
    },
    control: null,
    error: null,
  });
  expect(view.balance).toBe('12');
  expect(view.today).toBe('12');
  expect(view.lifetime).toBe('12');
  expect(view.recent[0]).toMatchObject({ label: 'Job reward · lfm3', amount: '+12' });
  expect(view.empty).toBe(false);
});

it('shows the stopped and empty states', () => {
  const stopped = buildCreditsView({ status: null, control: null, error: null });
  expect(stopped.stopped).toBe(true);
  expect(stopped.balance).toBe('—');
});
```

- [ ] **Step 2: Run and confirm failure**

Run: `pnpm --filter @easyai/worker-ui test:ui -- credits`
Expected: FAIL because `credits.ts` does not exist.

- [ ] **Step 3: Implement the screen and markup**

Add the Credits tab after Status and a panel with:
- `#credits-balance`, `#credits-today`, `#credits-lifetime`
- `#credits-list`
- `#credits-empty`
- `#credits-error`
- a visible `Beta - not spendable` chip
- the exact explanation and device/session notice from the design.

Implement `buildCreditsView` and `mountCredits`. Use `textContent` and `replaceChildren`; never inject HTML. Show at most 10 recent events. Add `mountCredits(controller)` to `main.ts`.

Change the Status screen label from `contributions (not credits)` to `jobs and tokens` and add a hint that earned credits are on the Credits tab.

Add CSS for the balance, summary, list, empty state, note, and beta chip using existing design tokens.

- [ ] **Step 4: Run tests, typecheck, and build**

Run: `pnpm --filter @easyai/worker-ui test:ui; pnpm --filter @easyai/worker-ui typecheck; pnpm --filter @easyai/worker-ui build`
Expected: PASS, 0 errors, build produces the app assets.

- [ ] **Step 5: Commit**

```bash
git add apps/worker-ui/src/screens/credits.ts apps/worker-ui/tests/credits.test.ts apps/worker-ui/index.html apps/worker-ui/src/main.ts apps/worker-ui/src/screens/status.ts apps/worker-ui/src/styles.css
git commit -m "feat(worker-ui): add contributor credits tab"
```

---

### Task 6: Release verification and deployment

**Files:**
- Modify: `docs/runbooks/worker-release.md` only if the installer rebuild steps or payout assertion are missing.
- No database migration.

- [ ] **Step 1: Run the full verification suite**

```bash
pnpm install --frozen-lockfile
pnpm typecheck
DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai REDIS_URL=redis://localhost:6379 pnpm test
pnpm --filter @easyai/worker-ui package:app
```

Expected: all tests pass; `apps/worker-ui/src-tauri/target/release/bundle/nsis/EasyAI-Worker-Setup.exe` is rebuilt. Record its size and SHA-256.

- [ ] **Step 2: Deploy the server**

Copy the server source to the VM, restart `easyai-server-1`, and assert:

```bash
sudo docker exec easyai-server-1 printenv WORKER_EXECUTED_JOBS
# expected: true
```

No migration is required. Verify `https://easyai.easyportal.live/health` returns 200.

- [ ] **Step 3: Publish the rebuilt installer and macOS DMGs**

Replace `/srv/easyai/web/downloads/EasyAI-Worker-Setup.exe` and its `.sha256`; rebuild the worker app for both macOS architectures via `worker-release` and replace the two DMGs/checksums. Run:

```bash
SITE_BASE_URL=https://easyai.easyportal.live node scripts/smoke-site.mjs --require-remote
```

Expected: all checks pass, including SHA-256 comparisons.

- [ ] **Step 4: End-to-end credit verification**

Register a fresh worker with a public token, run it with `BACKEND=canned`, `WORKER_MODELS=lfm3`, and `WORKER_VRAM_MB=0`, complete a chat request, then confirm:
- the worker's `credit_accounts` row has the expected balance;
- one `JOB_REWARD` row exists for the job/worker;
- the Credits tab shows the balance and recent event;
- a second run does not duplicate the reward.

- [ ] **Step 5: Commit any runbook/update and report**

```bash
git add docs/runbooks/worker-release.md
git commit -m "docs: document contributor credit release checks"
```

Report the live installer and DMG hashes, the test results, the worker ID used for the E2E test, and the remaining beta expiry.
