# Control Plane + Gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the control-first slice: worker registry, scheduler, jobs with leases, and OpenAI-compatible gateway streaming via a TS modular monolith.

**Architecture:** Single Fastify app with `/v1` public, `/v1/worker`, `/v1/admin` route trees sharing Drizzle (Postgres truth) + ioredis (ephemeral leases/heartbeats); deterministic scheduler over fixed templates; `ExecutorPort` mock streams tokens so Milestone 1 can plug real pipeline later.

**Tech Stack:** Node 22 + TypeScript strict, Fastify 5, Drizzle ORM + pg, ioredis 5, Zod 3, Pino, jose (JWT), bash scrypt (node:crypto), Vitest + Supertest, prom-client, docker-compose (postgres:16, redis:7).

**Spec:** `docs/superpowers/specs/2026-11-01-control-plane-design.md`

## Global Constraints

- Postgres is durable truth; Redis is ephemeral with TTLs — Redis loss must not corrupt accounting.
- PKs UUIDv7, timestamps UTC.
- Credit values integer smallest units (stubbed in this slice).
- No prompts/outputs persisted by default; no secrets in logs (redact `authorization, apiKey, prompt, messages`).
- fail-closed: invalid manifest, bad tensor metadata, expired assignment, failed auth → terminate task.
- Worker session JWT 15 min + rotating refresh 24 h; task token 5 min with `job_id/plan_id/stage_index` claims.
- Lease TTL 30 s, renew every 10 s; heartbeat fresh < 15 s; `PREPARING_TIMEOUT_MS` 10 s; stage timeout 30 s; overall deadline 120 s; max 2 replans.
- Memory safety margin 15%; LAN gate RTT < 20 ms, bandwidth ≥ 100 Mbps; abuse quarantine 5 fails / 1 h.
- Protocol version negotiated; incompatible worker rejected; max JSON body 1 MiB; activation stub caps rank ≤ 8, payload ≤ 256 MiB.
- Quotas: 100k token-units/day/key, 60 req/min/key, 200 req/min/IP; error envelope `{error:{code,message}}`.
- Token counting until tokenizer pinned: `ceil(chars/4)` whitespace estimate for caps only.

## Review Focus

- Expired task token replayed to executor still streams — expect `401 TASK_TOKEN_EXPIRED` and no tokens.
- Heartbeat stops mid-RUNNING but worker keeps streaming — expect sweeper expires lease, job goes RECOVERING→REPLANNING, late results rejected.
- Oversized `messages` (est. > 2048 input tokens) — expect `413 CONTEXT_LIMIT` before any reservation.
- Duplicate `ReportStageReady` / duplicate stage result retried — expect idempotent accept, single transition, duplicate ignored.
- Revoked API key used on open SSE stream — expect stream aborts promptly with cancel propagation, no further chunks.

---

### Task 1: Repo scaffold + base server + compose

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `apps/server/package.json`, `apps/server/tsconfig.json`, `apps/server/src/app.ts`, `apps/server/src/config.ts`, `apps/server/src/logger.ts`, `apps/server/src/server.ts`, `docker-compose.yml`, `.env.example`, `.gitignore`
- Test: `apps/server/tests/health.test.ts`

**Interfaces:**
- Consumes: none.
- Produces: `buildApp(): FastifyInstance` in `apps/server/src/app.ts`; `config` in `apps/server/src/config.ts` (env: `DATABASE_URL, REDIS_URL, API_KEY_PEPPER, WORKER_JWT_SECRET, TRUSTED_MANIFEST_PUBKEY, PORT`); `GET /health` → `{status:'ok'}`; `GET /metrics` placeholder.

- [ ] **Step 1: Write the failing test**

```ts
// apps/server/tests/health.test.ts
import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
describe('health', () => {
  it('GET /health returns ok', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/health.test.ts`
Expected: FAIL with "Cannot find module '../src/app.js'".

- [ ] **Step 3: Implement `buildApp()` in `apps/server/src/app.ts`, `config.ts`, `logger.ts` (Pino with redact list), `server.ts` listen, `docker-compose.yml` (postgres:16, redis:7, server), `.env.example`**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/health.test.ts`
Expected: PASS. Also `pnpm --filter ./apps/server exec tsc --noEmit` PASS.

- [ ] **Step 5: Commit**

```bash
git add package.json pnpm-workspace.yaml tsconfig.base.json apps/server docker-compose.yml .env.example .gitignore
git commit -m "feat(control): scaffold server and compose"
```

### Task 2: DB schema + migrations + seed

**Files:**
- Create: `apps/server/src/db/schema.ts`, `apps/server/src/db/client.ts`, `apps/server/src/db/migrations/0001_init.sql`, `apps/server/src/db/migrate.ts`, `apps/server/src/db/seed.ts`
- Test: `apps/server/tests/db.schema.test.ts`

**Interfaces:**
- Consumes: Task 1 config.
- Produces: Drizzle tables `users, apiKeys, workers, hardwareProfiles, workerSessions, models, modelShards, executionPlans, inferenceJobs, jobAssignments, jobMetrics, creditAccounts, creditTransactions, workerReputation`; `db` client; `pnpm db:migrate`, `pnpm db:seed`.

- [ ] **Step 1: Write the failing test**

```ts
// asserts unique key_hash, models(model_key,revision) unique, jobAssignments FK
import { describe, it, expect } from 'vitest';
import { db } from '../src/db/client.js';
import { apiKeys, models } from '../src/db/schema.js';
describe('schema', () => {
  it('rejects duplicate apiKeys.key_hash', async () => {
    const row = { userId: '01900000-0000-7000-8000-000000000001', keyPrefix: 'oc_sk_ab', keyHash: 'dup', scopes: ['chat'] };
    await db.insert(apiKeys).values(row);
    await expect(db.insert(apiKeys).values(row)).rejects.toThrow();
  });
  it('models(model_key,revision) unique', async () => {
    await db.insert(models).values({ modelKey: 'm27', revision: 'r1', architecture: 'dense-test', parameterCount: 27000000000n, quantization: 'q8', licenseId: 'x', manifestUri: 'u', manifestHash: 'h', status: 'active' });
    await expect(db.insert(models).values({ modelKey: 'm27', revision: 'r1', architecture: 'dense-test', parameterCount: 27000000000n, quantization: 'q8', licenseId: 'x', manifestUri: 'u', manifestHash: 'h', status: 'active' })).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `docker compose up -d postgres && pnpm --filter ./apps/server vitest run tests/db.schema.test.ts`
Expected: FAIL missing tables/modules.

- [ ] **Step 3: Implement `schema.ts` mirroring DATABASE_SCHEMA §2 + §3 indexes + status check constraints, `0001_init.sql`, `client.ts`, `migrate.ts`, `seed.ts` (1 user, 1 API key printed once, 1 model `m27/r1` + 3 shards `[0-14,15-30,31-45]` + 1 plan template, 2 mock workers)**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server db:migrate && pnpm --filter ./apps/server vitest run tests/db.schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/db apps/server/tests/db.schema.test.ts
git commit -m "feat(control): db schema migrations seed"
```

### Task 3: Auth — users, API keys, worker sessions, task tokens

**Files:**
- Create: `apps/server/src/auth/keys.ts`, `apps/server/src/auth/workerAuth.ts`, `apps/server/src/auth/middleware.ts`
- Test: `apps/server/tests/auth.test.ts`

**Interfaces:**
- Consumes: Task 2 `db`.
- Produces: `mintApiKey(userId, scopes): {secret, prefix, keyHash}` (secret `oc_sk_<base62-32>`, peppered SHA-256); `verifyApiKey(secret): ApiKeyRow|null`; `mintSessionToken(workerId): jwt(15m)`, `mintTaskToken(jobId, planId, stageIndex): jwt(5m)`; `authenticateUser(req)`, `authenticateWorker(req)` Fastify preHandlers.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { mintApiKey, verifyApiKey } from '../src/auth/keys.js';
import { mintTaskToken } from '../src/auth/workerAuth.js';
describe('auth', () => {
  it('minted key verifies, wrong secret does not', async () => {
    const { secret } = await mintApiKey('01900000-0000-7000-8000-000000000001', ['chat']);
    expect(secret.startsWith('oc_sk_')).toBe(true);
    expect((await verifyApiKey(secret))?.userId).toBe('01900000-0000-7000-8000-000000000001');
    expect(await verifyApiKey('oc_sk_wrong')).toBeNull();
  });
  it('expired task token rejected', async () => {
    const t = await mintTaskToken('job1', 'plan1', 0, '-10s');
    await expect((await import('../src/auth/workerAuth.js')).verifyTaskToken(t)).rejects.toThrow(/expired/i);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/auth.test.ts`
Expected: FAIL module missing.

- [ ] **Step 3: Implement `keys.ts` (scrypt for passwords, `sha256(pepper+secret)` for keys, `key_hash` unique), `workerAuth.ts` (jose HS256, claims `wid/job_id/plan_id/stage_index`), `middleware.ts` (401 `{error:{code:'UNAUTHORIZED'}}`, revoked-key/worker check)**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/auth.test.ts`
Expected: PASS. Review Focus test: revoked key → 401 added here.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/auth apps/server/tests/auth.test.ts
git commit -m "feat(control): auth keys and worker sessions"
```

### Task 4: Worker registry — register, session, heartbeat, capabilities

**Files:**
- Create: `apps/server/src/routes/worker.ts`, `apps/server/src/workers/registry.ts`, `apps/server/src/redis/keys.ts`
- Test: `apps/server/tests/worker.test.ts`

**Interfaces:**
- Consumes: Tasks 2–3 (`db`, auth).
- Produces: `POST /v1/worker/register {protocolVersion, devicePublicKey, enrollToken}` → `{workerId, sessionToken, refreshToken}`; `POST /v1/worker/session/refresh`; `POST /v1/worker/heartbeat {availableRamMb, availableVramMb, gpuUtilization, temperatureC}` (sets `worker:heartbeat:{id}` EX 30, updates `last_seen_at`); `POST /v1/worker/capabilities {cpuJson, gpuJson, ramTotalMb, backendCapabilities, benchmarkJson}` (appends `hardware_profiles`); incompatible `protocolVersion` → `410 PROTOCOL_INCOMPATIBLE`; over-budget assignments rejected locally by worker (server exposes `POST /v1/worker/assignments/:id/reject {reason}`).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
describe('worker registry', () => {
  it('register→heartbeat→capabilities roundtrip', async () => {
    const app = buildApp();
    const reg = await app.inject({ method: 'POST', url: '/v1/worker/register', payload: { protocolVersion: '1.0', devicePublicKey: 'ed25519:abc', enrollToken: 'seed-enroll-1' } });
    expect(reg.statusCode).toBe(201);
    const { workerId, sessionToken } = reg.json();
    const hb = await app.inject({ method: 'POST', url: '/v1/worker/heartbeat', headers: { authorization: `Bearer ${sessionToken}` }, payload: { availableRamMb: 16000, availableVramMb: 12000, gpuUtilization: 0.1, temperatureC: 55 } });
    expect(hb.statusCode).toBe(200);
  });
  it('rejects bad protocol', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/worker/register', payload: { protocolVersion: '0.1', devicePublicKey: 'x', enrollToken: 'seed-enroll-1' } });
    expect(res.statusCode).toBe(410);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/worker.test.ts`
Expected: FAIL 404 (routes missing).

- [ ] **Step 3: Implement `registry.ts` (enroll-token single-use consume, device pubkey store, session row create), `worker.ts` routes with Zod validation + `requestId` + `protocol_version` required, `redis/keys.ts` (`worker:heartbeat:{id}`, `worker:capacity:{id}`, `lease:{id}`, `job:cancel:{id}`)**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/worker.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/routes/worker.ts apps/server/src/workers apps/server/src/redis apps/server/tests/worker.test.ts
git commit -m "feat(control): worker registry and heartbeats"
```

### Task 5: Model + plan registry + manifest validation

**Files:**
- Create: `packages/contracts/src/manifest.ts`, `apps/server/src/models/registry.ts`, `apps/server/src/routes/modelsAdmin.ts`
- Test: `apps/server/tests/manifest.test.ts`

**Interfaces:**
- Consumes: Task 2 `db`, `TRUSTED_MANIFEST_PUBKEY`.
- Produces: `verifyManifest(manifestJson): {manifestHash, planHash}` (canonical JSON sorted-keys → SHA-256 → Ed25519 verify, fail-closed); `POST /v1/admin/models` (admin auth) stores `models/modelShards/executionPlans`; `plan_hash = sha256(canonical plan_json)`; Zod schemas `ManifestSchema, PlanSchema` mirroring NETWORK_PROTOCOL §4–§5 names.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { verifyManifest } from '../src/models/registry.js';
describe('manifest', () => {
  it('rejects tampered shard hash', async () => {
    const good = { modelKey: 'm27', revision: 'r1', layers: 46, shards: [{ shardKey: 's0', firstLayer: 0, lastLayer: 14, sha256: 'a'.repeat(64) }], signature: 'valid-for-fixture' };
    await expect(verifyManifest({ ...good, shards: [{ shardKey: 's0', firstLayer: 0, lastLayer: 14, sha256: 'b'.repeat(64) }] })).rejects.toThrow(/signature|hash/i);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/manifest.test.ts`
Expected: FAIL module missing.

- [ ] **Step 3: Implement canonicalizer + Ed25519 verify (`node:crypto`), Zod schemas, registry writes in one DB transaction**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/manifest.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/contracts apps/server/src/models apps/server/tests/manifest.test.ts
git commit -m "feat(control): model manifest registry"
```

### Task 6: Deterministic scheduler + reservations

**Files:**
- Create: `apps/server/src/scheduler/eligibility.ts`, `apps/server/src/scheduler/scorer.ts`, `apps/server/src/scheduler/reserver.ts`, `apps/server/src/scheduler/templates.ts`
- Test: `apps/server/tests/scheduler.test.ts`

**Interfaces:**
- Consumes: Tasks 2/4/5 (`db`, heartbeats, `plan_json`+`benchmark_json`).
- Produces: `findEligibleWorkers(planReq): WorkerRow[]` (hard filters: session fresh, compatible runtime/model/backend, `estimate*1.15 <= budget`, `status active`, heartbeat <15s, RTT<20ms & bw≥100Mbps, fails<5/h); `scorePlan(workers, template): {cost, breakdown}` with `cost = compute_s + transfer_s + queue_s + 30*unreliable + 60*relay`; `reservePlan(jobId, planId, stages): AssignmentRow[]` atomic (`SET NX EX 30` + DB rows, idempotent on `(job_id, stage_index, attempt)`).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { scorePlan } from '../src/scheduler/scorer.js';
describe('scheduler', () => {
  it('balanced group beats fast-worker+slow-neighbor', () => {
    const balanced = scorePlan({ compute: [1, 1, 1], transfer: [0.2, 0.2], unreliable: 0, relay: 0 });
    const skewed = scorePlan({ compute: [0.2, 0.2, 3], transfer: [2.5, 2.5], unreliable: 0, relay: 1 });
    expect(balanced.cost).toBeLessThan(skewed.cost);
  });
  it('hard filter never compensated by score', async () => {
    const { findEligibleWorkers } = await import('../src/scheduler/eligibility.js');
    const rows = await findEligibleWorkers({ modelKey: 'm27', requireVramMb: 99999999 });
    expect(rows).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/scheduler.test.ts`
Expected: FAIL module missing.

- [ ] **Step 3: Implement `templates.ts` (fixed `[0-14,15-30,31-45]`), `eligibility.ts`, `scorer.ts`, `reserver.ts`**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/scheduler.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/scheduler apps/server/tests/scheduler.test.ts
git commit -m "feat(control): deterministic scheduler"
```

### Task 7: Jobs state machine + leases + cancel + retries

**Files:**
- Create: `apps/server/src/jobs/machine.ts`, `apps/server/src/jobs/sweeper.ts`, `apps/server/src/executor/port.ts`, `apps/server/src/executor/mock.ts`
- Test: `apps/server/tests/jobs.test.ts`

**Interfaces:**
- Consumes: Task 6 reserver, Redis cancel/pubsub.
- Produces: `transition(jobId, to, opts)` transactional + idempotent (allowed graph + `failure_code` enum `WORKER_LOST|STAGE_TIMEOUT|PREPARE_TIMEOUT|NO_CAPACITY|LEASE_EXPIRED|CANCELLED|DEADLINE_EXCEEDED|VALIDATION_FAILED|INTERNAL`); `ExecutorPort { streamTokens(jobId): AsyncGenerator<string> }`; `MockExecutor` yields fixture chunks; sweeper every 5 s expires leases → `RUNNING→RECOVERING→REPLANNING` (max 2 replans → `FAILED`); `job:cancel:{id}` polled 500 ms; duplicate stage results ignored.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
describe('jobs', () => {
  it('lease expiry replans then fails after 2 attempts', async () => {
    const { runLeaseExpiryScenario } = await import('./helpers/jobsScenario.js');
    const outcome = await runLeaseExpiryScenario();
    expect(outcome.attempts).toBe(3);
    expect(outcome.status).toBe('FAILED');
    expect(outcome.failureCode).toBe('LEASE_EXPIRED');
  });
  it('duplicate stage result ignored', async () => {
    const { runDuplicateResultScenario } = await import('./helpers/jobsScenario.js');
    expect(await runDuplicateResultScenario()).toBe('ignored');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/jobs.test.ts`
Expected: FAIL helpers missing.

- [ ] **Step 3: Implement `machine.ts`, `sweeper.ts`, `port.ts`, `mock.ts` (fixture `fixtures/prompts.json` deterministic output)**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/jobs.test.ts`
Expected: PASS. Review Focus tests: heartbeat-stop-mid-stream → replan; duplicate ready → single transition (add here).

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/jobs apps/server/src/executor apps/server/tests/jobs.test.ts
git commit -m "feat(control): jobs leases and retries"
```

### Task 8: Gateway + admin + metrics + OpenAPI

**Files:**
- Create: `apps/server/src/routes/public.ts`, `apps/server/src/routes/admin.ts`, `apps/server/src/observability/metrics.ts`, `apps/server/openapi.yml` (generated)
- Test: `apps/server/tests/gateway.test.ts`

**Interfaces:**
- Consumes: Tasks 3/6/7.
- Produces: `GET /v1/models` (active only); `POST /v1/chat/completions` OpenAI subset (`model, messages, max_tokens, temperature, stream`), whitespace estimate caps (`413 CONTEXT_LIMIT`), quota/rate-limit order auth→limit→quota→validate→schedule, SSE `data: {...delta} + data: [DONE]`, disconnect→`job:cancel`; `GET /v1/jobs/:id` (counts only); `GET /metrics` (histograms `queue_wait_s, plan_build_s, ttfb_s`); `openapi.yml`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
describe('gateway', () => {
  it('streams SSE and ends with [DONE]', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer KEY' }, payload: { model: 'm27', messages: [{ role: 'user', content: 'hi' }], stream: true } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.body).toMatch(/data: \[DONE\]/);
  });
  it('oversize rejected before reservation', async () => {
    const app = buildApp();
    const big = 'x'.repeat(2048 * 4 * 2);
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer KEY' }, payload: { model: 'm27', messages: [{ role: 'user', content: big }] } });
    expect(res.statusCode).toBe(413);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/gateway.test.ts`
Expected: FAIL 404/routes missing.

- [ ] **Step 3: Implement `public.ts` (SSE, quota middleware, OpenAI-shape responses), `admin.ts` (list workers/jobs, revoke, cancel), `metrics.ts`, generate `openapi.yml` from Zod**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter ./apps/server vitest run tests/gateway.test.ts`
Expected: PASS. Review Focus tests: revoked-key aborts SSE; no-prompt-content DB/log assertion (add here).

- [ ] **Step 5: Commit**

```bash
git add apps/server/src/routes/public.ts apps/server/src/routes/admin.ts apps/server/src/observability apps/server/tests/gateway.test.ts apps/server/openapi.yml
git commit -m "feat(control): gateway streaming and admin"
```

### Task 9: Mock worker + e2e + docs

**Files:**
- Create: `apps/mock-worker/package.json`, `apps/mock-worker/src/index.ts`, `apps/server/tests/e2e.test.ts`, `README.md`
- Test: `apps/server/tests/e2e.test.ts`

**Interfaces:**
- Consumes: Tasks 4/7/8.
- Produces: `pnpm --filter mock-worker start` does register→heartbeat loop→poll assignments→accept→ready→heartbeat; e2e asserts register→reserve→ready→stream→complete and kill-mid-job→replan-or-fail; README quickstart (`docker compose up`, `db:migrate db:seed`, curl examples).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
describe('e2e', () => {
  it('mock worker completes a job', async () => {
    const { runE2E } = await import('./helpers/e2e.js');
    const res = await runE2E();
    expect(res.status).toBe('COMPLETED');
    expect(res.sseDone).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter ./apps/server vitest run tests/e2e.test.ts`
Expected: FAIL helper missing.

- [ ] **Step 3: Implement mock-worker + helpers + README**

- [ ] **Step 4: Run test to verify it passes**

Run: `docker compose up -d postgres redis && pnpm db:migrate db:seed && pnpm --filter ./apps/server vitest run tests/e2e.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/mock-worker apps/server/tests/e2e.test.ts README.md
git commit -m "feat(control): mock worker e2e and docs"
```
