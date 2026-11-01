# @easyai/worker-ui

EasyAI Worker desktop app (native worker app plan, Tasks 4–5): a Tauri 2 shell
around the existing Node worker, which ships as a supervised sidecar.

The Rust core in `src-tauri/core/` is deliberately Tauri-free so its lifecycle
tests run headless. The shell in `src-tauri/src/lib.rs` only adds commands,
tray wiring, and dev-vs-bundled sidecar resolution. The frontend (`src/`) is
vanilla TypeScript with four screens: Enroll, Limits, Status, Diagnostics.

## Prerequisites

- Node.js 22+ and pnpm 10 (repo root).
- Rust stable (`rustup`). On Windows the default MSVC host needs Visual Studio
  Build Tools with the C++ workload; a MinGW-w64 toolchain also works for
  `cargo build`/`cargo test` of the core.
- WebView2 runtime and NSIS are only needed to *run*/package the installer
  (Task 6); the headless tests below need neither.

## Commands

```powershell
pnpm install
pnpm --filter @easyai/worker-ui test        # vitest (frontend) + cargo test (core)
pnpm --filter @easyai/worker-ui test:ui     # policy translation + diagnostics redaction
pnpm --filter @easyai/worker-ui test:core   # cargo test -p easyai-worker-core (headless)
pnpm --filter @easyai/worker-ui test:app    # cargo build (full Tauri shell)
pnpm --filter @easyai/worker-ui typecheck   # tsc --noEmit
pnpm --filter @easyai/worker-ui build       # tsc + vite production build
pnpm --filter @easyai/worker-ui tauri dev   # run the desktop shell
```

`test:core` runs the Rust integration suite, which spawns
`src-tauri/core/tests/fixtures/stub-sidecar.mjs` with Node — same process
boundary, stdout handshake, bearer auth, and stdin shutdown as production. It
needs `node` on `PATH`; no display, WebView2, or database is involved.

`test:ui` covers the two pure frontend modules: `policyToEnv` (the frozen
policy.json → `loadConfig` env mapping) and diagnostics redaction (tokens,
bearer credentials, and private keys never reach the exported bundle).

## Layout

```text
apps/worker-ui/
  index.html                       static shell for the four screen panels
  src/                             Enroll, Limits, Status, Diagnostics screens
    policy.ts                      frozen policy shape + `policyToEnv`
    diagnostics.ts                 redacted `{ profile, logTail, policy }` bundle
    controller.ts                  policy save → sidecar restart orchestration
  tests/                           vitest frontend suite
  src-tauri/
    src/lib.rs                     Tauri commands + tray
    tauri.conf.json                app config (Task 6 adds externalBin/NSIS)
    core/                          easyai-worker-core (no Tauri dependency)
      src/policy.rs                frozen policy.json shape + spawn gate
      src/paths.rs                 %APPDATA%/EasyAI layout
      src/supervisor.rs            spawn/kill/status/backoff state machine
      src/http.rs                  loopback GET /status client
      tests/lifecycle.rs           headless lifecycle tests
```

## Core contract (frozen for Task 5)

- Data dir: `%APPDATA%/EasyAI` with `policy.json`, `device-key.json`,
  `model-cache/`, `logs/`, and `refresh-token` (written by the sidecar after
  enrollment; owner-only, never an enroll token).
- Commands: `spawnSidecar(env) → handle`, `killSidecar(handle, graceMs=5000)`,
  `sidecarStatus(handle)`, plus `pauseSidecar`/`resumeSidecar` (tray),
  `coreStatus`, `dataDir`, `loadPolicy`, `savePolicy`, and `readLogTail(path,
  maxBytes)` for the diagnostics bundle (path is restricted to `logs/`).
- `policy.json` fields: `enabled`, `backend`, `ollamaModel`, `ollamaHost`,
  `vramBudgetMiB`, `modelStorageQuotaBytes`, `idleOnlyMinutes`, `activeHours?`,
  `autostart`. `activeHours` is
  `{ "start": "HH:MM", "end": "HH:MM", "days"?: [1..7] }` (ISO weekdays,
  1 = Monday; start > end crosses midnight; days absent/empty = every day).
- Spawn gate: `enabled: false`, outside `activeHours`, or not idle enough for
  `idleOnlyMinutes` refuses to spawn (and refuses resume).
- Restart: 5 restarts after the initial launch with exponential backoff
  (250 ms → 8 s cap), then `ERROR`.
- Pause/kill: writes `shutdown` to the sidecar stdin (graceful), waits
  `graceMs`, then terminates. The sidecar enables the stdin channel only when
  the core sets `SIDECAR_CONTROL_STDIN=1`.
- Status states: `DOWN`, `STARTING`, `PAUSED`, `ERROR`, or Task 3's `IDLE` /
  `RESERVED` / `LOADING` / `EXECUTING`.
