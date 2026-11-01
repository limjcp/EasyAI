# OpenCompute AI --- Distributed Inference Specification

**Status:** Draft v0.1\
**Initial strategy:** Pipeline parallelism\
**Initial model scope:** One dense transformer architecture, one
quantization profile

## 1. Objective

Execute a single model across multiple machines by assigning contiguous
transformer layer ranges to workers. The system must explicitly handle
embeddings, normalization, positional encoding, attention, KV cache,
output head, sampling, and model-specific tensor layouts.

Equal layer counts do not necessarily imply equal memory or compute
cost. Partitioning must be generated from model metadata and benchmark
measurements.

## 2. Execution strategies

### Pipeline parallelism --- MVP

Each worker owns a contiguous group of layers. Activations move between
adjacent workers. This minimizes cross-worker synchronization compared
with tensor parallelism, but autoregressive decode still traverses the
pipeline for every token.

### Replication --- later

Multiple independent copies or pipelines serve separate requests. This
is often the best way to increase throughput once a model fits across a
worker group.

### Tensor parallelism --- later

Splits matrix operations across devices. Usually requires frequent
synchronization and high-bandwidth, low-latency links. Do not make
public-internet tensor parallelism an MVP requirement.

## 3. Model manifest

The manifest must be versioned, signed, immutable, and
architecture-aware. It should include: - Model identifier and exact
upstream revision. - License and redistribution terms. - Architecture
identifier and runtime compatibility. - Tokenizer files and hashes. -
Quantization format and tensor data types. - Total parameter count and
model configuration. - Layer count and special components. - Tensor
names, shapes, layouts, and shard ownership. - Per-shard SHA-256 hashes
and byte sizes. - Supported context lengths and tested KV-cache
formats. - Required runtime build and kernel capabilities.

Never infer layer count or shard boundaries from a generic "27B" label.

## 4. Partitioning

A partition planner estimates per-worker: - Weight memory. - Runtime and
temporary buffers. - KV-cache memory. - Activation buffers. - GPU
display/system headroom. - CPU RAM and pinned-memory requirements.

A worker is eligible only if the estimated peak fits within the
contributor's configured budget with a safety margin. The planner should
consider measured token throughput and adjacent-worker network cost, not
just nominal VRAM.

For the first prototype, use fixed, manually validated layer ranges. Add
dynamic partitioning only after reliable profiling exists.

## 5. Prefill and decode

### Prefill

The prompt is tokenized once by a trusted, version-matched tokenizer.
The initial implementation may process prompt tokens in bounded chunks
to control activation size and memory use. Each stage executes its
assigned layers and forwards the resulting activation tensor.

### Decode

For each next token: 1. First stage receives the current token embedding
and its local cache state. 2. Each stage runs its assigned layers,
updating its KV cache. 3. Final stage computes logits. 4. A trusted
sampler selects the next token. 5. The token is fed back into the next
decode iteration.

The implementation must define where sampling occurs, how stop sequences
are handled, and whether token IDs or sampled text are returned to the
gateway.

## 6. KV cache

KV cache is model- and implementation-specific. It is not
interchangeable generic memory. Each layer-owning worker maintains cache
entries for active request IDs and sequence positions.

Requirements: - Per-request cache quotas. - Explicit context and token
limits. - TTL and cleanup on cancellation or disconnect. - No cache
reuse across users unless explicitly and safely designed. - Versioned
cache format. - Bounded cache migration only in a later phase.

For MVP, if a worker fails and its cache is lost, restart the request or
fail it cleanly. Do not claim seamless resume.

## 7. Activation transport

Activation messages must include: - Job ID and execution-plan ID. -
Sequence number and stage index. - Tensor dtype, shape, layout, and byte
length. - Compression/encoding identifier. - Deadline and cancellation
context. - Integrity checksum.

Use bounded message sizes and streaming/chunking where needed. Reject
tensors that do not match the signed execution plan. Never deserialize
arbitrary Python objects or executable payloads.

Use QUIC streams for peer data transport. Benchmark raw transfer,
serialization, compression, and end-to-end token latency separately.

## 8. Runtime choices

Prototype: - Python and PyTorch for architecture experimentation and
correctness. - Hugging Face model definitions where compatible. -
Explicitly implemented stage boundaries and tensor contracts.

Production direction: - Native C++/Rust supervisor and inference
runtime. - Backend-specific kernels (CUDA, Vulkan, Metal, and CPU where
supported). - A stable FFI boundary between worker supervisor and
inference engine.

Do not assume llama.cpp RPC is production-ready for public untrusted
nodes. It can be used for controlled experiments only after reviewing
its limitations.

## 9. Correctness and verification

-   Validate manifest signatures and all shard hashes.
-   Validate tensor shapes, dtypes, sequence numbers, and stage
    ownership.
-   Compare deterministic outputs against a trusted single-node
    reference within defined numerical tolerances.
-   Use sampled redundant execution for selected tasks after MVP.
-   Track worker-specific error rates and anomalous performance.
-   Never treat self-reported hardware as proof of computation.

Redundant agreement is not cryptographic proof: colluding workers can
return matching incorrect results. Strong verification is an ongoing
research problem.

## 10. Benchmark plan

Record: - Prompt length and generated token count. - Prefill
tokens/sec. - Decode tokens/sec. - Time to first token. - Per-stage
execution time. - Inter-worker RTT and throughput. - Activation bytes
per token. - Peak VRAM and RAM. - Worker idle/queue time. - Failure and
retry rate.

Benchmark 1, 2, 3, and 4 workers on LAN first. Then test controlled WAN
links with injected latency, packet loss, and bandwidth limits.

## 11. MVP constraints

-   One model architecture.
-   One quantization format.
-   Fixed validated partitions.
-   LAN-first.
-   One active request per worker group initially.
-   Bounded context length.
-   Restart on worker failure.
-   No public untrusted inference until isolation, protocol validation,
    and security review are complete.
