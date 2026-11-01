# EasyAI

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
plan, and prints an API key **once**. Copy it; rerunning the seed will not show
it again.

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
- `WORKER_VRAM_MB` is the operator-declared VRAM budget (GPU telemetry is a
  later milestone). Eligibility adds a 15% safety margin over the plan's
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
rejection followed by a successful replan.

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
