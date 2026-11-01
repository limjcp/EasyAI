# Pipeline-Parallel Worker Execution — Design

**Status:** draft, builder check complete, pending human approval
**Date:** 2026-11-01
**Follows:** `docs/superpowers/specs/2026-11-01-control-plane-design.md` (control plane + worker-executed jobs, shipped on master)
**Spike:** PROVEN on this box (RTX 5060 Ti, Windows) — see "Spike evidence" below. No new research needed before planning.

## Intent and why

Today a worker runs a whole model by itself (`BACKEND=canned|subprocess|ollama` in `apps/worker`). A 27B model does not fit one volunteer's VRAM, so the network can never serve it that way. The goal: split one model's layers across several workers so the network can serve models bigger than any single box — the core promise of the project. This is the "real model on many workers" milestone from the roadmap.

## Goals

- A chat completion for a model larger than one worker's VRAM runs end-to-end (register → schedule → stream → billed), with layers hosted on 2+ workers.
- The mechanism is llama.cpp's RPC layer offload: one **front worker** runs `llama-server`; N **RPC workers** run `ggml-rpc-server` and host layer subsets. The control plane assigns who hosts what.
- The existing single-worker path (`BACKEND=ollama`, canned, subprocess) keeps working untouched. Worker-executed mode stays opt-in behind `WORKER_EXECUTED_JOBS=true`.
- A killed or stalled RPC worker fails the stage the same way a dead single worker does today (stage deadline → replan/fail, credits released, no hang).

## Non-goals / anti-goals

- No custom tensor/activation transport. We use llama.cpp's RPC protocol as-is; we do not implement our own layer splitting.
- No training, no fine-tuning, no weight updates across workers. Inference only, weights are read-only blobs.
- No cross-model batching or data-parallel replica routing in this slice (a replica mode may follow as a separate small slice; the design must not preclude it).
- Anti-goal: a design where the front worker is a single point of trust for prompt content beyond what the protocol already requires — prompts already travel to the executing worker today; RPC workers receive activations/weights, and the design must state exactly what each role sees (see "What each role sees").

## Constraints

- Node >= 22, pnpm workspace (unchanged).
- Protocol version `'1.0'` — any wire change to worker↔server messages bumps the version gate in `workers/registry.ts`.
- Privacy: prompt/message content never in Postgres, logs, or traces (unchanged). New: document what RPC workers observe (activations, not raw prompts — verify and state).
- Workers are untrusted, heterogeneous Windows/Linux boxes behind NAT. No inbound connections to workers; workers dial out (control plane + front worker dial RPC workers? No — RPC workers must be reachable by the front worker. See open question: hole-punching/relay vs. front-worker-initiated mesh. The spike ran on loopback; multi-box connectivity is the biggest unknown and must be answered in the plan).
- Binaries are large (~500 MB CUDA build) and models are multi-GB. The design must say how a worker gets the right `llama-server`/`ggml-rpc-server` build and the right GGUF (operator-installed? control-plane-distributed with hash check?).

## Approaches considered

1. **llama.cpp RPC workers (CHOSEN).** Front worker spawns `llama-server --rpc <rpc-worker-addrs>`; RPC workers spawn `ggml-rpc-server -d CUDA0`. Scheduler assigns each RPC worker a layer range for a job (llama.cpp maps `--rpc` server order to layer ranges; verify exact mapping rule in plan). Worker gets a new `BACKEND=llamacpp` (front) and a new `rpc` role (backend). Proven by spike on real hardware.
2. **Custom activation-passing (REJECTED).** Full control over routing and fault tolerance, but reimplements ggml RPC: tensor serialization, per-layer graph scheduling, CUDA interop. Weeks of work to reach what the spike proved in an afternoon.
3. **Data-parallel replicas first (FALLBACK).** Each worker serves the whole small model; scheduler load-balances. Easy throughput win, already 80% shaped by the current code — but a 27B model still fits nowhere, so it does not advance the core goal. Keep as the fallback if RPC multi-box networking proves undeployable.

## The design (what the builder plans from)

### Roles

- **Front worker:** registered worker with `BACKEND=llamacpp`. On assignment accept, spawns `llama-server` with `--rpc` pointing at its assigned RPC workers, streams tokens back through the existing `/tokens` → `/complete` endpoints. Advertises `role: front` + VRAM + which model it fronts in capabilities/heartbeat.
- **RPC worker:** registered worker with `role: rpc`. On assignment, spawns `ggml-rpc-server -d <device>` and reports its listen address back (via a new control-plane-mediated handoff or direct front↔rpc rendezvous — plan decides; note NAT constraint). Hosts an assigned layer range; holds no prompt, no job state beyond the layer shard.
- A box can be both (as in the spike: one GPU served two RPC backends + the front). Role advertisement is per-worker-process, not per-box.

### Scheduler changes

- Model registry gains per-model layer count (from GGUF metadata at registration time).
- For a pipeline-parallel job, the scheduler reserves a front worker plus enough RPC workers whose summed free VRAM covers the model's offloaded layers (reuse the 1.15 memory-safety margin), then assigns each RPC worker a contiguous layer range. Ranges travel in the existing assignment payload (extend, don't break: `protocol_version` gate stays `'1.0'` only if the extension is optional; otherwise bump).
- **Group data model (builder-check resolution, my call):** one `job_assignments` row per participant — one front row plus one row per RPC worker — each moving through the existing ASSIGNED → ACCEPTED → RUNNING → COMPLETED/FAILED lifecycle on the existing worker routes (`/poll`, `/accept`, `/tokens`, `/complete`). No group-row or new tables; the job's stage is complete when all participant rows are terminal. A participant row stuck non-terminal still trips the existing per-row stage deadline.
- **Insufficient RPC capacity (user decision):** when a pipeline-parallel model is requested but eligible RPC capacity cannot cover its layers, the request fails cleanly with a no-capacity error (same shape as `402 INSUFFICIENT_CREDITS` / `503` no-worker errors — exact code in plan). No queueing, no silent fallback to a smaller model. Rationale: silent fallback bills for a model the user didn't ask for; queueing needs waitlist machinery that doesn't exist.
- Lease/heartbeat liveness already exists; an RPC worker that stops heartbeating fails the stage via the existing deadline path.

### Binary + weight distribution (plan must nail down)

- How the front/RPC worker obtains version-pinned llama.cpp builds (operator installs? download-on-first-use with SHA pin?).
- How GGUF shards reach RPC workers (full GGUF on every RPC worker, since llama.cpp RPC loads the model file on each backend and selects layers — VERIFY this in plan; the spike used a full local copy on each backend path. If full copies are required, state the disk requirement explicitly).
- Model identity: registry `model_key` → exact GGUF hash; workers refuse mismatched weights (fail-closed, same spirit as capability matching).

### Failure handling

- RPC worker dies mid-stage → front's generation stalls → stage deadline fires → existing replan/fail + credit release. No new timeout machinery; the signal seam from the ollama slice applies.
- **Replan unit (builder-check resolution, my call):** full group teardown + replan at `attempt + 1`. No hot-swapping a replacement RPC worker into a live stage — llama.cpp binds layers to backends at load, so a swap means reloading the world anyway. All participant rows are failed, credits released, and the scheduler reserves a fresh group.
- **Timeout budgets (builder-check resolution, my call):** pipeline-parallel stages do NOT use the flat 30 s single-worker stage deadline for load. Weight staging is multi-GB over volunteer links; the stage budget scales with staged weight bytes (base + per-byte allowance, exact formula in plan). Token streaming after load keeps existing deadline behavior.
- Front worker dies → same as a dead single worker today (existing kill-path behavior).
- Version skew between front and RPC llama.cpp builds → refuse at accept time (report build tag in capabilities; exact check in plan).

### What each role sees (privacy)

- Front worker: prompt (as today) + generated tokens.
- RPC worker: weight shards + intermediate activations for its layers. The plan must confirm no raw prompt tokens are reconstructible from activations in practice, and state the trust assumption explicitly. Postgres/logs carry nothing new (token counts only, as today).

### Earnings (builder-check resolution, my call)

- This slice: the front worker earns the job's credit payout exactly as a single worker does today. RPC workers earn nothing — no pay split, no side payments. Rationale: splitting payouts needs settlement machinery that doesn't exist; RPC participation before paid tiers is best-effort contribution. A pay-split milestone follows separately and must not be smuggled into this plan.

## Spike evidence (do not re-prove)

- `ggml-rpc-server` (upstream renamed `rpc-server` → `ggml-rpc-server`) with `-d CUDA0` exposes `CUDA0: RTX 5060 Ti (16283 MiB)` on :50052/:50053. Requires cublas64_12/cublasLt64_12/cudart64_12 DLLs co-located with the binary (Ollama's `cuda_v12` dir is a valid source); without them the CUDA backend fails to load silently.
- `llama-server -m lfm2.5-1.2b-q4km.gguf -ngl 99 --rpc 127.0.0.1:50052,127.0.0.1:50053` split 17 layers 0–5 / 6–11 / 12–16+output across RPC0/RPC1/local CUDA0 (verbose `-lv 5` load log), 222/218 MiB weights + 500 MiB KV cache per backend. Completion correct end-to-end; per-layer loopback TCP overhead explains CPU-like timings.
- Ollama cannot split a request across machines — this is why llama.cpp is required. The `BACKEND=ollama` path stays for single-box models.

## Left to the builder (plan must decide)

1. Front↔RPC rendezvous across NAT (relay through control plane? direct dial with operator port-forward?).
2. Exact `--rpc` server-order → layer-range mapping rule + how ranges are computed from VRAM reports.
3. Whether RPC backends need full GGUF copies (spike suggests yes — confirm) and distribution mechanism.
4. Binary pinning/distribution for `llama-server` / `ggml-rpc-server` builds.
5. Assignment payload extension shape + whether protocol version bumps.
6. Capability advertisement for `role`, build tag, layer capacity.
