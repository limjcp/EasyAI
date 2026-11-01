# OpenCompute AI --- Network Protocol Specification

**Status:** Draft v0.1\
**Transport direction:** Outbound-first worker connectivity

## 1. Protocol layers

  Use                  Protocol
  -------------------- ---------------------------------
  Public user API      HTTPS
  Token streaming      Server-Sent Events
  Worker control       gRPC over TLS
  Peer data plane      QUIC via libp2p
  Peer discovery       libp2p rendezvous/bootstrap
  NAT traversal        Hole punching and circuit relay
  Event distribution   NATS, when required
  Message schema       Protocol Buffers

## 2. Identity

Each worker receives a device identity during enrollment. Use
short-lived credentials for sessions and task-scoped authorization for
peer connections.

A worker identity must be revocable. Do not embed long-lived global
secrets in the desktop binary. Store private keys using OS-protected
facilities where available.

Peer connections must authenticate both sides and verify that the peer
is authorized for the specific job and execution plan.

## 3. Control-plane RPCs

Initial RPC set: - `RegisterWorker` - `RefreshWorkerSession` -
`Heartbeat` - `UpdateCapabilities` - `RequestAssignment` -
`AcceptAssignment` - `RejectAssignment` - `ReportStageReady` -
`ReportTaskMetrics` - `ReportTaskFailure` - `ReleaseAssignment` -
`RevokeWorker`

All RPCs require schema versioning, request IDs, deadlines,
authentication, and structured error codes.

## 4. Peer data-plane messages

Define protobuf messages for: - `PeerHello` - `ExecutionAssignment` -
`StageReady` - `ActivationHeader` - `ActivationChunk` - `StageResult` -
`CancelJob` - `PeerHealth` - `ProtocolError`

Tensor metadata must be explicit: dtype, shape, layout, byte count,
sequence number, stage index, and encoding. Enforce maximum tensor
dimensions and payload sizes before allocating memory.

## 5. Example protobuf sketch

``` protobuf
syntax = "proto3";
package opencompute.v1;

message WorkerRegistration {
  string node_id = 1;
  string protocol_version = 2;
  bytes hardware_profile = 3;
}

message ExecutionAssignment {
  string job_id = 1;
  string plan_id = 2;
  string model_id = 3;
  string shard_id = 4;
  uint32 stage_index = 5;
  int64 expires_at_unix_ms = 6;
}

message ActivationHeader {
  string job_id = 1;
  string plan_id = 2;
  uint64 sequence_number = 3;
  uint32 stage_index = 4;
  string dtype = 5;
  repeated uint64 shape = 6;
  uint64 payload_bytes = 7;
  string encoding = 8;
  bytes checksum = 9;
}

message ActivationChunk {
  string job_id = 1;
  uint64 sequence_number = 2;
  uint32 chunk_index = 3;
  bytes payload = 4;
}

message WorkerHeartbeat {
  string node_id = 1;
  uint64 available_ram_mb = 2;
  uint64 available_vram_mb = 3;
  float gpu_utilization = 4;
  float temperature_c = 5;
}
```

This is a sketch, not a final wire contract. Avoid opaque
`bytes hardware_profile` in the production schema; define typed fields
and compatibility rules.

## 6. Reliability semantics

-   Every message carries a correlation/request ID.
-   Assignments are leases with expiration.
-   Results are idempotent by job, assignment, stage, and sequence.
-   Duplicate results are rejected or ignored safely.
-   Cancellation propagates to all stages.
-   Per-message and per-job deadlines are mandatory.
-   Retries use bounded exponential backoff with jitter.
-   A worker must reject expired assignments.

## 7. NAT traversal

Workers establish outbound connections to bootstrap/control services.
Attempt direct peer connectivity using supported hole-punching. If it
fails, route through a controlled relay. Do not require contributors to
open inbound firewall ports.

Relay bandwidth can become expensive. Track relay bytes and prioritize
direct connections where possible.

## 8. Security requirements

-   TLS 1.3 for API/control traffic.
-   QUIC encryption for peer traffic.
-   Mutual peer authentication.
-   Task-scoped authorization.
-   Signed manifests and assignments.
-   Strict parser limits.
-   No arbitrary object deserialization.
-   No remote shell or arbitrary code payloads.
-   Rate limiting and abuse controls.
-   Protocol downgrade protection.
-   Secret redaction in logs.

## 9. Compatibility

Use semantic protocol versions and explicit capability negotiation. A
worker may join only if its protocol, runtime, model architecture,
quantization, and backend are compatible with the assigned execution
plan.

## 10. References

-   libp2p: https://libp2p.io/
-   libp2p hole punching: https://docs.libp2p.io/concepts/hole-punching/
-   Protocol Buffers: https://protobuf.dev/
-   QUIC: https://www.rfc-editor.org/rfc/rfc9000
