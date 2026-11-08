# Trust Verification C1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect a worker that returns wrong or truncated output, quarantine it automatically, and stop prompt text from persisting in Redis or logs.

**Architecture:** After a single-stage worker-executed job completes, a deterministic sample schedules one shadow job on a different worker that advertises the same model, backend and build. A pure comparison grades token agreement; verdicts update `worker_reputation` and can quarantine the source worker. Prompts are AES-256-GCM encrypted at rest, token streams are deleted on termination, and error logs are redacted.

**Tech Stack:** TypeScript, Fastify, Drizzle/Postgres, ioredis, Vitest, Node crypto.

**Spec:** `docs/superpowers/specs/2026-11-08-trust-verification-design.md` (commit `10ab76e`).

## Global Constraints

- Protocol version stays `1.0`; new capability fields are optional.
- No prompt or token text in Postgres, logs, or error responses.
- No credit HOLD, USAGE or HOLD_RELEASE is written for a verification job.
- Verification must never delay or fail the user's response: the hook is detached and swallows every error.
- Sampling is deterministic per job id; the same job always yields the same decision.
- Existing behaviour with `VERIFICATION_SAMPLE_RATE=0` is byte-for-byte unchanged for user jobs.
- No new runtime dependencies; Node built-ins only.
- Migrations only append: `apps/server/src/db/migrations/0004_trust_verification.sql`.

## Review Focus

- A shadow job must never be scheduled on the source worker, even when it is the only eligible one.
- A verification failure must never cancel, fail, or re-bill the source job.
- Quarantine must not be released by a mere heartbeat or a successful job.
- Prompt encryption must be authenticated per job id: a ciphertext moved to another job must not decrypt.
- Token stream deletion must not race the SSE reader for the same job.
- Existing suites must not become flaky because sampling defaults to 1%.

---

### Task 1: Schema and migration

**Files:**
- Create: `apps/server/src/db/migrations/0004_trust_verification.sql`
- Modify: `apps/server/src/db/schema.ts`
- Test: `apps/server/tests/db.schema.test.ts`

**Interfaces:**
- Produces: `verificationJobs` Drizzle table; `inferenceJobs.purpose`, `inferenceJobs.verificationOfJobId`; reputation columns `verificationMatches`, `verificationMismatches`, `quarantinedAt`, `quarantineReason`, `lastVerifiedAt`.

- [ ] **Step 1: Write the failing schema test**

```ts
it('exposes verification columns and table', async () => {
  const [job] = await db.select().from(inferenceJobs).limit(1);
  expect(job).toHaveProperty('purpose');
  const cols = await db.execute(sql`
    select column_name from information_schema.columns
    where table_name = 'worker_reputation'`);
  expect(cols.rows.map(r => r.column_name)).toEqual(
    expect.arrayContaining([
      'verification_matches', 'verification_mismatches',
      'quarantined_at', 'quarantine_reason', 'last_verified_at',
    ]),
  );
  await db.select().from(verificationJobs).limit(1);
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm --filter @easyai/server exec vitest run tests/db.schema.test.ts`
Expected: FAIL, `verificationJobs is not defined` or missing column.

- [ ] **Step 3: Write `0004_trust_verification.sql`**

Content:
- `ALTER TABLE inference_jobs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'user'` with `CHECK (purpose IN ('user','verification'))`; `ADD COLUMN verification_of_job_id UUID REFERENCES inference_jobs(id) ON DELETE CASCADE`.
- `CREATE TABLE verification_jobs` with `id UUID PRIMARY KEY`, `source_job_id UUID NOT NULL UNIQUE REFERENCES inference_jobs(id) ON DELETE CASCADE`, `shadow_job_id UUID REFERENCES inference_jobs(id) ON DELETE SET NULL`, `source_assignment_id UUID REFERENCES job_assignments(id) ON DELETE SET NULL`, `worker_id UUID NOT NULL REFERENCES workers(id) ON DELETE CASCADE`, `verdict TEXT NOT NULL DEFAULT 'PENDING' CHECK (verdict IN ('PENDING','MATCH','MISMATCH','INCONCLUSIVE'))`, `reason TEXT`, `agreement DOUBLE PRECISION`, `token_count_ratio DOUBLE PRECISION`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `completed_at TIMESTAMPTZ`; indexes on `(verdict, created_at)` and `(worker_id, completed_at)`.
- Reputation: add the five columns (`verification_matches BIGINT NOT NULL DEFAULT 0`, etc.), backfill `INSERT INTO worker_reputation (worker_id) SELECT id FROM workers ON CONFLICT DO NOTHING`, then `ALTER TABLE worker_reputation DROP CONSTRAINT worker_reputation_worker_id_fkey` and re-add with `ON DELETE CASCADE`.
- Add the matching Drizzle definitions with the same defaults.

- [ ] **Step 4: Run migration and test**

Run: `$env:DATABASE_URL='postgres://postgres:postgres@localhost:5433/easyai'; pnpm db:migrate; pnpm --filter @easyai/server exec vitest run tests/db.schema.test.ts`
Expected: migration applies once; test PASSES; second `db:migrate` is a no-op.

- [ ] **Step 5: Commit**

`feat(db): add verification jobs and reputation columns`

---

### Task 2: Scheduler seams

**Files:**
- Modify: `apps/server/src/scheduler/eligibility.ts`
- Modify: `apps/server/src/jobs/service.ts`
- Test: `apps/server/tests/scheduler.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PlanRequest {
    modelKey: string;
    requireVramMb: number;
    requireRamMb?: number;
    excludeWorkerIds?: readonly string[];
    requireBackend?: string;
    requireLlamacppBuild?: string;
  }
  ```
  `findEligibleWorkers(planReq, excludeWorkerIds?)` keeps the third optional argument for compatibility; the field and the argument are unioned.
  `stageEligibleWorkers(stage, modelKey, excludeWorkerIds?)`.
  `dispatchJob(jobId, context, attempt, options?: { excludeWorkerIds?: readonly string[] })` and the same option on `scheduleAndReserve`.

- [ ] **Step 1: Failing tests**

Add to `scheduler.test.ts`: (a) a worker passed in `excludeWorkerIds` is absent from `findEligibleWorkers`; (b) a worker whose latest profile advertises `backend: 'canned'` is excluded when `requireBackend: 'llamacpp'`; (c) a worker with `quarantined_at` set is excluded; (d) `excludeWorkerIds` flows through `scheduleAndReserve` so a one-worker pool returns no assignment instead of picking the excluded worker.

- [ ] **Step 2: Run and confirm failure** — `pnpm --filter @easyai/server exec vitest run tests/scheduler.test.ts`.

- [ ] **Step 3: Implement**

Filter in `loadCandidatePool`/`baseEligibleWorker`: `excludeWorkerIds` as a `NOT IN` predicate; quarantine as `NOT EXISTS (select 1 from worker_reputation r where r.worker_id = workers.id and r.quarantined_at is not null)`; backend/build compare against the latest `hardware_profiles.backend_capabilities` (`backend`, `llamacppBuild`), skipping the check when the requirement is absent or the worker does not advertise the field. Thread the option through `dispatchJob`, `scheduleAndReserve`, and the two `findEligibleWorkers`/`stageEligibleWorkers` call sites.

- [ ] **Step 4: Run** — scheduler tests plus full server suite; expect green.

- [ ] **Step 5: Commit** — `feat(scheduler): exclude workers and match backend for verification`

---

### Task 3: Prepared job submission

**Files:**
- Modify: `apps/server/src/jobs/service.ts`
- Test: `apps/server/tests/workerMode.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PreparedJobInput {
    jobId: string;                 // caller-minted, for the prompt hold
    userId: string;
    modelId: string;
    planId: string;                // exact source plan
    prompt: string;
    maxOutputTokens: number;
    purpose: 'verification';
    verificationOfJobId: string;
    excludeWorkerIds: readonly string[];
  }
  export async function submitPreparedJob(input: PreparedJobInput): Promise<SubmittedJob>
  ```
  Behaviour: inserts the `inference_jobs` row with `purpose`/`verification_of_job_id`, no credit account, no HOLD; builds context from `planId`; dispatches with the exclusion; on failure finalizes the job with the mapped failure code.

- [ ] **Step 1: Failing test** — call `submitPreparedJob` with a seeded model/plan, assert: job row exists with `purpose='verification'`, no `credit_transactions` row for that job id, assignment exists on a non-excluded worker, and `SubmittedJob.prompt` equals the input exactly (no redaction).

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement** — add private `loadJobContextForPlan(modelId, planId)` that reads `execution_plans` + model row and constructs the same `JobContext` shape as `loadJobContextForModel`; insert via `db.insert(inferenceJobs)` directly (do not reuse `createPendingJob`); call `dispatchJob(jobId, context, 0, { excludeWorkerIds })`; on catch `finalizeFailure` then rethrow.

- [ ] **Step 4: Run** workerMode plus full server; expect green.

- [ ] **Step 5: Commit** — `feat(jobs): submit prepared verification jobs without credits`

---

### Task 4: Sampling hook and shadow dispatch

**Files:**
- Create: `apps/server/src/verification/sampling.ts`
- Create: `apps/server/src/verification/coordinator.ts`
- Modify: `apps/server/src/routes/chat.ts`
- Test: `apps/server/tests/verification.test.ts`, `apps/server/tests/workerMode.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function isSampled(jobId: string, rate: number): boolean;
  export function verificationSampleRate(): number;      // reads env each call, default 0.01, clamps [0,1]
  export async function onJobCompleted(args: {
    jobId: string; userId: string; modelId: string; planId: string;
    prompt: string; maxOutputTokens: number; output: string;
  }): Promise<void>;
  export function awaitVerificationIdle(): Promise<void>; // tests only
  export function setVerificationDrainForTests(enabled: boolean): void;
  ```
  Hook contract: `void onJobCompleted(...).catch(() => {})`; never awaited by `executeWorkerJob`.

- [ ] **Step 1: Failing tests** — `isSampled` is stable for the same id and respects 0/1; a seeded completed job with `VERIFICATION_SAMPLE_RATE=1` and two eligible workers creates exactly one `verification_jobs` row and one shadow `inference_jobs` row with no credits; the source worker is not the shadow's worker; `VERIFICATION_SAMPLE_RATE=0` creates none; a thrown error inside `onJobCompleted` leaves the chat response 200.

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement**

`isSampled`: `createHash('sha256').update(jobId).digest().readUInt32BE(0) / 2**32 < rate`.
`onJobCompleted`: return early unless sampled, output token count `>= 8`, job is single-stage, and the source assignment is `COMPLETED`; query the latest assignment for the job to get `workerId`, `assignmentId`, and the latest hardware profile; mint `shadowJobId`, write the prompt to `job:prompt:{shadowJobId}` **before** `submitPreparedJob`, then insert the `verification_jobs` row with `verdict='PENDING'`. Wrap the body in one try/catch that logs `{ jobId, event: 'verification_failed' }` only.
`chat.ts`: replace `return await executeJob(...)` with
```ts
const outcome = await executeJob(...);
void onJobCompleted({...}).catch(() => {});
return outcome;
```
inside the existing try so the `finally` still releases the hold. Source prompt comes from `submitted.prompt`; `maxOutputTokens` from `input.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS`.
`awaitVerificationIdle` tracks a module-level `Set<Promise<void>>`; `setVerificationDrainForTests(true)` makes the hook awaited. Existing e2e suites set `process.env.VERIFICATION_SAMPLE_RATE='0'` in `beforeAll`.

- [ ] **Step 4: Run** verification tests, workerMode, workerE2e, pipelineE2e; expect green.

- [ ] **Step 5: Commit** — `feat(verification): sample completed jobs and dispatch a shadow`

---

### Task 5: Comparison, verdicts, quarantine

**Files:**
- Create: `apps/server/src/verification/compare.ts`
- Create: `apps/server/src/verification/verdict.ts`
- Modify: `apps/server/src/verification/coordinator.ts`
- Test: `apps/server/tests/verification.test.ts`, `apps/server/tests/verificationE2e.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Verdict = 'MATCH' | 'MISMATCH' | 'INCONCLUSIVE';
  export interface ComparisonResult {
    verdict: Verdict;
    agreement: number;
    tokenCountRatio: number;
    reason?: string;
  }
  export function compareOutputs(a: string, b: string): ComparisonResult;
  export async function recordVerdict(v: {
    sourceJobId: string; verdict: Verdict; reason?: string;
    agreement?: number; tokenCountRatio?: number;
  }): Promise<void>
  ```
  `compareOutputs` is pure: normalize whitespace, split on spaces, clamp each side to 4096 tokens, length ratio `< 0.90` → INCONCLUSIVE reason `LENGTH_MISMATCH`, two-row LCS ratio `< 0.95` → MISMATCH, otherwise MATCH.

- [ ] **Step 1: Failing tests** — identical text MATCH; one renamed word in 40 stays MATCH; half the text removed is INCONCLUSIVE/LENGTH_MISMATCH; different text MISMATCH; empty shadow INCONCLUSIVE. `recordVerdict` upserts reputation: match increments, mismatch increments and quarantines at the third with ≥50% rate, and a non-deterministic source backend forces INCONCLUSIVE.

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement**

Comparison as specified, two-row `Uint16Array` DP. `recordVerdict`: update `verification_jobs` row; `INSERT ... ON CONFLICT (worker_id) DO UPDATE` reputation with `verification_matches = verification_matches + $match`; when mismatches reach 3 and the rate reaches 0.5 set `quarantined_at = now()` and reason `VERIFICATION_MISMATCH` only if not already set. Coordinator: after the shadow job reaches a terminal state (poll `inference_jobs.status` every 500 ms up to 90 s, or resolve when the shadow outcome is captured), read the shadow output via the same token-join path, call `compareOutputs`, consult the source worker's `deterministic` capability (`true` only for `canned`/`llamacpp`), and record. Shadow timeout/failure → INCONCLUSIVE with `SHADOW_FAILED`/`TIMEOUT`; no worker at submit → INCONCLUSIVE `NO_WORKER`; then delete `job:prompt:{shadowJobId}` and `job:verify-prompt:{sourceJobId}`.

- [ ] **Step 4: Run** unit + integration; expect the garbage-worker e2e to quarantine.

- [ ] **Step 5: Commit** — `feat(verification): compare output and quarantine on mismatch`

---

### Task 6: Admin release endpoint

**Files:**
- Create: `apps/server/src/routes/adminWorkers.ts`
- Modify: `apps/server/src/app.ts`, `apps/server/src/config.ts`
- Test: `apps/server/tests/adminWorkers.test.ts`

**Interfaces:**
- Produces: `POST /v1/admin/workers/:id/release`; `config.ADMIN_TOKEN?: string`; 503 `ADMIN_TOKEN_UNSET` when unset, 401 `UNAUTHORIZED` on mismatch (SHA-256 + `timingSafeEqual`), 404 `WORKER_NOT_FOUND`, 200 `{ workerId, released: true }`.

- [ ] **Step 1: Failing tests** — unset token → 503; wrong token → 401; valid token clears `quarantined_at`, preserves counters, and the worker becomes eligible again.

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement** — a route-scoped preHandler that reads `Authorization: Bearer`, hashes both sides, compares with `timingSafeEqual`, and logs a structured audit line `{ event: 'quarantine_released', workerId }`. Ruling R-C1-1: no `worker_sessions` audit row in C1 because that table requires session credentials the operator does not have; Slice D adds it. Register the route under `/v1/admin` next to `modelsAdmin`.

- [ ] **Step 4: Run** admin tests plus full server.

- [ ] **Step 5: Commit** — `feat(admin): release a quarantined worker`

---

### Task 7: Prompt encryption, stream deletion, log hygiene

**Files:**
- Create: `apps/server/src/jobs/promptCipher.ts`
- Modify: `apps/server/src/config.ts`, `apps/server/src/jobs/promptHold.ts`, `apps/server/src/routes/workerExec.ts`, `apps/server/src/routes/chat.ts`, `apps/server/src/redis/client.ts`, `apps/server/src/redis/keys.ts`, `apps/server/src/logger.ts`, `apps/server/src/routes/workerHttp.ts`
- Test: `apps/server/tests/promptPrivacy.test.ts`, update `apps/server/tests/workerE2e.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function encryptPrompt(plain: string, jobId: string): string; // v1:<iv>:<tag>:<ciphertext>
  export function decryptPrompt(value: string, jobId: string): string;
  export function promptCipherReady(): boolean;
  export async function scanKeys(pattern: string): Promise<string[]>; // RedisStore addition
  ```
  `readPromptHold` decrypts and accepts legacy plaintext; `writePromptHold` encrypts when a key is configured.

- [ ] **Step 1: Failing tests** — round-trip; ciphertext moved to another job id fails; plaintext legacy value still reads; without a key in production, `buildServer` throws; with a key, a unique prompt marker is absent from Postgres, captured logs, and every Redis key except the hold while the job runs; after completion the hold and `job:tokens:*` are gone; `workerE2e` stream assertion is updated to read before deletion or assert absence.

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement**

`promptCipher`: 32-byte key from base64 `PROMPT_ENCRYPTION_KEY`, 12-byte random IV, AAD = jobId, `aes-256-gcm`, format above; throw on malformed input.
`promptHold`: encrypt on write; decrypt on read (prefix check).
`chat.ts`: in the same `finally`, after `releasePromptHold`, `scanKeys('job:tokens:*')` is too broad — instead query `job_assignments` for the job and `del(tokensKey(id))` for each; swallow Redis errors.
`logger.ts`: add `err.prompt`, `err.messages`, `req.body.prompt`, `req.body.messages`, `*.token`, `*.chunk` to `redactPaths`.
`chat.ts:403,438` and `workerHttp.ts:117,124`: log `{ err: { name, message, stack } }`.
`RedisStore`: add `scanKeys(pattern)`; ioredis implementation uses `SCAN` with `MATCH` and `COUNT 100`; `InMemoryRedis` matches its own keys with a simple prefix/suffix glob.

- [ ] **Step 4: Run** privacy tests, workerE2e, full suite.

- [ ] **Step 5: Commit** — `feat(privacy): encrypt prompt holds, delete streams, redact nested fields`

---

### Task 8: End-to-end trust test

**Files:**
- Create: `apps/server/tests/verificationE2e.test.ts`
- Modify: `apps/server/tests/helpers/jobsScenario.ts` only if a second worker helper is needed

**Interfaces:**
- Consumes: `createJobsScenario`, `startWorker` pattern from `workerE2e.test.ts`, `findEligibleWorkers`, `POST /v1/admin/workers/:id/release`, `VERIFICATION_SAMPLE_RATE`.

- [ ] **Step 1: Write the failing test**

Scenario: `workerCount: 0`, `stageCount: 1`; start worker A with a `CannedBackend` that returns exactly the expected words, worker B with a backend that returns `'garbage output that is wrong'`; `VERIFICATION_SAMPLE_RATE=1`; submit one chat completion served by A (force by starting B only after A accepts, or by excluding B's model until then); drain verifications; assert `verification_jobs.verdict='MISMATCH'` when the shadow ran on B, `worker_reputation.quarantined_at` is set for B, and `findEligibleWorkers` no longer returns B. Then call the release endpoint and assert B is eligible again.

Simpler deterministic variant if ordering is hard: mark A as the source via the completed assignment, then start B and call `onJobCompleted` directly with A's job payload; assert the same outcomes. Use this variant; the HTTP path is already covered by Task 4.

- [ ] **Step 2: Run and confirm failure.**

- [ ] **Step 3: Implement fixture only** — no production code should be needed; if it is, stop and report the gap rather than editing production in this task.

- [ ] **Step 4: Run** the new e2e and the full suites:
```
$env:DATABASE_URL='postgres://postgres:postgres@localhost:5433/easyai'
pnpm --filter @easyai/server exec vitest run
pnpm --filter @easyai/worker exec vitest run
pnpm typecheck
```

- [ ] **Step 5: Commit** — `test(verification): quarantine a garbage worker end to end`

---

## Self-review notes

- Spec coverage: sampled re-execution (T4/T5), determinism policy (T5), reputation/quarantine (T5/T6), prompt privacy (T7), uninstall/live revocation is C2 and intentionally absent, abuse controls are C3 and intentionally absent.
- The plan uses `VERIFICATION_SAMPLE_RATE` read at call time so the many existing suites only need a `beforeAll` env line, never a config rebuild.
- `submitPreparedJob` takes a caller-minted `jobId` because the shadow prompt must exist before dispatch; this is the only ordering that avoids the accept race.
- Truncation is inferred from the length ratio; no new wire field, as the design requires.
