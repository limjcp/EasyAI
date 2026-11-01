# OpenCompute AI — Control Plane + Gateway Design (Control-First Slice)

**Date:** 2026-11-01
**Status:** Draft, awaiting approval
**Scope:** Milestone 3 (control plane + scheduler) + Milestone 5 subset (gateway + SSE), LAN-first
**Stack decision:** A — TypeScript/Node modular monolith (control + gateway), Rust worker later, Python inference harness later

**Normative refs (binding for this slice):** `docs/SYSTEM_ARCHITECTURE.md`, `docs/SCHEDULER_DESIGN.md`, `docs/DATABASE_SCHEMA.md`, `docs/NETWORK_PROTOCOL.md`, `docs/DISTRIBUTED_INFERENCE.md`, `docs/SECURITY_MODEL.md`, `docs/WORKER_SPECIFICATION.md` — all Draft v0.1. Where this doc conflicts with them on MVP behavior, this doc governs for the control-first slice and the conflict is noted.

## 1. Intent and why

Prove coordination before proving distributed execution. The control plane is authoritative for identity, model versions, assignments, and accounting; workers perform computation (SYSTEM_ARCHITECTURE §2). Building control first lets us enroll mock/LAN workers, assign deterministic pipeline plans, run jobs end-to-end over SSE, and observe leases/failures — without waiting for the native Rust worker or the PyTorch stage runtime.

Success for this slice: a contributor (or test script) can register a mock Windows worker, heartbeat, and accept a stage; a user can call `POST /v1/chat/completions` with streaming and get token events back (mocked executor initially, real pipeline later); worker loss triggers lease expiry + job restart-or-fail; all state transitions are auditable.

## 2. Goals

- Modular monolith in one TS repo with two logical surfaces sharing code but with separate auth/rate-limit policies: `api-gateway` (public user API) and `control-plane` (worker-control API). Single deployable initially, separable later.
- User identity + API keys (hash-only storage, prefix display, scopes, expiry, revocation, per-key quotas/rate limits).
- Worker registry + sessions: `RegisterWorker`, `RefreshWorkerSession`, `Heartbeat`, `UpdateCapabilities`, short-lived session tokens, revocable device identity. Redis heartbeats (`worker:heartbeat:{id}` TTL), Postgres durable `workers`, `hardware_profiles` (append history), `worker_sessions`.
- Model + execution-plan registry: signed manifest upload/validation (Ed25519 signature over canonical manifest hash for now), `models`, `model_shards`, `execution_plans` with `plan_hash`. One 27B model entry seeded via config; fixed manually-validated layer-range templates only (no dynamic partitioning yet).
- Deterministic MVP scheduler per SCHEDULER_DESIGN §11: hard eligibility filters first (session valid, runtime/model/backend compatible, memory budget + safety margin, not paused/overloaded, network path within limits, abuse thresholds), then rank candidate whole-pipeline plans by `predicted_compute + predicted_transfer + queue_delay + reliability_penalty + relay_cost`. LAN RTT/bandwidth ranking. One active job per worker group.
- Reservations as expiring leases: atomic reserve in Redis (`lease:{assignmentId}` TTL), explicit `AcceptAssignment`/`RejectAssignment`, renewal requires healthy heartbeat + progress, expiry releases. Worker must reject expired assignments.
- Job lifecycle: `QUEUED → PLANNING → RESERVING → PREPARING → RUNNING → COMPLETED`, failure paths to `REPLANNING`/`RECOVERING`/`FAILED`/`CANCELLED`/`EXPIRED` (SCHEDULER_DESIGN §7). Overall deadline + per-stage timeout + cancellation propagation (`job:cancel:{jobId}` in Redis) + bounded retries (default 2 replans, then fail). At-least-once with idempotent assignment IDs, duplicate-result rejection.
- Gateway: `GET /v1/models`, `POST /v1/chat/completions` (non-stream + SSE stream), `GET /v1/jobs/:id` (status/metrics, no prompt storage), request validation (model, token limits, size caps), quota checks, deadline/cancellation token, structured errors. Final-stage token events proxied as SSE `data:` chunks + `[DONE]`.
- Stage-readiness gate: all workers `ReportStageReady` before `RUNNING`; otherwise `REPLANNING`.
- Metrics + admin: queue wait, plan-construction time, reservation success, TTFB/prefill/decode (mocked initially), per-stage durations, RTT/throughput, disconnects, retries, predicted-vs-actual. Minimal admin endpoints (list workers/jobs, revoke worker, cancel job). Prometheus `/metrics` + OpenTelemetry traces with traceable job/assignment IDs.
- Security baseline: TLS 1.3 (terminate at reverse proxy in dev via Caddy/self-signed; HSTS in prod), API-key SHA-256 (peppered, `key_hash` unique), worker session JWTs (short TTL, task-scoped claims: job_id, plan_id, stage_index, expiry), Zod strict schema validation, max body/tensor-metadata sizes enforced before allocation, no prompt persistence by default, secret redaction in logs, per-IP + per-key rate limits.
- DX: `docker-compose` for Postgres 16 + Redis 7, versioned SQL migrations, seed script (one model, fixed 3-stage template, two mock workers), OpenAPI doc, deterministic test prompts fixture.

## 3. Non-goals (deferred)

- Real inference execution (prefill/decode/KV cache/activation QUIC transport) — mocked executor interface with the same job/assignment contract so Milestone 1 can plug in.
- WAN networking: libp2p peer identity/discovery, QUIC peer transport, hole punching, relay fallback — represented only as `region_code`, `relay/direct` status fields and `relay_cost` in scoring.
- Native Rust/Tauri worker, hardware telemetry, resource governor, shard cache — mock worker client script instead.
- Credits ledger settlement, reputation, marketplace priority — schema created (`credit_accounts`, `credit_transactions`, `worker_reputation`) but settlement endpoints stubbed (reserve-only, no charging).
- Browser worker, tensor parallelism, replication, KV-cache migration, redundant verification — explicitly out.
- NATS event bus — in-process events + Redis pub/sub for cancel/heartbeat-expiry; introduce NATS only when volume justifies.

## 4. Anti-goals

- A fast worker + slow neighbor must not win over a balanced group (score whole pipeline, not individuals).
- Never compensate a hard eligibility failure with a weighted score.
- Never trust self-reported hardware/benchmarks as proof; treat as claims for ranking only.
- Never store prompts/outputs by default; never log secrets; never let server override contributor limits (mock workers enforce `max_vram_mb` locally and reject over-budget assignments).
- No arbitrary remote code, no object deserialization, no inbound firewall requirement implied by any API.

## 5. Constraints (from docs)

- Postgres = durable truth (UUIDv7 PKs, UTC timestamps, integer credit units, append-only ledger, idempotency keys); Redis = ephemeral (heartbeats, leases, scheduler caches, TTLs; loss must not corrupt accounting).
- fail-closed: invalid manifest, unexpected tensor metadata, expired assignment, failed auth → terminate task.
- Protocol versioning: `protocol_version` negotiated on register; incompatible worker rejected with `410`/structured code. REST/JSON for worker-control in this slice (versioned `/v1/worker/*`); protobuf + QUIC reserved for peer data plane later — JSON schemas mirror the NETWORK_PROTOCOL §4/§5 field names so the wire upgrade is mechanical.
- Fixed partitions only: e.g. 27B-class 46-layer template → stages `[0-14, 15-30, 31-45]` (placeholder, overridden by actual model manifest at seed time; never infer from "27B" label).
- Bounded context: default `max_input_tokens=2048`, `max_output_tokens=512`, debounce oversized requests with `413`.
- Quotas/abuse controls from day one; privacy disclosure stub in API docs.

## 6. Approaches considered

**A. TS/Node modular monolith (chosen).** Fastify + Drizzle ORM + `pg` + `ioredis`, Zod, Pino, Vitest/Supertest, `docker-compose` (Postgres, Redis). Pros: fastest OpenAI-compat + SSE + auth + dashboards; shared TS types with web playground; mature Postgres/Redis/OpenTelemetry. Cons: second language alongside future Rust worker (already assumed). Why chosen: iteration speed dominates MVP risk.

**B. Full Rust (axum + sqlx).** Pros: one toolchain with worker, strong long-lived scheduler. Cons: 2–3× slower for API/auth/SSE/dashboard as solo dev; weaker OpenAI-compat helpers. Rejected: performance isn't the bottleneck.

**C. Python/FastAPI control.** Pros: closest to PyTorch experiments. Cons: weaker high-concurrency SSE/lease handling; still needs TS frontend. Rejected: splits the same way with less gateway maturity.

## 7. How it gets built (decided parts)

**Repo layout (in-place at repo root — my call; the repo today holds only `docs/`, so no nested `opencompute/` dir):**
```
apps/server/            # single Fastify app, two route trees
    src/routes/public/    # /v1/models, /v1/chat/completions, /v1/jobs
    src/routes/worker/    # /v1/worker/register, /session/refresh, /heartbeat,
                          # /capabilities, /assignments/*, /stages/*, /metrics, /release
    src/routes/admin/     # workers/jobs list, revoke, cancel
    src/scheduler/        # eligibility filters, plan templates, cost scorer, reserver
    src/jobs/             # state machine, deadlines, retries, cancel propagation
    src/auth/             # api-keys, worker sessions, task-scoped tokens
    src/models/           # manifest validation, shard/plan registry
    src/executor/         # ExecutorPort interface + MockExecutor (streaming stub)
    src/db/               # Drizzle schema + migrations (mirrors DATABASE_SCHEMA.md)
    src/redis/            # heartbeat, lease, cancel keys + TTLs
    src/observability/    # metrics, tracing, redacted logging
  packages/contracts/     # shared Zod schemas + TS types (mirror of future protobuf fields)
  apps/mock-worker/       # Node script simulating Register→Heartbeat→Accept→Ready→stream
  apps/web/               # deferred past a static playground stub (Milestone 5 remainder)
  docker-compose.yml      # postgres:16, redis:7, server
  openapi.yml             # generated from Zod
```

**DB:** Drizzle schema implementing all DATABASE_SCHEMA §2 tables + §3 indexes + check constraints for statuses; versioned SQL migrations in `apps/server/src/db/migrations/`; seed: 1 user, 1 API key (printed once), 1 model + 3 shards + 1 execution plan template, 2 mock workers.

**Scheduler (deterministic):** load signed manifest → estimate weight/buffer/KV per stage from `plan_json` + `benchmark_json` → query eligible workers (Redis heartbeat fresh <15s, Postgres capability match) → expand fixed templates only → score with plan_cost → reserve atomically (Redis `SET NX EX` per assignment + Postgres `job_assignments` row) → require all `StageReady` within `PREPARING_TIMEOUT_MS` (default 10s) else `REPLANNING`. Defaults (my call, tunable via env): memory safety margin 15% headroom over estimate; `paused` = contributor flag or `worker.status != 'active'`; `overloaded` = reported `gpu_util > 90%` or temp above contributor ceiling or 1+ active RUNNING assignment (enforces "one active job per worker"); network limits LAN-only: RTT < 20 ms, down/up ≥ 100 Mbps else ineligible; abuse quarantine after 5 failed assignments in 1 h; cost weights all 1.0 (`compute_s + transfer_s + queue_s + 30s*unreliable_flag + 60s*relay_flag`) with RTT/bandwidth from `Heartbeat` + `ReportTaskMetrics` (claims for ranking only). Manifest trust (my call): canonical JSON (sorted keys, UTF-8) → SHA-256 → Ed25519 signature; pubkey from `TRUSTED_MANIFEST_PUBKEY` env (rotation = new model revision row, old stays for audit); `plan_hash = sha256(canonical plan_json)`; minimal `manifest_json`/`plan_json` JSON Schemas live in `packages/contracts/` and mirror `NETWORK_PROTOCOL` §4–§5 field names.

**Jobs:** state machine with auditable idempotent transitions (DB transaction per transition + outbox row); allowed: `QUEUED→PLANNING→RESERVING→PREPARING→RUNNING→COMPLETED`, plus `PLANNING→FAILED`, `RESERVING→REPLANNING`, `PREPARING→REPLANNING`, `RUNNING→RECOVERING→REPLANNING` (RECOVERING = cancel propagating + leases releasing; REPLANNING = back to PLANNING with attempt+1), any nonterminal → `CANCELLED`/`EXPIRED`; `failure_code` enum (my call): `WORKER_LOST, STAGE_TIMEOUT, PREPARE_TIMEOUT, NO_CAPACITY, LEASE_EXPIRED, CANCELLED, DEADLINE_EXCEEDED, VALIDATION_FAILED, INTERNAL`. Overall deadline default 120s; per-stage timeout 30s; lease TTL 30s renewed every 10s by healthy heartbeat + progress; expiry detected by sweeper (every 5s) + Redis keyspace fallback; assignment IDs UUIDv7, idempotency on `(job_id, stage_index, attempt)`; duplicate stage results rejected. Cancel via `job:cancel:{id}` pub/sub polled by executor every 500 ms; bounded retries: max 2 replans then `FAILED` with `failure_code`.

**Gateway streaming:** `POST /v1/chat/completions` accepts OpenAI subset (my call): `model, messages[{role,content}], max_tokens, temperature, stream` — unknown fields ignored, missing/invalid → `400 {error:{code,message}}`. Token counting until the tokenizer is pinned: whitespace estimate (`ceil(chars/4)`) for quota + `413` oversize checks only, never for billing. Quotas: token-units per API key, default 100k/day + 60 req/min per key + 200 req/min per IP (env-tunable); order: auth → rate limit → quota → validation → schedule. `stream:true` → `text/event-stream`, `data: {"id","choices":[{"delta":{"content":"…"}}]}` chunks from `ExecutorPort.streamTokens(jobId)` + terminal `data: [DONE]`; client disconnect propagates to `job:cancel`. Non-stream returns full OpenAI-shape JSON. `GET /v1/models` lists from `models` table (only `status='active'`). Privacy check: integration test asserts no `messages/prompt` content in Postgres (only token counts), logs, or traces.

**Auth:** users via scrypt-hashed password (or stub OIDC-ready `external_id`); API keys: `oc_sk_<base62>` secret shown once, stored as peppered SHA-256 `key_hash`; worker enroll (my call): admin/seed mints single-use enroll token; worker generates Ed25519 keypair locally, sends public key in `RegisterWorker` (server stores `workers.device_public_key`, never the private key); server returns device ID + session JWT (15 min) + refresh (24 h, rotating). Task token: short JWT (5 min) with `job_id/plan_id/stage_index` claims, verified by executor/gateway. Revocation sets `workers.revoked_at` / `worker_sessions.ended_at` and rejects refresh + task tokens.

**Validation:** every route Zod-parsed with `protocol_version` + `requestId` required; max JSON body 1 MiB; activation-metadata stub types enforce max rank 8, max dims, max payload 256 MiB (rejected before alloc, even though transport is mocked).

**Observability:** Pino (redact `authorization, apiKey, prompt, messages`), Prometheus counters/histograms (`queue_wait_s`, `plan_build_s`, `reservation_ok_total`, `ttfb_s`, `job_outcome_total`), OTEL trace per job with `job.id/plan.id/stage.index` attributes. No prompts in traces/metrics.

**Testing:** Vitest unit (scorer, state machine, manifest verify), Supertest integration (register→reserve→ready→stream→complete; lease-expiry→replan; cancel propagation; quota-exceeded), k6 smoke for SSE concurrency (deferred to Milestone 5 remainder). Deterministic fixtures in `fixtures/prompts.json` with expected mock outputs.

## 8. Left to the builder

- Exact Fastify plugin choices, Drizzle vs Prisma if Drizzle frictions arise, migration runner details — builder's call, keep Postgres/Redis/Drizzle-compatible schema.
- JWT library, pepper storage (env vs secret manager), dev TLS termination (Caddy vs self-signed) — builder's call within TLS-1.3 + short-TTL constraints.
- Admin UI: JSON endpoints suffice; no dashboard UI in this slice.
- `web/` playground: single static HTML stub hitting the gateway is enough.
- Real model manifest values (revision, tokenizer hash, shard hashes, layer count) seeded as clearly-marked placeholders until Milestone 0 pins the 27B model.
- NATS, libp2p, Rust worker, PyTorch runtime: interfaces only (`ExecutorPort`, `PeerTransport` stub types) — do not implement.

## 9. Exit criteria for this slice

1. `docker compose up` + `pnpm db:migrate db:seed` gives a running server, Postgres, Redis.
2. Mock worker registers, heartbeats, accepts a stage, reports ready; over-budget assignment rejected locally.
3. `POST /v1/chat/completions` (stream + non-stream) returns OpenAI-shaped output via MockExecutor.
4. Kill mock worker mid-job → lease expires → job replans or fails cleanly with `failure_code`; metrics show it.
5. `GET /metrics` exposes scheduler/job histograms; all transitions have job/assignment IDs in logs/traces.
6. No prompt content in DB/logs by default; `key_hash` unique enforced; revoked key/worker rejected.
7. `openapi.yml` + README quickstart accurate on a fresh clone.
