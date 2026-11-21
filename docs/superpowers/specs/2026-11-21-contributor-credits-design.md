# Contributor Credits Design

**Status:** Proposed for approval — 2026-11-21

**Scope:** Contributor earnings ledger, worker wallet API, sidecar wallet sync, and a Credits tab in the worker app. No KONX rebrand, token contract, transfer, or cash-out in this release.

## 1. Intent

Contributors who run the EasyAI Worker should see a balance that grows when they do useful work. The first release is an internal accounting system: credits accrue per verified completed job and through a small capped availability bonus. The balance is tied to the worker installation, survives restarts, and is explicitly marked as beta and not spendable yet.

The existing consumer credit ledger already charges API users and grants new accounts 100,000 starter units. This design adds the missing contributor side without introducing a second accounting system or a blockchain dependency.

## 2. Goals

- A worker has its own credit account keyed by `workerId`, not by the shared public-worker owner.
- Credits accrue only for completed, user-facing work, plus a small availability bonus capped per UTC day.
- Earnings are idempotent: retries, duplicate callbacks, and server restarts cannot double-pay.
- The worker app shows balance, today's earnings, lifetime earnings, and recent earning events.
- The ledger remains integer-based and can later be mapped to `$KONX` without rewriting historical earnings.
- No schema migration is required.

## 3. Non-goals

- No `$KONX` token, smart contract, wallet address, blockchain transaction, exchange, transfer, or cash-out.
- No public account system or way to spend credits on inference in this release.
- No KONX rebranding; all user-facing copy says "credits" for now.
- No earnings for verification jobs, failed jobs, cancelled jobs, or merely being enrolled.
- No cross-device recovery or account linking. Clearing the saved worker session (app data, refresh token, and device key) or re-enrolling creates a new worker and a new wallet. Deleting only the device-key file does not: the sidecar resumes the saved session from its persisted refresh token.
- No contributor leaderboard, referrals, or promotional multipliers.

## 4. Anti-goals

- Paying purely for uptime: attracted by idle farming and easy to Sybil.
- Paying the front worker only in a multi-stage pipeline.
- Storing a spendable balance without an append-only audit trail.
- Making a token or payout promise the current system cannot legally or operationally honor.

## 5. Constraints

- Use existing `credit_accounts` and `credit_transactions`; `owner_type` is unconstrained text.
- Credit accounts use `owner_type = 'worker'` and `owner_id = workers.id`.
- Worker identity is the saved worker session (persisted refresh token plus device key); public workers share the seed owner, so `ownerUserId` must not be used for wallets.
- All amounts are integer units. No floating-point balances.
- The worker session token authenticates wallet reads. The webview never receives the session token.
- No raw device keys, session tokens, IP addresses, or emails in wallet responses or logs.
- Existing consumer credit behavior and the 100,000-unit user grant remain unchanged.
- Production remains invite-only for API access.

## 6. Approaches considered

### A. Wallet owner

1. **Per-device worker wallet (chosen).** Each `workers.id` gets a wallet. Survives sidecar restarts because the worker row and device key persist. Public workers do not collapse into one balance.
2. Per-user wallet. Rejected: public workers currently share the seed owner, so every contributor would share one balance. A real account system does not exist yet.
3. New contributor wallet table. Rejected: `credit_accounts` already has the right shape and a unique `(owner_type, owner_id)` index. Using it avoids a migration.

### B. Earning model

1. **Job pool plus capped availability (chosen).** A completed job creates a reward pool based on output tokens and a base amount; the pool is split across the distinct workers with completed assignments. A small bonus accrues per active 10-minute bucket, capped at 12 hours per UTC day.
2. Pure uptime. Rejected: does not reward useful work and is trivially farmed.
3. Pure per-token payout. Rejected: RPC pipeline stages produce no tokens, so those workers would earn nothing even though they host layers.
4. Per-stage fixed payout. Viable, but does not scale with job size and overpays trivial jobs.

### C. Storage

1. **Existing append-only ledger (chosen).** `credit_transactions` with `JOB_REWARD` / `UPTIME_BONUS` types and unique idempotency keys.
2. New earnings table plus a balance table. Rejected for this release: duplicates the ledger and creates reconciliation work.

## 7. Economics

Beta constants, all tunable in one module:

```ts
export const JOB_BASE_REWARD_UNITS = 10;
export const REWARD_UNITS_PER_OUTPUT_TOKEN = 1;
export const UPTIME_BONUS_UNITS_PER_BUCKET = 1;
export const UPTIME_BUCKET_SECONDS = 600;
export const MAX_UPTIME_BONUS_UNITS_PER_DAY = 72; // 12 hours
export const WALLET_RECENT_LIMIT = 20;
export const WALLET_MAX_RECENT_LIMIT = 50;
export const WALLET_REFRESH_MS = 30_000;
```

### Job reward

```text
pool = JOB_BASE_REWARD_UNITS + max(0, outputTokens) * REWARD_UNITS_PER_OUTPUT_TOKEN
```

- Count distinct `workerId` values with `status = 'COMPLETED'` assignments on the job.
- Only count each stage's latest attempt: `job_assignments.attempt` must equal the maximum attempt for the same `jobId` and `stageIndex`. Workers from an abandoned attempt are not paid.
- Split `pool` equally, integer division.
- Give the remainder to the worker on the lowest `stage_index` (stage 0), regardless of whether that worker is the pipeline front or an RPC host. If stage 0 has no completed assignment, use the next-lowest stage index; if two workers somehow share that stage, break the tie by ascending `workerId`.
- A one-stage job pays the whole pool to that worker.
- A three-stage job with 100 output tokens pays a pool of 110 as 38 / 36 / 36 in stage order: stage 0 receives the 2-unit remainder. The pipeline front is not assumed to be stage 0; the seeded pipeline plan can place the front at the last stage.
- No job reward for `purpose = 'verification'`, `FAILED`, `CANCELLED`, or any job that never reaches `COMPLETED`.

The 10-unit base reward is a beta subsidy. Consumer usage is currently charged at 1 unit per output token, so a completed job can pay contributors more than the consumer is charged. This is intentional for the beta and is not a claim that the economics are balanced.

### Availability bonus

- One unit per active 10-minute UTC bucket.
- A heartbeat in a bucket claims that bucket at most once.
- Maximum 72 units per UTC day, reached after 12 active hours.
- No bonus for a bucket with no heartbeat.
- Bonus is small by design; useful work is the primary reward.

### Future token mapping

The design stores integer units and a stable `workerId`. A future KONX release can snapshot balances and choose a conversion rate. No conversion rate or token supply is decided here.

## 8. Data model

No migration.

### `credit_accounts`

- `owner_type = 'worker'`
- `owner_id = workerId`
- `available_units` holds the current balance.
- `reserved_units` remains 0 for worker accounts.
- Unique index already prevents duplicate wallets.

### `credit_transactions`

New transaction types:

- `JOB_REWARD` — positive amount; `reference_type = 'job'`; `reference_id = jobId`.
- `UPTIME_BONUS` — positive amount; `reference_type = 'uptime'`; `reference_id = NULL`.

Idempotency keys:

- Job: `worker-reward:{jobId}:{workerId}`
- Uptime: `uptime:{workerId}:{bucketStartIso}`

Balance update rule: insert the transaction with `ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`; only increment `available_units` when a row was actually inserted. This makes retries safe without a separate lock.

## 9. Server design

New module: `apps/server/src/credits/workerCredits.ts`.

```ts
type WorkerCreditAccount = {
  id: string;
  workerId: string;
  availableUnits: number;
  reservedUnits: number;
};

async function ensureWorkerCreditAccount(
  tx: DbTransaction,
  workerId: string,
): Promise<WorkerCreditAccount>;

async function creditContributorsForJob(
  jobId: string,
  outputTokens: number,
): Promise<void>;

async function accrueUptimeBonus(
  workerId: string,
  now?: Date,
): Promise<void>;

async function loadWorkerWallet(
  workerId: string,
  limit?: number,
): Promise<WorkerWallet>;
```

### Account creation

- Add `ensureWorkerCreditAccount` to the worker registration transaction after the worker row is inserted.
- For workers registered before this release, create the account lazily when the first heartbeat bonus or job reward is recorded. A wallet GET must not create the account; it returns zeros if the wallet does not exist yet.
- Never use the user `GRANT` path for worker accounts; worker balances start at 0.

### Job completion hook

- Call `creditContributorsForJob(jobId, outcome.outputTokens)` from `executeWorkerJob` in `apps/server/src/routes/chat.ts`, immediately after `executeJob` returns and only when `outcome.status === 'completed'`.
- Do **not** call it from `executeJob` itself. `executeJob` is shared with the mock executor, which marks assignments `COMPLETED` without a real contributor; paying there would credit seed/demo workers for mock jobs.
- `executeWorkerJob` is only used when `WORKER_EXECUTED_JOBS=true`; mock-mode and non-worker jobs never reach the payout hook. Deployment must assert `WORKER_EXECUTED_JOBS=true`.
- Use the existing `job.purpose` to skip `verification` jobs as a second guard.
- The function queries `job_assignments` for the latest attempt per `(jobId, stageIndex)` with `status = 'COMPLETED'`, groups by `workerId`, and computes the split.
- Wrap all worker payouts for one job in a single DB transaction. If the transaction fails, log the failure and do not fail the completed job; the idempotency keys make a later retry safe. A missed payout is a reconciliation item, never a reason to mark a successful job failed.
- Log only `jobId`, worker count, and total units. Never log session tokens or device keys.

### Heartbeat hook

- In `recordHeartbeat`, after the existing last-seen/session update, call `accrueUptimeBonus(workerId)` best-effort.
- A bonus failure must not fail the heartbeat or prevent job polling.
- Use a process-local cache of the last successfully handled bucket per worker to avoid a DB write every 10 seconds. On process restart, the unique idempotency key handles duplicates.
- Check the daily cap only when the bucket changes.
- The bucket boundary is UTC: `Math.floor(now.getTime() / 600_000)`.

### Wallet route

Add to `apps/server/src/routes/worker.ts`:

```http
GET /v1/worker/wallet?limit=20
Authorization: Bearer <worker session>
```

- `preHandler: authenticateWorker`.
- `limit` defaults to 20, clamps to 1–50.
- Returns zeros when no account exists; do not create an account on a GET.
- No public route and no worker-id path parameter. The authenticated worker can only read its own wallet.

## 10. Wallet API contract

```json
{
  "currency": "credits",
  "spendable": false,
  "beta": true,
  "balanceUnits": 123,
  "todayEarnedUnits": 12,
  "lifetimeEarnedUnits": 123,
  "recent": [
    {
      "id": "5e0f...",
      "kind": "job_reward",
      "amountUnits": 38,
      "jobId": "0dba...",
      "modelKey": "lfm3",
      "createdAt": "2026-11-21T12:00:00.000Z"
    },
    {
      "id": "6a1e...",
      "kind": "uptime_bonus",
      "amountUnits": 1,
      "createdAt": "2026-11-21T11:50:00.000Z"
    }
  ]
}
```

- `balanceUnits` is `available_units`; worker `reserved_units` is always 0.
- `todayEarnedUnits` is the sum of positive transactions since 00:00 UTC.
- `lifetimeEarnedUnits` is the sum of all positive transactions for the account.
- `recent` is newest first, limited to 1–50, and excludes non-earning transactions.
- `jobId` and `modelKey` are present only for job rewards.
- `spendable` and `beta` are explicit so the app never implies a cash value.

## 11. Sidecar design

### Types

Add to `apps/worker/src/status.ts`:

```ts
export type WalletSnapshot = {
  currency: 'credits';
  spendable: false;
  beta: true;
  balanceUnits: number;
  todayEarnedUnits: number;
  lifetimeEarnedUnits: number;
  recent: WalletEvent[];
};

export type WalletEvent = {
  id: string;
  kind: 'job_reward' | 'uptime_bonus';
  amountUnits: number;
  jobId?: string;
  modelKey?: string;
  createdAt: string;
};
```

`SidecarStatus` gains `wallet?: WalletSnapshot`.

### Rust supervisor bridge

The Tauri webview never reads the sidecar payload directly; it polls the Rust supervisor's `StatusView`, which drops unknown fields. The plan must add the wallet to both sides:

- `apps/worker-ui/src-tauri/core/src/status.rs`: add `WalletSnapshot` and `WalletEvent` structs with `#[serde(rename_all = "camelCase")]`; add `wallet: Option<WalletSnapshot>` to `SidecarStatus` and `StatusView`; copy it in `StatusView::from_sidecar`; set `wallet: None` in `StatusView::down` and `lifecycle`.
- `apps/worker-ui/src/api.ts`: add `WalletSnapshot` and `WalletEvent` interfaces and `StatusView.wallet?: WalletSnapshot`.
- Add Rust tests proving a sidecar payload with a wallet deserializes and forwards through `from_sidecar`, a payload without one remains `None`, and `down()` clears it.
- Rebuild the Windows installer and macOS DMGs because the Rust core changes.

### Client

- Add `getWallet(limit = 20)` to `WorkerClient` and `WorkerLoopClient`.
- Validate the response shape before accepting it.
- Refresh after registration, after each successful `complete`, and at most every 30 seconds while running.
- A wallet fetch failure leaves the last snapshot intact, sets no fatal error, and retries on the next interval.
- Do not persist the wallet locally; the server ledger is the source of truth.

## 12. Worker UI design

Add a **Credits** tab. Do not rename or rebrand the app in this release.

### Content

- Header: `Credits` with a `Beta - not spendable` chip.
- Balance: large integer `balanceUnits` with `credits` label.
- Two secondary figures: `Today` and `Lifetime`.
- Explanation: "Earn credits for completed jobs and a small availability bonus. Credits are tied to this saved worker session and are not transferable or spendable yet."
- Recent activity list: up to 10 events, newest first, each with job/uptime label, amount, and date.
- Empty state: "No credits yet. Keep the worker running and complete a job."
- Offline/stopped state: "Start the worker to sync your balance."
- Device notice: "Your balance belongs to the saved worker session on this device. Clearing app data or re-enrolling creates a new worker and wallet."
- No spend, transfer, withdraw, buy, or token buttons.

### Data flow

- The existing controller polls sidecar status every 2 seconds.
- The sidecar status snapshot carries the wallet.
- The Credits screen subscribes to controller updates; it does not call the control plane directly.
- The Status screen keeps its existing `jobsCompleted` and `tokensProduced` counters and stops calling them "not credits"; it may add a small "Credits earned" line linking to the Credits tab.
- Show a loading state until the first wallet snapshot arrives.

## 13. Security, privacy, and abuse

- Wallet reads require a valid worker session and are scoped to `request.worker.id`.
- Responses contain no email, IP, device key, session token, or prompt text.
- Logs redact session tokens and device keys; only aggregate amounts and IDs are logged.
- Job rewards require a completed user job. Verification jobs are excluded.
- Uptime is capped and small; job work is the primary reward.
- A worker can create multiple wallets by enrolling multiple devices. This is accepted for the non-spendable beta. A future token release must add stronger identity, rate limits, and Sybil controls before value transfer.
- No cash-out means no immediate financial abuse incentive, but the ledger is still append-only and auditable.
- Revoked workers keep their historical rows but cannot authenticate new wallet reads.

## 14. Testing and acceptance

### Server

- `creditContributorsForJob` pays a one-stage job the full pool.
- A three-stage 100-token job pays 38 / 36 / 36 in stage order, even when stage 0 is an RPC host and the front is the last stage.
- Only the latest attempt per `(jobId, stageIndex)` is paid; abandoned attempts pay nothing.
- A mock-executor chat job (`WORKER_EXECUTED_JOBS=false`) creates no `JOB_REWARD` transactions.
- A worker-executed job that fails or is cancelled pays nothing.
- Duplicate calls do not double-pay.
- Failed and cancelled jobs pay nothing.
- Verification jobs pay nothing.
- A job with no completed assignments pays nothing.
- Worker accounts start at zero and never receive the user 100k grant.
- Heartbeat credits one unit per 10-minute bucket.
- Repeated heartbeats in the same bucket do not add units.
- The 72-unit daily cap is enforced.
- A new UTC day resets the cap.
- `GET /v1/worker/wallet` returns zeros for a new worker and the correct totals/history after earnings.
- Wallet auth rejects missing/invalid worker sessions and never returns another worker's data.
- Ledger idempotency survives concurrent requests.

### Worker and sidecar

- `WorkerClient.getWallet` sends the session token and validates the response.
- Sidecar status includes the wallet after registration and after a completed job.
- A wallet fetch failure does not stop the worker.
- Sidecar restart with the stored refresh token resumes the same `workerId` and preserves the balance.
- Re-enrolling the device creates a new worker and a new wallet; this is documented behavior, not a bug.

### Worker UI

- Credits tab renders balance, today, lifetime, recent events, beta chip, and device notice.
- Empty, stopped, and loading states are present.
- No `$KONX`, buy, transfer, withdraw, or cash-out copy.
- Typecheck, unit tests, and production build pass.
- Rust status tests deserialize a wallet payload, forward it through `StatusView::from_sidecar`, keep `None` when absent, and clear it in `down()`.

### End-to-end

- Start a canned or Ollama worker, complete one job, and observe a positive balance.
- Restart the app and confirm the same balance returns.
- Complete a second job and confirm the balance increases.
- Confirm a duplicate completion callback does not increase the balance.

## 15. Deployment and rollback

- No database migration.
- Deploy server code and restart `easyai-server-1`. Assert `WORKER_EXECUTED_JOBS=true` before accepting payouts; mock mode must never credit workers.
- Rebuild and redeploy the worker app/installer with the Credits tab.
- Keep the old installer available until the new build is verified.
- Rollback is code-only: previous server and app builds ignore the new transaction types and wallet route.
- The Azure control plane remains scheduled to delete around **2026-12-01T04:59:59Z**; the beta credits are not a financial promise and disappear with the demo environment.

## 16. Deferred

- KONX rebrand and `$KONX` naming.
- Crypto token, wallet addresses, transfers, exchange, cash-out.
- Spending credits on inference.
- Cross-device recovery or account linking.
- Referral bonuses, multipliers, or promotional rewards.
- Contributor leaderboard.
- Strong Sybil resistance for value-bearing rewards.

## 17. Builder decisions

These are implementation choices left to the plan, not product decisions:

- Exact SQL query shapes and whether the wallet totals use one aggregate query or three.
- In-memory cache implementation for uptime buckets.
- CSS and markup for the Credits tab, consistent with the existing worker UI tokens.
- Whether the Credits tab is placed before or after Status.
- Whether the Status screen shows a compact credits line in addition to the tab.
