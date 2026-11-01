# Native Worker App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a downloadable Windows desktop app (Tauri UI shell + existing Node worker as supervised sidecar) so a volunteer can install, enroll, set limits, contribute, pause, and revoke without a terminal.

**Architecture:** Zero protocol reimplementation. `apps/worker` is reused untouched behind a process boundary; new worker modules (profile, model cache, status endpoint, policy pre-check) are additive. A new Tauri app `apps/worker-ui` supervises the sidecar as a child process. One small server addition (`revoke-self`).

**Tech Stack:** TypeScript (Node 20+), Tauri 2 + NSIS, vitest, existing Fastify control plane.

**Spec:** `docs/superpowers/specs/2026-11-01-native-worker-app-design.md` (the plan argues from the spec; executors read both). Worker authority: `docs/WORKER_SPECIFICATION.md`.

## Global Constraints

- Protocol stays `1.0` with optional fields; existing worker exports are frozen (`runWorker(config, backend?, client?, options?)`, `loadConfig(env)`, `loadOrCreateDeviceKey(keyPath)`, `WorkerClient`, `verifyGgufModel(options)`, `TOKEN_BATCH_MAX = 128`).
- Tests run per package via `pnpm --filter <pkg> exec vitest run` (never bare `vitest`); server DB tests require `DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai`.
- PowerShell: never `>` redirect (UTF-16); files via write tool, `Out-File -Encoding utf8` only if forced.
- Windows x64 target; per-user install, no admin, no autostart default; installer ships unsigned (spec deviation, documented).
- No new PKI: weight trust reuses manifest Ed25519 verification (`TRUSTED_MANIFEST_PUBKEY`).
- No serials/usernames/file paths in telemetry; UI copy gets a review pass before merge.

## Review Focus

- Machine with no NVIDIA GPU (or no `nvidia-smi`) enrolls and runs CPU-capable backends with `gpu: unknown`, never crashes (Task 1 test below).
- Ollama unreachable at `OLLAMA_HOST` fails with a clear prerequisite error, not a stack trace (Task 4 test below).
- Pause pressed mid-generation lets the current stage finish within its grace, then stops; no new assignments are polled (Task 3 test below).
- A corrupt/tampered GGUF is never loaded: detected at store time, temp file removed (Task 2 test below).
- A model file is never admitted to the cache without the manifest's expected SHA-256 (Task 2 test below).

---

### Task 1: Hardware profile module

**Files:**
- Create: `apps/worker/src/profile.ts`
- Modify: `apps/worker/src/index.ts` (wire into `sampleHardware`/`sampleCapabilities`)
- Test: `apps/worker/tests/profile.test.ts`

**Interfaces:**
- Consumes: Node `os` module; `nvidia-smi` stdout (shell out, 5s timeout).
- Produces: `collectProfile(deps?: ProfileDeps): HardwareProfile` used by `sampleHardware`; `HardwareProfile = { cpu: { vendor, model, logicalCores }, gpu: { vendor, model, driver, totalVramMiB, freeVramMiB } | { unknown: true }, ram: { totalMiB, freeMiB }, os, runtime }`.

- [ ] **Step 1: Write the failing test**

```ts
// no-GPU machine: deps.execSmi throws ENOENT
const p = collectProfile({ execSmi: () => { throw enoent(); } });
assert.deepEqual(p.gpu, { unknown: true });
// NVIDIA present: parse fixture output, first discrete GPU wins
const q = collectProfile({ execSmi: () => FIXTURE_SMI_TWO_GPUS });
assert.equal(q.gpu.model, 'NVIDIA GeForce RTX 5060 Ti');
assert.equal(q.cpu.logicalCores, os.cpus().length);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/worker exec vitest run tests/profile.test.ts`
Expected: FAIL with "collectProfile is not defined"

- [ ] **Step 3: Implement `collectProfile(deps?: ProfileDeps): HardwareProfile` in `apps/worker/src/profile.ts`**

Parse `nvidia-smi --query-gpu=name,driver_version,memory.total,memory.free --format=csv,noheader,nounits`; any failure (missing binary, timeout, parse error) yields `{ unknown: true }`, never throws. Multi-GPU: first discrete NVIDIA GPU wins. CPU vendor/model from `os.cpus()[0]`.

- [ ] **Step 4: Wire into `sampleHardware`/`sampleCapabilities` in `apps/worker/src/index.ts`, keeping existing field names**

Read the current `sampleHardware` (index.ts:174) and fill its fields from `collectProfile()` instead of placeholders; no signature changes.

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm --filter @easyai/worker exec vitest run`
Expected: PASS (all files, including existing loop/pipeline suites)

- [ ] **Step 6: Commit**

```bash
git add apps/worker/src/profile.ts apps/worker/src/index.ts apps/worker/tests/profile.test.ts
git commit -m "feat: hardware profile with NVIDIA-first GPU detection"
```

---

### Task 2: Content-addressed model cache

**Files:**
- Create: `apps/worker/src/modelCache.ts`
- Test: `apps/worker/tests/modelCache.test.ts`

**Interfaces:**
- Consumes: `verifyGgufModel({ modelDir, ggufSha256 })` from `../src/backend.js` (resolves `MODEL_DIR/<sha>.gguf`, fails closed on missing/mismatch).
- Produces: `createModelCache(cacheDir: string, quotaBytes: number): ModelCache`; `ModelCache = { resolve(sha256): string | undefined; store(stagedPath, expectedSha256): Promise<string>; prune(): Promise<void> }`. Layout: `<cacheDir>/sha256/<hex>`.

- [ ] **Step 1: Write the failing test**

```ts
const cache = createModelCache(tmp, 10 * 2 ** 20);
// corrupt file: hash of bytes !== expected
await assert.rejects(cache.store(corruptTmp, EXPECTED_SHA));
assert.equal(cache.resolve(EXPECTED_SHA), undefined); // never admitted
// happy path + LRU eviction tested with small quota
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/worker exec vitest run tests/modelCache.test.ts`
Expected: FAIL with "createModelCache is not defined"

- [ ] **Step 3: Implement `createModelCache` in `apps/worker/src/modelCache.ts`**

`store`: copy staged file to temp inside cache dir, verify by placing it where `verifyGgufModel` can check it (stage as `<cacheDir>/sha256/<sha>` only after hash match — compute SHA-256 of bytes first, compare to `expectedSha256`, then atomic rename). Quota enforced by LRU eviction in `prune` (atime/mtime order). `store` requires `expectedSha256` (the manifest hash) — no anonymous admission. `resolve` returns a path only for fully stored files.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @easyai/worker exec vitest run`
Expected: PASS (all files)

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/modelCache.ts apps/worker/tests/modelCache.test.ts
git commit -m "feat: content-addressed GGUF model cache with quota"
```

---

### Task 3: Sidecar status endpoint, policy pre-check, revoke-self

**Files:**
- Create: `apps/worker/src/status.ts`
- Modify: `apps/worker/src/index.ts` (counters, state tracking, pre-check, stdout port line)
- Modify: `apps/server/src/routes/worker.ts` (add `POST /v1/worker/revoke-self`)
- Test: `apps/worker/tests/status.test.ts`; server test goes in the file that tests `POST /v1/worker/register` (implementer locates it)

**Interfaces:**
- Consumes: Task 1 `WorkerConfig` (for `isAssignmentWithinPolicy`); worker session auth in `routes/worker.ts` (same helper as the existing routes in that file).
- Produces: `startStatusServer(token: string): Promise<{ port: number; report(s: SidecarStatus): void; close(): Promise<void> }>`; `SidecarStatus = { state, jobId?, model?, jobsCompleted, tokensProduced, uptimeMs }`; `isAssignmentWithinPolicy(config, assignment): boolean`; server `POST /v1/worker/revoke-self` → sets `revokedAt`/status `revoked` for the calling worker.

- [ ] **Step 1: Write the failing test (worker)**

```ts
const srv = await startStatusServer('tok');
const res = await fetch(`http://127.0.0.1:${srv.port}/status`);
assert.equal(res.status, 401); // no token, no data
srv.report({ state: 'EXECUTING', jobsCompleted: 2, tokensProduced: 40, uptimeMs: 1 });
const ok = await fetch(url, { headers: { authorization: 'Bearer tok' } });
assert.equal((await ok.json()).jobsCompleted, 2);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @easyai/worker exec vitest run tests/status.test.ts`
Expected: FAIL with "startStatusServer is not defined"

- [ ] **Step 3: Implement `startStatusServer` in `apps/worker/src/status.ts`**

Bind `127.0.0.1` only, ephemeral port, single `GET /status` route, constant-time bearer check against the launch token, serves the latest `report()` payload. Dies with the process (no persistence).

- [ ] **Step 4: Wire counters, pre-check, and port announcement in `apps/worker/src/index.ts`**

Increment `jobsCompleted` on every successful `complete`, add posted batch sizes to `tokensProduced`, track loop state (`IDLE`/`EXECUTING`/role states), call `report()` on change. Before `accept` (index.ts ~line 617), call `isAssignmentWithinPolicy(config, assignment)` — VRAM estimate vs `WORKER_VRAM_MB` and model allow-list — and `client.reject(assignmentId, 'exceeds-local-policy')` on failure without accepting. On startup with `SIDECAR_STATUS_TOKEN` set, start the server and print exactly `EASYAI_STATUS_PORT=<port>` on stdout. Ensure the device key file is written `0600` (read `loadOrCreateDeviceKey`, client.ts:323, first).

- [ ] **Step 5: Add `POST /v1/worker/revoke-self` in `apps/server/src/routes/worker.ts`**

Same worker-session auth as sibling routes; sets the calling worker's `revokedAt` + status `revoked`. Test: register → revoke-self → heartbeat gets 401 `UNAUTHORIZED`; scheduler excludes the worker. Run: `pnpm --filter @easyai/server exec vitest run <the register test file>` — PASS.

- [ ] **Step 6: Run full suites to verify**

Run: `pnpm --filter @easyai/worker exec vitest run` and the server suite
Expected: PASS (worker all files; server all files)

- [ ] **Step 7: Commit**

```bash
git add apps/worker/src/status.ts apps/worker/src/index.ts apps/worker/tests/status.test.ts apps/server/src/routes/worker.ts <server test file>
git commit -m "feat: sidecar status endpoint, policy pre-check, revoke-self"
```

---

### Task 4: Tauri scaffold + lifecycle core

**Files:**
- Create: `apps/worker-ui/` (Tauri 2 app, package name `@easyai/worker-ui`; Rust core in `src-tauri/`, frontend in `src/`)
- Test: `apps/worker-ui/tests/lifecycle.test.ts` (or `src-tauri` integration tests for spawn logic — implementer picks the harness that runs headless; document the command in the report)

**Interfaces:**
- Consumes: Task 3 `EASYAI_STATUS_PORT` stdout line + `GET /status` bearer protocol; `policy.json` shape from Task 5 (coordinate field names: agree on `{ enabled, backend, ollamaModel, ollamaHost, vramBudgetMiB, modelStorageQuotaBytes, idleOnlyMinutes, activeHours?, autostart }` — if Task 5 changes a name, Task 5 updates this core).
- Produces: core commands `spawnSidecar(env): handle`, `killSidecar(handle, graceMs=5000)`, `sidecarStatus(handle): SidecarStatus | { state: 'DOWN' }`, restart with backoff (5 tries → `ERROR`); tray menu (Show, Pause/Resume, Quit); data dir `%APPDATA%/EasyAI` (`policy.json`, `device-key.json`, `model-cache/`, logs).

- [ ] **Step 1: Write the failing test**

```ts
// stub executable: node fixture printing EASYAI_STATUS_PORT and serving /status
const h = await spawnSidecar(stubEnvWithToken);
const st = await sidecarStatus(h);
assert.equal(st.state, 'IDLE');
await killSidecar(h);
assert.equal((await sidecarStatus(h)).state, 'DOWN');
// backoff bound: stub that exits non-zero immediately → ERROR after exactly 5 restarts
```

- [ ] **Step 2: Run test to verify it fails**

Run: the new package's test command (implementer documents it)
Expected: FAIL (commands not implemented)

- [ ] **Step 3: Scaffold the Tauri 2 app and implement lifecycle core**

`pnpm create tauri-app`-equivalent scaffold (document prerequisites: Rust toolchain, WebView2 SDK, NSIS). Rust core owns: data-dir resolution, `policy.json` read, env translation input, child-process spawn/kill, stdout port-line parse, status polling with token, backoff counter, tray menu wiring. Dev mode spawns `tsx ../worker/src/index.ts`; prod resolves the `externalBin` sidecar. Pause = kill + mark paused (no respawn until resume). Active-hours/idle-only gate lives here: refuse to spawn outside the window.

- [ ] **Step 4: Verify Ollama-unreachable error path**

Test: spawn stub env with `OLLAMA_HOST=http://127.0.0.1:9` and `BACKEND=ollama` against the real sidecar entrypoint; assert exit carries a clear prerequisite message naming Ollama (no stack-trace-only crash).

- [ ] **Step 5: Run tests to verify they pass**

Run: new package suite + `pnpm --filter @easyai/worker exec vitest run`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add apps/worker-ui
git commit -m "feat: worker-ui scaffold with sidecar lifecycle core"
```

---

### Task 5: UI screens (enroll, policy, status, diagnostics)

**Files:**
- Create: screens in `apps/worker-ui/src/` (enroll, policy, status, diagnostics export) + `policyToEnv` module
- Test: `apps/worker-ui/` policy-translation tests + diagnostics redaction test

**Interfaces:**
- Consumes: Task 4 core commands + data dir; Task 3 status shape; `loadConfig` env names (exact strings: `CONTROL_PLANE_URL`, `ENROLL_TOKEN`, `DEVICE_KEY_PATH`, `BACKEND`, `OLLAMA_MODEL`, `OLLAMA_HOST`, `WORKER_ROLE`, `WORKER_MODELS`, `WORKER_VRAM_MB`, `LLAMA_SERVER_BIN`, `MODEL_DIR`, `GGML_RPC_SERVER_BIN`, `RPC_ADVERTISE_ADDR`, `SIDECAR_STATUS_TOKEN`).
- Produces: `policyToEnv(policy, dataDir, controlPlaneUrl): NodeJS.ProcessEnv`; `policy.json` persisted on every save; diagnostics bundle `{ profile, logTail, policy (secrets stripped) }`.

- [ ] **Step 1: Write the failing test**

```ts
const env = policyToEnv({ enabled: true, backend: 'ollama', ollamaModel: 'lfm3', vramBudgetMiB: 12000, /* ... */ }, 'C:/data', 'http://localhost:3000');
assert.equal(env.BACKEND, 'ollama');
assert.equal(env.OLLAMA_MODEL, 'lfm3');
assert.equal(env.WORKER_VRAM_MB, '12000');
assert.equal(env.DEVICE_KEY_PATH, 'C:/data/device-key.json');
// redaction: bundle of { enrollToken: 'seed-x', log: '...seed-x...' } contains no 'seed-x'
```

- [ ] **Step 2: Run test to verify it fails**

Run: new package's test command
Expected: FAIL (module not implemented)

- [ ] **Step 3: Implement `policyToEnv` + screens**

Mapping: `enabled=false` → core does not spawn; `vramBudgetMiB` → `WORKER_VRAM_MB`; `modelStorageQuotaBytes` → passed through as `MODEL_CACHE_QUOTA_BYTES` env for the GGUF backend path (consumed when the llamacpp backend constructs the Task 2 cache; this slice's e2e uses `BACKEND=canned`); `idleOnlyMinutes`/`activeHours` → core spawn gate (Task 4); backend fields pass through; per-launch `SIDECAR_STATUS_TOKEN` = 32 random bytes (core generates, never persisted). Enroll screen: paste operator token → first-run spawn carries `ENROLL_TOKEN`, then token is discarded (never stored). Status screen polls via core, shows state/job/model plus `jobsCompleted`/`tokensProduced` labeled "contributions (not credits)". Diagnostics export: log tail + profile + policy with `ENROLL_TOKEN`, device private key, and bearer tokens stripped. UI copy reviewed for clarity before merge (implementer self-checks; reviewer verifies).

- [ ] **Step 4: Run tests to verify they pass**

Run: new package suite
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/worker-ui/src <test files>
git commit -m "feat: worker-ui enroll, policy, status, diagnostics screens"
```

---

### Task 6: Packaging, end-to-end, README

**Files:**
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` (externalBin `easyai-worker`, NSIS per-user), sidecar bundle script
- Create: `apps/worker-ui/` e2e test (packaged sidecar vs dev control plane)
- Modify: `README.md` (worker-app section)

**Interfaces:**
- Consumes: all previous tasks; dev control-plane seed flow (`seed-enroll-*` tokens, `DATABASE_URL`, `WORKER_EXECUTED_JOBS=true`).
- Produces: `EasyAI-Setup.exe` (per-user NSIS, no autostart default); single-file sidecar binary preserving Node 20+ behavior of `apps/worker`.

- [ ] **Step 1: Write the failing e2e test**

```ts
// 1. migrate + seed dev DB; 2. launch server (WORKER_EXECUTED_JOBS=true);
// 3. run packaged sidecar with ENROLL_TOKEN=seed-enroll-worker-1, BACKEND=canned;
// 4. POST /v1/chat/completions, expect completed + billed tokens;
// 5. kill sidecar (pause), assert no new polls; respawn (resume), assert heartbeat returns.
```

- [ ] **Step 2: Run test to verify it fails**

Run: new package's e2e command
Expected: FAIL (no bundle produced yet)

- [ ] **Step 3: Implement the sidecar bundle step + NSIS config**

Builder's choice of bundler (pkg / nexe / Bun single-file) — must run `apps/worker` with identical behavior (env config, SIGTERM handling, status endpoint). Wire as Tauri `externalBin` (`easyai-worker-x86_64-pc-windows-msvc.exe`). NSIS: per-user, no admin, autostart off by default with opt-in checkbox.

- [ ] **Step 4: Run e2e to verify it passes**

Run: e2e command with generous timeouts (model spawn, backoff)
Expected: PASS — real completion through the packaged sidecar, pause/resume round-trip green

- [ ] **Step 5: Document in README (worker-app section)**

Install (prerequisite: Ollama + model for real inference, Canned for self-test), enroll, set limits, pause/resume, uninstall/revoke (credentials always removed; cache offered), where data lives (`%APPDATA%/EasyAI`), unsigned-installer note.

- [ ] **Step 6: Run full verification**

Run: worker suite, server suite, new package suite, root typecheck
Expected: all PASS

- [ ] **Step 7: Commit**

```bash
git add apps/worker-ui <README.md>
git commit -m "feat: packaged worker app e2e and docs"
```
