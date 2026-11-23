# @easyai/worker-ui

KONX Worker desktop app (native worker app plan, Tasks 4–7): a Tauri 2 shell
around the existing Node worker, which ships as a supervised sidecar.

The Rust core in `src-tauri/core/` is deliberately Tauri-free so its lifecycle
tests run headless. The shell in `src-tauri/src/lib.rs` only adds commands,
tray wiring, and dev-vs-bundled sidecar resolution. The frontend (`src/`) is
vanilla TypeScript with four screens: Enroll, Limits, Status, Diagnostics.

## Prerequisites

- Node.js 22+ and pnpm 10 (repo root).
- Rust stable (`rustup`). On Windows the default MSVC host needs Visual Studio
  Build Tools with the C++ workload; a MinGW-w64 toolchain also works for
  `cargo build`/`cargo test` of the core and for the verified GNU release build
  in this slice (see "Packaging" below).
- WebView2 runtime (Windows 10/11 ships it) to run the app; NSIS is downloaded
  automatically by `tauri build` (per-user cache, no admin).
- Postgres + Redis for the packaged e2e.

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

## Packaging (Task 6)

```powershell
# 1. Single-file worker sidecar (esbuild + Node SEA). Writes
#    src-tauri/binaries/easyai-worker-<triple>.exe for GNU and MSVC names.
pnpm --filter @easyai/worker-ui bundle:sidecar

# 2. Release app + per-user NSIS installer. Produces
#    src-tauri/target/release/bundle/nsis/KONX-Worker-Setup.exe.
pnpm --filter @easyai/worker-ui package:app
```

The sidecar is a copy of the current Node runtime with an SEA blob built from
`apps/worker/src/sidecar.ts`, so env config, the loopback `/status` endpoint,
stdin shutdown, and signal handling are the same `apps/worker` code the tests
exercise. `tauri.conf.json` wires it as `externalBin` and keeps the NSIS
`currentUser` install mode (no admin). Autostart is stored as a preference now
and is honoured by the OS-level autostart registration coming with the signed
installer (Slice E). The build script smoke-runs the packaged executable
(first-run credential error) and the installer is renamed to
`KONX-Worker-Setup.exe` by `scripts/name-installer.mjs`.

Uninstall removes the live credentials `%APPDATA%\KONX\device-key.json`,
`refresh-token`, and `policy.json`, but deliberately keeps `recovery-code` so a
reinstall on the same Windows account can restore the same wallet. Delete
`recovery-code` manually before handing the computer to someone else.
`src-tauri/windows/hooks.nsh` asks before deleting the model cache (silent
uninstall keeps it).

The old EasyAI app is a separate install with its own uninstaller, which
deletes legacy files under `%APPDATA%\EasyAI` (including `device-key.json`,
`refresh-token`, and `policy.json`). The KONX app uses the copied
`%APPDATA%\KONX` data folder and never uninstalls the old app for you. On first
launch, KONX copies `device-key.json`, `refresh-token`, and `policy.json` from
EasyAI only when the matching KONX file is missing. The copy never modifies or
deletes the EasyAI folder, and a failed copy is rolled back so the next launch
retries instead of accepting a partial KONX session. Safe order:

1. Close EasyAI Worker.
2. Launch KONX and confirm your credits/wallet are visible.
3. Uninstall EasyAI Worker.

If the copy fails, KONX keeps a warning on screen and runs from
`%APPDATA%\EasyAI` for that launch. In fallback mode KONX is using the EasyAI
directory and may write session files there (for example refresh-token
rotation). Do not uninstall EasyAI until a later KONX launch copies the wallet
successfully and the warning is gone.

This machine has a per-user GNU Rust toolchain, not MSVC (VS Build Tools needs
admin). The release build therefore emits the known MinGW
`.rsrc merge failure: multiple non-default manifests` warning. Validation that
the warning is not shipping a broken binary: the exe embeds the
`asInvoker`/common-controls manifest and `KONX Worker 0.1.0` version info,
opens a real WebView2 window, and installs/launches/uninstalls per-user. A
supported release build should use MSVC; the README's operator confirmation
list covers the interactive checks that cannot be automated headlessly.

## Packaged e2e (Task 6)

```powershell
$env:DATABASE_URL='postgres://postgres:postgres@localhost:5433/easyai'
pnpm --filter @easyai/worker-ui test:e2e:full
```

`test:e2e:full` builds the sidecar and the `supervisor_harness` example, then
runs `e2e/worker.e2e.test.ts`. The test migrates/seeds the dev database, starts
`apps/server/src/server.ts` with `WORKER_EXECUTED_JOBS=true`, spawns the
packaged executable under the real `easyai-worker-core` supervisor, and:

1. completes a chat job and asserts the ledger billed 5 output tokens;
2. `kill -9`s the sidecar and asserts the supervisor restarts it **without**
   replaying the single-use enroll token (it logs
   `resumed the saved device session` and heartbeats again) — the C-1 fix;
3. pauses via the supervisor, asserts no new `/v1/worker/assignments` requests
   and no heartbeat updates while paused, asserts the scheduler refuses a job
   with `503 NO_CAPACITY`, then resumes and completes another job.

The DB-side fixture lives in `apps/server/tests/helpers/workerUiE2eDb.ts` so it
resolves the server's own `drizzle`/`pg` dependencies; it creates an isolated
one-stage model/plan because the desktop app supervises exactly one sidecar
(the seeded `m27` plan needs three workers). The run leaves append-only credit
ledger rows behind (database invariant) and removes everything else.

`e2e/support/` holds the supervisor JSON-line client and the server/process
helpers. `EASYAI_E2E_SIDECAR` / `EASYAI_E2E_HARNESS` override the two binary
paths (used to demonstrate the "no bundle produced yet" failure).

## Layout

```text
apps/worker-ui/
  index.html                       static shell for the four screen panels
  src/                             Enroll, Limits, Status, Diagnostics screens
    policy.ts                      frozen policy shape + `policyToEnv`
    diagnostics.ts                 redacted `{ profile, logTail, policy }` bundle
    controller.ts                  policy save → sidecar restart orchestration
  tests/                           vitest frontend suite
  e2e/                             packaged sidecar vs dev control plane
    worker.e2e.test.ts             completion, C-1 restart, pause/resume
    support/                       harness JSON client + process helpers
  scripts/
    bundle-sidecar.mjs             esbuild + Node SEA sidecar builder
    name-installer.mjs             copies the NSIS artifact to KONX-Worker-Setup.exe
  src-tauri/
    src/lib.rs                     Tauri commands + tray
    tauri.conf.json                externalBin + per-user NSIS + uninstall hook
    windows/hooks.nsh              credential removal / cache prompt
    core/                          easyai-worker-core (no Tauri dependency)
      src/policy.rs                frozen policy.json shape + spawn gate
      src/paths.rs                 %APPDATA%/KONX layout + EasyAI migration
      src/supervisor.rs            spawn/kill/status/backoff state machine
      src/http.rs                  loopback GET /status client
      examples/supervisor_harness.rs  e2e JSON-line supervisor driver
      tests/lifecycle.rs           headless lifecycle tests
```

## Core contract (frozen for Task 5)

- Data dir: `%APPDATA%/KONX` with `policy.json`, `device-key.json`,
  `model-cache/`, `logs/`, `refresh-token`, and `recovery-code` (both written
  by the sidecar; owner-only). The uninstaller removes the live credentials
  but keeps `recovery-code` so a reinstall can restore the same wallet. On
  first launch the three session files are copied from `%APPDATA%/EasyAI` when
  missing; if the copy fails the app runs from the legacy folder and
  `dataDirStatus` reports `legacyFallback: true`.
- Commands: `spawnSidecar(env) → handle`, `killSidecar(handle, graceMs=5000)`,
  `sidecarStatus(handle)`, plus `pauseSidecar`/`resumeSidecar` (tray),
  `coreStatus`, `dataDir`, `dataDirStatus`, `readRecoveryCode`, `loadPolicy`,
  `savePolicy`, and `readLogTail(path, maxBytes)` for the diagnostics bundle
  (path is restricted to `logs/`).
- `policy.json` fields: `enabled`, `backend`, `ollamaModel`, `ollamaHost`,
  `vramBudgetMiB`, `modelStorageQuotaBytes`, `idleOnlyMinutes`, `activeHours?`,
  `autostart`. `activeHours` is
  `{ "start": "HH:MM", "end": "HH:MM", "days"?: [1..7] }` (ISO weekdays,
  1 = Monday; start > end crosses midnight; days absent/empty = every day).
  The model-cache quota (`modelStorageQuotaBytes`) is the configured budget for
  downloaded model files. It is not enforced yet: the app does not currently
  evict cached models. It is not a guarantee about free disk space on the
  machine. `autostart` is stored as a
  preference now and is honoured by the OS-level autostart registration coming
  with the signed installer (Slice E).
- Spawn gate: `enabled: false`, outside `activeHours`, or not idle enough for
  `idleOnlyMinutes` refuses to spawn (and refuses resume).
- Restart: 5 restarts after the initial launch with exponential backoff
  (250 ms → 8 s cap), then `ERROR`. Only the first launch of a supervisor
  carries `ENROLL_TOKEN`; automatic restarts and resume strip it and the
  sidecar resumes with its persisted refresh token (C-1).
- Pause/kill: writes `shutdown` to the sidecar stdin (graceful), waits
  `graceMs`, then terminates. The sidecar enables the stdin channel only when
  the core sets `SIDECAR_CONTROL_STDIN=1`.
- Status states: `DOWN`, `STARTING`, `PAUSED`, `ERROR`, or Task 3's `IDLE` /
  `RESERVED` / `LOADING` / `EXECUTING`.
