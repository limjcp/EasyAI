# Parked Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the two review-parked gaps from the native-worker-app slice: activate the local policy gate with real poll data, and add an in-app Revoke path.

**Architecture:** Additive wire-shape extension (optional fields only, no migration) plus a sidecar-local revoke route bridged to a new core command and Status-screen button.

**Tech Stack:** TypeScript (Fastify + Drizzle, Node 22), Tauri 2 core (Rust), vanilla-TS UI.

**Spec:** `docs/superpowers/specs/2026-11-01-parked-followups-design.md`

## Global Constraints

- Node 22 floor; run worker tests with `pnpm --filter @easyai/worker exec vitest run`, server tests with `pnpm --filter @easyai/server exec vitest run`, UI tests per `apps/worker-ui/package.json`.
- Server DB tests need `DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai`.
- Never use PowerShell `>` redirect for files (UTF-16); use the write tool or `Out-File -Encoding utf8`.
- Wire protocol stays `1.0`: all poll additions are optional fields; absent means today's behavior.
- No new runtime dependencies.
- User-facing copy in plain language, reviewed before merge.

## Review Focus

- A model with no shards returns no estimate and the gate still passes open (scheduler authoritative) — Task 1 pins it.
- A poll entry with mistyped `model`/`estimatedVramMb` is dropped by the parser and the gate passes open — Task 2 pins it.
- Revoke with the sidecar down or no session fails with a clear error and credentials are kept — Task 3 pins it.
- Revoke when the server call fails keeps credentials and shows the error (never a half-revoked state) — Task 3 pins it.
- Uninstall without revoke leaves the server row enrolled; the README must say revocation needs the in-app button — Task 3 pins the README lines.

---

### Task 1: Poll view carries model + VRAM estimate (server)

**Files:**
- Modify: `apps/server/src/workers/registry.ts` (`ClaimableAssignment`, `listClaimableAssignments`)
- Modify: `apps/server/src/routes/workerExec.ts` (only if serialization is not passthrough — verify)
- Test: `apps/server/tests/workerMode.test.ts` (poll-shape tests live here)

**Interfaces:**
- Consumes: `models.model_key`, `model_shards.size_bytes`, `inference_jobs.model_id` (existing schema, no migration).
- Produces: `ClaimableAssignment` gains `model?: string; estimatedVramMb?: number` — Task 2 consumes these exact names.

- [ ] **Step 1: Write the failing test**

In the poll-shape suite, seed a model (key `m-test`) with two shards
(`sizeBytes` 600_000_000 and 500_000_000), a job on that model, and a
claimable assignment; assert the `GET /v1/worker/assignments` entry is
`{ assignmentId, jobId, stageIndex: 0, attempt: 0, model: 'm-test',
estimatedVramMb: 1050 }` (`ceil(1_100_000_000 / 1_048_576) = 1050`).
Add a second case: a job whose model has no shards asserts the entry has
no `model`/`estimatedVramMb` keys at all.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/server exec vitest run tests/workerMode.test.ts`
with `DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai`
Expected: FAIL with `model` undefined / extra-keys assertion.

- [ ] **Step 3: Implement the join in `listClaimableAssignments`**

One extra query (or join): `inference_jobs.model_id → models.model_key`
per job, plus `sum(model_shards.size_bytes)` grouped by `model_id`.
Omit both fields when the model has no shards. Keep row order and all
existing fields byte-identical.

- [ ] **Step 4: Run test to verify it passes**

Run: same command as Step 2.
Expected: PASS (full file, not just the new tests).

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/workers/registry.ts apps/server/src/routes/workerExec.ts apps/server/tests/workerMode.test.ts
git commit -m "feat(server): expose model and VRAM estimate in worker poll view"
```

---

### Task 2: Parse poll fields, activate the gate (worker)

**Files:**
- Modify: `apps/worker/src/client.ts` (`AssignmentSummary`, poll parser ~line 510)
- Test: `apps/worker/tests/status.test.ts` (parser + gate tests; `isAssignmentWithinPolicy` suite already here)

**Interfaces:**
- Consumes: Task 1's `model?: string; estimatedVramMb?: number` on each poll entry.
- Produces: nothing new (the existing `handleAssignment` pre-check call in `index.ts` activates unchanged).

- [ ] **Step 1: Write the failing tests**

Parser test: `pollAssignments` against a fixture entry carrying
`model: 'm-test', estimatedVramMb: 1049` returns them on the summary;
a second fixture with `model: 42, estimatedVramMb: 'big'` returns a
summary with both fields `undefined`. Gate test: with config
`{ modelKeys: ['m-allowed'], vramMb: 512 }`, the parsed over-budget
summary (`model: 'm-test', estimatedVramMb: 1049`) makes
`isAssignmentWithinPolicy` return `false`; the mistyped summary returns
`true`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @easyai/worker exec vitest run tests/status.test.ts`
Expected: FAIL — fields dropped by parser.

- [ ] **Step 3: Implement the parser passthrough in `client.ts`**

Add the two optional fields to `AssignmentSummary`; the parser copies
`model` only when `typeof === 'string'` and `estimatedVramMb` only when
a finite number, else leaves them `undefined`. No change to `index.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @easyai/worker exec vitest run`
Expected: PASS (whole worker suite).

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/client.ts apps/worker/tests/status.test.ts
git commit -m "feat(worker): enforce local policy from poll model and VRAM estimate"
```

---

### Task 3: In-app Revoke (sidecar + core + UI)

**Files:**
- Modify: `apps/worker/src/client.ts` (new `revokeSelf()` method)
- Modify: `apps/worker/src/status.ts` (new `POST /revoke` on the status server)
- Modify: `apps/worker-ui/src-tauri/core/src/lib.rs` (new `revokeWorker` command; follow the existing `killSidecar`/`pauseSidecar` command pattern)
- Modify: `apps/worker-ui/src/api.ts` (new `revokeWorker()` wrapper)
- Modify: `apps/worker-ui/src/controller.ts` (new `revoke()` action: server revoke first, credential wipe second, sidecar stop last)
- Modify: `apps/worker-ui/src/screens/status.ts` (Revoke button + confirm; reuse the existing `run()` helper)
- Modify: `apps/worker-ui/index.html` (button element; follow existing `status-*` ids)
- Modify: `README.md` (uninstall-vs-revoke statement)
- Test: sidecar test next to `apps/worker/tests/status.test.ts`; UI test next to `apps/worker-ui/tests/`; core `cargo test` if a harness exists for commands

**Interfaces:**
- Consumes: `POST /v1/worker/revoke-self` (worker session JWT, exists); status-server launch-token bearer (exists); credential file paths in the data dir (existing constants — do not invent new locations).
- Produces: nothing downstream (terminal slice).

- [ ] **Step 1: Write the failing tests**

Sidecar: `POST /revoke` with a valid launch token and a stubbed
revoke-self 200 returns 200; with no session returns 503 and calls
nothing; with a bad token returns 401. Core/UI (hermetic, no window):
`revoke()` calls server-revoke before credential wipe (assert order);
a server failure keeps credentials and surfaces the error message.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @easyai/worker exec vitest run tests/status.test.ts`
and the UI suite per `apps/worker-ui/package.json`.
Expected: FAIL — `POST /revoke` refused / `revoke` undefined.

- [ ] **Step 3: Implement `revokeSelf()` + `POST /revoke` + `revokeWorker` + button**

Sidecar calls revoke-self with its in-memory session token, never
persisting anything new. Core wipes the refresh-token file plus session
artifacts only — never the model cache. Button confirm copy: "Stop
contributing and remove this worker from the network?" with
"Revoke worker" / "Keep contributing" actions.

- [ ] **Step 4: Run tests to verify they pass**

Run: worker suite, UI suite, and `cargo test` for the core package.
Expected: PASS throughout.

- [ ] **Step 5: README + commit**

Add to the worker-app section: "Uninstall removes local data from this
PC but does not unenroll the worker — choose Revoke in the app while it
is running to remove it from the network."

```bash
git add apps/worker/src/client.ts apps/worker/src/status.ts apps/worker/tests/status.test.ts apps/worker-ui/src-tauri/core/src/lib.rs apps/worker-ui/src/api.ts apps/worker-ui/src/controller.ts apps/worker-ui/src/screens/status.ts apps/worker-ui/index.html README.md
git commit -m "feat(worker-app): in-app worker revocation"
```
