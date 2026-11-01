# OpenCompute AI --- Scheduler Design

**Status:** Draft v0.1

## 1. Responsibilities

The scheduler selects compatible workers, constructs an execution plan,
reserves resources, starts jobs, monitors progress, and handles
failures. It must optimize end-to-end request latency and reliability
rather than maximizing raw aggregate GPU count.

## 2. Inputs

For each inference request: - Model ID and immutable model revision. -
Context length and generation limit. - User priority and quota. -
Deadline and cancellation token. - Required architecture, quantization,
and runtime capabilities.

For each worker: - Verified software compatibility. - Reported hardware
capability and recent benchmark. - Available memory under contributor
limits. - Current load and active reservations. - Recent RTT and
bandwidth to candidate peers. - Reliability score and failure history. -
Region and relay/direct-connect status.

## 3. Eligibility filters

Reject a worker if: - Session is expired or revoked. -
Runtime/model/backend is incompatible. - Memory budget is insufficient
after safety margin. - Contributor has paused or disabled
contribution. - Worker is overloaded or thermally constrained. -
Required network path cannot meet configured limits. - Worker has
exceeded abuse or failure thresholds.

Do not use a weighted score to compensate for a hard eligibility
failure.

## 4. Plan construction

1.  Load signed model manifest.
2.  Estimate weight, buffer, and KV-cache memory by stage.
3.  Query eligible workers.
4.  Generate candidate contiguous layer partitions.
5.  Estimate stage compute time from benchmark data.
6.  Estimate inter-stage transfer and queue time.
7.  Penalize unreliable peers and relay-heavy paths.
8.  Select a plan minimizing predicted end-to-end latency subject to
    memory and reliability constraints.
9.  Reserve workers using expiring leases.
10. Require all workers to acknowledge readiness before starting.

## 5. Scoring

Use hard constraints first. Then rank candidate plans with an estimated
cost function:

`plan_cost = predicted_compute_time + predicted_transfer_time + queue_delay + reliability_penalty + relay_cost`

A normalized worker score can be useful for candidate ranking, but the
scheduler should evaluate the whole pipeline. A fast worker paired with
a very slow network neighbor may produce a worse plan than a balanced
group.

## 6. Reservations and leases

-   Reservations are atomic and time-limited.
-   Worker acceptance must be explicit.
-   Lease renewal requires healthy heartbeat and progress.
-   Expired reservations are released.
-   A worker cannot execute a job after lease expiry.
-   A job has an overall deadline and bounded retries.

Use Redis for ephemeral lease state and PostgreSQL for durable job
history.

## 7. Job state machine

`QUEUED → PLANNING → RESERVING → PREPARING → RUNNING → COMPLETED`

Failure paths: - `PLANNING → FAILED` - `RESERVING → REPLANNING` -
`PREPARING → REPLANNING` - `RUNNING → RECOVERING → REPLANNING` - Any
nonterminal state → `CANCELLED` or `EXPIRED`

Every transition should be auditable and idempotent.

## 8. Failure handling

MVP: - Detect missed heartbeats and task deadlines. - Cancel remaining
stages. - Release leases. - Rebuild a plan with replacement workers. -
Restart request from prompt if cache state is unavailable. - Apply
bounded retry count and return a clear error if exhausted.

Later: - Checkpoint stage cache. - Transfer KV cache securely. - Resume
from verified token boundary. - Keep redundant stage replicas for
high-priority workloads.

## 9. Fairness and marketplace policy

Separate scheduling priority from worker reputation. Do not let a
contributor buy privileged access to user data. Priority can reflect
user plan, queue age, and workload class, while worker selection remains
based on compatibility and measured performance.

Avoid starvation with queue aging and per-user quotas. Prevent Sybil
abuse with account/device controls and rate limits.

## 10. Observability

Track: - Queue wait time. - Plan construction time. - Worker reservation
success. - Time to first token. - Prefill and decode tokens/sec. -
Per-stage compute duration. - Peer RTT, throughput, retransmissions. -
Relay bytes. - Worker disconnects. - Retry and failure rates. -
Predicted versus actual plan performance.

## 11. MVP scheduler

Start with a deterministic scheduler: - One model. - Fixed validated
stage templates. - Memory eligibility filters. - LAN RTT/bandwidth
ranking. - One active job per worker group. - No dynamic cache
migration. - Restart on worker failure.

Do not introduce machine-learning-based scheduling until enough
trustworthy performance data exists.
