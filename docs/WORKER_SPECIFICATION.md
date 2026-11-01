# OpenCompute AI --- Worker Specification

**Status:** Draft v0.1\
**Primary platform:** Windows x64\
**Future platforms:** Linux and macOS

## 1. Purpose

The worker is an opt-in native agent that contributes a bounded amount
of local compute to the network. The desktop UI is a control surface;
inference runs in a separate process so UI restarts do not corrupt the
worker.

## 2. Process architecture

-   `opencompute-ui`: Tauri 2 desktop interface.
-   `opencompute-supervisor`: Rust service/process controlling
    lifecycle, policy, networking, and updates.
-   `opencompute-runtime`: isolated native inference process.
-   Optional `opencompute-helper`: platform-specific hardware telemetry
    where necessary.

The supervisor starts the runtime with a narrowly scoped local IPC
channel. The runtime must not expose an unauthenticated network
listener.

## 3. Startup lifecycle

1.  Verify application signature and version.
2.  Load local contributor policy.
3.  Detect hardware and available resources.
4.  Display current limits and consent state.
5.  Authenticate to control plane.
6.  Register capabilities and software versions.
7.  Receive eligible model manifest and assignment.
8.  Verify manifest signature and shard hashes.
9.  Download missing artifacts with resumable transfers.
10. Reserve resources and launch runtime.
11. Send heartbeats and task metrics.
12. Release resources on completion, cancellation, pause, or shutdown.

## 4. Hardware profiling

Collect only what is needed for scheduling: - CPU vendor/model, logical
cores, supported instruction sets. - GPU vendor/model, driver, backend,
total and currently available VRAM. - System RAM total and available. -
OS and runtime versions. - Network RTT and measured upload/download
throughput. - Runtime benchmark score.

Treat hardware reports as claims, not proof. Avoid collecting serial
numbers, usernames, file paths, installed application lists, or
unrelated personal data.

## 5. Contributor policy

The UI must expose: - Enable/disable contribution. - Immediate pause. -
Idle-only mode. - CPU usage ceiling. - GPU usage ceiling where
enforceable. - Maximum RAM and VRAM budget. - Temperature ceiling where
supported. - Active hours/schedule. - Network upload/download limits. -
Model storage limit. - Uninstall and revoke-device flow.

A server assignment must never override local limits. If a requested
task exceeds policy, reject it locally.

## 6. Resource governor

The governor checks resource availability before loading a shard and
periodically during execution. It must reserve headroom for the OS,
desktop display, runtime buffers, and KV cache.

If temperature, memory pressure, battery state, or system load exceeds
configured thresholds: - Reduce work where safe. - Pause new
assignments. - Cancel active work if required to protect the host. -
Report a structured reason code.

Do not promise exact GPU utilization caps across all vendors; document
which controls are best-effort versus enforceable.

## 7. Model cache

-   Content-addressed paths keyed by SHA-256.
-   Atomic download to temporary files, then verify and rename.
-   Quota and eviction policy.
-   Never load an unverified shard.
-   Do not execute code from model files.
-   Respect model license and redistribution conditions.
-   Provide clear storage usage and deletion controls.

## 8. Networking

-   Outbound authenticated connection to control plane.
-   Peer transport through QUIC/libp2p.
-   Relay fallback when direct peer connection fails.
-   Short-lived task-scoped credentials.
-   Strict message size and rate limits.
-   No inbound router port forwarding requirement.
-   No arbitrary remote shell, file browsing, or command execution.

## 9. Updates and supply chain

-   Signed installers and updates.
-   Signed release metadata.
-   Version pinning and rollback protection.
-   Staged rollout and kill switch.
-   Reproducible build efforts where practical.
-   Dependency and vulnerability scanning.
-   Runtime and model manifest compatibility checks.

## 10. Telemetry and privacy

Default telemetry should be operational and minimal: node pseudonymous
ID, software version, hardware capability class, task metrics, resource
use, and error codes.

Do not log prompts, generated content, local file names, or unrelated
host activity by default. Provide an understandable privacy notice and
opt-out controls.

## 11. Worker state machine

`STOPPED → STARTING → REGISTERING → IDLE → RESERVED → LOADING → EXECUTING → IDLE`

Additional transitions: - Any active state → `PAUSING` → `PAUSED`. - Any
state → `ERROR` with bounded recovery. - `PAUSED` → `IDLE` only after
explicit resume. - `STOPPED` must release credentials and reservations.

## 12. MVP acceptance criteria

-   Windows installer and signed update path.
-   Accurate basic hardware profile.
-   User-configurable hard memory limits.
-   Pause/stop works promptly.
-   Shards verified before load.
-   Worker can execute one assigned stage on LAN.
-   No arbitrary command execution interface.
-   Clear logs and diagnostic export with secrets redacted.
