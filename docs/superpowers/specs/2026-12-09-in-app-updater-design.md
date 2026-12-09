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
- Set `bundle.createUpdaterArtifacts: true` in the Windows and macOS Tauri
  configs so `tauri build` emits, next to each installer/DMG:
  - Windows: `KONX-Worker-Setup.exe` + `KONX-Worker-Setup.exe.sig`
  - macOS: the signed/notarized `.app` updater tarball
    (`KONX Worker.app.tar.gz`) + `.sig`, in addition to the existing DMG.
- CI signs with the env secrets. Local dev builds use a throwaway keypair or
  are built without updater artifacts; the shipped pubkey always wins at
  verification time, so local test builds simply won't self-update.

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
      "signature": "<contents of KONX-Worker-Setup.exe.sig>",
      "url": "https://konx.ai/updates/KONX-Worker-Setup.exe"
    },
    "darwin-aarch64": {
      "signature": "<contents of the macOS arm64 tarball .sig>",
      "url": "https://konx.ai/updates/KONX-Worker-arm64.app.tar.gz"
    },
    "darwin-x86_64": {
      "signature": "<contents of the macOS x64 tarball .sig>",
      "url": "https://konx.ai/updates/KONX-Worker-x64.app.tar.gz"
    }
  }
}
```

- Static file on the same VM under `/srv/easyai/web/updates/`, served by the
  existing Caddy site with `Cache-Control: no-cache` (freshness matters more
  than caching; the file is a few KB). Artifacts use version-pinned file
  names so they can be cached immutably.
- The manifest is generated during release publishing from the real `.sig`
  files and artifact hashes — never hand-edited with placeholder signatures.
- Only HTTPS endpoints are configured (`endpoints: ["https://konx.ai/updates/latest.json"]`).

### 5.3 Runtime behaviour

- Rust: register `tauri_plugin_updater` in the Tauri builder; add the
  `updater:default` capability (and `process:allow-restart` for relaunch) in
  `capabilities/default.json`. The webview never receives the private key,
  the sidecar port/token, or session tokens — the plugin API is the only
  surface.
- JS: on app start (after first paint, non-blocking), call the updater
  `check()`. Also expose a manual **Check for updates** button (Status tab).
  A periodic re-check while the app stays open is deferred unless trivial
  (see §9).
- If `check()` returns an update:
  - Show a dismissible banner/notice: "KONX Worker {version} is available"
    + release notes, with **Update** and **Later**.
  - **Later** dismisses it for this session (no nagging, no persistence of
    the dismissal beyond the session; next launch may check again).
  - **Update** downloads with progress, verifies the signature, installs,
    then relaunches the app via the process plugin.
- If the worker sidecar is actively executing a job, the design must not
  restart it mid-job: the Update action is disabled/deferred with a
  "finish the current job first" message while state is `EXECUTING`
  (reuse the existing status snapshot the UI already polls).
- Errors (offline, endpoint down, signature mismatch) are shown as a calm
  non-blocking message with retry via the manual check. A failed check
  never blocks worker operation.
- After install + relaunch, shutdown must kill the supervised sidecar
  cleanly (existing exit path) so the new build starts against the same
  `%APPDATA%\KONX` data dir, saved session, and wallet. Updater changes no
  data-dir, session, or wallet behaviour.

### 5.4 Versioning

- Bump the app version for the first updater-enabled release
  (0.1.0 → 0.1.1) consistently in `tauri.conf.json`, `tauri.macos.conf.json`
  (if it pins a version), `Cargo.toml`, and `package.json`. The updater only
  offers strictly newer versions.
- **One last manual install:** builds before this feature contain no
  updater, so existing 0.1.0 users cannot be reached automatically. The
  first updater-enabled build (0.1.1) must be published as a normal manual
  download; every later release can ride the updater. The download page/docs
  should say "install 0.1.1 once to enable automatic updates" only if a
  public note is wanted — otherwise silent.

## 6. Release pipeline changes

- `.github/workflows/worker-release.yml`:
  - Windows job: pass the two `TAURI_SIGNING_*` secrets to the Tauri build so
    artifacts are signed; upload the `.exe` **and** `.exe.sig`.
  - macOS jobs: same secrets; upload the `.app.tar.gz` updater artifact and
    its `.sig` alongside the existing DMG (DMG flow/signing/notarization
    unchanged).
  - A publish step (tag or manual, matching how releases are currently
    published to the VM) that: downloads artifacts, writes
    `/srv/easyai/web/updates/latest.json` from the real signatures, places
    artifacts under `/updates/`, and keeps the existing `/downloads/` stable
    names/checksums untouched.
- Local Windows release build (`pnpm package:app`) signs with the same
  secrets from the operator's secret store only when publishing; a plain
  local build without the key produces an unsigned-updater artifact that
  must not be published as an update.
- `scripts/smoke-site.mjs`: extend remote checks to fetch
  `/updates/latest.json`, assert all three platforms present with HTTPS
  URLs, and confirm each URL returns 200. (Full hash verification of
  downloads stays as-is.)
- Runbooks (`worker-release.md`, `public-site.md`): document the signing
  secrets, manifest generation, and the "0.1.0 users need one manual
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
- Local end-to-end (the real proof): build 0.1.1 with a **test** keypair,
  serve a test `latest.json` + artifacts from a local static server,
  install 0.1.0-with-updater-code locally, confirm: prompt appears → Update
  → download → install → app relaunches as 0.1.1 with wallet/session intact.
  Repeat the negative case: tamper one byte of the artifact or signature →
  install refuses.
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
4. While a job is executing, Update is deferred with a clear message.
5. macOS CI produces signed updater artifacts + manifest entries for both
   architectures; DMGs unchanged and still signed/notarized.
6. `latest.json` over HTTPS passes remote smoke; private key appears in no
   repo file, log, or web asset. Full test suites green.
