# KONX Worker In-App Updater — Design

Status: Proposed for approval — 2026-12-09
Branch: `feat/in-app-updater` (based on `7f03dfb` on `feat/wallet-recovery`)

## 1. Intent

Users who install KONX Worker today stay on that exact build forever. Every fix
(wallet recovery, macOS auto-install) requires them to notice a release,
download a new installer/DMG from konx.ai, and reinstall manually. Most will
never do that, so the installed base silently drifts behind the live server.

Add a real in-app updater using Tauri 2's official updater plugin so a user
opens the app, sees "an update is available", clicks **Update**, and the app
downloads, verifies, installs, and restarts itself.

## 2. Goals

- Check for a newer KONX Worker version automatically after startup.
- Notify the user inside the app with release notes/version, **Update now**,
  and **Later** (user confirms; nothing installs or restarts on its own).
- Download and install the correct signed artifact for the platform
  (Windows NSIS x64, macOS Apple Silicon, macOS Intel), then restart the app
  so the new version runs.
- Verify every artifact with an embedded public key before installing.
  An unsigned or tampered download must never execute.
- Reuse the existing release pipeline (`worker-release.yml`, signed/notarized
  macOS DMGs) and the existing static host (same VM/Caddy at konx.ai).
- Allow a manual "Check for updates" action so users are not dependent on
  restart timing.
- Never break a running worker: an update must not install over a locked
  sidecar binary, kill a job mid-flight, orphan the sidecar/Ollama child, or
  silently leave the worker offline after restart (see §5.3).

## 3. Non-goals

- No forced/auto-silent installs or automatic restarts.
- No staged rollout percentages, A/B channels, or beta channel.
- No server-side changes to jobs, credits, wallet, chat, or API contracts.
- No user accounts, telemetry, or update analytics. The check must not send
  prompts, wallet data, or identifiers beyond what the updater plugin sends
  by default (target/version), and konx.ai access logs already apply.
- No downgrade support: once updated, going back is a manual reinstall of an
  old installer (the plugin refuses older versions).

## 4. Approaches considered

### A. Tauri official updater plugin (chosen)

`tauri-plugin-updater` (Rust) + `@tauri-apps/plugin-updater` (JS), with
`@tauri-apps/plugin-process` for relaunch. This is Tauri 2's supported path:
it produces signed updater artifacts at bundle time
(`createUpdaterArtifacts: true`), verifies signatures against an embedded
public key, handles NSIS silent install on Windows and `.app.tar.gz`
replacement on macOS, and is what Tauri CI templates use.

Trade-off: releases must be signed with a dedicated updater private key.
That key becomes a permanent asset (see §7).

### B. Notify-only version check (rejected for this release)

App fetches a version file, shows "new version available", links to
konx.ai/download. No signing key, much safer to ship — but the user still
manually downloads and reinstalls, which is exactly the friction this
feature exists to remove. Kept as the fallback if key custody (§7) is not
acceptable.

### C. Custom downloader (rejected)

Hand-rolled "download installer, run it silently" logic. Reinvents signature
verification, platform install quirks (NSIS `/S`, macOS app replacement,
running-sidecar file locks), and restart semantics. Strictly worse than A.

## 5. How it works

### 5.1 Build-time signing

- Generate one updater keypair with the Tauri CLI signer
  (`tauri signer generate`). The **public key** is embedded in every build
  (`plugins.updater.pubkey` in `tauri.conf.json`).
- The **private key + password** live only in GitHub Actions secrets
  (`TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) for CI
  release signing, plus one offline backup held by the operator (see §7).
  They never enter git, the webview, logs, or the VM web root.
- **`createUpdaterArtifacts` stays `false` in the committed configs.**
  With a pubkey configured but no private key in the environment, Tauri's
  bundler hard-errors ("public key found, but no private key"), which would
  break every ordinary local/CI build. Release builds instead merge a
  dedicated release config (`tauri.updater.release.conf.json`, via
  `tauri build --config ...`) that sets `bundle.createUpdaterArtifacts: true`
  and exports the real `TAURI_SIGNING_PRIVATE_KEY` /
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` environment variables (Tauri does not
  read `.env` files). A `package:app:release` script wraps that path for the
  operator; everyday `package:app` builds are unaffected. `--no-sign` is the
  only skip and must never be used for a published release.
- Release signing happens in CI (`worker-release.yml`), which is the
  preferred release path: the production key never needs to live on a dev
  machine except for the one offline backup in §7. A local release build is
  permitted only with the key exported from the operator's secret store —
  a keyless local build produces no updater artifacts and must not be
  published as an update.
- A signed release build emits, next to each installer/DMG:
  - Windows: the versioned `KONX Worker_<version>_x64-setup.exe` plus its
    sibling `.sig` (Tauri does **not** emit a stable-named `.sig`; pairing
    and renaming is the publish step's job, §5.2/§6).
  - macOS: the signed/notarized `.app` updater tarball
    (`KONX Worker.app.tar.gz`) + `.sig`, in addition to the existing DMG.
    The DMG itself is not the updater artifact.

### 5.2 Update manifest

Publish a static manifest at `https://konx.ai/updates/latest.json`,
following the Tauri updater endpoint format:

```json
{
  "version": "0.1.1",
  "notes": "Wallet recovery codes and one-click macOS setup.",
  "pub_date": "2026-12-09T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<contents of the renamed Windows .sig>",
      "url": "https://konx.ai/updates/KONX-Worker-0.1.1-x64-setup.exe"
    },
    "darwin-aarch64": {
      "signature": "<contents of the arm64 tarball .sig>",
      "url": "https://konx.ai/updates/KONX-Worker-0.1.1-arm64.app.tar.gz"
    },
    "darwin-x86_64": {
      "signature": "<contents of the x64 tarball .sig>",
      "url": "https://konx.ai/updates/KONX-Worker-0.1.1-x64.app.tar.gz"
    }
  }
}
```

- Static file on the same VM under `/srv/easyai/web/updates/`, served by the
  existing Caddy site. `latest.json` gets `Cache-Control: no-cache`
  (freshness matters more than caching; the file is a few KB — the existing
  Caddy `@html` catch-all already does this). The artifact files get
  explicit Caddy matchers for immutable caching and correct content types
  (the current MIME pins only cover `/downloads`), so add `/updates`
  matchers in `deploy/Caddyfile.site`.
- Artifact URLs in the manifest are **version-pinned and URL-safe**
  (`KONX-Worker-<version>-x64-setup.exe`, `KONX-Worker-<version>-arm64.app.tar.gz`,
  `KONX-Worker-<version>-x64.app.tar.gz`). Stable aliases live only under
  `/downloads/`. Never overwrite a file a published manifest points at —
  a client mid-download must receive exactly the bytes its signature was
  made over, or Tauri correctly refuses the install.
- The manifest is generated during release publishing by a publish script
  that copies each selected build's exact sibling `.sig`, renames artifacts
  to the pinned names above, and writes `latest.json` from those files —
  never hand-edited with placeholder signatures. Remote smoke asserts each
  platform's manifest `signature` is non-empty and equals the published
  `.sig` contents, not merely that URLs return 200.
- Only HTTPS endpoints are configured (`endpoints: ["https://konx.ai/updates/latest.json"]`).

### 5.3 Runtime behaviour

- Rust: register `tauri_plugin_updater` **and** `tauri_plugin_process` in the
  Tauri builder (the capability alone does nothing); add the
  `updater:default` capability (check/download/install) and
  `process:allow-restart` in `capabilities/default.json`. The webview never
  receives the private key, the sidecar port/token, or session tokens — the
  plugin API is the only surface.
- JS: on app start (after first paint, non-blocking), call the updater
  `check()`. Also expose a manual **Check for updates** button (Status tab).
  A periodic re-check while the app stays open is deferred unless trivial
  (see §9).
- If `check()` returns an update:
  - Show a dismissible banner/notice: "KONX Worker {version} is available"
    + release notes, with **Update** and **Later**.
  - **Later** dismisses it for this session (no nagging, no persistence of
    the dismissal beyond the session; next launch may check again).
  - **Update** runs the two-phase flow below (never a single
    `downloadAndInstall()`, so state is re-checked after the download).
- Errors (offline, endpoint down, signature mismatch) are shown as a calm
  non-blocking message with retry via the manual check. A failed check
  never blocks worker operation.

**Install sequence (running-worker safety).** On Windows the NSIS installer
overwrites the bundled sidecar executable, which a *running* sidecar locks —
even in `IDLE` — and Tauri's Windows `install()` launches the installer then
calls `std::process::exit(0)`, skipping the app's `RunEvent::Exit` handler
entirely. Relying on normal exit cleanup would orphan the sidecar (and any
setup-started Ollama child). So installing is an explicit pre-install step:

1. **Download** (`update.download()`) with progress. No state changes yet;
   the worker keeps running.
2. **Re-check worker state authoritatively** in Rust at install time:
   refuse (with a "finish the current job first" message) while the sidecar
   is `RESERVED`, `LOADING`, or `EXECUTING` — a job may have started during
   the download. `IDLE` (or stopped) may proceed.
3. **Stop cleanly**: a Rust pre-install command stops all supervisors and
   calls `setup.shutdown()` (kills a self-started Ollama), and records
   whether the worker was running in a small marker file in the data dir
   (e.g. `update-resume`), so the post-update launch can restore it.
4. **Install** (`update.install()`), with NSIS `installMode: passive`
   chosen explicitly (the per-user installer cannot use `quiet`):
   - **Windows:** the installer restarts the app itself
     (`restart_after_install` defaults true). `install()` never returns
     normally — the process exits inside the plugin — so the JS must treat
     "installing…" as terminal and never call `relaunch()` afterwards.
   - **macOS:** after `install()`, call process-plugin `relaunch()`.
5. **Auto-resume**: on startup, if the `update-resume` marker exists and
   policy allows contribution, clear the marker and restart the worker the
   same way the Status-tab Start does (using the saved session; wallet,
   data dir, and policy untouched). If the worker was stopped before the
   update, no marker is written and it stays stopped. If auto-resume fails,
   clear the marker and surface the existing error state — never loop.

Updater changes no data-dir, session, recovery-code, or wallet behaviour;
the new build starts against the same `%APPDATA%\KONX` state.

### 5.4 Versioning

- Bump the app version for the first updater-enabled release
  (0.1.0 → 0.1.1) in **every** version surface, not just the Tauri configs:
  `tauri.conf.json`, `tauri.macos.conf.json` (if it pins a version),
  `Cargo.toml`, `apps/worker-ui/package.json`, the hardcoded
  `APP_VERSION` in `apps/worker-ui/src/controller.ts` (or switch it to the
  Tauri `getVersion()` API), the DMG filenames/links in
  `apps/web/src/pages/download.astro` and
  `apps/web/src/content/docs/worker/install.md`, `tests/download.spec.ts`,
  `scripts/smoke-site.mjs`, and both runbooks. The updater only offers
  strictly newer versions.
- The manual 0.1.1 download replaces the 0.1.0 artifacts the site links to:
  Windows keeps the stable `/downloads/KONX-Worker-Setup.exe` name
  (overwritten); macOS links move to
  `/downloads/KONX-Worker-0.1.1-arm64.dmg` / `...-x64.dmg` with fresh
  `.sha256` files. Old 0.1.0 DMGs may remain on the server unlinked; remote
  smoke validates the 0.1.1 names/hashes, so a stale-file publish fails
  loudly instead of passing against old builds.
- **One last manual install:** builds before this feature contain no
  updater, so existing 0.1.0 users cannot be reached automatically. The
  first updater-enabled build (0.1.1) must be published as a normal manual
  download; every later release can ride the updater. The download page/docs
  should say "install 0.1.1 once to enable automatic updates" only if a
  public note is wanted — otherwise silent.

## 6. Release pipeline changes

- `.github/workflows/worker-release.yml` (the release path — both Windows and
  macOS releases are built here so the production key lives only in GitHub
  secrets + the offline backup):
  - Windows and macOS jobs: export the two `TAURI_SIGNING_*` secrets and build
    with the merged release config (`createUpdaterArtifacts: true`).
    Windows uploads the versioned setup exe **and its sibling `.sig`**;
    macOS uploads the `.app.tar.gz` updater artifact and its `.sig`
    alongside the existing DMG (DMG flow/signing/notarization unchanged).
  - The job that currently uploads only the stable-named Windows exe must
    also surface the versioned exe + `.sig` for the publish step.
  - A publish step (tag or manual, matching how releases are currently
    published to the VM) that: downloads artifacts, copies each build's
    exact `.sig`, renames artifacts to the version-pinned `/updates/` names
    (§5.2), writes `/srv/easyai/web/updates/latest.json` from those files,
    and updates the existing `/downloads/` stable names/checksums to the
    same 0.1.1 builds.
  - Before relying on the CI Windows artifact for the updater release,
    verify it is a complete installer (sidecar included, current size
    class); earlier CI Windows artifacts were smaller than local builds and
    the local installer was published instead. If CI's Windows artifact
    cannot be made correct, the fallback is an operator-local release build
    (`package:app:release`) with the key exported from the secret store —
    never a keyless build.
- **`/updates/` is server state, like `/downloads/`.** The site deploy
  (`rsync -a --delete --exclude=/downloads`) would otherwise delete it on
  the next routine deploy and 404 every update check. Add
  `--exclude=/updates` to every site-deploy path and runbook, and add the
  Caddy matchers from §5.2. Document this in `deploy/README.md` and
  `docs/runbooks/public-site.md`.
- `scripts/smoke-site.mjs`: extend remote checks to fetch
  `/updates/latest.json`, assert all three platforms present with HTTPS
  URLs, each URL returns 200, and each manifest `signature` is non-empty
  and equals the published `.sig` contents. (Full hash verification of
  `/downloads/` artifacts stays as-is.)
- Runbooks (`worker-release.md`, `public-site.md`): document the signing
  secrets, release-config merge, manifest generation/pairing, the
  `/updates` deploy exclusion, and the "0.1.0 users need one manual
  install" caveat.

## 7. Signing-key custody (the one irreversible decision)

The updater private key is the trust root for every future update.

- **Lose it:** no old installs can ever auto-update again; every user must
  manually reinstall a build containing a new embedded pubkey. Recoverable,
  but painful.
- **Leak it:** anyone can ship a "KONX update" that installed apps will
  trust. Mitigated by GitHub-secrets-only storage, never committing it,
  and rotating by shipping a manual release with a new pubkey.
- Plan: generate the keypair once on the operator machine; store the private
  key + password in (a) GitHub repo secrets for CI and (b) one offline
  backup (password manager / encrypted file outside the repo, e.g. alongside
  the existing Apple material in `C:\Users\admin\EasyAI-Apple`). The public
  key is committed in `tauri.conf.json` — it is not secret.
- The key/password values themselves are never printed in chat, logs, or
  commits during implementation; the implementer wires secret *names* and
  the operator performs generation/backup, or the implementer generates and
  hands over only file paths.

## 8. Testing

- Pure-logic UI state tests (existing Vitest style): update-available,
  dismissed (Later), downloading progress, failure/retry, executing-job
  deferral, manual-check result messages. No DOM framework assumed; extract
  a small pure state machine if needed, matching existing screen patterns.
- Rust: `cargo test -p easyai-worker-core` stays green; capability/permission
  names verified against the plugin crates at implementation time.
- Local end-to-end (the real proof) needs a **dedicated test config** merged
  with `--config` — the committed production pubkey cannot verify
  test-signed artifacts, and Tauri release builds reject plain-HTTP
  endpoints. The test config sets a throwaway test pubkey, a local endpoint,
  `dangerousInsecureTransportProtocol: true` (test builds only, never
  shipped), and `bundle.createUpdaterArtifacts: true`. Then: build the
  updater-enabled app with the test config, serve a version-bumped test
  `latest.json` + test-signed artifacts from a local static server, and
  confirm: prompt appears → Update → download → install → app relaunches
  on the new version with wallet/session intact and a previously running
  worker auto-resumed. Repeat the negative cases: tamper one byte of the
  artifact or signature → install refuses; start a job during download →
  install refuses at the re-check. The test build/config must never be
  published; document the test-config path in the runbook.
- CI: macOS jobs must succeed with updater artifacts produced (this also
  proves the currently-unproven macOS compile path for the new Rust dep).
  No real-Mac GUI test (existing caveat).
- Regression: full `pnpm test`, web e2e if the download page copy changes,
  remote smoke including the new `/updates/latest.json` checks.

## 9. Deferred / builder decisions

- Periodic re-check interval while the app remains open (e.g. every 24h):
  implement only if it is a few lines with a timer cleanup; otherwise
  startup + manual is enough for the beta.
- Exact banner placement (global notice area vs Status tab card): builder's
  call, reusing existing notice/chip styles; keep it non-modal.
- Whether **Later** persists per-version (localStorage) — default: session
  only, simpler and less state to corrupt.
- Windows Authenticode: not required for the updater to function (Tauri
  signature verification is the trust gate) and out of scope; SmartScreen
  behaviour on the *manual* installer is unchanged.
- Forced updates, staged rollout, changelog page: deferred.

## 10. Deployment / rollback

- No DB migration, no server deploy. Web change is only the new static
  `/updates/` directory (+ smoke checks); publish new artifacts to both
  `/downloads/` (existing names) and `/updates/` (manifest URLs).
- Rollback of a bad release: publish a manifest pointing at a fixed newer
  version. Already-updated users will not downgrade automatically; they
  keep the bad build until a fixed newer one ships, or reinstall manually.
  This is why the first updater release gets the full local E2E in §8.
- Sites/docs copy, if touched, must not promise "$KONX" token features;
  credits stay internal/non-spendable. Beta infra deletion date
  (`2026-12-01T04:59:59Z`) is unchanged by this feature.

## 11. Acceptance

1. Fresh 0.1.1 install on Windows: starting the app with a newer manifest
   published shows the update prompt; **Update** installs it and the app
   relaunches on the new version with the same worker session/wallet.
2. **Later** dismisses without downloading; manual check re-offers it.
3. Tampered artifact/signature → install refused, app keeps running.
4. While the worker is `RESERVED`/`LOADING`/`EXECUTING` (including a job
   that starts during the download), install is refused with a clear
   message; an `IDLE` running worker is stopped cleanly (no orphaned
   sidecar/Ollama) and auto-resumed after the update, while a stopped
   worker stays stopped.
5. macOS CI produces signed updater artifacts + manifest entries for both
   architectures; DMGs unchanged and still signed/notarized.
6. `latest.json` over HTTPS passes remote smoke; private key appears in no
   repo file, log, or web asset. Full test suites green.
