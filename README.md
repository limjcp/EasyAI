# EasyAI

Control plane and OpenAI-compatible gateway for a contributed inference network.
This milestone implements the control-first slice: worker registration and
heartbeats, deterministic scheduling over fixed plans, job lifecycle with leases
and replans, credit holds, and `POST /v1/chat/completions` with both JSON and
Server-Sent Events streaming. Execution is backed by a deterministic mock
executor until the real inference pipeline lands.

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
- The current `ExecutorPort` is a deterministic mock that emits five tokens per
  stage. The HTTP and accounting boundaries are the same ones the real pipeline
  will use.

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

Copy `.env.example` to `.env` for local overrides. Every default secret is for
development only and must be replaced in any shared or production deployment.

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
