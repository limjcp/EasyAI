# KONX

Control plane and OpenAI-compatible gateway for a contributed inference network.
This milestone implements the control-first slice: worker registration and
heartbeats, deterministic scheduling over fixed plans, job lifecycle with leases
and replans, credit holds, and `POST /v1/chat/completions` with both JSON and
Server-Sent Events streaming. Execution is backed by a deterministic in-process
mock executor by default, or by a separate `@easyai/worker` process when
`WORKER_EXECUTED_JOBS=true` is set, until the real inference pipeline lands.

## Quickstart

Prerequisites: Node.js 22+, pnpm 10+, Docker with Compose.

```bash
# 1. Start Postgres, Redis, and the server (API on http://localhost:3000).
docker compose up --build -d

# 2. Install workspace dependencies and prepare the database.
pnpm install
pnpm db:migrate
pnpm db:seed
```

`db:seed` creates one user, the `m27/r1` model plus its three-stage execution
plan, a pipeline-parallel fixture model `m-pp/r1`, and prints an API key
**once**. Copy it; rerunning the seed will not show it again.

For local development without the server container:

```bash
docker compose up -d postgres redis
pnpm install
pnpm db:migrate
pnpm db:seed
pnpm --filter @easyai/server dev
```

## Architecture

```text
+------------------+          +-------------------------------------------+
| OpenAI-compatible|          |              Fastify app                   |
| client / curl    | -------> |                                           |
+------------------+          |  /v1/chat/completions   (user API key)     |
                              |  /v1/models             (user API key)     |
+------------------+          |  /v1/worker/*           (worker JWT)       |
| mock worker pool | -------> |  /v1/admin/models       (admin API key)    |
+------------------+          |                                           |
                              |  auth -> scheduler -> jobs -> executor    |
                              +----------------------+--------------------+
                                                     |
                         +---------------------------+-------------------------+
                         |                                                     |
                +--------v---------+                                +----------v--------+
                | PostgreSQL        |                                | Redis             |
                | durable truth:    |                                | ephemeral:        |
                | jobs, assignments,|                                | heartbeats,       |
                | credits, plans    |                                | leases, cancel    |
                +-------------------+--------------------------------+-------------------+
```

- **Postgres** is the durable source of truth (jobs, assignments, credit ledger,
  model manifests and plans).
- **Redis** holds only ephemeral state with TTLs (worker heartbeats, assignment
  leases, cancellation flags). Losing Redis cannot corrupt accounting.
- The scheduler filters active, protocol-compatible workers by fresh heartbeat,
  declared model/backend capabilities, memory safety margin, and network limits,
  then reserves one worker per plan stage. Failed or rejected workers trigger a
  bounded replan (maximum two attempts).
- The default `ExecutorPort` is a deterministic mock that emits five tokens per
  stage. With `WORKER_EXECUTED_JOBS=true` the gateway instead stages the prompt
  in Redis and reads tokens from the assigned worker's per-assignment Redis
  Stream. The HTTP and accounting boundaries are the same ones the real
  pipeline will use.

## API examples

### Register a worker

```bash
curl -sS -X POST http://localhost:3000/v1/worker/register \
  -H 'content-type: application/json' \
  -d '{
    "protocolVersion": "1.0",
    "devicePublicKey": "ed25519:demo-worker",
    "enrollToken": "seed-enroll-demo"
  }'
```

The response contains `workerId`, `sessionToken` (15 min) and `refreshToken`
(24 h). Development seed enroll tokens have the form `seed-enroll-<suffix>` and
are single-use. A worker must also declare capabilities before it is eligible:

```bash
export WORKER_TOKEN=<sessionToken from register>

curl -sS -X POST http://localhost:3000/v1/worker/capabilities \
  -H "authorization: Bearer $WORKER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "cpuJson": { "arch": "x86_64", "cores": 8 },
    "gpuJson": { "vramAvailableMb": 40000 },
    "ramTotalMb": 64000,
    "ramAvailableMb": 64000,
    "backendCapabilities": { "models": ["m27"], "backends": ["llama.cpp"] },
    "benchmarkJson": { "rttMs": 2, "downMbps": 1000, "upMbps": 1000 }
  }'

# Keep the heartbeat fresh (scheduler freshness window is 15 s).
curl -sS -X POST http://localhost:3000/v1/worker/heartbeat \
  -H "authorization: Bearer $WORKER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "availableRamMb": 64000,
    "availableVramMb": 40000,
    "gpuUtilization": 5,
    "temperatureC": 42
  }'
```

### Run a worker (worker-executed mode)

The gateway executes jobs in-process by default. To execute them on a real
`@easyai/worker` process, follow the local-development setup above
(`docker compose up -d postgres redis`, `pnpm db:migrate`, `pnpm db:seed`) and
start the server with `WORKER_EXECUTED_JOBS=true`. If the Quickstart's compose
`server` service is still running, stop it first (`docker compose stop server`)
so the development server can own port 3000 (or set `PORT`):

```bash
# Terminal 1: gateway in worker-executed mode.
WORKER_EXECUTED_JOBS=true pnpm --filter @easyai/server dev

# Terminals 2-4: one worker process per seeded plan stage.
ENROLL_TOKEN=seed-enroll-worker-1 WORKER_MODELS=m27 WORKER_VRAM_MB=12000 pnpm worker
ENROLL_TOKEN=seed-enroll-worker-2 WORKER_MODELS=m27 WORKER_VRAM_MB=12000 pnpm worker
ENROLL_TOKEN=seed-enroll-worker-3 WORKER_MODELS=m27 WORKER_VRAM_MB=12000 pnpm worker
```

To serve a real model instead of the canned fixture, run
[Ollama](https://ollama.com) locally (`ollama pull lfm3`), then add
`BACKEND=ollama OLLAMA_MODEL=lfm3` to each worker command above. This flow
is verified end-to-end with `lfm3` (LiquidAI LFM3-1.7B): the gateway streams
genuine model tokens and bills the completion tokens.

- `ENROLL_TOKEN` is required and must be a single-use `seed-enroll-*` token in
  development; every worker needs a distinct one. Registration also writes the
  device Ed25519 keypair to `DEVICE_KEY_PATH` (`~/.easyai/device-key.json` by
  default); only the public key is sent to the control plane.
- `WORKER_MODELS` is the comma-separated model inventory the worker advertises
  in `backendCapabilities.models`. The scheduler's capability filter is
  fail-closed, so a worker that does not list the model is never assigned.
- `WORKER_VRAM_MB` is the operator-declared VRAM budget used when GPU
  telemetry is unavailable; when `nvidia-smi` answers, the worker reports free
  VRAM instead. Eligibility adds a 15% safety margin over the plan's
  `required_vram_mb`, so the seeded `m27` plan's 9,500 MB stages need at least
  10,925 MB — hence 12,000 above.
- The seeded `m27/r1` plan has three stages and the scheduler places one stage
  per worker, so one worker process cannot complete a request alone.
- Each worker registers, reports capabilities, heartbeats every 10 seconds,
  polls for assignments, generates tokens with its configured backend, and posts
  them to the control plane. The gateway returns the concatenated output and
  bills the output tokens.

Then send a chat request with the API key from `db:seed`:

```bash
curl -sS http://localhost:3000/v1/chat/completions \
  -H "authorization: Bearer $EASYAI_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "m27/r1",
    "messages": [{ "role": "user", "content": "hello" }]
  }'
```

### Windows desktop app (KONX Worker)

`apps/worker-ui` packages the same `@easyai/worker` sidecar into a per-user
Windows app so a volunteer can install, enroll, set limits, contribute, pause,
and uninstall without a terminal. The Tauri shell supervises one sidecar and
runs in the system tray.

**Install.** Run `KONX-Worker-Setup.exe` and follow the wizard. The installer
is per-user (`currentUser`, no administrator/UAC prompt), installs under
`%LOCALAPPDATA%\KONX Worker`, and does **not** register a login autostart.
The installer is not code-signed: Windows SmartScreen may warn ("Windows
protected your PC"); choose **More info → Run anyway** after verifying the file
came from the project. On first run, open the **Setup** tab and choose
**Set up automatically**. The app downloads the pinned [Ollama](https://ollama.com)
installer, verifies its SHA-256, installs it silently, starts the local server,
and pulls the LFM3 model (about 3 GB total). No manual `ollama pull` is needed.
The built-in **Canned** runner needs neither and is for self-tests only.

**Enroll.** Open the app, paste a one-time enrollment token from the KONX
server (development: any unused `seed-enroll-*` token), keep or edit the server
address, and choose **Enroll this computer**. The token is used once and
discarded; it is never written to disk. The app stores a rotating device
session instead (`refresh-token`), so later starts do not need the enroll
token.

**Limits.** The Limits screen maps the frozen policy to the worker:
model runner (Canned, Ollama, subprocess, llama.cpp), Ollama model/host, VRAM
budget, model-cache quota, idle-only minutes, active hours, and the autostart
preference. The model-cache quota (`modelStorageQuotaBytes`) is the configured
budget for downloaded model files. It is not enforced yet: the app does not
currently evict cached models. It is not a guarantee about free disk space on
the machine. Saving re-spawns the
sidecar so the running process matches the form. `enabled`, idle time, and
active hours are enforced by the desktop core before a spawn; the server never
overrides local limits. **Autostart is stored as a preference now and is
honoured by the OS-level autostart registration coming with the signed
installer (Slice E). The current installer does not register the app at Windows
sign-in.**

**Pause/resume.** Use the tray menu or Status screen. Pause stops the sidecar
gracefully (in-flight work drains), and Resume starts it again without the
enroll token. The Status screen shows `IDLE`/`EXECUTING`, the active job/model,
and contributions (not credits) counters. Diagnostics exports a redacted
`{ profile, logTail, policy }` bundle; enroll tokens, bearer credentials, the
device private key, and PEM material are stripped.

**Revoke.** With the worker running, choose **Revoke** on the Status screen and
confirm. The app first asks the server to remove this worker (the sidecar uses
its in-memory session), then removes the local device credentials
(`device-key.json`, `refresh-token`), and stops the sidecar. Downloaded models,
logs, and `policy.json` stay on this PC. If the server call fails, nothing
local is removed and the app shows the error, so you can retry. Uninstall removes local data from this PC but does not unenroll the worker — choose Revoke in the app while it is running to remove it from the network.

**Uninstall.** Uninstall through Windows Settings → Apps (or
`%LOCALAPPDATA%\KONX Worker\uninstall.exe`). The uninstaller **always removes
the device credentials** (`device-key.json`, `refresh-token`) and
`policy.json`; an interactive uninstall also asks whether to delete the
downloaded model cache (silent uninstall keeps it). Uninstall cannot
authenticate, so it never changes the server-side worker row — use Revoke in
the app first.

**Where data lives.** `%APPDATA%\KONX` (on first launch the KONX app copies
`device-key.json`, `refresh-token`, and `policy.json` from a legacy
`%APPDATA%\EasyAI` install when the matching KONX file is missing; the copy
operation itself never modifies or deletes the legacy folder). If the copy
fails, the app runs from `%APPDATA%\EasyAI` for that launch and may write or
rotate `refresh-token` there until a later launch copies the session
successfully:

| Path | Contents |
| --- | --- |
| `policy.json` | Frozen contributor policy written by the Limits screen. |
| `device-key.json` | Ed25519 device keypair; only the public key is sent. |
| `refresh-token` | Rotating 24 h device session; never the enroll token. |
| `logs\sidecar-*.log` | Per-launch sidecar stdout/stderr for diagnostics. |
| `model-cache\` | Content-addressed GGUF cache (llama.cpp backend). |

**Advanced pipeline workers are configured outside the UI (not a defect).**
The frozen `policy.json` has no fields for `WORKER_ROLE`, `WORKER_MODELS`,
`LLAMA_SERVER_BIN`, `GGML_RPC_SERVER_BIN`, `RPC_ADVERTISE_ADDR`, or
`RPC_LISTEN_PORT`, so the desktop UI configures a `single` worker only.
Front/RPC pipeline roles still need the operator environment documented under
[Pipeline-parallel workers](#pipeline-parallel-workers-front--rpc) (or a
launcher that sets those variables), because a desktop app cannot infer a
dialable RPC address or a llama.cpp build pin. The UI offers the honest
`BACKEND` choices and does not invent values.

**Build and verify the app.** From the repo root:

```powershell
pnpm --filter @easyai/worker-ui bundle:sidecar     # esbuild + Node SEA sidecar
pnpm --filter @easyai/worker-ui package:app        # NSIS installer + KONX-Worker-Setup.exe
pnpm --filter @easyai/worker-ui test               # UI unit tests + Rust core suite
pnpm --filter @easyai/worker-ui test:e2e:full      # sidecar bundle + packaged e2e (DB/Redis)
```

The sidecar is a single executable built from the same `apps/worker` entrypoints
(esbuild bundle + Node's SEA; the installed file is `easyai-worker.exe`, wired
as Tauri's `externalBin`). The packaged e2e launches it under the real Rust
supervisor against the dev control plane, completes a chat job with billed
tokens, kills it with `kill -9` to prove the restart resumes with the refresh
token (never the enroll token), and verifies pause/resume (no polls or
heartbeats while paused). It needs Postgres/Redis and the migrated/seedable dev
database (`DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai` in
the compose setup above) plus `cargo` on `PATH`.

**Build validation (this slice).** The app was built on Windows x64 with the
per-user GNU Rust toolchain available here (MSVC Build Tools require admin and
were not installed). The GNU linker emits
`warning: .rsrc merge failure: multiple non-default manifests`; the produced
executable still embeds the manifest
(`requestedExecutionLevel`/`asInvoker`, `Microsoft.Windows.Common-Controls`) and
its version info (`KONX Worker 0.1.0`), opens a real window with WebView2
(headed check), and installs/launches/uninstalls per-user. A release build
should still be produced with the supported MSVC toolchain; the operator
confirmation list for a real desktop is: enroll with a live token, save limits,
run a job through Ollama, pause/resume from the tray, export diagnostics, then
uninstall and confirm the credential/cache prompt.

### Pipeline-parallel workers (front + RPC)

Pipeline-parallel jobs split one model's layers across machines. One **front**
worker runs `llama-server`; each **RPC** worker runs `ggml-rpc-server` and hosts
a contiguous layer range. llama.cpp maps the first layers onto the `--rpc`
backends in server order and keeps the tail locally on the front, which is why
the plan's front stage covers the last shard.

The seeded `m-pp/r1` model is a hermetic fixture: stages are `rpc` (layers
0-13, 14-27) then `front` (28-41), pinned to `llamacppBuild: 'test-build'` and
128 MB VRAM per stage. Use it with the stub fixtures (as the test suite does),
or register your own manifest/plan with the real numbers below.

**Binaries and build pinning.** This slice was built against llama.cpp nightly
`b11960`. Pin the same build on every front and RPC box: a front/RPC build skew
is refused at accept time with `409 BUILD_SKEW`, and the worker advertises
`LLAMACPP_BUILD` for exactly that check. Current builds name the RPC binary
`ggml-rpc-server` (it used to be `rpc-server`); `GGML_RPC_SERVER_BIN` must point
at the renamed executable.

**CUDA DLLs.** The CUDA build needs its runtime next to `llama-server.exe`:
`cublas64_12.dll`, `cublasLt64_12.dll`, and `cudart64_12.dll`. If you do not
have the CUDA toolkit installed, Ollama's `cuda_v12` directory is a valid source
for the matching CUDA 12 DLLs.

**Weights live on front boxes only.** The front worker looks for
`MODEL_DIR/<ggufSha256>.gguf`, where the hash is exactly what the accept block
carries. It hashes the file before spawning `llama-server`; a missing file or
mismatch refuses the assignment without starting a process. RPC workers need
**no** weights at all: `ggml-rpc-server` has no `-m` flag and receives tensors
from the front over the RPC protocol.

**Addressing.** `RPC_ADVERTISE_ADDR` is the `host:port` the front dials for that
RPC backend; it is advertised in worker capabilities and must be reachable from
the front boxes, not from the control plane. Set `RPC_LISTEN_PORT` (default
50052) and advertise that same port. This slice supports same-LAN and
Tailscale/WireGuard-style addresses; open-Internet NAT traversal (hole
punching or a relay) is a later milestone.

Example: control plane plus one front and two RPC workers on boxes that can
reach each other's advertise addresses.

```bash
# Control plane (once), worker-executed mode enabled.
WORKER_EXECUTED_JOBS=true pnpm --filter @easyai/server dev

# Front box: llama.cpp weights under MODEL_DIR, hashed by the accept block.
ENROLL_TOKEN=seed-enroll-pp-front \
WORKER_ROLE=front BACKEND=llamacpp WORKER_MODELS=m-pp WORKER_VRAM_MB=16000 \
LLAMACPP_BUILD=b11960 \
LLAMA_SERVER_BIN='C:\llama\b11960\llama-server.exe' \
MODEL_DIR='D:\easyai\models' \
pnpm worker

# RPC box 1: no model file, dialable address advertised to the front.
ENROLL_TOKEN=seed-enroll-pp-rpc-1 \
WORKER_ROLE=rpc WORKER_MODELS=m-pp WORKER_VRAM_MB=16000 \
LLAMACPP_BUILD=b11960 \
GGML_RPC_SERVER_BIN='C:\llama\b11960\ggml-rpc-server.exe' \
RPC_LISTEN_PORT=50052 RPC_ADVERTISE_ADDR=10.0.0.11:50052 \
pnpm worker

# RPC box 2: same, different port/address.
ENROLL_TOKEN=seed-enroll-pp-rpc-2 \
WORKER_ROLE=rpc WORKER_MODELS=m-pp WORKER_VRAM_MB=16000 \
LLAMACPP_BUILD=b11960 \
GGML_RPC_SERVER_BIN='C:\llama\b11960\ggml-rpc-server.exe' \
RPC_LISTEN_PORT=50053 RPC_ADVERTISE_ADDR=10.0.0.12:50053 \
pnpm worker
```

The seeded `m-pp` fixture plan pins `llamacppBuild: 'test-build'`; use the
`b11960` values above only with a manifest/plan that pins that build (otherwise
accept returns `409 BUILD_SKEW`).

**Sizing `requiredVramMb` per stage.** The spike's 1.2B, 6-layer shard used
about 220 MiB of weights, 500 MiB of KV cache, and 600 MiB of compute — roughly
1.3 GiB per participating box. The scheduler adds its 1.15 memory-safety margin
on top, so budget at least ~1.5 GiB free VRAM per such stage (and more for
longer layer ranges or contexts). The RPC stage's `requiredVramMb` sizes the
`ggml-rpc-server` host; the front stage's covers `llama-server` plus the tail
layers.

The front worker waits up to `LLAMACPP_START_WAIT_MS` (120 s) for model load,
and an RPC worker starts `ggml-rpc-server` before it accepts any rpc assignment,
so an ACCEPTED rpc row always means its port is listening. If a peer dies after
accept, the front's load fails closed and the job settles at its stage budget
with the group released for a fresh replan.

### Chat completion

Use the API key printed by `db:seed`:

```bash
export EASYAI_API_KEY=<seed API key>

curl -sS http://localhost:3000/v1/chat/completions \
  -H "authorization: Bearer $EASYAI_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "m27/r1",
    "messages": [{ "role": "user", "content": "hello" }]
  }'
```

`model` accepts either `m27` or the revision-qualified `m27/r1`. The response is
an OpenAI `chat.completion` object (with additive `jobId`, `status`, and
`output` fields for control-plane clients).

Stream with `"stream": true`:

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "authorization: Bearer $EASYAI_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "m27/r1",
    "messages": [{ "role": "user", "content": "hello" }],
    "stream": true
  }'
```

Each executor token is emitted as a `chat.completion.chunk` SSE event and the
stream terminates with `data: [DONE]`.

## Configuration

| Variable | Default (development) | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/easyai` | Postgres connection string (durable truth). |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string (heartbeats, leases, cancel flags). |
| `API_KEY_PEPPER` | `dev-only-change-me` | Pepper for API-key hashes; changing it invalidates existing keys. |
| `WORKER_JWT_SECRET` | `dev-only-change-me` | HS256 secret for worker session, refresh, and task tokens. |
| `TRUSTED_MANIFEST_PUBKEY` | `dev-only-change-me` | Ed25519 public key used to verify signed model manifests. |
| `PORT` | `3000` | HTTP listen port. |
| `NODE_ENV` | unset | `production` disables development enroll tokens unless explicitly overridden. |
| `ALLOW_SEED_ENROLL_TOKENS` | unset | `false` disables `seed-enroll-*` tokens; `true` enables them outside development. |
| `WORKER_EXECUTED_JOBS` | unset | `true` executes jobs on `@easyai/worker` via the Redis token streams instead of the in-process mock. |

Copy `.env.example` to `.env` for local overrides. Every default secret is for
development only and must be replaced in any shared or production deployment.

`@easyai/worker` reads its own environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENROLL_TOKEN` | required | Single-use enrollment token (`seed-enroll-*` outside production). |
| `CONTROL_PLANE_URL` | `http://localhost:3000` | Control-plane origin the worker polls. |
| `WORKER_MODELS` | empty | Comma-separated model keys advertised as worker capabilities. Empty means never scheduled. |
| `WORKER_VRAM_MB` | `0` | Operator-declared VRAM budget in MiB used for scheduler eligibility. |
| `DEVICE_KEY_PATH` | `~/.easyai/device-key.json` | Local Ed25519 device keypair; only the public key leaves the machine. |
| `BACKEND` | `canned` | `canned` (deterministic fixture), `subprocess` (real-model seam), or `ollama` (local Ollama server). |
| `BACKEND_CMD` | unset | Command the `subprocess` backend spawns per generation. |
| `OLLAMA_MODEL` | required with `BACKEND=ollama` | Model name served by Ollama (e.g. `lfm3`). |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama server origin. |
| `WORKER_ROLE` | `single` | `single`, `front` (pipeline `llama-server`), or `rpc` (`ggml-rpc-server`). |
| `BACKEND` (pipeline front) | — | `llamacpp` selects the pipeline front backend; single-worker jobs are refused on such a worker. |
| `LLAMA_SERVER_BIN` | required with `BACKEND=llamacpp` | `llama-server` executable. |
| `MODEL_DIR` | required with `BACKEND=llamacpp` | Directory holding `<ggufSha256>.gguf` (hash checked before spawn). Front only. |
| `GGML_RPC_SERVER_BIN` | unset | `ggml-rpc-server` executable for `WORKER_ROLE=rpc`. |
| `LLAMACPP_BUILD` | unset | Build tag advertised for the accept-time build-skew check (e.g. `b11960`). |
| `RPC_LISTEN_PORT` | `50052` | Local port `ggml-rpc-server` binds. |
| `RPC_ADVERTISE_ADDR` | required with `WORKER_ROLE=rpc` | `host:port` the front worker dials; must be reachable from front boxes. |

## Tests

```bash
# Postgres and Redis must be running and the database migrated + seeded.
docker compose up -d postgres redis
pnpm db:migrate
pnpm db:seed
pnpm test
```

The suite includes an end-to-end pool test that enrolls three mock workers,
keeps their heartbeats fresh, verifies a non-streaming completion and credit
ledger settlement, checks SSE chunks plus `[DONE]`, and exercises worker
rejection followed by a successful replan. `apps/server/tests/pipelineE2e.test.ts`
runs the pipeline slice end-to-end with loopback llama-server/ggml-rpc-server
stubs (front + two RPC workers, billing, prompt privacy, and the dead-peer
fail-closed case).

## Repository layout

```text
apps/server/            Fastify control plane + OpenAI-compatible gateway
  src/auth/             API keys and worker/task JWTs
  src/db/               Drizzle schema, migrations, seed
  src/jobs/             Job lifecycle, accounting, mock executor
  src/routes/           Public, worker, and admin route trees
  src/scheduler/        Eligibility, scoring, reservation templates
  tests/                Integration, contract, and end-to-end tests
packages/contracts/     Shared Zod schemas for manifests and plans
docs/                   Design specs, plans, and architecture notes
```
