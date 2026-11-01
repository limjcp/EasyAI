# Pipeline-Parallel Worker Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve a chat completion whose model layers are split across a front worker (llama-server) and RPC workers (ggml-rpc-server), scheduled by the control plane.

**Architecture:** One assignment row per participant on the existing worker routes. The manifest plan's stages already carry `workerGroup`/`shardKey`/`firstLayer`/`lastLayer` (passthrough fields, no contracts change); the scheduler matches each stage to a role-compatible worker, the front rendezvous with RPC peers at accept time, and `executeJob` streams only the front row's tokens.

**Tech Stack:** TypeScript, Fastify, Drizzle/Postgres, Redis, pnpm; llama.cpp binaries are operator-installed (not vendored).

**Spec:** `docs/superpowers/specs/2026-11-01-pipeline-parallel-design.md`

## Global Constraints

- Node >= 22, pnpm workspace; vitest via `pnpm --filter <pkg> exec vitest run`; Postgres `postgres://postgres:postgres@localhost:5433/easyai`, Redis `6379`.
- Wire protocol stays `'1.0'`: every new accept-response/capability field is optional; single-worker paths behave byte-identically.
- Privacy: RPC workers never receive prompt or token text; no prompt/token content in Postgres, logs, or error messages (lengths/counts only).
- No new tables, no new endpoints, no pay-split: one `job_assignments` row per participant; front worker earns exactly as a single worker does today; RPC workers earn nothing.
- Fail-closed: GGUF hash mismatch, build skew, and missing capacity refuse; insufficient RPC capacity fails the request with `503 NO_CAPACITY` (no queueing, no silent fallback).
- Full-group teardown + replan at `attempt + 1` via the existing `replanJob` path; no hot-swap.
- Planner rulings (do not relitigate): RPC backends need NO local GGUF (spike: `ggml-rpc-server` takes no `-m` flag; the front ships tensors — 222/218 MiB observed); rendezvous is operator-provided dial addresses advertised in capabilities; one distinct worker per stage; llama.cpp takes the first layers onto `--rpc` backends in server order, tail stays local (spike: 17 layers → 0–5/6–11/12–16+output).

## Review Focus

- An RPC peer address that is not dialable (NAT without operator address) must fail closed at accept/schedule time, never hang past the stage budget → pinned in Task 2's steps.
- A front/RPC `llamacppBuild` skew must refuse at accept time, never load mixed builds → pinned in Task 2's steps.
- A front GGUF whose SHA-256 differs from the manifest shard must reject before any process spawn → pinned in Task 4's steps.
- A cancelled pipeline job must tear down the RPC backend promptly (no VRAM squat past the lease) → pinned in Task 4's steps.
- A single-role (canned/subprocess/ollama) worker must never be reserved for a pipeline stage → pinned in Task 1's steps.

---

### Task 1: Pipeline-aware scheduling and reservation

**Files:**
- Modify: `apps/server/src/jobs/service.ts` (PlanStage extension, pipeline schedule branch, budgets)
- Modify: `apps/server/src/scheduler/eligibility.ts` (role/backend/build/VRAM stage filter)
- Test: `apps/server/tests/scheduler.test.ts`, `apps/server/tests/jobs.test.ts`

**Interfaces:**
- Consumes: `findEligibleWorkers({modelKey, requireVramMb, requireRamMb})`, `reservePlan(jobId, planId, stages, workerIds, {attempt})`, `MEMORY_SAFETY_FACTOR = 1.15`, `STAGE_TIMEOUT_MS = 30_000`, `JOB_DEADLINE_MS = 120_000`, `modelShards.sizeBytes/sha256`.
- Produces: `isPipelinePlan(planJson): boolean` (true when any stage has `workerGroup: 'front'`); per-stage budgets `stageBudgetMs(stage, modelBytes): number`; `JobError(503, 'NO_CAPACITY', role-specific message)`.

- [ ] **Step 1: Write failing tests in `apps/server/tests/scheduler.test.ts`**
  - A `single`-role worker advertising `models: ['m-pp']` is NOT eligible for a stage with `workerGroup: 'rpc'` (Review Focus line 5 pins here).
  - A stage with `backend: 'rpc', llamacppBuild: 'b11960'` rejects a worker advertising `llamacppBuild: 'b11900'`.
  - A stage with `requiredVramMb: 8000` rejects a worker reporting 7000 (after the 1.15 margin).
- [ ] **Step 2: Run to verify they fail**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/scheduler.test.ts`
  - Expected: FAIL (no role/backend/build filtering exists).
- [ ] **Step 3: Implement stage matching in `apps/server/src/scheduler/eligibility.ts`**
  - New exported `stageEligibleWorkers(stage, modelKey)` applying, in order: active + protocol `'1.0'` + heartbeat-fresh (existing), models inventory includes `modelKey` (existing `matchesCapabilities`), then `backendCapabilities.role === stage.workerGroup`, `backendCapabilities.backend === stage.backend`, `backendCapabilities.llamacppBuild === stage.llamacppBuild`, VRAM `>= stage.requiredVramMb * 1.15`. All new capability fields optional on the wire; absent on a pipeline stage's requirement side means "no constraint" only for `llamacppBuild` — `role`/`backend` are mandatory for pipeline stages (fail closed).
- [ ] **Step 4: Write failing tests in `apps/server/tests/jobs.test.ts`**
  - `submitJob` for a pipeline model with zero eligible RPC workers throws `JobError(503, 'NO_CAPACITY')` with a message naming the missing stage role.
  - `submitJob` reserves one row per stage with distinct workers, attempt 0, statuses reaching READY.
  - `stageBudgetMs` for 2 GB of shard bytes equals `60_000 + 2 * 60_000`; unknown bytes fall back to `300_000`.
- [ ] **Step 5: Run to verify they fail**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/jobs.test.ts`
  - Expected: FAIL (no pipeline branch).
- [ ] **Step 6: Implement the pipeline branch in `apps/server/src/jobs/service.ts`**
  - Extend the internal `PlanStage` with passthrough `workerGroup?: string; backend?: string; llamacppBuild?: string; shardKey?: string; firstLayer?: number; lastLayer?: number` (read in `parsePlanStages`; no contracts change — zod passes them through).
  - `submitJob`/`scheduleAndReserve`: if `isPipelinePlan`, reserve per stage — query `stageEligibleWorkers` per stage in stageIndex order, exclude already-chosen workers, `reservePlan` with the full stage list. Single-worker path untouched.
  - Constants: `PIPELINE_STAGE_BASE_MS = 60_000`, `PIPELINE_STAGE_PER_GB_MS = 60_000`, `PIPELINE_STAGE_BUDGET_FALLBACK_MS = 300_000`; model bytes = sum of `modelShards.sizeBytes` (null/unknown → fallback). Job `deadlineAt` for pipeline jobs = `now + stageBudget + JOB_DEADLINE_MS`.
- [ ] **Step 7: Run both suites green**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/scheduler.test.ts tests/jobs.test.ts`
  - Expected: PASS.
- [ ] **Step 8: Commit**
  - `git add apps/server/src/scheduler/eligibility.ts apps/server/src/jobs/service.ts apps/server/tests/scheduler.test.ts apps/server/tests/jobs.test.ts`
  - `git commit -m "feat: pipeline-aware scheduling with per-stage role matching"`

### Task 2: Role-branched accept and front↔RPC rendezvous

**Files:**
- Modify: `apps/server/src/routes/workerExec.ts` (accept branching, RPC-ready wait)
- Modify: `apps/server/src/workers/registry.ts` (sibling-row lookup helper)
- Test: `apps/server/tests/workerExec.test.ts`

**Interfaces:**
- Consumes: `requireAcceptableAssignment`, `acceptAssignment`, `readPromptHold` + 500 ms grace (`PROMPT_HOLD_GRACE_MS`), Task 1's stage roles.
- Produces: front accept response `{assignmentId, jobId, prompt, maxTokens, pipeline: {role: 'front', rpcPeers: [{assignmentId, address}], ggufSha256, ggufSizeBytes, llamacppBuild}}`; rpc accept response `{assignmentId, jobId, pipeline: {role: 'rpc', shardKey, firstLayer, lastLayer, llamacppBuild}}` with NO prompt; `409 RPC_NOT_READY`, `409 BUILD_SKEW`.

- [ ] **Step 1: Write failing tests in `apps/server/tests/workerExec.test.ts`**
  - RPC-row accept returns the shard block and NO `prompt` key even when the prompt hold exists.
  - RPC-row accept does NOT require the prompt hold (succeeds when the hold is missing).
  - Front accept waits for sibling RPC rows to reach ACCEPTED then returns their `rpcListenAddr` values as `rpcPeers` in stage order; times out with `409 RPC_NOT_READY` after `RPC_READY_WAIT_MS = 60_000` (test overrides the wait to ~200 ms via a route-level constant import).
  - Front accept with an RPC peer whose address is unroutable-by-construction (test passes `rpcListenAddr: 'invalid'` and asserts the front row is NOT left ACCEPTED — fail closed, Review Focus line 1 pins here).
  - Accept refuses when the worker's `llamacppBuild` differs from the stage's (409 BUILD_SKEW, Review Focus line 2 pins here).
- [ ] **Step 2: Run to verify they fail**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/workerExec.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement accept branching in `apps/server/src/routes/workerExec.ts` + helper in `apps/server/src/workers/registry.ts`**
  - Resolve the row's stage role from the job's plan (`loadJobContextForJob`-equivalent read; single-worker stages keep the exact current response shape).
  - RPC role: skip the hold read entirely; return the shard block from plan stage + `modelShards` row (sha informational only — RPC needs no weights).
  - Front role: require the hold (existing grace path); poll sibling rows (same job, same attempt, `workerGroup 'rpc'`) every 100 ms until all ACCEPTED or `RPC_READY_WAIT_MS`; read each sibling worker's latest `hardwareProfiles.backendCapabilities.rpcListenAddr`; return peers sorted by stageIndex. Alphabet-only peer log lines (addresses are topology, never content).
- [ ] **Step 4: Run suite green**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/workerExec.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add apps/server/src/routes/workerExec.ts apps/server/src/workers/registry.ts apps/server/tests/workerExec.test.ts`
  - `git commit -m "feat: role-branched accept with rpc rendezvous"`

### Task 3: Pipeline execution in `executeJob`

**Files:**
- Modify: `apps/server/src/jobs/service.ts` (`executeJob`, `prepareExecution`)
- Test: `apps/server/tests/jobs.test.ts`

**Interfaces:**
- Consumes: Task 1 budgets/roles, `StreamTokenExecutor` (streams ONE assignment's stream), `finalizeFailure`/`replanJob` (existing group teardown).
- Produces: front-only streaming; RPC rows marked COMPLETED without executor use; per-assignment deadlines.

- [ ] **Step 1: Write failing tests in `apps/server/tests/jobs.test.ts`**
  - A pipeline `SubmittedJob` (front row + 2 RPC rows, all executable) streams ONLY the front assignment's stream; output equals the front tokens; all three rows end COMPLETED with `stage_duration_ms` metrics.
  - The front row uses its weight-scaled budget, not `STAGE_TIMEOUT_MS` (fake executor that emits EOF after the flat 30 s mark but within budget → still completes).
  - A mid-stream front failure finalizes the job and RELEASES all group rows for `attempt + 1` replan via the existing `replanJob` (no new teardown code).
- [ ] **Step 2: Run to verify they fail**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/jobs.test.ts`
  - Expected: FAIL (executeJob streams every row through the executor).
- [ ] **Step 3: Implement front-only streaming in `apps/server/src/jobs/service.ts`**
  - Derive each assignment's role from the job plan inside `prepareExecution`; partition rows into front (exactly one — else `JobError(500, 'INTERNAL')`) and RPC.
  - Stream only the front row with its `stageBudgetMs` deadline; on success mark RPC rows COMPLETED (plain update, same shape as the existing per-stage COMPLETED write) with their own duration metrics. RPC rows need no token stream reads.
  - Failure paths unchanged (`finalizeFailure`, cancel, `replanJob` entry points) — assert in code comments that group teardown is `replanJob`, not new code.
- [ ] **Step 4: Run suite green**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/jobs.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add apps/server/src/jobs/service.ts apps/server/tests/jobs.test.ts`
  - `git commit -m "feat: execute pipeline jobs by streaming the front row"`

### Task 4: Worker roles — llamacpp front and RPC backend host

**Files:**
- Modify: `apps/worker/src/config.ts` (role + binary/model env)
- Modify: `apps/worker/src/backend.ts` (`LlamacppBackend`, `RpcBackendHost`)
- Modify: `apps/worker/src/client.ts` (pipeline accept parsing)
- Modify: `apps/worker/src/index.ts` (loop branching)
- Test: `apps/worker/tests/loop.test.ts` (+ new `apps/worker/tests/pipeline.test.ts` for backend classes)

**Interfaces:**
- Consumes: Task 2 accept shapes; `InferenceBackend.generate(prompt, {maxTokens, signal}, onToken)`; `WorkerLoopClient`; `TOKEN_BATCH_MAX = 128`.
- Produces: `WORKER_ROLE=front|rpc|single` (default `single`), `BACKEND=llamacpp`, `LLAMA_SERVER_BIN`, `GGML_RPC_SERVER_BIN`, `LLAMACPP_BUILD`, `MODEL_DIR`, `RPC_LISTEN_PORT` (default 50052), `RPC_ADVERTISE_ADDR` (required when role=rpc).

- [ ] **Step 1: Write failing tests in `apps/worker/tests/pipeline.test.ts`**
  - `loadConfig` rejects `WORKER_ROLE=rpc` without `RPC_ADVERTISE_ADDR`, and `BACKEND=llamacpp` without `LLAMA_SERVER_BIN`/`MODEL_DIR`.
  - `LlamacppBackend` against a stub llama-server (stub SSE `/completion` with `stream:true`): emits word chunks with contiguous indices, honors `maxTokens`, aborts on signal (kills the child).
  - `RpcBackendHost.start()` verifies no GGUF is needed (assert: no file access — pure spawn + TCP-ready wait bounded by `RPC_SPAWN_WAIT_MS = 30_000`); `stop()` kills the child.
  - Front GGUF hash mismatch (`MODEL_DIR/<sha>.gguf` missing or wrong SHA-256 vs accept's `ggufSha256`) rejects before spawn (Review Focus line 3 pins here).
- [ ] **Step 2: Run to verify they fail**
  - Run: `pnpm --filter @easyai/worker exec vitest run tests/pipeline.test.ts`
  - Expected: FAIL (classes do not exist).
- [ ] **Step 3: Implement config + backends + client parsing**
  - `config.ts`: `BackendKind` gains `'llamacpp'`; `WorkerConfig` gains `role`, `llamaServerBin?`, `rpcServerBin?`, `llamacppBuild?`, `modelDir?`, `rpcPort?`, `rpcAdvertiseAddr?` with the validation above.
  - `backend.ts`: `LlamacppBackend` (spawns `LLAMA_SERVER_BIN --port <ephemeral> -m MODEL_DIR/<sha>.gguf -ngl 99 --rpc <peers>`, waits `/health`, POSTs `/completion {prompt, n_predict, stream:true}`, parses SSE `data:` deltas into whitespace word chunks); `RpcBackendHost` (spawns `GGML_RPC_SERVER_BIN -d CUDA0 -p <port>` — device flag best-effort: retry without `-d` on `unknown device`, matching the spike's CPU fallback).
  - `client.ts`: `accept()` parses the optional `pipeline` block into a discriminated union; `reportCapabilities` includes `{role, backend, llamacppBuild, rpcListenAddr}` in `backendCapabilities`.
- [ ] **Step 4: Write failing loop tests in `apps/worker/tests/loop.test.ts`**
  - RPC assignment flow: accept → spawn → poll until the assignment leaves the claimable list → kill backend → loop continues WITHOUT calling `complete`/`postTokens`.
  - Cancelled pipeline job (assignment disappears from poll while hosting) tears down the backend within one poll interval (Review Focus line 4 pins here).
  - Front flow: accept → GGUF verify → spawn → generate → post tokens → complete (mirrors the existing single-worker test shape).
- [ ] **Step 5: Run to verify they fail, then implement the loop branch in `apps/worker/src/index.ts`**
  - Branch `handleAssignment` on `accepted.pipeline?.role`: `'rpc'` → host-until-gone flow; `'front'` → `LlamacppBackend` flow reusing the existing batch/post/complete machinery; absent → current single-worker flow untouched.
- [ ] **Step 6: Run worker suite green + typecheck**
  - Run: `pnpm --filter @easyai/worker exec vitest run` and `pnpm --filter @easyai/worker exec tsc --noEmit`
  - Expected: PASS (all suites, including existing `loop.test.ts`).
- [ ] **Step 7: Commit**
  - `git add apps/worker/src apps/worker/tests`
  - `git commit -m "feat: worker front and rpc roles for pipeline jobs"`

### Task 5: Pipeline e2e, seed model, operator docs

**Files:**
- Modify: `apps/server/src/db/seed.ts` (pipeline model seed — read it first, mirror the m27 pattern)
- Create: `apps/server/tests/fixtures/fake-llama-server.mjs`, `apps/server/tests/fixtures/fake-rpc-server.mjs` (stub llama-server SSE + stub TCP-accept rpc server)
- Create: `apps/server/tests/pipelineE2e.test.ts`
- Modify: `README.md` (operator setup section)
- Test: `apps/server/tests/pipelineE2e.test.ts`

**Interfaces:**
- Consumes: all Tasks 1–4 interfaces; `ENROLL_TOKEN=seed-enroll-*` pattern; `WORKER_EXECUTED_JOBS=true`.

- [ ] **Step 1: Seed a pipeline model and write the failing e2e**
  - Seed model `m-pp` (revision `r1`): manifest with `layers` + shards (front shard covers the tail, rpc shards cover layers from 0 upward) and an explicit plan with `workerGroup`/`backend`/`llamacppBuild: 'test-build'` stages; front stage `requiredVramMb` small (fixture-scale).
  - `pipelineE2e.test.ts`: front worker (`WORKER_ROLE=front BACKEND=llamacpp`, bins = fixture stubs) + 2 RPC workers (`WORKER_ROLE=rpc`, `RPC_ADVERTISE_ADDR=127.0.0.1:<port>`) enroll, heartbeat, accept; chat completion returns the stub's text end-to-end with billing settled; asserts the RPC workers never received prompt text (stub rpc servers record received bytes — assert no prompt substring).
- [ ] **Step 2: Run to verify it fails**
  - Run: `pnpm --filter @easyai/server exec vitest run tests/pipelineE2e.test.ts`
  - Expected: FAIL (no seed model / roles unwired).
- [ ] **Step 3: Implement seed + fixtures + e2e until green**
  - Fixtures must be hermetic (no llama.cpp binaries, no network beyond loopback). Generous timeouts (staging waits); `DEVICE_KEY_PATH` per worker in temp files; `DATABASE_URL`/`REDIS` per repo env facts.
- [ ] **Step 4: Document operator setup in `README.md`**
  - llama.cpp build pinning (`b11960` nightly, `ggml-rpc-server` rename), co-located CUDA DLLs (cublas64_12/cublasLt64_12/cudart64_12 — Ollama's `cuda_v12` dir is a valid source), `MODEL_DIR/<sha256>.gguf` on front boxes only (RPC boxes need NO weights), `RPC_ADVERTISE_ADDR` for cross-box dialing (same-LAN/Tailscale in this slice; open-Internet NAT traversal is a later milestone), per-stage `requiredVramMb` sizing guidance from the spike (1.2B/6-layer shard ≈ 220 MiB weights + 500 MiB KV + 600 MiB compute).
- [ ] **Step 5: Run the FULL server + worker suites green**
  - Run: `pnpm --filter @easyai/server exec vitest run` and `pnpm --filter @easyai/worker exec vitest run`
  - Expected: PASS, no regressions.
- [ ] **Step 6: Commit**
  - `git add apps/server/src/db/seed.ts apps/server/tests/fixtures apps/server/tests/pipelineE2e.test.ts README.md`
  - `git commit -m "feat: pipeline-parallel end-to-end with fixtures and docs"`
