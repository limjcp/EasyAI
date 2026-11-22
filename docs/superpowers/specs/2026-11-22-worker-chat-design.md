# KONX Worker Chat — design

**Status:** Approved in conversation 2026-11-22 (`okay do 3`). Implementation follows.

## Intent

Contributors who keep the KONX Worker running can try the network they are contributing to. Each worker session gets a small free daily chat allowance. The allowance is server-enforced, is not a credit balance, spends no credits, and cannot read other users' transcripts.

## Goals

- A **Chat** tab in the KONX Worker app, available when the worker is enrolled/running.
- Authenticate with the existing worker session; the webview never sees the session JWT, refresh token, sidecar launch token, or control-plane URL headers.
- **10 requests per worker per UTC day**, non-streaming, default 128 output tokens per request, hard cap 256.
- No credit hold, no credit usage, no contributor job reward, no public status pollution.
- Honest states: worker offline, no capacity, daily limit reached, timeout/error.

## Non-goals

- Streaming.
- A general consumer account or public API key.
- Chat history persistence or cross-device history.
- Spending earned credits on chat.
- `$KONX`, crypto, transfers, or payouts.

## Architecture

```
Worker UI Chat tab
  -> Tauri invoke workerChat(messages)
  -> Rust Supervisor -> local sidecar POST /chat (launch-token auth)
  -> sidecar WorkerClient.chat(messages) using in-memory worker session JWT
  -> POST /v1/worker/chat/completions (authenticateWorker)
  -> non-billable inference job purpose='worker_chat'
  -> existing scheduler/worker execution (real worker chunks)
```

### Server contract

`POST /v1/worker/chat/completions` with worker session bearer token.

Request:
```json
{ "messages": [ { "role": "user", "content": "Hello" } ] }
```

Success 200: normal `chat.completion` body plus:
```json
"workerChat": { "limit": 10, "remaining": 9, "used": 1 }
```

Errors use `{ "error": { "code": "...", "message": "..." } }`:

- `401 UNAUTHORIZED` — missing/invalid worker session.
- `429 WORKER_CHAT_LIMIT_REACHED` — daily allowance exhausted.
- `503 WORKER_CHAT_UNAVAILABLE` — worker chat disabled, no heartbeat/active worker, no active model, or no capacity.
- `503 WORKER_NOT_ONLINE` — no live heartbeat.
- `504 STAGE_TIMEOUT` / existing capacity errors pass through.

### Quota

New table `worker_chat_usage`:

```sql
worker_id uuid not null references workers(id) on delete cascade,
usage_day date not null,
request_count integer not null default 0,
updated_at timestamptz not null default now(),
primary key (worker_id, usage_day)
```

`consumeWorkerChatQuota(workerId, now)`:
- `INSERT ... ON CONFLICT DO NOTHING`
- `SELECT ... FOR UPDATE`
- if `request_count >= 10` throw 429
- increment and return `{limit, remaining, used, usageDay}`

`refundWorkerChatQuota(workerId, usageDay)` decrements only when `request_count > 0`. Refund when the job throws, does not complete, or produces zero output tokens. Do not refund after a real response.

### Model and job

- Resolve the worker's latest `hardware_profiles.backendCapabilities.models` (for example `["lfm3"]`) to an active model row; use `${modelKey}/${revision}` (for example `lfm3/r1`). If none, 503 `WORKER_CHAT_UNAVAILABLE`.
- Require `workerExecutedJobsEnabled()`; otherwise 503 before consuming quota.
- Require an active worker with a live heartbeat (`worker:heartbeat:{id}`).
- Create a non-billable job with `purpose='worker_chat'`, `maxOutputTokens=128` (clamp to 256), and no `reserveHold`.
- `settleCredits` must no-op because there is no hold. `creditContributorsForJob` and `publicStatus` already ignore non-`user` purposes.
- Migration `0007_worker_chat.sql` also updates `inference_jobs_purpose_check` to allow `worker_chat`.

### Sidecar and Rust

- `StatusServerOptions.chat?`: add authenticated `POST /chat` to the existing loopback server. No session -> 503 `NO_SESSION`; proxy failure -> 502 `CHAT_FAILED`.
- `WorkerClient.chat(messages)` uses the authenticated worker session, 180s timeout, and returns `{ output, remaining, limit }`.
- `runWorker` passes a chat handler to `startStatusServer`.
- Rust `Supervisor::chat` POSTs to the loopback `/chat` with the existing launch token; Tauri `workerChat` resolves the active supervisor. Never expose the token or port to the webview.

### Worker UI

- New **Chat** tab after Status.
- In-memory transcript only; `textContent` rendering; never show an assistant bubble before real output.
- States: idle/empty, sending, worker stopped, offline/no capacity, daily limit, error.
- Show “N of 10 free chats left today” after a response and “Uses no credits.”
- No spend, transfer, withdraw, buy, or token controls.

## Security and privacy

- Quota and job identity use `request.worker.id`; `ownerUserId` is only the job FK.
- No other worker/user transcript is readable; no chat history table.
- No raw tokens, prompts, device keys, IPs, or chat content in logs.
- The sidecar launch token and worker session stay out of the webview.
- The daily allowance is per device/worker session; clearing app data or re-enrolling creates a new wallet/worker and a new allowance, same as the credits wallet.

## Acceptance

- A real worker can send 10 requests; the 11th returns 429 until the next UTC day.
- No `HOLD`, `USAGE`, `JOB_REWARD`, or public-status count is created by worker chat.
- No capacity or timeout refunds the request.
- The Chat tab works from the packaged app and shows remaining allowance.
- Existing public chat and credits behavior unchanged.

## Deferred

- Streaming, chat history, cross-device identity, Sybil-resistant global limits, spending credits, real `$KONX`.
