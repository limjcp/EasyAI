# OpenCompute AI --- Implementation Roadmap

**Status:** Draft v0.1\
**Planning assumption:** Small experienced team; solo development will
take longer.

## 1. Delivery strategy

Build a working distributed inference engine before the marketplace,
browser extension, credits, or public launch. The first milestone is a
three-computer LAN proof of concept for one specific 27B model.

## 2. Milestone 0 --- Decisions and model selection

Tasks: - Select an open-weight 27B-class model with suitable license. -
Pin exact model revision and tokenizer. - Confirm architecture and
quantization support. - Measure single-machine reference output and
performance. - Define supported OS and GPU backend for MVP. - Define
initial context and generation limits.

Exit criteria: - Model can run on a trusted reference machine. - License
permits intended use and distribution. - Model memory requirements are
measured.

## 3. Milestone 1 --- LAN inference proof of concept

Tasks: - Implement model manifest and shard hashing. - Build fixed layer
partitioner. - Implement stage runtime and activation tensor contract. -
Transfer activations between two workers. - Extend to three workers. -
Implement prefill, decode, KV cache ownership, sampling, and
cancellation. - Compare output with single-node reference.

Exit criteria: - Three independent LAN machines generate a complete
response. - Peak memory and tokens/sec are recorded. - Results are
reproducible with pinned builds and model revision.

## 4. Milestone 2 --- Native worker

Tasks: - Tauri 2 user interface. - Rust supervisor. - Hardware
profiling. - Local resource policy. - Model shard cache and
verification. - Runtime process isolation. - Pause, stop, and uninstall
flows. - Structured logs and diagnostics.

Exit criteria: - Contributor can install, enroll, set limits,
contribute, pause, and revoke. - Server cannot override local resource
ceilings.

## 5. Milestone 3 --- Control plane and scheduler

Tasks: - User and worker identity. - Worker registry and heartbeats. -
Model registry. - Fixed execution plan registry. - Capability
filtering. - Resource reservations and leases. - Job state machine. -
Basic metrics and admin dashboard.

Exit criteria: - Scheduler reliably assigns compatible LAN workers. -
Expired leases and disconnected workers are cleaned up. - Duplicate
events do not duplicate accounting.

## 6. Milestone 4 --- WAN networking

Tasks: - libp2p peer identity and discovery. - QUIC peer transport. -
Hole punching. - Relay fallback. - Task-scoped peer authorization. -
Network measurement and regional grouping. - Bandwidth and latency
limits.

Exit criteria: - Workers on separate home networks can connect without
router configuration. - Direct and relay paths are observable. - WAN
performance is benchmarked under realistic latency and packet loss.

## 7. Milestone 5 --- Gateway and user experience

Tasks: - OpenAI-compatible API. - SSE streaming. - API keys and
quotas. - Model listing. - Web chat playground. - Usage dashboard. -
Request cancellation and timeouts.

Exit criteria: - User can submit a prompt and receive streamed output
through the public API. - API errors and worker failures return
documented responses.

## 8. Milestone 6 --- Reliability and security

Tasks: - Worker disconnect detection. - Bounded retries and request
restart. - Protocol fuzzing. - Resource exhaustion tests. - Signed
worker updates. - Signed model manifests. - Abuse prevention and
revocation. - Privacy review and documentation. - Independent security
review.

Exit criteria: - Public beta security gates in SECURITY_MODEL.md are
met. - No arbitrary code execution interface exists. - Contributor
controls are verified on supported platforms.

## 9. Milestone 7 --- Credits and public beta

Tasks: - Append-only credit ledger. - Verified work accounting. -
Contributor reputation. - Usage credit reservations and settlement. -
Public network status. - Support and incident response. - Terms, privacy
policy, acceptable use policy, and model license notices.

Exit criteria: - Credit transactions are auditable and idempotent. -
Fraud and abuse controls are operational. - Public beta has documented
limitations and support process.

## 10. Suggested first 10 engineering tickets

1.  Choose and pin the 27B model and license.
2.  Create model manifest schema.
3.  Build a single-node baseline benchmark.
4.  Implement model layer partitioning for the chosen architecture.
5.  Implement stage-to-stage tensor transfer over LAN.
6.  Implement multi-stage prefill.
7.  Implement autoregressive decode and per-stage KV cache.
8.  Add deterministic test prompts and output comparison.
9.  Add worker disconnect and request restart behavior.
10. Publish benchmark report and architecture decision record.

## 11. Project risks and mitigations

  -----------------------------------------------------------------------
  Risk                                Mitigation
  ----------------------------------- -----------------------------------
  Model architecture complexity       Start with one exact model and
                                      fixed plan

  WAN latency destroys decode speed   LAN-first, regional grouping,
                                      benchmark before scale

  GPU backend fragmentation           Support one backend/platform first

  Contributor disconnects             Leases, bounded retries, restart

  Model distribution cost             Content-addressed cache and
                                      regional mirrors

  Worker cheating                     Treat results as untrusted; staged
                                      verification

  Scope creep                         Defer credits, browser worker,
                                      tensor parallelism

  Security exposure                   No public execution before threat
                                      review
  -----------------------------------------------------------------------

## 12. Definition of MVP

The MVP is complete when: - Three LAN computers jointly run the chosen
27B model. - A Windows worker can enroll and execute a stage. - The
control plane assigns and monitors jobs. - The public API streams a
response. - Worker loss is handled safely by restart or clear failure. -
Contributor limits and model integrity checks work. - Security and
privacy limitations are documented.

A public internet beta is a later release gate, not synonymous with the
LAN proof of concept.
