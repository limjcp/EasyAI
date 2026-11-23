# OpenCompute AI --- Database Schema

**Status:** Draft v0.1\
**Database:** PostgreSQL

## 1. Design principles

-   PostgreSQL is the durable source of truth.
-   Redis holds ephemeral heartbeats, leases, and scheduler caches.
-   Store timestamps in UTC.
-   Use UUIDs or UUIDv7 for primary identifiers.
-   Store monetary/credit values as integer smallest units, never
    floating point.
-   Keep credit transactions append-only.
-   Avoid storing prompts and generated content by default.
-   Apply retention policies to telemetry and sessions.

## 2. Core entities

### users

-   `id UUID PRIMARY KEY`
-   `email CITEXT UNIQUE`
-   `password_hash TEXT` or external identity reference
-   `status TEXT`
-   `created_at TIMESTAMPTZ`
-   `updated_at TIMESTAMPTZ`

### api_keys

-   `id UUID PRIMARY KEY`
-   `user_id UUID REFERENCES users`
-   `key_prefix TEXT`
-   `key_hash TEXT UNIQUE`
-   `scopes JSONB`
-   `last_used_at TIMESTAMPTZ`
-   `expires_at TIMESTAMPTZ`
-   `revoked_at TIMESTAMPTZ`
-   `created_at TIMESTAMPTZ`

Store only a strong hash of API keys; show the secret once at creation.

### workers

-   `id UUID PRIMARY KEY`
-   `owner_user_id UUID REFERENCES users`
-   `device_public_key BYTEA`
-   `status TEXT`
-   `client_version TEXT`
-   `protocol_version TEXT`
-   `region_code TEXT`
-   `last_seen_at TIMESTAMPTZ`
-   `created_at TIMESTAMPTZ`
-   `revoked_at TIMESTAMPTZ`

### hardware_profiles

-   `id UUID PRIMARY KEY`
-   `worker_id UUID REFERENCES workers`
-   `cpu_json JSONB`
-   `gpu_json JSONB`
-   `ram_total_mb BIGINT`
-   `ram_available_mb BIGINT`
-   `backend_capabilities JSONB`
-   `benchmark_json JSONB`
-   `observed_at TIMESTAMPTZ`

Keep hardware history rather than overwriting all measurements.

### worker_sessions

-   `id UUID PRIMARY KEY`
-   `worker_id UUID REFERENCES workers`
-   `started_at TIMESTAMPTZ`
-   `ended_at TIMESTAMPTZ`
-   `disconnect_reason TEXT`
-   `client_ip_prefix INET` (only if justified and covered by privacy
    policy)

### worker_recovery_codes

-   `id UUID PRIMARY KEY`
-   `worker_id UUID REFERENCES workers ON DELETE CASCADE`
-   `code_hash TEXT UNIQUE` (peppered SHA-256; raw `krc_` code never stored)
-   `code_prefix TEXT` (display only)
-   `created_at TIMESTAMPTZ`
-   `last_used_at TIMESTAMPTZ`
-   `revoked_at TIMESTAMPTZ`

Recovery rebinds the same `workers` row, and therefore the same credit wallet,
to a new install; every open `worker_sessions` row is closed first.

### models

-   `id UUID PRIMARY KEY`
-   `model_key TEXT UNIQUE`
-   `revision TEXT`
-   `architecture TEXT`
-   `parameter_count BIGINT`
-   `quantization TEXT`
-   `license_id TEXT`
-   `manifest_uri TEXT`
-   `manifest_hash TEXT`
-   `status TEXT`
-   `created_at TIMESTAMPTZ`

### model_shards

-   `id UUID PRIMARY KEY`
-   `model_id UUID REFERENCES models`
-   `shard_key TEXT`
-   `first_layer INTEGER`
-   `last_layer INTEGER`
-   `size_bytes BIGINT`
-   `sha256 TEXT`
-   `artifact_uri TEXT`
-   `metadata JSONB`
-   `UNIQUE(model_id, shard_key)`

### execution_plans

-   `id UUID PRIMARY KEY`
-   `model_id UUID REFERENCES models`
-   `model_revision TEXT`
-   `plan_hash TEXT`
-   `plan_json JSONB`
-   `created_at TIMESTAMPTZ`

### inference_jobs

-   `id UUID PRIMARY KEY`
-   `user_id UUID REFERENCES users`
-   `model_id UUID REFERENCES models`
-   `status TEXT`
-   `priority INTEGER`
-   `max_input_tokens INTEGER`
-   `max_output_tokens INTEGER`
-   `deadline_at TIMESTAMPTZ`
-   `started_at TIMESTAMPTZ`
-   `completed_at TIMESTAMPTZ`
-   `failure_code TEXT`
-   `usage_metrics JSONB`
-   `created_at TIMESTAMPTZ`

Do not persist prompt content by default. If debugging capture is ever
offered, it must be explicit, time-limited, access-controlled, and
disclosed.

### job_assignments

-   `id UUID PRIMARY KEY`
-   `job_id UUID REFERENCES inference_jobs`
-   `worker_id UUID REFERENCES workers`
-   `execution_plan_id UUID REFERENCES execution_plans`
-   `stage_index INTEGER`
-   `lease_expires_at TIMESTAMPTZ`
-   `status TEXT`
-   `accepted_at TIMESTAMPTZ`
-   `released_at TIMESTAMPTZ`
-   `failure_code TEXT`

### job_metrics

-   `id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`
-   `job_id UUID REFERENCES inference_jobs`
-   `assignment_id UUID REFERENCES job_assignments`
-   `metric_name TEXT`
-   `metric_value DOUBLE PRECISION`
-   `unit TEXT`
-   `observed_at TIMESTAMPTZ`

### credit_accounts

-   `id UUID PRIMARY KEY`
-   `owner_type TEXT`
-   `owner_id UUID`
-   `available_units BIGINT NOT NULL DEFAULT 0`
-   `reserved_units BIGINT NOT NULL DEFAULT 0`
-   `updated_at TIMESTAMPTZ`

### credit_transactions

-   `id UUID PRIMARY KEY`
-   `account_id UUID REFERENCES credit_accounts`
-   `transaction_type TEXT`
-   `amount_units BIGINT`
-   `reference_type TEXT`
-   `reference_id UUID`
-   `idempotency_key TEXT UNIQUE`
-   `created_at TIMESTAMPTZ`

Never update or delete settled ledger transactions. Correct errors with
compensating entries.

### worker_reputation

-   `worker_id UUID PRIMARY KEY REFERENCES workers`
-   `successful_jobs BIGINT`
-   `failed_jobs BIGINT`
-   `verified_compute_units BIGINT`
-   `rolling_uptime_seconds BIGINT`
-   `updated_at TIMESTAMPTZ`

## 3. Important indexes

-   `api_keys(key_hash)` unique.
-   `workers(status, last_seen_at)`.
-   `worker_recovery_codes(code_hash)` unique, `(worker_id, revoked_at)`.
-   `hardware_profiles(worker_id, observed_at DESC)`.
-   `models(model_key, revision)` unique.
-   `model_shards(model_id, shard_key)` unique.
-   `inference_jobs(status, priority, created_at)`.
-   `job_assignments(worker_id, status, lease_expires_at)`.
-   `job_metrics(job_id, observed_at)`.
-   `credit_transactions(account_id, created_at DESC)`.

## 4. Integrity rules

-   Use foreign keys and check constraints for enumerated states.
-   Use transactions for credit settlement.
-   Use idempotency keys for job completion and accounting.
-   Enforce one active reservation per worker where MVP policy requires
    it.
-   Never trust a client-supplied credit amount.
-   Reconcile account balances against the transaction ledger
    periodically.

## 5. Redis keys (ephemeral)

Examples: - `worker:heartbeat:{workerId}` -
`worker:capacity:{workerId}` - `lease:{assignmentId}` -
`scheduler:region:{region}` - `job:cancel:{jobId}`

Use TTLs. Redis loss must not corrupt durable accounting or model
metadata.

## 6. Migration strategy

Use versioned SQL migrations. Test migrations against production-like
data. Avoid storing all structured fields in JSONB: use typed columns
for fields used in filtering, indexing, constraints, or accounting.
