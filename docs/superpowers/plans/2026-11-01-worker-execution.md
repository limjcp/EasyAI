# Worker-Executed Jobs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jobs stream tokens produced by a real out-of-process worker instead of the in-process `MockExecutor`.

**Architecture:** New worker-facing endpoints let a worker poll/accept assignments and append token chunks to a per-job Redis stream; a `StreamTokenExecutor` implementing the existing `ExecutorPort` lets `executeJob` consume that stream unchanged (accounting, timeouts, SSE all preserved). New `apps/worker` Node process speaks the worker protocol with a pluggable `InferenceBackend` (canned default, subprocess seam for real models later).

**Tech Stack:** TypeScript Node 22, Fastify 5, ioredis 6 Streams (XADD/XREAD), pnpm workspaces, vitest.

**Spec:** `docs/superpowers/specs/2026-11-01-control-plane-design.md` (ExecutorPort seam, privacy rule, timeouts) + scope rulings in Task 1 below.

## Global Constraints

- `engines: node >= 22`, `packageManager: pnpm@10.34.9`; new package `apps/worker` uses `tsx` + `vitest` like `apps/server`.
- Worker protocol version is exactly `'1.0'` (`PROTOCOL_VERSION` in `apps/server/src/workers/registry.ts:21`); send `x-protocol-version: 1.0`, mismatch → `410 {error:{code:'PROTOCOL_INCOMPATIBLE'}}`.
- Every worker-route response carries `x-request-id`; every error body is exactly `{error:{code}}`.
- Per-stage deadline default `30_000` ms (`STAGE_TIMEOUT_MS`, `apps/server/src/jobs/service.ts:66`); cancel poll `500` ms (`CANCEL_POLL_MS`).
- Privacy: prompt/message content never in Postgres, logs, or traces (design §Gateway). Ephemeral Redis hold (Task 3) is the only exception, with TTL and no logging.
- `ExecutorPort.streamTokens(assignmentId, prompt)` yields `{token, index}` (`apps/server/src/jobs/types.ts:20-25`); `executeJob(job, deps)` honors `deps.executor`.
- Worker auth is `Authorization: Bearer <sessionToken>`; register requires a `seed-enroll-*` token outside production and returns `{workerId, sessionToken, refreshToken}` (201).

## Review Focus

- Worker accepts an assignment already replanned to another worker → second accept must get `409`, never double-execution; pinned by Task 2 test.
- Token chunks arrive out of order or with gaps → stream consumer must surface failure `INTERNAL`, never silently reorder; pinned by Task 1 test.
- A malicious/buggy worker posts 10M chunks → per-request chunk cap + stream length cap must return `413/409` before Redis grows; pinned by Task 2 test.
- Prompt bytes appear in a log line, error message, or Postgres row → dedicated test asserts absence; pinned by Task 3 test.
- Worker dies mid-stream with no complete/heartbeat → gateway must time out via the 30 s stage deadline and replan-or-fail, never hang; pinned by Task 5 test.

---

### Task 1: Redis token-stream transport + StreamTokenExecutor

**Files:**
- Create: `apps/server/src/jobs/tokenStream.ts`
- Modify: `apps/server/src/redis/keys.ts` (append key helpers)
- Test: `apps/server/tests/tokenStream.test.ts`

**Interfaces:**
- Consumes: `getRedis()` from `apps/server/src/redis/client.ts`; `TokenChunk`, `ExecutorPort` from `apps/server/src/jobs/types.ts`.
- Produces: `tokensKey(jobId: string): string` → `` `job:tokens:${jobId}` ``; `appendTokenChunks(jobId, chunks: TokenChunk[]): Promise<void>` (XADD `*` fields `token`, `index`); `readTokenStream(jobId, lastId, timeoutMs): Promise<{id, chunk} | null>` (XREAD BLOCK); `class StreamTokenExecutor implements ExecutorPort` — `streamTokens(assignmentId, prompt)` ignores prompt, reads stream `job:tokens:{jobId}` where jobId is resolved from the assignment row.

**Scope rulings (orchestrator calls):** Redis Streams (not lists) so a reconnecting reader resumes from last ID; stream entries capped at 8_192 per job (oldest trimmed via MAXLEN on XADD) — beyond a 4_096 max-output job plus headroom this indicates abuse.

- [ ] **Step 1: Write the failing test**

```ts
// append three chunks then read them back in order; out-of-order append
// (index 2 before 1) makes the reader throw with code 'INTERNAL'.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/server vitest run tests/tokenStream.test.ts`
Expected: FAIL with "not defined" / import error.

- [ ] **Step 3: Implement `tokensKey`, `appendTokenChunks`, `readTokenStream`, `StreamTokenExecutor` in `apps/server/src/jobs/tokenStream.ts` (+ key helper in `redis/keys.ts`)**

XADD with `MAXLEN ~ 8192`; XREAD `BLOCK timeoutMs`; reader tracks expected index, throws `JobError(500, 'INTERNAL')` on gap/reorder; EOF marker is a chunk with reserved token `'\u0004<EOF>'` (never yielded, ends iteration).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @easyai/server vitest run tests/tokenStream.test.ts`
Expected: PASS (needs Redis per existing test setup — follow `tests/helpers/*`).

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/jobs/tokenStream.ts apps/server/src/redis/keys.ts apps/server/tests/tokenStream.test.ts
git commit -m "feat: add Redis token-stream transport and executor"
```

### Task 2: Worker execution endpoints (poll / accept / tokens / complete)

**Files:**
- Create: `apps/server/src/routes/workerExec.ts`, `apps/server/src/jobs/promptHold.ts`
- Modify: `apps/server/src/routes/worker.ts` (mount new routes under `/v1/worker`), `apps/server/src/workers/registry.ts` (add `listClaimableAssignments`, `acceptAssignment`, `completeAssignment`), `apps/server/src/redis/keys.ts` (append `promptHoldKey`)
- Test: `apps/server/tests/workerExec.test.ts`

**Interfaces:**
- Consumes: `authenticateWorker` preHandler + `parse`/`sendError` conventions in `apps/server/src/routes/worker.ts`; `rejectAssignment(workerId, assignmentId, reason)` at `registry.ts:450` (mirror its row-update pattern); `appendTokenChunks` from Task 1.
- Produces: `promptHoldKey(jobId)` → `` `job:prompt:${jobId}` ``; `writePromptHold(jobId, prompt, ttlSeconds)` / `readPromptHold(jobId): Promise<string | null>` (plain string value, never logged); `GET /v1/worker/assignments` → `200 {assignments: [{assignmentId, jobId, stageIndex, attempt}]}` (only rows with `worker_id = self` and status in `ASSIGNED|ACCEPTED|READY` for the job's current attempt); `POST /v1/worker/assignments/:id/accept` → `200 {assignmentId, jobId, prompt, maxTokens}` (sets status `ACCEPTED`, second accept → `409 {error:{code:'ASSIGNMENT_NOT_READY'}}`); `POST /v1/worker/assignments/:id/tokens` body `{chunks: [{token, index}]}` max 128 chunks/request → `200 {accepted: n}`, over-cap → `413`; `POST /v1/worker/assignments/:id/complete` → `200 {ok: true}` (sets assignment done + appends EOF marker).

- [ ] **Step 1: Write the failing test**

```ts
// accept → tokens → complete round-trip returns the prompt on accept and
// 200s throughout; a second accept of the same assignment returns 409
// ASSIGNMENT_NOT_READY; 129 chunks in one request returns 413.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/server vitest run tests/workerExec.test.ts`
Expected: FAIL with 404 (routes not mounted).

- [ ] **Step 3: Implement registry functions + `workerExec.ts` routes, mount in `worker.ts`**

Accept is a single-statement conditional update (`where status in (ASSIGNED, ACCEPTED, READY)` + `attempt = current`) so races fail closed; tokens endpoint validates `index` continuity server-side (rejects gaps with `409 INVALID_CHUNKS`); all errors use `{error:{code}}`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @easyai/server vitest run tests/workerExec.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/routes/workerExec.ts apps/server/src/jobs/promptHold.ts apps/server/src/routes/worker.ts apps/server/src/workers/registry.ts apps/server/src/redis/keys.ts apps/server/tests/workerExec.test.ts
git commit -m "feat: add worker execution endpoints"
```

### Task 3: Gateway worker-executed mode (prompt hold + executor selection)

**Files:**
- Create: (none — reuses Task 2's `promptHold.ts`)
- Modify: `apps/server/src/routes/chat.ts` (store hold, select executor)
- Test: `apps/server/tests/workerMode.test.ts`

**Interfaces:**
- Consumes: `submitJob` (returns `SubmittedJob` with `jobId`, `prompt`, `assignments`) and `executeJob(job, deps)` (`service.ts:1065,1210`); `StreamTokenExecutor` from Task 1; `writePromptHold` / `promptHoldKey` from Task 2.

**Scope ruling:** default stays in-process mock (my call) — worker-executed mode is opt-in via env until a real model backend exists; e2e (Task 5) enables it.

- [ ] **Step 1: Write the failing test**

```ts
// with WORKER_EXECUTED_JOBS=true, submit a job, have a fake worker accept
// and post 2 chunks + complete via HTTP; executeJob resolves 'completed'
// with joined output. Second test: scan Postgres + captured logs for the
// prompt string and assert absence.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/server vitest run tests/workerMode.test.ts`
Expected: FAIL (`promptHold.ts` missing).

- [ ] **Step 3: Implement the chat-route branch in `routes/chat.ts` using Task 2's hold module**

Hold written (TTL 120 s) after successful `submitJob`, deleted (DEL) in a `finally` after `executeJob` settles; accept endpoint (Task 2) reads the hold to return `prompt`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @easyai/server vitest run tests/workerMode.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/routes/chat.ts apps/server/tests/workerMode.test.ts
git commit -m "feat: add worker-executed gateway mode"
```

### Task 4: apps/worker process (protocol client + InferenceBackend + main loop)

**Files:**
- Create: `apps/worker/package.json`, `apps/worker/tsconfig.json`, `apps/worker/src/config.ts`, `apps/worker/src/client.ts`, `apps/worker/src/backend.ts`, `apps/worker/src/index.ts`, `apps/worker/scripts/echo-backend.mjs`
- Modify: `pnpm-workspace.yaml` (ensure `apps/*` covered), root `package.json` (add `worker` script + `test` filter)
- Test: `apps/worker/tests/loop.test.ts`

**Interfaces:**
- Consumes: control-plane HTTP from Tasks 2–3 + existing `POST /v1/worker/register` (201 `{workerId, sessionToken, refreshToken}`), `/heartbeat` (200 `{ok, workerId, sessionId, heartbeatTtlSeconds: 30}`), `/capabilities` (201).
- Produces: `loadConfig(): WorkerConfig` (`CONTROL_PLANE_URL` default `http://localhost:3000`, `ENROLL_TOKEN`, `DEVICE_KEY_PATH`, `BACKEND` default `canned`, `BACKEND_CMD` for subprocess); `WorkerClient` methods `register()`, `heartbeat(sample)`, `reportCapabilities()`, `pollAssignments()`, `accept(id)`, `postTokens(id, chunks)`, `complete(id)` (auto-refresh session on 401 via refresh token, then retry once); `InferenceBackend { generate(prompt: string, opts: {maxTokens: number, signal: AbortSignal}, onToken: (chunk: {token, index}) => void): Promise<void> }`; `CannedBackend` (emits `Hello|from|the|mock|worker` — same words as `MOCK_TOKENS`); `SubprocessBackend` (spawns `BACKEND_CMD`, NDJSON `{token,index}` lines on stdout, kills on abort); `runWorker(config, backend?, client?)` loop: register → capabilities → heartbeat every 10 s → poll → accept → generate → post (batches of ≤128) → complete; non-`ACCEPTED` accept result → reject via existing `/reject` with reason.

**Scope rulings:** heartbeat every 10 s against the 30 s TTL (my call); hardware sample is `os` + process memory only (no GPU telemetry this slice); `DEVICE_KEY_PATH` holds an Ed25519 keypair, generated on first run if absent; real model weights are a later milestone — `SubprocessBackend` + `echo-backend.mjs` is the seam, not the model.

- [ ] **Step 1: Write the failing test**

```ts
// runWorker against a stub client: asserts call order
// register→capabilities→poll→accept→complete and that posted tokens equal
// the canned five; second case: accept returns stale → client.reject called.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/worker vitest run tests/loop.test.ts`
Expected: FAIL (package does not exist).

- [ ] **Step 3: Implement `apps/worker` package per interfaces above**

`fetch`-based client with `x-protocol-version: 1.0` on every call; SIGINT/SIGTERM sets stop flag, finishes in-flight post then exits 0; never log prompt content (log lengths only).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @easyai/worker vitest run tests/loop.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/worker pnpm-workspace.yaml package.json
git commit -m "feat: add worker process with pluggable backend"
```

### Task 5: End-to-end worker execution + docs

**Files:**
- Create: `apps/server/tests/workerE2e.test.ts`
- Modify: `README.md` (worker quickstart section)
- Test: `apps/server/tests/workerE2e.test.ts`

**Interfaces:**
- Consumes: all Tasks 1–4; seed script (`db:seed`, provides `seed-enroll-*` token pattern + test model); `runWorker` from `apps/worker`.
- Produces: e2e asserting live register → heartbeat → chat completion streams the worker's five canned tokens → job COMPLETED with output billed; worker killed mid-stream → job replans-or-fails within the stage deadline (no hang); README documents `docker compose up`, `db:migrate`, `db:seed`, `pnpm worker` with `ENROLL_TOKEN`, and one curl chat example.

- [ ] **Step 1: Write the failing test**

```ts
// boots app (WORKER_EXECUTED_JOBS=true) + runWorker with CannedBackend;
// POST /v1/chat/completions asserts concatenated content contains the
// five canned words; kill-worker case asserts terminal FAILED or replan
// within 35 s.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/server vitest run tests/workerE2e.test.ts`
Expected: FAIL (worker package not wired / env off).

- [ ] **Step 3: Wire + fix integration gaps (no new APIs; adapt Task 2–4 seams only)**

- [ ] **Step 4: Run full suites to verify everything passes**

Run: `pnpm test` and `pnpm --filter @easyai/worker test`
Expected: all PASS (both packages).

- [ ] **Step 5: Commit**

```bash
git add apps/server/tests/workerE2e.test.ts README.md
git commit -m "feat: add worker-executed e2e and docs"
```
