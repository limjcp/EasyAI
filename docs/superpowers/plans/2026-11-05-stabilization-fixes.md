# Slice A — Stabilization Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every known correctness and operability defect in the working engine so it can run unattended and accept real work from real volunteers.

**Architecture:** Six independent fixes across the control plane and the worker. Each is small, individually testable, and lands without changing the worker wire protocol (`PROTOCOL_VERSION` stays `1.0`) or adding dependencies.

**Tech Stack:** TypeScript, Fastify, Drizzle/Postgres, Redis, Vitest, pnpm workspaces, Rust/Tauri (only Task 6 touches it).

**Spec:** `docs/superpowers/plans/2026-11-05-production-roadmap.md` (Slice A), plus the review ledgers under `.superpowers/sdd/` and the live-demo defect record. Where this plan and a ledger disagree, the code is authoritative — read it before implementing.

## Global Constraints

- Worker protocol stays `"1.0"`; no required wire fields may be added. New optional fields must be omitted, never `null`/`0`, when unknown.
- Unknown values keep today's **fail-open** behaviour: an absent `estimatedVramMb` must still let the worker accept.
- Prompt text, token text, and API keys are never logged and never written to Postgres.
- No new runtime dependencies in this slice.
- Tests must be hermetic: no dependence on a running worker, real GPU, or network. Postgres tests use `DATABASE_URL`; unit tests must not.
- Every task ends green on its own scoped suite, and the slice ends green on the whole workspace.

## Review Focus

1. **A pipeline stage that has no matching shard row.** A worker must not receive a wrong number, and must not lose the fail-open path; it should simply get no estimate.
2. **`nvidia-smi` hangs or is absent entirely.** Worker must start, poll, and log the degradation rather than wedging before its first heartbeat.
3. **Redis restarts or is briefly unreachable while a job is streaming.** The dedicated reader must reconnect or fail cleanly; it must never block heartbeat/cancel work on the shared connection.
4. **Prompt-hold write failure after the job row exists.** The user must get a clear error and the credits must be released — no orphaned HOLD.
5. **A pipeline model with mixed single-stage and multi-stage assignments.** Estimates must be per-row, not per-job or per-model.

---

### Task 1: Per-stage VRAM estimate in the poll payload

**Files:**
- Modify: `apps/server/src/workers/registry.ts:696-796` (`listClaimableAssignments`)
- Test: `apps/server/tests/workerMode.test.ts`

**Interfaces:**
- Consumes: `isPipelinePlan(planJson)` from `apps/server/src/jobs/service.ts:166`; `modelShards` table (`modelId`, `shardKey`, `sizeBytes`); `jobs.planJson`.
- Produces: unchanged `ClaimableAssignment` shape at `registry.ts:588` — `estimatedVramMb` now means *this assignment's stage* cost when the plan is a pipeline plan.

- [ ] **Step 1: Write the failing tests**

Add to `apps/server/tests/workerMode.test.ts`, using the file's existing seed helpers for workers, jobs, and shards:

```ts
it('sends each pipeline stage its own shard estimate', async () => {
  // Model m-pp with three shards of 512, 256, 256 MiB and a three-stage plan
  // mapping stage 0 -> shard-a, 1 -> shard-b, 2 -> shard-c.
  const assignments = await listClaimableAssignments(workerId);
  const byStage = Object.fromEntries(
    assignments.map((a) => [a.stageIndex, a.estimatedVramMb]),
  );
  expect(byStage[0]).toBe(512);
  expect(byStage[1]).toBe(256);
  expect(byStage[2]).toBe(256);
  expect(byStage[0]).not.toBe(1024); // not the whole-model total
});

it('keeps the whole-model estimate for a non-pipeline job', async () => {
  const [assignment] = await listClaimableAssignments(workerId);
  expect(assignment.estimatedVramMb).toBe(1050);
});

it('omits the estimate when the stage shard row is missing', async () => {
  const [assignment] = await listClaimableAssignments(workerId);
  expect(assignment).not.toHaveProperty('estimatedVramMb');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/server exec vitest run tests/workerMode.test.ts`
Expected: the first test fails — every stage reports `1024` (the sum), not its own shard.

- [ ] **Step 3: Implement per-stage resolution**

In `listClaimableAssignments`:
1. Include `planJson` in the job lookup that already builds `jobModelById`.
2. Query `modelShards` once for the relevant model ids selecting `modelId`, `shardKey`, `sizeBytes`; build `Map<string, number>` keyed `` `${modelId}:${shardKey}` ``.
3. Add a small local helper:

```ts
function stageEstimateMb(
  planJson: unknown,
  stageIndex: number,
  modelId: string,
  shardSizes: ReadonlyMap<string, number>,
): number | undefined
```

It returns `Math.ceil(size / BYTES_PER_MIB)` only when `isPipelinePlan(planJson)` is true, a stage with that `stageIndex` exists, that stage has a `shardKey`, and the size is known. Otherwise `undefined`.
4. Use `stageEstimateMb(...) ?? wholeModelEstimateMb` for the emitted value, preserving the existing "omit both keys when unknown" spread.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @easyai/server exec vitest run tests/workerMode.test.ts` then the full server suite.
Expected: PASS, no regressions in the existing `estimatedVramMb: 1050` and "not have property" cases.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/workers/registry.ts apps/server/tests/workerMode.test.ts
git commit -m "fix(worker): send per-stage VRAM estimate for pipeline assignments"
```

---

### Task 2: Bounded hardware probe; heartbeat never gates polling

**Files:**
- Modify: `apps/worker/src/profile.ts` (`collectProfile`)
- Modify: `apps/worker/src/index.ts` (startup ordering around `sampleHardware` / heartbeat loop, ~`index.ts:520-560`)
- Test: `apps/worker/tests/profile.test.ts`, `apps/worker/tests/worker.test.ts`

**Interfaces:**
- Produces: `collectProfile(options?: { nvidiaSmiTimeoutMs?: number; execFileImpl?: ...; logger?: ... }): Promise<HardwareProfile>` — same return type, now guaranteed to settle within `nvidiaSmiTimeoutMs` (default `1500`).
- Produces: `runWorker` starts the poll loop without awaiting a first heartbeat; a failed or slow heartbeat is logged and retried on its interval.

- [ ] **Step 1: Write the failing tests**

```ts
it('gives up on a hung nvidia-smi within the timeout', async () => {
  const profile = await collectProfile({
    nvidiaSmiTimeoutMs: 50,
    execFileImpl: () => new Promise(() => {}), // never settles
  });
  expect(profile.gpu).toBeUndefined();
});
```

```ts
it('keeps polling when heartbeat always fails', async () => {
  const poll = vi.fn().mockResolvedValue([]);
  const heartbeat = vi.fn().mockRejectedValue(new Error('boom'));
  // runWorker with injected client: poll loop must still run
  await runFor(200);
  expect(poll.mock.calls.length).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/worker exec vitest run tests/profile.test.ts`
Expected: the timeout test hangs until the suite timeout.

- [ ] **Step 3: Implement**

- In `collectProfile`, wrap the `nvidia-smi` invocation in a race with a timer that rejects at `nvidiaSmiTimeoutMs`; on timeout or error, log one warning through the injected logger (`{ event: 'hardware_probe_timeout' }`, no host paths) and return a profile with `gpu: undefined`.
- Ensure the child process is killed on timeout, not merely abandoned.
- In `runWorker`, start the poll loop and the heartbeat loop independently. The first heartbeat must not be awaited before the first poll; a rejection is caught, logged, and retried next interval.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @easyai/worker exec vitest run`
Expected: PASS, including the existing profile and worker suites.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/profile.ts apps/worker/src/index.ts apps/worker/tests/profile.test.ts apps/worker/tests/worker.test.ts
git commit -m "fix(worker): bound hardware probe and decouple heartbeat from polling"
```

---

### Task 3: Dedicated connection for blocking token reads

**Files:**
- Modify: `apps/server/src/redis/client.ts` (add `getStreamReader`, `closeStreamReader`)
- Modify: `apps/server/src/jobs/tokenStream.ts` (read through the dedicated store)
- Modify: `apps/server/src/redis/client.ts:391` (`closeRedis`) to close the reader too
- Test: `apps/server/tests/tokenStream.test.ts`

**Interfaces:**
- Produces: `getStreamReader(): Promise<RedisStore>` — a separate connection used only for blocking `XREAD`; `closeStreamReader(): Promise<void>`; `closeRedis()` closes both.

- [ ] **Step 1: Write the failing test**

```ts
it('blocking reads use the dedicated stream reader, not the shared store', async () => {
  const reader = await getStreamReader();
  const shared = await getRedis();
  expect(reader).not.toBe(shared);
});
```

Plus a consumer test asserting `StreamTokenExecutor` still yields the same chunks with `STREAM_EOF` termination after the switch.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/server exec vitest run tests/tokenStream.test.ts`
Expected: `getStreamReader` is not exported.

- [ ] **Step 3: Implement**

- In `client.ts`, add a lazily-created second `RedisStore` (same factory/`connect` path as `getRedis`), memoized in its own module-level variable. In the in-memory Redis mode, return a distinct instance so the identity test is meaningful.
- Point `StreamTokenExecutor`'s `xread` calls at `getStreamReader()`; keep non-blocking operations (XADD, DEL, XLAST) on the shared store — producers are workers, but the server's own XDEL/XADD cleanup must not queue behind a blocked read either.
- Update `closeRedis()` and the in-memory reset helper to close/clear both.

- [ ] **Step 4: Run tests and measure**

Run: `pnpm --filter @easyai/server exec vitest run`
Expected: PASS.
Manual check recorded in the report: three workers, one streaming job, server log shows poll/handshake latency no longer inflated by the ~1–1.6 s XREAD wait.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/redis/client.ts apps/server/src/jobs/tokenStream.ts apps/server/tests/tokenStream.test.ts
git commit -m "fix(server): isolate blocking token reads on a dedicated redis connection"
```

---

### Task 4: Never leave credits held without a prompt hold

**Files:**
- Modify: `apps/server/src/routes/chat.ts:186-205` (`executeWorkerJob`)
- Test: `apps/server/tests/workerMode.test.ts`

**Interfaces:**
- Consumes: `cancelJob(jobId)` from `apps/server/src/jobs/service.ts:1922` (durable cancel + hold release); `writePromptHold` from `apps/server/src/jobs/promptHold.ts:19`.
- Produces: `executeWorkerJob` either has a prompt hold and proceeds, or cancels the job and throws a `JobError` with status `503` and code `PROMPT_HOLD_UNAVAILABLE`.

- [ ] **Step 1: Write the failing test**

Using `vi.mock('../src/jobs/promptHold.js')` so `writePromptHold` rejects:

```ts
it('cancels the job and releases credits when the prompt hold cannot be written', async () => {
  // submit a chat completion through the worker-executed path
  const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload, headers });
  expect(response.statusCode).toBe(503);
  expect(response.json().error.code).toBe('PROMPT_HOLD_UNAVAILABLE');
  const job = await loadJob(jobId);
  expect(job.status).toBe('CANCELLED');
  // ledger: HOLD released, no USAGE row
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/server exec vitest run tests/workerMode.test.ts`
Expected: 500 with the raw Redis error; job left non-terminal with a HOLD.

- [ ] **Step 3: Implement**

Wrap the `writePromptHold` call:

```ts
try {
  await writePromptHold(submitted.jobId, submitted.prompt, PROMPT_HOLD_TTL_SECONDS);
} catch {
  await cancelJob(submitted.jobId).catch(() => {});
  throw new JobError(503, 'PROMPT_HOLD_UNAVAILABLE');
}
```

Confirm the existing error handler maps `JobError` to `{ error: { code, message } }`; add the code if the union is strict.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @easyai/server exec vitest run`
Expected: PASS; existing streaming path unaffected.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/routes/chat.ts apps/server/tests/workerMode.test.ts
git commit -m "fix(server): cancel job when prompt hold cannot be written"
```

---

### Task 5: Workspace-wide typecheck and test scripts

**Files:**
- Modify: `package.json` (`typecheck`, `test`)
- Modify: `apps/worker-ui/package.json` only if it lacks a `typecheck` script

**Interfaces:**
- Produces: `pnpm typecheck` covers server, worker, and worker-ui; `pnpm test` covers all three packages.

- [ ] **Step 1: Establish the gap**

Run: `pnpm typecheck` and note that `apps/worker` and `apps/worker-ui` are not checked (root script currently filters only `./apps/server`).

- [ ] **Step 2: Update scripts**

```json
"test": "pnpm -r --filter ./apps/server --filter ./apps/worker --filter ./apps/worker-ui test",
"typecheck": "pnpm -r --filter ./apps/server --filter ./apps/worker --filter ./apps/worker-ui typecheck"
```

If `apps/worker-ui` has no `typecheck` script, add `"typecheck": "tsc --noEmit"` with its existing tsconfig.

- [ ] **Step 3: Run both**

Run: `pnpm typecheck` and `pnpm test`
Expected: both green. If a package fails for pre-existing reasons, fix the failure (do not narrow the filter).

- [ ] **Step 4: Commit**

```bash
git add package.json apps/worker-ui/package.json
git commit -m "chore: typecheck and test every workspace package"
```

---

### Task 6: Toolchain and documentation tidy

**Files:**
- Modify: `apps/worker/src/sidecar.ts` (typo)
- Modify: `apps/worker-ui/src-tauri/` (Rust formatting/clippy only)
- Modify: `README.md` (model-cache quota wording)
- Modify: the test-harness doc or default identified by native-app review M-1 (locate with `grep -rn` on the harness default mentioned in `.superpowers/sdd/2026-11-01-native-worker-app/whole-branch-review.md`)
- Modify: `apps/worker-ui` autostart handling (preference is stored but never registered)

- [ ] **Step 1: Apply each fix**

- `sidecar.ts`: correct the misspelled identifier/comment; no behaviour change.
- Rust: `cargo fmt` then `cargo clippy -- -D warnings`; fix only what clippy reports, no refactors.
- README: qualify the model-cache quota as the app's own budget, not a disk guarantee.
- Harness: make the documented default match the code (or the code match the doc — choose the value the tests pin).

- [ ] **Step 2: Verify**

Run: `pnpm test`, `cargo clippy -- -D warnings` in `apps/worker-ui/src-tauri`
Expected: green; no UI or behaviour change.

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "chore: tidy worker sidecar, rust lints, and docs"
```

---

## Slice exit criteria

- `pnpm typecheck` and `pnpm test` green across all three packages.
- A three-shard pipeline model dispatches to three workers, each accepting at its own stage estimate.
- Three workers idle for 60 minutes: all still heartbeating, none wedged, all polling.
- Forcing `writePromptHold` to fail leaves no HOLD in the ledger.
- No prompt text appears in server logs or in Postgres.
