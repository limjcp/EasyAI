# Native Worker App Implementation Design

**Status:** Builder check complete — pending human approval.
**Date:** 2026-11-01

## 1. Intent and why

OpenCompute AI is a volunteer-compute network. The network is useless
without volunteers, and volunteers need something to download, install,
and trust — not a git checkout plus terminal commands. Today's worker
(`apps/worker`) is a developer-run Node process. This slice turns it
into a real Windows desktop app: installer, tray/desk UI, contributor
limits, one-click enroll, pause, and revoke.

Authority: `docs/WORKER_SPECIFICATION.md` (Draft v0.1) — the app must
honor its process model (UI is a control surface; inference runs
separate), contributor policy (§5), state machine (§11), and MVP
acceptance criteria (§12).

## 2. Goals, non-goals, anti-goals

**Goals:**
- A volunteer can install the app on Windows x64, enroll a device,
  set contribution limits, contribute compute, pause, and revoke —
  without touching a terminal.
- Inference keeps running in a separate process so UI restarts do not
  corrupt work (spec §1).
- Every line of proven protocol code in `apps/worker` is reused
  untouched: register → heartbeat → poll/accept → tokens → complete,
  front/rpc roles, promptHold, all backends.
- Windows installer (NSIS via Tauri bundler).

**Non-goals (this slice):**
- Full Rust supervisor rewrite (`opencompute-supervisor` as a
  standalone service). Lifecycle supervision lives in the Tauri core
  minimally (spawn, monitor, kill, restart-with-backoff).
- Signed updates / staged rollout / kill switch (spec §9). The
  installer ships unsigned in this slice; auto-update is a documented
  follow-up (see §8).
- QUIC/libp2p peer transport and relay (spec §8). Workers talk to the
  control plane over the existing HTTPS protocol; peer transport
  arrives with the WAN slice.
- Linux/macOS builds. Windows x64 only, per spec (primary platform).

**Anti-goals:**
- Rewriting `apps/worker` in Rust for no behavioral gain.
- A server assignment overriding local limits — local policy always
  wins (spec §5); the app rejects over-limit assignments locally.
- Collecting anything beyond scheduling claims (no serials,
  usernames, file paths — spec §4).

## 3. Constraints

- Existing worker contract is frozen: `runWorker(config, backend?,
  client?, options?)`, `WorkerClient` with `x-protocol-version: 1.0`,
  backends Canned/Subprocess/Ollama/llama.cpp-server/rpc. The app
  launches and configures this code; it does not fork it.
- TypeScript stack stays. New Rust is limited to Tauri core commands
  (window/tray/autostart/spawn); no application logic in Rust.
- Protocol stays `1.0` with optional fields (pipeline-parallel
  ruling). The app advertises `role`/`backend`/VRAM from local
  hardware profile + user limits.
- Tests run per-package via `pnpm --filter <pkg> exec vitest run`;
  DB-backed tests need
  `DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai`.

## 4. Approaches considered

**A. Full spec build (Tauri UI + Rust supervisor + isolated runtime
in Rust).** Faithful to spec §2's three-binary picture. Rejected:
rebuilds working protocol/lifecycle code in a second language, needs
the most new code, longest path to a downloadable app.

**B. Tauri UI shell + existing Node worker as the supervised sidecar
(CHOSEN).** The Tauri app is UI + minimal supervision; `apps/worker`
ships as a bundled sidecar binary and runs as a child process. Honors
"UI is a control surface; inference runs separate" with zero protocol
reimplementation. Medium work, fastest real app.

**C. Installable headless worker (executable + installer + tray,
no UI).** Fastest download, but ships no control surface — half the
point of a volunteer app — and defers every spec §5 UI requirement.

B was chosen because it reuses all tested code behind the same
process boundary the spec wants, and the sidecar boundary is exactly
where a future full-Rust runtime would slot in.

## 5. Design (decided)

### 5.1 Components

- `opencompute-ui` (new Tauri 2 app, `apps/worker-ui/`): window +
  system tray, contributor policy screen, status screen (state
  machine position, current job, earnings), enroll flow (paste
  operator enroll token → device keypair generated, stored in OS
  user dir), diagnostics export (logs, secrets redacted — spec
  §12).
- Sidecar `easyai-worker` (existing `apps/worker`, packaged): spawned
  by the Tauri core as a child process with env config; stdout log
  captured to per-launch log file. Killed on pause/stop/uninstall;
  restarted with backoff on unexpected exit (bounded: 5 tries, then
  `ERROR` state per spec §11).
- Packaging: Tauri bundler, NSIS target, single `EasyAI-Setup.exe`.
  The sidecar ships as a Tauri `externalBin` (platform-tagged
  `easyai-worker-x86_64-pc-windows-msvc.exe`), built from
  `apps/worker` via a single-file bundle step (see §8, open).

### 5.2 UI ↔ sidecar contract (my call)

Verified against code (builder-check Q2): `apps/worker/src/index.ts`
already exposes a runnable entrypoint (`main()` when executed as a
script), full env-var configuration (`apps/worker/src/config.ts`:
`CONTROL_PLANE_URL`, `ENROLL_TOKEN`, `WORKER_ROLE`, `WORKER_MODELS`,
`WORKER_VRAM_MB`, backend vars, `DEVICE_KEY_PATH`), graceful
SIGINT/SIGTERM shutdown, and a local assignment-reject path
(`client.reject` / `rejectSafely`). No wrapper CLI is needed —
packaging only.

- Launch: Tauri core spawns sidecar with env (`CONTROL_PLANE_URL`,
  `ENROLL_TOKEN` on first enroll only, `WORKER_ROLE`,
  `WORKER_MODELS`, `WORKER_VRAM_MB`, backend vars, `DEVICE_KEY_PATH`
  pointing at the app data dir) plus a per-launch
  `SIDECAR_STATUS_TOKEN`.
- Status: sidecar exposes its existing state only to the control
  plane; for the UI it serves a localhost HTTP status endpoint
  (`127.0.0.1`, ephemeral port chosen at spawn, bearer
  `SIDECAR_STATUS_TOKEN`) returning `{ state, jobId?, model?,
  tokensSoFar?, uptimeMs }`. No unauthenticated listener (spec §2):
  token required, loopback only, dies with the process.
- Control: pause = core kills sidecar (graceful SIGTERM-equivalent
  first, 5s grace, then kill) and stops spawning; resume = spawn
  again. Limits = env/config rewrite + respawn. Uninstall/revoke =
  kill + delete device key + stop heartbeats; the server already
  expires stale workers and rejects revoked ones (middleware +
  `revokedAt`). A `POST /v1/workers/revoke-self` endpoint (immediate
  server-side deauthorization) is a plan item, not assumed to exist.

### 5.8 Settled details (from builder check — my calls)

- **Device keys (Q3):** unchanged from today — Ed25519
  (`generateKeyPairSync`), JSON file at `DEVICE_KEY_PATH` in the app
  data dir, written with `0600` permissions; only the public key
  ever leaves the device (`client.ts`). Enroll reuses the existing
  operator-token flow.
- **Backends out of the box (Q4):** the installer bundles NO
  inference engines (existing backends already assume
  operator-installed `llama-server` / `ggml-rpc-server` binaries).
  Default real backend is Ollama as an external prerequisite — the
  UI checks reachability of `OLLAMA_HOST` and guides install;
  Canned is built in for self-test; llamacpp/rpc accept
  operator-supplied binary paths.
- **Weight trust (Q5):** manifests are already Ed25519-signed and
  verified against `TRUSTED_MANIFEST_PUBKEY` (`registry.ts`
  `verifyAndParse`). `modelCache.ts` verifies SHA-256 against hashes
  in that already-trusted manifest (fetched over the authenticated
  control-plane channel); download URLs come from the manifest. No
  new PKI this slice.
- **Policy semantics (Q6):** idle-only defaults OFF (opt-in); idle
  on Windows = no keyboard/mouse input for N minutes (builder's
  choice of API). Pause and active-hours-end behave identically:
  stop polling, let the current stage finish within a bounded
  grace (its stage budget), then kill. Hard-enforced: VRAM budget,
  spawn windows, kill-on-pause. Best-effort (labeled as such in
  the UI): CPU/GPU utilization %, temperature.
- **Install scope (Q7):** per-user NSIS, no admin rights; no
  autostart by default (opt-in checkbox); data dir
  `%APPDATA%/EasyAI` (device key, `policy.json`, cache, logs).
  Uninstall always removes credentials; cached weights are offered
  (default: remove).
- **Status screen figures (Q8):** no worker-earnings endpoint
  exists, so the UI shows local contribution counters (jobs
  completed, tokens produced, served via the sidecar status
  endpoint) labeled as contributions — never as credits. Money
  display waits for the credits slice.

### 5.3 Hardware profile (new module, `apps/worker/src/profile.ts`)

Collected at enroll + on change, sent as capability claims
(register/heartbeat): CPU vendor/model, logical cores (Node `os`);
GPU model/driver/VRAM total+free (shell out to `nvidia-smi` where
present, AMD/Intel best-effort `unknown` — my call: NVIDIA-first,
document the rest as best-effort per spec §6); system RAM total/free
(Node `os`); OS + runtime versions; no RTT/throughput measurement
this slice (deferred — needs a measurement endpoint; my call).

### 5.4 Policy → worker config mapping (my call)

UI policy screen writes `policy.json` in app data dir; the core
translates it to sidecar env on every spawn: enable/disable =
spawn-or-not; VRAM budget → `WORKER_VRAM_MB`; model storage limit →
model-cache quota (§5.5); active hours/idle-only → core refuses to
spawn outside the window; temperature ceiling → best-effort, read
where drivers expose it, else hidden from UI with a note. Over-limit
assignment → sidecar's existing reject path (server never overrides).

### 5.5 Model cache (new module, `apps/worker/src/modelCache.ts`)

Content-addressed dir under app data (`sha256/<hex>`), atomic
download (temp file → hash verify → rename), quota + LRU eviction,
never load unverified (spec §7). Serves GGUF weights for the
llama.cpp-server backend; Ollama keeps its own store (out of scope).

### 5.6 State machine mapping (my call)

Spec §11 maps onto {UI state, sidecar spawned?}: `STOPPED` (not
enrolled or disabled), `STARTING` (spawning), `REGISTERING`
(enroll/first heartbeat), `IDLE`/`RESERVED`/`LOADING`/`EXECUTING`
(from sidecar status endpoint), `PAUSING`→`PAUSED` (kill requested →
killed, stays until explicit resume), `ERROR` (spawn failures,
sidecar exit non-zero after backoff exhausted).

### 5.7 Visual design

UI layout, hierarchy, and tray flows are @designer's domain at plan
time; this doc fixes only the screens that must exist: enroll,
policy/limits, status, diagnostics export. Copy in the UI gets a
review pass before merge (designer agent is weak at copy).

## 6. What's left to the builder (plan time)

- Tauri 2 scaffold details, `externalBin` wiring, NSIS config.
- Exact tray menu + window contents (with @designer).
- The single-file sidecar bundle step (pkg/nexe/Bun-sea — builder's
  choice, must preserve Node 20+ runtime behavior of `apps/worker`).
- nvidia-smi parsing edge cases (no GPU, multiple GPUs — first
  discrete GPU wins; my call).
- Diagnostics export format (JSON bundle; my call).

## 7. Test plan (for the implementation plan)

- Profile unit tests with fixture `nvidia-smi` outputs (present,
  absent, multi-GPU).
- Policy→env translation table tests.
- Cache tests: verify-before-load, quota eviction, corrupt file
  rejected.
- Sidecar lifecycle tests with a stub executable (spawn, status
  token auth, graceful kill, backoff bound).
- E2E: packaged sidecar enrolls against dev control plane and
  completes a canned job; pause/resume round-trip.

## 8. Open items / deviations from spec (my calls)

1. Installer ships **unsigned**; signed updates + kill switch are
   the next slice (needs cert + release infra). Deviation from §12
   "signed update path", documented here.
2. No peer transport yet — control-plane HTTPS only.
3. No RTT/throughput measurement yet.
4. AMD/Intel GPU telemetry best-effort (`unknown` allowed).

---
*Builder check: pending. Human approval: pending.*
