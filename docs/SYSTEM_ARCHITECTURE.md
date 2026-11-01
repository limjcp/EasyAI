# OpenCompute AI --- System Architecture

**Status:** Draft v0.1\
**Target:** Public volunteer compute network for distributed LLM
inference\
**Initial workload:** One quantized 27B dense transformer model

## 1. Goals

OpenCompute AI allows contributors to voluntarily share GPU, CPU, and
memory resources, while AI users submit inference requests through a web
interface or OpenAI-compatible API.

The first release must prove distributed inference across multiple
independent computers. The platform must not assume that unrelated
machines form a single high-bandwidth GPU. Scheduling and model
partitioning must account for network latency, available memory, compute
throughput, reliability, and trust.

### In scope

-   Native worker application for Windows first, with Linux and macOS
    follow-ups.
-   Public user API and chat interface.
-   Central control plane for identity, registration, scheduling, model
    manifests, and accounting.
-   Distributed pipeline execution across worker nodes.
-   Secure outbound-first peer networking with relay fallback.
-   Contributor-controlled resource limits and immediate pause/stop.
-   One model architecture and one quantization profile for MVP.

### Out of scope for MVP

-   Arbitrary model architectures and arbitrary user-supplied models.
-   Tensor parallelism over high-latency public internet.
-   Cryptocurrency or transferable tokens.
-   Confidential-computing guarantees.
-   Browser extension as a primary inference worker.
-   Transparent recovery of every in-flight request after arbitrary
    worker failure.

## 2. Architectural principles

1.  **Centralized coordination, distributed execution.** The control
    plane is authoritative for identity, model versions, assignments,
    and accounting. Workers perform model computation.
2.  **Opt-in resource sharing.** Contributors set hard resource ceilings
    and can stop at any time.
3.  **No arbitrary remote code.** Workers execute signed, versioned
    inference tasks only.
4.  **Model-specific execution plans.** A model manifest defines
    architecture, tensor layouts, tokenizer, quantization, shard hashes,
    and supported runtime versions.
5.  **Fail closed.** Invalid manifests, unexpected tensor metadata,
    expired assignments, or failed authentication terminate the task.
6.  **Measure before optimizing.** LAN benchmarks precede
    public-internet deployment.
7.  **Separate products.** The inference runtime, worker supervisor,
    backend, and user interface have independent interfaces and release
    cycles.

## 3. Logical components

### User-facing

-   Web chat / playground.
-   API gateway with OpenAI-compatible `/v1/chat/completions` and
    `/v1/models`.
-   User authentication, API keys, quotas, and usage display.

### Control plane

-   Identity and API-key service.
-   Worker registry and session manager.
-   Hardware capability and benchmark registry.
-   Model registry and signed manifest service.
-   Scheduler and reservation manager.
-   Job lifecycle service.
-   Credit ledger.
-   Abuse detection and administrative controls.

### Data plane

-   Worker supervisor.
-   Hardware discovery and resource governor.
-   Model shard cache and verifier.
-   Inference executor.
-   Peer transport and relay client.
-   Metrics and heartbeat agent.

### Infrastructure

-   PostgreSQL for durable records.
-   Redis for ephemeral leases, heartbeat state, and scheduler caches.
-   Object storage/CDN for model shards and signed releases.
-   NATS or equivalent event bus when asynchronous event volume
    justifies it.
-   OpenTelemetry, Prometheus, and Grafana.

## 4. High-level request lifecycle

1.  User authenticates and submits a request.
2.  Gateway validates API key, model, limits, and request size.
3.  Gateway creates an inference job with a deadline and cancellation
    token.
4.  Scheduler finds a compatible execution plan and healthy workers.
5.  Workers reserve resources and confirm shard availability.
6.  Coordinator establishes or validates peer connections.
7.  Runtime initializes the pipeline and transfers prompt inputs.
8.  Pipeline executes prefill and autoregressive decode.
9.  Final worker streams generated token IDs or text events to the
    gateway.
10. Gateway streams the response to the user.
11. Job metrics are recorded; credits are settled only after validation.
12. Reservations and temporary state are released.

## 5. Deployment topology

For MVP, deploy a modular monolith control plane plus separate gateway
and worker processes. Avoid premature microservices.

-   `api-gateway`: public HTTPS endpoint.
-   `control-plane`: registration, scheduling, model metadata, jobs,
    accounting.
-   `postgres`: durable source of truth.
-   `redis`: ephemeral state and leases.
-   `object-storage`: immutable model artifacts and releases.
-   `bootstrap/relay`: peer discovery and relay services.
-   `worker`: contributor-side native process.

The API and control plane may share a codebase initially, but public API
traffic and worker-control traffic should have separate authentication
policies and rate limits.

## 6. Trust boundaries

-   User ↔ Gateway: untrusted internet client.
-   Worker ↔ Control plane: untrusted volunteer device.
-   Worker ↔ Worker: untrusted peer connection.
-   Control plane ↔ Object storage: privileged service identity.
-   Runtime ↔ Host OS: constrained native process with explicit resource
    limits.

Treat all worker reports, performance claims, and execution results as
untrusted until validated. A worker's self-reported GPU model is not
proof of its actual capability.

## 7. Availability and failure model

Assume workers can disappear without warning, provide incorrect results,
run modified clients, or have poor connectivity. The MVP may restart an
affected request instead of migrating KV cache. Scheduler leases must
expire automatically. A job must have an overall deadline, per-stage
timeout, cancellation propagation, and bounded retry count.

Do not promise exactly-once execution. Design job execution as
at-least-once with idempotent assignment identifiers and
duplicate-result rejection.

## 8. Non-functional requirements

-   Worker can pause immediately without losing contributor control.
-   No inbound router port forwarding required.
-   Model artifacts are hash-verified before loading.
-   API supports streaming and cancellation.
-   Scheduler never assigns a shard if estimated memory exceeds
    configured budget.
-   Every job and assignment has traceable IDs.
-   Logs avoid storing prompts by default.
-   Public beta has quotas, abuse controls, and documented privacy
    limitations.

## 9. MVP exit criteria

-   One supported 27B model completes inference on at least three LAN
    workers.
-   Model shards are verified against a signed manifest.
-   Worker loss is detected and the job is safely restarted or failed.
-   Public API streams a response.
-   Contributor limits are enforced by the worker, not merely suggested
    by the server.
-   Security review finds no arbitrary code execution path.
