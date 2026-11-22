# KONX Worker Chat Implementation Plan

> **For agentic workers:** Use subagent-driven or inline execution. Steps use `- [ ]`.
> **Goal:** Give active KONX Worker contributors a small free daily chat allowance authenticated by their worker session, spending no credits.
> **Architecture:** Server endpoint + non-billable job purpose + DB quota; sidecar loopback proxy; Tauri supervisor proxy; small worker-app Chat tab.
> **Tech Stack:** Fastify 5, Drizzle/Postgres, Redis, TypeScript, Tauri 2/Rust, vanilla TS.
> **Spec:** `docs/superpowers/specs/2026-11-22-worker-chat-design.md`

## Global constraints

- No streaming, no chat history, no consumer account, no credits spent, no `$KONX`/crypto.
- Worker session identity only; webview never sees worker/session/launch tokens or sidecar port.
- 10 requests/day/worker UTC; default 128 output tokens; hard cap 256.
- Worker chat jobs use `purpose='worker_chat'`; billing is derived from purpose and no HOLD is created.
- Do not change public chat, credits wallet, scheduling, or public status semantics.
- Keep KONX branding and technical EasyAI identifiers (bundle id, API prefix, package names).
- Windows installer unsigned; macOS signed/notarized but not GUI-tested on a real Mac.
- Beta deletes around `2026-12-01T04:59:59Z`.

## Task 1 — Server quota, migration, and endpoint

**Files:** `apps/server/src/db/migrations/0007_worker_chat.sql`, `db/schema.ts`, `credits/workerChatQuota.ts` (new), `jobs/types.ts`, `jobs/service.ts`, `routes/workerChat.ts` (new), `app.ts`, tests.

- Add `worker_chat_usage` and update `inference_jobs_purpose_check` to include `worker_chat`.
- Implement consume/refund quota with 10/day UTC and row locking.
- Extend `ChatCompletionInput` with `purpose?: 'user'|'worker_chat'`; derive billing from purpose, skip `reserveHold` for `worker_chat`, and insert the requested purpose.
- Add `POST /v1/worker/chat/completions` with worker auth, live heartbeat, active worker, model resolution from latest capabilities, 503 when `WORKER_EXECUTED_JOBS` is false, 429 when quota exhausted, non-billable execution, quota refund on no output/error.
- Success body is normal `chat.completion` plus `workerChat: {limit, remaining, used}`.
- Tests: quota 10/day + 11th 429 + UTC reset; refund; no hold/usage/contributor reward; auth; unavailable/offline; model resolution; migration check.

**Verification:** `pnpm --filter @easyai/server test -- workerChat workerMode workerCredits`; typecheck; `db:migrate`.

## Task 2 — Sidecar and Rust proxy

**Files:** `apps/worker/src/status.ts`, `client.ts`, `index.ts`, tests; `apps/worker-ui/src-tauri/core/src/supervisor.rs`, `core/src/...`, `src-tauri/src/lib.rs`, `src/api.ts`, Rust tests.

- Add `POST /chat` to the loopback status server behind the existing launch token; no session -> 503; proxy error -> 502.
- Add `WorkerClient.chat(messages)` authenticated request with 180s timeout; validate `{output, remaining, limit}`.
- Wire the chat handler from `runWorker` to the status server.
- Add `Supervisor::chat` and Tauri `workerChat` command; no token/port exposure.
- Tests: sidecar auth/no-session/success/failure; client request/validation; Rust proxy request/response.

**Verification:** `pnpm --filter @easyai/worker test -- status`; worker typecheck; core Rust tests; worker-ui typecheck.

## Task 3 — Worker UI Chat tab

**Files:** `apps/worker-ui/index.html`, `src/main.ts`, `src/screens/chat.ts` (new), `tests/chat.test.ts` (new), `src/styles.css`.

- Add Chat tab after Status and a panel with message list, input, send, status/remaining line, error line.
- In-memory transcript; `textContent`; append user then assistant only after a real response; no persistence.
- Show 10/day and “Uses no credits”; states for stopped worker, sending, limit reached, no capacity, error; disable empty/duplicate sends.
- View-model tests for initial, stopped, success/remaining, error, limit; no spend/transfer controls.

**Verification:** `pnpm --filter @easyai/worker-ui test:ui`; typecheck; build.

## Task 4 — Release verification and deploy

- Full `pnpm install --frozen-lockfile`, typecheck, root test with Postgres 5433/Redis 6379, web e2e if touched, worker-ui tests.
- Build Windows installer and macOS DMGs from the final commit; install smoke.
- Deploy server source + migration `0007`, restart `easyai-server-1`, assert `WORKER_EXECUTED_JOBS=true`.
- Publish new installer/DMGs/checksums preserving `/downloads`; remote smoke.
- Live E2E with a fresh worker: 10 free requests / 11th 429; no credit change; Chat tab remaining count.
- Report hashes, worker id, tests, beta expiry, limitations.
