# KONX Worker In-App Updater Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** KONX Worker checks konx.ai for updates on startup (and on demand), prompts the user, and — only after explicit confirmation — downloads, verifies, installs, and restarts into the new version without orphaning or killing the running worker.

**Architecture:** Tauri 2's official updater plugin (`tauri-plugin-updater` + `@tauri-apps/plugin-updater`, plus `tauri-plugin-process` for macOS relaunch). Release builds signed in CI via a merged release config produce signed artifacts and `.sig` files; a publish script pairs each artifact with its exact signature under version-pinned names in `/updates/` and generates `/updates/latest.json`, served by the existing Caddy site. A Rust pre-install command re-checks worker state after download, stops supervisors and the setup Ollama child, and records an auto-resume marker so a running worker resumes after the update restart.

**Tech Stack:** Tauri 2.9 (Rust shell + core crate), `@tauri-apps/plugin-updater` / `plugin-process` v2, TypeScript worker UI (Vitest), GitHub Actions `worker-release.yml`, Caddy static hosting, Node smoke script.

**Spec:** `docs/superpowers/specs/2026-12-09-in-app-updater-design.md`

## Global Constraints

- User confirms every install: prompt → **Update** / **Later**. No silent installs, no automatic restarts, no forced updates.
- The updater private key is never committed, printed, logged, or served. Only its public key is committed (`plugins.updater.pubkey`, content not a path). Release signing only via real environment variables `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (Tauri does not read `.env`).
- `bundle.createUpdaterArtifacts` stays `false`/absent in committed Tauri configs. It is enabled only by merged release/test configs (`tauri build --config ...`), because pubkey-without-key is a hard bundler error.
- Production endpoint is HTTPS only: `https://konx.ai/updates/latest.json`. `dangerousInsecureTransportProtocol: true` may exist only in the local test config and must never ship.
- First updater-enabled release is **0.1.1** across every version surface (§5.4 of the spec). Existing 0.1.0 users need one manual install; no design may claim otherwise.
- No server/API/DB-schema changes. No new migration. Credits stay internal and non-spendable; no `$KONX`, crypto, transfer, or cash-out language anywhere.
- Manifest artifacts are version-pinned, URL-safe, and never overwritten once published. Stable aliases live only under `/downloads/`.
- `/updates/` is server state: every site deploy must exclude it (`rsync --exclude=/updates`) exactly like `/downloads/`.
- Windows installer remains unsigned (Tauri updater signature is the trust gate; NSIS `installMode: passive` explicitly). macOS DMGs remain Developer-ID signed/notarized; no real-Mac GUI test exists — do not claim one.
- Beta infrastructure deletion (`2026-12-01T04:59:59Z`) is unchanged by this feature; do not edit those dates.

## Review Focus

1. **Running worker locks the sidecar on Windows** — installing over a running (even `IDLE`) sidecar fails, and Tauri's Windows install exits the process without `RunEvent::Exit`, orphaning sidecar/Ollama. Expect: download completes first, then a Rust re-check refuses `RESERVED`/`LOADING`/`EXECUTING`; `IDLE` is stopped via supervisors + `setup.shutdown()` before install, with an auto-resume marker written.
2. **A job starts during the download** — a UI-state check at click time is stale by install time. Expect: authoritative Rust state check immediately before `install()`, refusing with a clear "finish the current job" message.
3. **Manifest/signature mismatch** — renaming the exe without its exact sibling `.sig` (or overwriting a published artifact) makes every client reject the update. Expect: publish script copies the selected build's own `.sig`, serves version-pinned names, and smoke compares manifest `signature` to the published `.sig` contents.
4. **Keyless builds break** — `createUpdaterArtifacts: true` committed alongside a pubkey kills every ordinary build. Expect: committed configs unchanged; only merged release/test configs enable it, with secrets checked early in CI.
5. **`/updates` deleted by the next site deploy** — `rsync --delete` without `--exclude=/updates` silently 404s all update checks. Expect: exclusion in every deploy path/runbook with `/updates` documented as server state.
6. **Test pubkey accidentally shipped** — the local-E2E test config must never reach a published build. Expect: test pubkey exists only in the temp-generated test config; the release config carries no pubkey override, so CI builds embed the committed production pubkey.

---

### Task 1: Updater runtime wiring + Rust install gate

**Files:**
- Modify: `apps/worker-ui/src-tauri/Cargo.toml` (add `tauri-plugin-updater = "2"`, `tauri-plugin-process = "2"` to the shell crate)
- Modify: `apps/worker-ui/package.json` (add `@tauri-apps/plugin-updater`, `@tauri-apps/plugin-process` v2 dependencies)
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` (add `plugins.updater` with pubkey placeholder replaced by the operator-generated dev pubkey, `endpoints: ["https://konx.ai/updates/latest.json"]`, `windows.installMode: "passive"`; do NOT set `createUpdaterArtifacts`)
- Modify: `apps/worker-ui/src-tauri/capabilities/default.json` (add `"updater:default"`, `"process:allow-restart"` alongside `"core:default"`)
- Create: `apps/worker-ui/src-tauri/core/src/update.rs` (pure gate/marker helpers + tests)
- Modify: `apps/worker-ui/src-tauri/core/src/lib.rs` (re-export the update module)
- Modify: `apps/worker-ui/src-tauri/src/lib.rs` (register both plugins in `run()` builder at line ~507; add `prepareForUpdate` and `takeUpdateResumeMarker` commands; register them in `generate_handler!`)
- Modify: `apps/worker-ui/src/api.ts` (TS wrappers `prepareForUpdate()`, `takeUpdateResumeMarker()`)

**Interfaces:**
- Consumes: `AppState { supervisors, last_handle, setup }` (`src-tauri/src/lib.rs:34-47`), `Supervisor::status()` / `Supervisor::kill(grace_ms)` (`core/src/supervisor.rs:279,332`), `SetupManager::shutdown()` (already called on `RunEvent::Exit`, `lib.rs:551`), `DEFAULT_GRACE_MS`, `CoreError { code, message }`.
- Produces (Rust core, `core/src/update.rs`):
  - `pub const UPDATE_RESUME_FILE: &str = "update-resume";`
  - `pub fn install_blocked(state: &str) -> bool` — true for `"RESERVED" | "LOADING" | "EXECUTING"`, false otherwise (including `"IDLE"` and `"DOWN"`).
  - `pub fn write_update_resume_marker(data_dir: &Path, was_running: bool) -> io::Result<()>` — writes `"1\n"` atomically-ish (write temp + rename) when true; removes the marker when false. Never touches any other file.
  - `pub fn take_update_resume_marker(data_dir: &Path) -> io::Result<bool>` — reads and **removes** the marker; missing file → `Ok(false)`.
  - `pub fn should_auto_resume(marker: bool, policy_enabled: bool) -> bool` — `marker && policy_enabled`.
- Produces (Tauri commands, camelCase wire):
  - `prepareForUpdate(): Promise<{ wasRunning: boolean }>` — resolves the active supervisor (existing `last_handle` fallback helper at `lib.rs:99`); if `install_blocked(status.state)` → `CoreError { code: "UPDATE_BUSY", message: "Finish the current job before updating." }`; else kills the supervisor if one exists, calls `state.setup.shutdown()`, writes the marker with `was_running = status.state != "DOWN"` (supervisor present and not down), returns `{ wasRunning }`. No supervisor → marker `false`, still `setup.shutdown()`.
  - `takeUpdateResumeMarker(): Promise<boolean>` — `take_update_resume_marker(&state.data_dir)`.
- Produces (Tauri builder): `.plugin(tauri_plugin_updater::Builder::new().build()).plugin(tauri_plugin_process::init())` registered before `.manage(...)`/`invoke_handler`.

- [x] **Step 1: Generate a throwaway dev keypair and note its pubkey**

Run (values go only to the temp files; never print the private key):
```powershell
pnpm --filter @easyai/worker-ui exec tauri signer generate -w "$env:TEMP\konx-updater-dev.key" -p "dev-only-not-production"
```
Expected: key file created in `%TEMP%`; the command prints the public key — use that exact string in `tauri.conf.json`. (Task 6 replaces it with the production pubkey before any release build.)

- [x] **Step 2: Write the failing Rust tests for the gate/marker helpers**

In `core/src/update.rs` (create the file with tests first, minimal stubs returning wrong values):

```rust
#[test]
fn busy_states_block_install() {
    assert!(install_blocked("RESERVED"));
    assert!(install_blocked("LOADING"));
    assert!(install_blocked("EXECUTING"));
    assert!(!install_blocked("IDLE"));
    assert!(!install_blocked("DOWN"));
}

#[test]
fn marker_round_trips_and_is_consumed_once() {
    let dir = tempfile_dir(); // existing patterns in paths.rs tests are fine, or std::env::temp_dir + unique subdir
    write_update_resume_marker(&dir, true).unwrap();
    assert!(take_update_resume_marker(&dir).unwrap());
    assert!(!take_update_resume_marker(&dir).unwrap()); // consumed
    write_update_resume_marker(&dir, true).unwrap();
    write_update_resume_marker(&dir, false).unwrap(); // false clears
    assert!(!take_update_resume_marker(&dir).unwrap());
}

#[test]
fn auto_resume_requires_marker_and_enabled_policy() {
    assert!(should_auto_resume(true, true));
    assert!(!should_auto_resume(true, false));
    assert!(!should_auto_resume(false, true));
}
```

- [x] **Step 3: Run the tests to verify they fail**

Run: `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml update::`
Expected: FAIL (helpers missing / assertions fail on stubs).

- [x] **Step 4: Implement the helpers, commands, and plugin wiring**

Implement `update.rs` helpers per the Interfaces above; re-export from `core/src/lib.rs`; add the two commands + plugins + capabilities + config per Files. For the `prepareForUpdate` supervisor lookup, reuse the same handle-resolution pattern as `sidecarStatus` (`lib.rs:99` area) rather than inventing a new one. Marker writes go through `state.data_dir` (the resolved KONX dir, fallback handled by existing resolution).

- [x] **Step 5: Verify**

Run: `pnpm --filter @easyai/worker-ui bundle:sidecar` (only if the shell crate fails to check for a missing sidecar binary), then:
- `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml` → all pass (previous 69 + new).
- `cargo check --manifest-path apps/worker-ui/src-tauri/Cargo.toml` → pass (proves shell crate + new plugin deps compile).
- `pnpm --filter @easyai/worker-ui typecheck` → pass.
Expected: ordinary `pnpm --filter @easyai/worker-ui package:app` behavior unchanged (no updater artifacts, no key required).

- [x] **Step 6: Commit**

```bash
git add apps/worker-ui/src-tauri apps/worker-ui/package.json apps/worker-ui/src/api.ts pnpm-lock.yaml
git commit -m "feat(worker-ui): wire Tauri updater and install gate"
```

---

### Task 2: JS update flow, prompt UI, and auto-resume

**Files:**
- Create: `apps/worker-ui/src/screens/update.ts` (pure state machine + mount logic)
- Create: `apps/worker-ui/tests/update.test.ts`
- Modify: `apps/worker-ui/index.html` (update banner markup near `#notice` line ~121; **Check for updates** button in the Status panel near `#status-revoke` line ~430)
- Modify: `apps/worker-ui/src/styles.css` (banner/button styles reusing existing notice/chip classes)
- Modify: `apps/worker-ui/src/main.ts` (mount update screen after `mountDiagnostics(controller)` line ~172; startup check after `controller.refreshStatus()` line ~184; auto-resume consumption in `start()`)

**Interfaces:**
- Consumes: `@tauri-apps/plugin-updater` `check()` → `Promise<Update | null>` where `Update { version, body?, download(onProgress), install(), downloadAndInstall() }`; `@tauri-apps/plugin-process` `relaunch()`; Task 1 `api.prepareForUpdate()` / `api.takeUpdateResumeMarker()`; `WorkerController` snapshot subscription (`status.state` strings) and the same start path the `#status-start` button uses (do not duplicate spawn logic).
- Produces:
  - `export type UpdatePhase = 'idle' | 'available' | 'downloading' | 'installing' | 'error';`
  - `export interface UpdateViewState { phase: UpdatePhase; version?: string; notes?: string; percent?: number; message?: string; checking: boolean }`
  - `export type UpdateEvent = { type: 'found'; version: string; notes?: string } | { type: 'none' } | { type: 'dismiss' } | { type: 'download'; percent: number } | { type: 'installing' } | { type: 'fail'; message: string; keepAvailable?: boolean } | { type: 'checking'; value: boolean };`
  - `export function reduceUpdate(state: UpdateViewState, event: UpdateEvent): UpdateViewState` — `dismiss` → `{ phase: 'idle', checking: false }`; `fail` with `keepAvailable` → back to `available` with `message` set; progress clamps 0–100.
  - `export function canInstall(state: string | undefined): boolean` — false for `RESERVED`/`LOADING`/`EXECUTING`, true otherwise (mirrors Rust gate for UI affordance only; Rust is authoritative).
  - `export function mountUpdate(controller: WorkerController): void` — wires `#update-banner`, `#update-version`, `#update-notes`, `#update-now`, `#update-later`, `#update-progress`, `#update-check`, `#update-check-status`. Update click flow: `update.download(cb)` (progress → state) → `api.prepareForUpdate()` (`UPDATE_BUSY` → `fail` with the Rust message, phase back to `available`) → `installing` → `update.install()` → on macOS (`darwin-*` platform from the update target) `await relaunch()`; on Windows `install()` exits the process internally and may never resolve — treat that as terminal ("Installing — the app will restart"), never call `relaunch()` after it. Never use `downloadAndInstall()`.
  - Startup check: fire-and-forget `check()` after first `refreshStatus()`; failures are silent at startup (no error banner), visible only via manual check. Manual check: found → banner; none → status text `You're up to date (<version>).` (version from `APP_VERSION`/getVersion as controller exposes); error → status text with the error message.
  - Auto-resume in `main.ts start()`: after controller creation and first `refreshStatus()`, `const resume = await api.takeUpdateResumeMarker().catch(() => false)`; if `resume && savedPolicy?.enabled`, invoke the same controller start path as `#status-start`; failure → existing notify warning, marker already consumed (never loop). Marker check must run even when the worker was left stopped (`false` → no-op).

- [x] **Step 1: Write the failing view-model tests**

`apps/worker-ui/tests/update.test.ts`:
- `found` → `available` with version/notes; `dismiss` → `idle` (version cleared).
- `download` events clamp percent (e.g. 140 → 100, -5 → 0).
- `fail` with `keepAvailable: true` from `installing` → `available` + message; plain `fail` → `error`.
- `canInstall`: RESERVED/LOADING/EXECUTING false; IDLE/DOWN/undefined true.
- Static markup test (read `index.html` like `brand.test.ts` does): contains `id="update-banner"`, `id="update-now"`, `id="update-later"`, `id="update-check"`, and text `Check for updates`; banner has `hidden` initially.

- [x] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/worker-ui test:ui -- update`
Expected: FAIL (module missing).

- [x] **Step 3: Implement `screens/update.ts`, markup, styles, and main.ts hooks**

Per Interfaces. Banner is non-modal, dismissible, and uses existing notice styling; the Status-panel button is a normal 44px-min target button. Text is rendered with `textContent` only (release notes are remote data — never `innerHTML`).

- [x] **Step 4: Verify**

Run: `pnpm --filter @easyai/worker-ui test:ui`, `pnpm --filter @easyai/worker-ui typecheck`, `pnpm --filter @easyai/worker-ui build`
Expected: all pass (previous 90 UI tests + new).

- [x] **Step 5: Commit**

```bash
git add apps/worker-ui/src/screens/update.ts apps/worker-ui/tests/update.test.ts apps/worker-ui/index.html apps/worker-ui/src/styles.css apps/worker-ui/src/main.ts
git commit -m "feat(worker-ui): add in-app update prompt and resume"
```

---

### Task 3: Bump to 0.1.1 across every version surface

**Files:**
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` (`"version": "0.1.1"`)
- Modify: `apps/worker-ui/src-tauri/tauri.macos.conf.json` (only if it pins `"version"`)
- Modify: `apps/worker-ui/src-tauri/Cargo.toml` and `apps/worker-ui/src-tauri/core/Cargo.toml` (only packages that pin `version = "0.1.0"`)
- Modify: `apps/worker-ui/package.json` (`"version": "0.1.1"`)
- Modify: `apps/worker-ui/src/controller.ts:42` (`APP_VERSION = '0.1.1'`)
- Modify: `apps/web/src/pages/download.astro` (lines 184, 189, 196, 206, 211, 218: `KONX-Worker-0.1.0-*.dmg` → `0.1.1`)
- Modify: `apps/web/src/content/docs/worker/install.md` (DMG filenames + any 0.1.0 references)
- Modify: `apps/web/tests/download.spec.ts` (expected DMG hrefs/names)
- Modify: `docs/runbooks/worker-release.md`, `docs/runbooks/public-site.md` (only filename/version references; full updater runbook content is Task 5)

**Interfaces:**
- Consumes: Task 1/2 updater code (version must be newer than any published `latest.json`).
- Produces: one consistent `0.1.1` everywhere; the download page links the 0.1.1 DMGs; Windows keeps the stable `KONX-Worker-Setup.exe` name.

- [x] **Step 1: Write/adjust the failing assertions first**

Update `download.spec.ts` expectations to the 0.1.1 DMG names, and add a worker-ui assertion in `tests/update.test.ts` (or existing policy/diagnostics test) that `APP_VERSION === '0.1.1'`.

Run: `pnpm --filter @easyai/web exec playwright test tests/download.spec.ts` and `pnpm --filter @easyai/worker-ui test:ui -- update`
Expected: FAIL on the old 0.1.0 strings.

- [x] **Step 2: Bump every surface listed under Files**

Use `grep -rn "0\.1\.0"` over `apps/worker-ui`, `apps/web/src`, `apps/web/tests`, `scripts/smoke-site.mjs` (smoke paths are Task 5) and the two runbooks; every user-facing/artifact hit becomes 0.1.1. Historical specs/plans under `docs/superpowers/` stay untouched.

- [x] **Step 3: Verify**

Run: `pnpm --filter @easyai/web typecheck`, `pnpm --filter @easyai/web build`, `pnpm --filter @easyai/web exec playwright test tests/download.spec.ts tests/pages.spec.ts`, `pnpm --filter @easyai/worker-ui test:ui`, `pnpm --filter @easyai/worker-ui typecheck`
Expected: all pass. `dist/download/index.html` contains `KONX-Worker-0.1.1-arm64.dmg` and no `KONX-Worker-0.1.0` string.

- [x] **Step 4: Commit**

```bash
git add apps/worker-ui apps/web/src apps/web/tests docs/runbooks
git commit -m "chore: bump KONX Worker to 0.1.1 for updater release"
```

---

### Task 4: Release signing config, CI artifacts, and manifest generator

**Files:**
- Create: `apps/worker-ui/src-tauri/tauri.updater.release.conf.json` — `{"bundle":{"createUpdaterArtifacts":true},"plugins":{"updater":{"windows":{"installMode":"passive"}}}}` (no pubkey/endpoints override: CI builds embed the committed production pubkey)
- Modify: `apps/worker-ui/scripts/name-installer.mjs` — after copying the selected versioned exe to `KONX-Worker-Setup.exe`, also copy its sibling `<versioned>.sig` to `KONX-Worker-Setup.exe.sig` when present (absent in ordinary builds → skip silently)
- Modify: `apps/worker-ui/package.json` — add `"package:app:release": "pnpm run bundle:sidecar && tauri build --config src-tauri/tauri.updater.release.conf.json && node scripts/name-installer.mjs"`
- Modify: `.github/workflows/worker-release.yml`:
  - Windows job (line ~40): build via `pnpm --filter @easyai/worker-ui run package:app:release` with env `TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}`; upload `KONX-Worker-Setup.exe` **and** `KONX-Worker-Setup.exe.sig` (two paths, `if-no-files-found: error`).
  - macOS jobs (line ~202 `tauri build`): add `--config src-tauri/tauri.updater.release.conf.json` and the same env; upload step additionally publishes `apps/worker-ui/src-tauri/target/release/bundle/macos/*.app.tar.gz` and `*.app.tar.gz.sig` (`if-no-files-found: error`).
  - Add an early secrets-check step in both jobs (mirroring the existing Apple check at line ~99) that fails fast naming `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when absent. No `--no-sign` anywhere.
- Create: `scripts/generate-updates-manifest.mjs` — CLI: `--version X.Y.Z --notes "..." --windows-exe <path> --windows-sig <path> --arm64-tar <path> --arm64-sig <path> --x64-tar <path> --x64-sig <path> --out-dir <dir>`. Behavior: verify all six inputs exist and both `.sig` files are non-empty; copy/rename to `KONX-Worker-<version>-x64-setup.exe`, `KONX-Worker-<version>-arm64.app.tar.gz`, `KONX-Worker-<version>-x64.app.tar.gz` plus matching `.sig` files in `--out-dir`; read each `.sig` (trimmed) into the manifest; write `<out-dir>/latest.json` with keys `version`, `notes`, `pub_date` (current ISO), `platforms` (`windows-x86_64`, `darwin-aarch64`, `darwin-x86_64` each `{signature, url}` with `https://konx.ai/updates/<pinned-name>`). Missing input → exit non-zero naming the file. Never overwrites an existing pinned artifact with different bytes (fail if dest exists and hash differs).

**Interfaces:**
- Consumes: Task 1 pubkey committed; CI env secrets (set by operator in Task 6 — until then, verify locally with the dev key from Task 1 Step 1 exported as env vars).
- Produces: signed release artifacts + `.sig` pairing; a manifest generator whose output Task 5 smoke and Task 6 publishing consume verbatim.

- [x] **Step 1: Write the failing generator test**

Create `apps/worker-ui/tests/updater-manifest.test.ts`: the generator is a plain Node script, so the test writes dummy artifact/sig files to a temp dir, runs the script via `node`, and asserts: `latest.json` parses, all three platform keys present, each `signature` equals the dummy sig contents, each `url` ends with the pinned filename, pinned files and `.sig` copies exist; a second run with a modified dummy exe fails (overwrite guard).

Run: `pnpm --filter @easyai/worker-ui test:ui -- updater-manifest`
Expected: FAIL (script missing).

- [x] **Step 2: Implement the release config, name-installer sig copy, package script, and generator**

Per Files/Interfaces. Keep `createUpdaterArtifacts` out of both committed Tauri configs.

- [x] **Step 3: Wire the workflow**

Per Files. Preserve all existing signing/notarization/publish-job conditions; only add env, the release config flag, the two new upload paths, and the early secrets check.

- [x] **Step 4: Verify**

Run:
- `node --check scripts/generate-updates-manifest.mjs` and the new test → pass.
- `node -e "JSON.parse(...)"` over both Tauri configs + release config → parse.
- YAML sanity: `pnpm --filter @easyai/worker-ui exec node -e "import('yaml')"` is not available — instead `git diff .github/workflows/worker-release.yml` reviewed by eye plus existing structure intact (no actionlint in repo).
- Ordinary build still works keyless: with `TAURI_SIGNING_PRIVATE_KEY` unset, `pnpm --filter @easyai/worker-ui package:app` succeeds and produces no `.sig` (name-installer skips sig copy). This is the regression the release-only config exists to prevent — do not skip this check.
- With the dev key exported as env vars, `pnpm --filter @easyai/worker-ui run package:app:release` produces the versioned exe + `.sig`; feed dummy mac tar/sig files to the generator and confirm a well-formed manifest.

- [x] **Step 5: Commit**

```bash
git add apps/worker-ui/src-tauri/tauri.updater.release.conf.json apps/worker-ui/scripts/name-installer.mjs apps/worker-ui/package.json apps/worker-ui/tests/updater-manifest.test.ts scripts/generate-updates-manifest.mjs .github/workflows/worker-release.yml
git commit -m "ci: sign updater artifacts and generate update manifest"
```

---

### Task 5: `/updates/` hosting, deploy protection, smoke, and runbooks

**Files:**
- Modify: `deploy/Caddyfile.site`:
  - Add `@updatesInstaller path /updates/*.exe` → `Content-Type application/octet-stream`; `@updatesTar path /updates/*.tar.gz` → `Content-Type application/octet-stream`; `@updatesSig path /updates/*.sig` → `Content-Type text/plain` (next to the existing `/downloads` pins, lines 55-60).
  - Add `@updates path /updates/*.exe /updates/*.tar.gz` → `Cache-Control "public, max-age=31536000, immutable"`, and add `/updates/*` to the `@html` exclusion list (line 68) so `latest.json` alone keeps `no-cache`.
- Modify: `deploy/README.md` and `docs/runbooks/public-site.md`: every site deploy `rsync` gains `--exclude=/updates` (grep `rsync`); document `/srv/easyai/web/updates/` as server state alongside `/downloads/`.
- Modify: `scripts/smoke-site.mjs`:
  - Artifact table (lines 56-69): DMG paths become `0.1.1`.
  - New remote check `checkUpdates(base)`: `GET /updates/latest.json` → 200; assert `version` non-empty, `platforms` has exactly `windows-x86_64`, `darwin-aarch64`, `darwin-x86_64`; each `url` is under `${base}/updates/`; each `signature` non-empty; `GET` each artifact URL → 200 non-empty; `GET <url>.sig` → text equals manifest `signature` trimmed. Called from the remote-check section only (same place `checkDownloadArtifacts` runs).
- Modify: `docs/runbooks/worker-release.md`: add the updater release section — required secrets (`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) alongside the Apple list; release-config merge; CI artifact completeness check for the Windows build (install-smoke the CI exe, confirm sidecar present — earlier CI Windows artifacts were smaller than local builds); manifest generation command with `scripts/generate-updates-manifest.mjs`; publish layout for `/updates/` vs `/downloads/`; key-loss/leak consequences and backup location (paths only, never values); pointer to the Task 6 test config.

**Interfaces:**
- Consumes: Task 4 pinned filenames and manifest shape; Task 3's 0.1.1 download names.
- Produces: hosting rules, deploy commands, and smoke assertions that Task 6's live publish must pass.

- [x] **Step 1: Write the failing smoke assertions first**

Extend `scripts/smoke-site.mjs` with `checkUpdates` per Files (it will fail against the current live site — that failure is the RED evidence; capture the output).

Run: `node --check scripts/smoke-site.mjs` (syntax), then `SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote`
Expected: FAIL only on the new `/updates/latest.json` checks (404), everything else still passing.

- [x] **Step 2: Implement Caddy matchers, deploy exclusions, smoke paths, and runbook sections**

Per Files. `grep -rn "rsync" deploy docs/runbooks scripts .superpowers` (repo copy) to catch every deploy command; each gains `--exclude=/updates` (and keeps `--exclude=/downloads`).

- [x] **Step 3: Verify**

Run:
- `node --check scripts/smoke-site.mjs` → ok.
- `caddy fmt --diff deploy/Caddyfile.site` if caddy is available locally; otherwise defer validation to Task 6's VM `caddy validate` (note it in the report — do not claim it ran).
- `git grep -n "exclude=/downloads" deploy docs/runbooks` → every hit also excludes `/updates` (or is a downloads-publish command, which legitimately touches only `/downloads`).
- Web untouched except Task 3 names: `pnpm --filter @easyai/web typecheck` → pass.

- [x] **Step 4: Commit**

```bash
git add deploy scripts/smoke-site.mjs docs/runbooks
git commit -m "docs: host and protect /updates, extend smoke checks"
```

---

### Task 6: Production key handover, local E2E proof, full verification, and release publish

**Files:**
- Create (temp only, never committed): `%TEMP%\konx-updater-test.conf.json` — merged test config: test pubkey (Step 2), `endpoints: ["http://127.0.0.1:18765/updates/latest.json"]`, `dangerousInsecureTransportProtocol: true`, `bundle.createUpdaterArtifacts: true`.
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` (production pubkey from Step 1 replaces the Task 1 dev pubkey)
- Modify: `docs/runbooks/worker-release.md` (record the test-config procedure from Step 3; no secret values)

**Interfaces:**
- Consumes: Tasks 1-5; GitHub repo secrets set by the operator; local Postgres/Redis dev containers (`DATABASE_URL=postgres://postgres:postgres@localhost:5433/easyai`, `REDIS_URL=redis://localhost:6379`).
- Produces: live 0.1.1 artifacts in `/downloads/` + `/updates/latest.json` on konx.ai, proven by a local signed-update E2E and remote smoke.

- [ ] **Step 1: Generate the production keypair and set the production pubkey (operator-gated)**

Generate with a fresh random password written only to `C:\Users\admin\EasyAI-Apple\konx-updater-password.txt` (ACL-restricted like the Apple material), key to `C:\Users\admin\EasyAI-Apple\konx-updater.key`:
```powershell
pnpm --filter @easyai/worker-ui exec tauri signer generate -w C:\Users\admin\EasyAI-Apple\konx-updater.key -p <password-from-file>
```
Replace `plugins.updater.pubkey` in `tauri.conf.json` with the printed public key; commit `chore: set production updater public key`. The operator (not the implementer, not chat) sets GitHub secrets `TAURI_SIGNING_PRIVATE_KEY` (file contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the implementer verifies only that both secret *names* exist via the Actions run in Step 5 failing/passing the early check. Never print either value.

- [ ] **Step 2: Build the local-E2E test keypair and test config**

Generate a throwaway keypair in `%TEMP%` (`tauri signer generate -w "$env:TEMP\konx-updater-test.key" -p "test-only"`), write the test config file above with its pubkey. Confirm no production file references the test pubkey (`git grep` the test pubkey string → only the temp file).

- [ ] **Step 3: Local signed-update E2E (the real proof)**

1. Build A (0.1.1, test config, no artifact requirement): `tauri build --config %TEMP%\konx-updater-test.conf.json` → installer A; silent-install it.
2. Build B (0.1.2 via merged override `"version":"0.1.2"` in a second temp config layered on the test config, test key exported as `TAURI_SIGNING_PRIVATE_KEY` env): produces B exe + `.sig`.
3. Serve B from a local static server on `127.0.0.1:18765` with a manifest generated by `scripts/generate-updates-manifest.mjs` (adjust `--out-dir`; manifest URLs will point at konx.ai — for the test, rewrite the three `url` values to `http://127.0.0.1:18765/updates/<pinned>` in the *test* manifest only).
4. Enroll a fresh worker in A (public token, canned backend), leave it `IDLE`-running; launch A's UI, click **Update**: prompt → download → install → A exits → NSIS restarts as **0.1.2**; verify the worker auto-resumed (status shows running, same worker id) and the Credits balance is unchanged.
5. Negative cases: (a) corrupt one byte of B's exe in the served dir → Update refuses, A keeps running; (b) while a chat/job is executing in A, attempt Update → refused at the Rust re-check with the finish-the-job message.
6. Uninstall the test builds; delete temp keys/configs. Record outcomes in the task report (no secrets).

- [ ] **Step 4: Full verification suite**

Run: `pnpm install --frozen-lockfile`; `pnpm typecheck`; `pnpm test` with the env above; `pnpm --filter @easyai/web test:e2e`
Expected: all green (-record exact counts in the report).

- [ ] **Step 5: CI release run**

Push `feat/in-app-updater`; dispatch `worker-release.yml` on the branch. Confirm: early secrets check passes (proves both GitHub secrets exist), Windows + both macOS jobs succeed, artifacts include `.exe.sig` and both `.app.tar.gz` + `.sig`. Download via the existing release-helper pattern. Verify the CI Windows installer by silent-install smoke (sidecar present in install dir, app launches, built JS contains `https://konx.ai/updates/latest.json`); if the CI Windows artifact is incomplete, fall back to the operator-local `package:app:release` with the production key exported from the secret store (per runbook) and say so in the report.

- [ ] **Step 6: Publish to the VM and verify live**

Per runbook: generate the real manifest with `scripts/generate-updates-manifest.mjs` from the downloaded artifacts (notes = release summary); upload pinned artifacts + `.sig` files + `latest.json` to `/tmp`, install into `/srv/easyai/web/updates/`; install the new `/downloads/` artifacts (stable exe overwritten, 0.1.1 DMGs + `.sha256`); deploy `apps/web/dist` with `rsync -a --delete --exclude=/downloads --exclude=/updates`; install the updated Caddyfile, `caddy validate`, reload. Then:
```powershell
$env:SITE_BASE_URL='https://konx.ai'; node scripts/smoke-site.mjs --require-remote
```
Expected: **All checks passed**, including `/updates/latest.json` platform/signature pairing and the 0.1.1 download hashes. Also verify `GET /updates/latest.json` returns `Cache-Control: no-cache` and one artifact returns immutable caching.

- [ ] **Step 7: Commit the runbook test-procedure note and report**

```bash
git add docs/runbooks/worker-release.md apps/worker-ui/src-tauri/tauri.conf.json
git commit -m "docs: document updater test and release procedure"
```
Final report: artifact sizes/SHA-256 for all three downloads, `latest.json` version, E2E outcomes (happy path, tamper refusal, busy refusal, auto-resume), test counts, and the standing caveats (one manual 0.1.1 install for existing users; Windows unsigned; macOS signed/notarized, no real-Mac GUI test; key backup location by path only).

---

## Self-Review

**Spec coverage:** §5.1 signing → Tasks 1+4+6 (release-only config, env secrets, CI path). §5.2 manifest/hosting → Tasks 4+5 (pinned names, sig pairing, Caddy matchers, smoke). §5.3 runtime → Tasks 1+2 (two-phase install, Rust gate, marker/auto-resume, Windows never-resolves, macOS relaunch, passive NSIS). §5.4 versioning → Task 3 (every surface incl. `APP_VERSION`, DMG names) + Task 6 manual-install caveat. §6 pipeline → Tasks 4+5+6 (workflow env/uploads/secrets check, generator, `/updates` exclusion, runbooks). §7 custody → Task 6 Step 1 (operator-gated, paths only) + runbook. §8 testing → Tasks 1/2/4 tests + Task 6 local E2E with test config (dangerous HTTP confined to temp config) + full suites. §10 rollback → runbook in Task 5; no-downgrade expectation stated in Task 6 report. §11 acceptance → Task 6 Steps 3/5/6 map to items 1-6.

**Step scan:** Every step names exact files, commands, and expected outputs. Code appears only where the signature/behavior is the decision (Rust helpers, JS state machine, CLI interface, manifest shape). The one deliberate operator gate (production key generation/secret entry, Task 6 Step 1) is a named manual step with a precise fallback (CI early-check failure names the missing secret), not a TBD.

**Type consistency:** `prepareForUpdate`/`takeUpdateResumeMarker`, `install_blocked`, `UPDATE_*` codes, pinned filenames (`KONX-Worker-<version>-x64-setup.exe`, `-arm64.app.tar.gz`, `-x64.app.tar.gz`), manifest platform keys, and secret names are spelled identically across spec, tasks, and interfaces. `APP_VERSION` bump (Task 3) matches the 0.1.1 surfaces in Tasks 5/6 smoke and downloads.

**Review Focus coverage:** (1) sidecar lock/orphan → Task 1 gate + stop-all + marker, Task 6 busy/IDLE E2E. (2) job-starts-during-download → Task 1 Rust re-check + Task 6 negative case. (3) sig mismatch → Task 4 generator pairing + Task 5 smoke equality + Task 6 tamper case. (4) keyless build break → Tasks 1/4 (committed config untouched; keyless `package:app` explicitly verified). (5) rsync deletes `/updates` → Task 5 exclusions + grep verification. (6) test pubkey shipped → Task 6 Step 2 grep proof + temp-only config.

**Proportion:** Six tasks for a signing-key feature spanning Rust, TS, CI, and hosting; each ends with a reviewable commit. No task writes another task's code; interfaces carry the contracts between them.
