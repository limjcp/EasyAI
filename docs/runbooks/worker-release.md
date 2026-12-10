# Worker release runbook (Windows + macOS)

Builds the KONX Worker desktop app (Tauri 2 shell plus the Node SEA sidecar)
for Windows and macOS. The workflow is `.github/workflows/worker-release.yml`.

The Windows NSIS installer must be built on Windows. The macOS DMGs must be
built on macOS. Neither artifact can be produced on the Linux VM, and this
repository's Windows CI job does not build or sign macOS binaries.

## Beta window

This is a temporary public beta: the control plane VM expires on **30 November
2026, 11:59 PM ET (1 December 2026, 04:59 UTC)**. Release artifacts and download
links are for that beta window only; do not present them as long-lived support.
The inference API remains invite-only.

## What runs where

| Job | Runner | Output |
| --- | --- | --- |
| `windows` | `windows-latest` | Unsigned NSIS installer (`KONX-Worker-Setup.exe`) plus its updater `.sig` |
| `macos` (`arm64`) | `macos-15` (Apple Silicon) | `aarch64` DMG, signed and notarized, plus `.app.tar.gz` updater artifact and `.sig` |
| `macos` (`x64`) | `macos-15-intel` (Intel) | `x86_64` DMG, signed and notarized, plus `.app.tar.gz` updater artifact and `.sig` |
| `release-windows` | `ubuntu-latest` | Windows assets on a `worker-v*` release |
| `release-macos` | `ubuntu-latest` | macOS assets on a `worker-v*` release |

`macos-13` and `macos-14` are retired and must not be used. This slice builds
separate Intel and Apple Silicon DMGs, not a universal binary: the Node SEA
sidecar embeds the runner's own Node binary, so a universal build would need a
manually lipo'd sidecar that is not CI-tested.

Triggers:

- `workflow_dispatch` — build all platforms and keep the artifacts on the
  workflow run. This is sufficient to publish to the site: download the
  artifacts and copy them to the host (see "Publish the Windows installer" and
  "Publish the macOS DMGs"). No tag is required.
- Push a tag matching `worker-v*` (for example `worker-v0.1.1`) — build all
  platforms, then attach the available artifacts to the GitHub Release. The tag
  is optional; only use it when a GitHub Release is also wanted.

The macOS lane is proven: run `44881360621` built, signed, notarized, and
stapled both the arm64 and x64 DMGs. It is not "never built"; a new run is the
current-build gate.

The release is published by two independent jobs. `release-windows` runs when
the Windows build succeeded, even if macOS failed. `release-macos` runs only
when both matrix legs succeeded. A **complete** release therefore requires all
seven Apple secrets and both macOS matrix runners; a Windows-only release is
still produced from a tag when the macOS lane is unavailable.

## Before the macOS job can run

The macOS job requires all of the following. Without them it fails early with a
clear `::error::missing repository secret ...` message.

1. A GitHub repository and remote. The workflow only runs from GitHub Actions;
   a local worktree is not enough.
2. An Apple Developer Program membership and a **Developer ID Application**
   certificate (not Apple Development, not Mac App Distribution). Notarization
   is performed by Apple's notary service and needs a paid membership.
3. The repository secrets in the table below.

### Required repository secrets

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | The Developer ID Application `.p12`, base64-encoded onto a single line |
| `APPLE_CERTIFICATE_PASSWORD` | Password chosen when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | Apple ID email used for notarization |
| `APPLE_PASSWORD` | App-specific password for that Apple ID (not the account password) |
| `APPLE_TEAM_ID` | Ten-character Apple Developer Team ID |
| `KEYCHAIN_PASSWORD` | Any random password for the temporary CI keychain |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri updater signing private key (secret names only here; never commit or print the value) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for the Tauri updater signing private key (name only; never commit or print the value) |

The workflow passes only `${{ secrets.* }}` values. It never writes credentials
into the repository and deletes the temporary keychain at the end of the job
(even when the build fails).

### Export the certificate

1. Open **Keychain Access → My Certificates** on a Mac that already has the
   Developer ID Application certificate.
2. Select the certificate **and its private key**. Expand the certificate if
   needed, select both items, right-click, choose **Export**, and confirm the
   dialog says **Export 2 items**. Save a `.p12` with a strong password. Use
   that password for `APPLE_CERTIFICATE_PASSWORD`. Exporting only the
   certificate produces a `.p12` with no signing identity and the workflow's
   identity check fails.
3. Base64-encode the `.p12` onto one line:

   ```bash
   openssl base64 -A -in DeveloperID.p12 > DeveloperID.p12.b64
   # or: base64 -i DeveloperID.p12 | tr -d '\n' > DeveloperID.p12.b64
   ```

4. Store the secrets (the `gh` CLI must be authenticated against the repo):

   ```bash
   gh secret set APPLE_CERTIFICATE < DeveloperID.p12.b64
   gh secret set APPLE_CERTIFICATE_PASSWORD
   gh secret set APPLE_SIGNING_IDENTITY --body "Developer ID Application: Your Name (TEAMID)"
   gh secret set APPLE_ID
   gh secret set APPLE_PASSWORD
   gh secret set APPLE_TEAM_ID
   gh secret set KEYCHAIN_PASSWORD
   ```

5. Remove the local `.p12` and base64 file after uploading.

`APPLE_SIGNING_IDENTITY` must match one of the identities printed by the
workflow's `security find-identity -v -p codesigning` step. The workflow fails
immediately after keychain import unless that list contains a
`Developer ID Application` identity and the configured
`APPLE_SIGNING_IDENTITY` appears in it. If it does not, the `.p12` was probably
exported without the private key.

## Run a release

1. Confirm `pnpm --filter @easyai/worker-ui typecheck` and the Windows build are
   green locally or in another workflow.
2. Run the workflow manually once:

   **Actions → Worker Release → Run workflow**

   The mac jobs fail fast if the Apple secrets are missing. Download the
   artifacts from the run page or with:

   ```bash
   gh run download --name konx-worker-windows
   gh run download --name konx-worker-macos-arm64
   gh run download --name konx-worker-macos-x64
   ```

3. For a tagged release:

   ```bash
   git tag worker-v0.1.1
   git push origin worker-v0.1.1
   ```

   The tag runs publish Windows and macOS assets independently. A macOS
   failure does not block the Windows installer from being attached, but a
   complete release needs all seven Apple secrets and both matrix legs.
   `workflow_dispatch` runs do not publish a GitHub Release; they only keep
   artifacts. Publishing to the site still works from those artifacts, so
   `workflow_dispatch` plus a manual copy to the host is sufficient and no tag
   is required.

## In-app updater releases

Release builds are signed with the Tauri updater key so installed apps can
verify updates downloaded from `https://konx.ai/updates/latest.json`. The
production public key is committed in `tauri.conf.json`
(`plugins.updater.pubkey`; a public key is not secret). The private key and
its password are never committed, printed, logged, or served as web assets:

- CI secrets (names only): `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Both the Windows and macOS jobs fail
  fast with a `missing repository secret ...` error naming the absent secret
  before building when either is unset.
- Offline backup: one backup alongside the Apple material under
  `C:\Users\admin\EasyAI-Apple` (path only — never record secret values in
  this repository, chat, or logs).

### Release-config merge

`createUpdaterArtifacts` stays off in the committed Tauri configs, because a
configured pubkey with no private key in the environment is a hard bundler
error for ordinary builds. Release builds merge
`apps/worker-ui/src-tauri/tauri.updater.release.conf.json` via
`tauri build --config ...`; it sets only
`bundle.createUpdaterArtifacts: true` and
`plugins.updater.windows.installMode: "passive"` — no pubkey or endpoint
override, so CI embeds the committed production pubkey.

- Windows CI builds with `pnpm --filter @easyai/worker-ui run
  package:app:release` (`bundle:sidecar`, then `tauri build --config
  src-tauri/tauri.updater.release.conf.json`, then
  `scripts/name-installer.mjs`), which also copies the versioned installer's
  sibling `.sig` to `KONX-Worker-Setup.exe.sig` when present. Ordinary
  keyless `package:app` builds are unaffected and skip the `.sig` copy.
- The macOS CI build previously had no `--config`; the release config is now
  its single `--config` (merged over `tauri.conf.json` in order with any
  future config listed after it) alongside the existing Apple
  signing/notarization environment. DMG signing/notarization is unchanged.
- Never use `--no-sign` for a published release.

### CI Windows artifact completeness check

Before relying on the CI Windows artifact for an updater release, verify it
is a complete installer: check its size is in the same class as a complete
local build (earlier CI Windows artifacts were smaller than local builds),
silent-install it, and confirm the bundled sidecar executable is present in
the install directory alongside the app (see "Verify installer metadata
before publishing" below). If the CI artifact is incomplete, fall back to an
operator-local `package:app:release` build with the signing key exported
from the secret store — never a keyless build.

### Generate the update manifest

Download the Windows artifact (`KONX-Worker-Setup.exe` and
`KONX-Worker-Setup.exe.sig`) and both macOS artifacts
(`*.app.tar.gz` and `*.app.tar.gz.sig`, uploaded alongside each DMG), then
generate the pinned `/updates/` layout and manifest from those exact files:

```bash
node scripts/generate-updates-manifest.mjs \
  --version 0.1.1 --notes "<release summary>" \
  --windows-exe <downloaded/KONX-Worker-Setup.exe> \
  --windows-sig <downloaded/KONX-Worker-Setup.exe.sig> \
  --arm64-tar <downloaded-arm64/<name>.app.tar.gz> \
  --arm64-sig <downloaded-arm64/<name>.app.tar.gz.sig> \
  --x64-tar <downloaded-x64/<name>.app.tar.gz> \
  --x64-sig <downloaded-x64/<name>.app.tar.gz.sig> \
  --out-dir <updates-out-dir>
```

The script requires all six inputs (signatures non-empty), copies each
artifact and its exact `.sig` to the version-pinned names
(`KONX-Worker-<version>-x64-setup.exe`,
`KONX-Worker-<version>-arm64.app.tar.gz`,
`KONX-Worker-<version>-x64.app.tar.gz`, plus matching `.sig` files), and
writes `latest.json` (`version`, `notes`, `pub_date`, and `windows-x86_64` /
`darwin-aarch64` / `darwin-x86_64` entries with trimmed signatures and
`https://konx.ai/updates/<pinned-name>` URLs). It refuses to overwrite an
existing pinned artifact with different bytes; publish a new version under
new pinned names and replace only `latest.json` to move users forward.

### Publish layout: `/updates/` (pinned) vs `/downloads/` (stable)

- `/srv/easyai/web/updates/` — version-pinned updater artifacts, their
  `.sig` files, and `latest.json`. Server state, like `/downloads/`: every
  site deploy must exclude it (`rsync --exclude=/updates`, see
  [`public-site.md`](public-site.md)). Never commit the binaries.
- `/srv/easyai/web/downloads/` — stable manual-download aliases:
  `KONX-Worker-Setup.exe` (overwritten each release) and the versioned macOS
  DMGs with `.sha256` files.

Existing 0.1.0 installs contain no updater, so the first updater-enabled
release (0.1.1) still needs one manual install; later releases can ride the
updater. The remote smoke gate
(`SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote`)
verifies `/updates/latest.json`, each artifact URL, and each manifest
signature against its published `.sig`.

### Key loss or leak

- **Lose the private key:** no existing install can ever auto-update again;
  every user must manually reinstall a build containing a new pubkey.
- **Leak the private key:** anyone can ship a "KONX update" that installed
  apps will trust. Rotate by shipping a manual release with a new pubkey.

### Local test-config E2E (Task 6)

The local end-to-end proof uses a dedicated *test* config (throwaway test
keypair, local HTTP endpoint, insecure transport allowed for test builds
only) merged for a local build only. That procedure and its outcomes are
recorded with Task 6 of
`docs/superpowers/plans/2026-12-09-in-app-updater.md`; a test-config build
or its pubkey must never be published.

## macOS details

- **Proven lane:** run `44881360621` built both DMGs, passed the signed-sidecar
  smoke test, and notarized/stapled both artifacts.
- **Minimum macOS:** 11.0 (Big Sur). Set in
  `apps/worker-ui/src-tauri/tauri.macos.conf.json`.
- **App data:** `~/Library/Application Support/KONX` (policy, device
  credentials, model cache, logs), resolved from `HOME` by the Rust core.
- **Targets:** `app` and `dmg`. The DMG installs into `/Applications`; the
  default Tauri DMG layout is used.
- **Sidecar path inside the bundle:** `KONX Worker.app/Contents/MacOS/easyai-worker`.
  Tauri strips the target triple from the `externalBin` name.
- **Sidecar build:** `pnpm --filter @easyai/worker-ui bundle:sidecar` emits
  `easyai-worker-aarch64-apple-darwin` or `easyai-worker-x86_64-apple-darwin`
  into `apps/worker-ui/src-tauri/binaries/` (gitignored). The script strips the
  copied Node signature, injects the SEA blob with a `NODE_SEA` Mach-O segment,
  disables the SEA code cache, ad-hoc signs the result, and `chmod 755`s it.
- **Rust tests:** each macOS runner runs
  `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml`
  before the bundle build (the same crate as
  `pnpm --filter @easyai/worker-ui test:core`), so the macOS `HOME` data-dir
  path and local time/idle implementations execute instead of only compiling.
  The workspace-wide command is not usable on a clean runner: the Tauri UI
  crate embeds `tauri::generate_context!()` against `frontendDist: "../dist"`,
  which is gitignored and is not built until `tauri build`.
- **Hardened-runtime entitlements:** Tauri re-signs the `externalBin` with
  `--options runtime`. Node/V8 needs JIT, so
  `apps/worker-ui/src-tauri/entitlements.macos.plist` grants
  `com.apple.security.cs.allow-jit`,
  `com.apple.security.cs.allow-unsigned-executable-memory`, and
  `com.apple.security.cs.disable-executable-page-protection`; it is referenced
  by `bundle.macOS.entitlements` in `tauri.macos.conf.json`. Without these the
  signed sidecar aborts at startup.
- **Signing:** the workflow imports the Developer ID certificate into
  `$RUNNER_TEMP/build.keychain` as a PKCS#12 aggregate
  (`security import ... -f pkcs12 -t agg`), makes it the default keychain, and
  appends it to the existing user keychain search list (the list is not
  replaced). It never touches the System keychain. It then fails unless
  `security find-identity -v -p codesigning` lists a `Developer ID Application`
  identity matching `APPLE_SIGNING_IDENTITY`. Tauri signs the `.app` with
  `APPLE_SIGNING_IDENTITY` and notarizes/staples the app when `APPLE_ID`,
  `APPLE_PASSWORD`, and `APPLE_TEAM_ID` are present.
- **Signed-sidecar smoke:** after signing/notarization and before artifact
  upload, the workflow runs
  `KONX Worker.app/Contents/MacOS/easyai-worker` with a temporary `HOME`, a
  temporary `DEVICE_KEY_PATH`, and no `ENROLL_TOKEN`. It requires a nonzero
  exit and `ENROLL_TOKEN is required for the first run` in the output. This
  catches a JIT abort that the pre-sign sidecar smoke test cannot.
- **DMG caveat:** Tauri signs the DMG but does **not** notarize it. The workflow
  runs `xcrun notarytool submit <dmg> --wait`, checks the result is `Accepted`,
  then `xcrun stapler staple` and `xcrun stapler validate`. It also checks the
  `.app` with `codesign --verify --deep --strict` and `spctl`, and the DMG with
  `spctl --type open --context context:primary-signature`.
- **Local build (native arch only):**

  ```bash
  pnpm --filter @easyai/worker-ui package:app:mac
  ```

  This runs `bundle:sidecar` and `tauri build --bundles app,dmg` for the host
  architecture. A local build is ad-hoc signed unless the `APPLE_*` variables
  are exported, and Gatekeeper blocks unnotarized builds on other Macs. Building
  the Intel DMG on an Apple Silicon Mac requires the `x86_64-apple-darwin`
  target, the matching Node binary for the sidecar, and:

  ```bash
  pnpm --filter @easyai/worker-ui exec tauri build \
    --target x86_64-apple-darwin --bundles app,dmg
  ```

  CI does this on the correct runner instead of cross-compiling.

## Windows details

- **Runner:** `windows-latest`. Requires Node 22 and pnpm 10.34.9.
- **Command:** `pnpm --filter @easyai/worker-ui package:app` (sidecar, Tauri
  NSIS build, then `scripts/name-installer.mjs`) for ordinary builds. The
  release workflow instead runs `package:app:release`, which merges
  `tauri.updater.release.conf.json` (see "In-app updater releases" above).
- **Output:** `apps/worker-ui/src-tauri/target/release/bundle/nsis/KONX-Worker-Setup.exe`,
  plus `KONX-Worker-Setup.exe.sig` on release builds. The workflow uploads
  that documented installer and its `.sig`, not the raw
  `<productName>_<version>_<arch>-setup.exe` file.
- **The Windows installer is unsigned.** It is not code-signed and will trigger
  Windows SmartScreen ("Unknown publisher"). Do not describe it as signed. The
  download page must keep the SmartScreen warning.
- The Windows job has no Apple secrets and does not need a macOS runner.

### Verify installer metadata before publishing

Install the freshly built NSIS package silently on a Windows machine and check
that both the uninstall registry entry and the installed executable identify
**KONX** as the publisher/company, not `easyai`:

```powershell
# Silent per-user install, then read the metadata.
Start-Process .\KONX-Worker-Setup.exe -ArgumentList '/S' -Wait
(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
  Where-Object { $_.DisplayName -eq 'KONX Worker' }).Publisher
(Get-Item "$env:LOCALAPPDATA\KONX Worker\easyai-worker-ui.exe").VersionInfo.CompanyName
```

Both values must be `KONX`. `bundle.publisher` in `tauri.conf.json` drives them;
the bundle identifier stays `com.easyai.worker`. If either value says `easyai`,
stop and rebuild before publishing.

### Publish the Windows installer

Build the installer on Windows with
`pnpm --filter @easyai/worker-ui package:app`, then copy the produced
`apps/worker-ui/src-tauri/target/release/bundle/nsis/KONX-Worker-Setup.exe`
to the deploy host. Do **not** commit the installer binary; the hosted files
are server state.

```bash
# Run on the deploy host. Copy the built installer there first.
sudo mkdir -p /srv/easyai/web/downloads
sudo install -m 0644 KONX-Worker-Setup.exe \
  /srv/easyai/web/downloads/KONX-Worker-Setup.exe
sha256sum /srv/easyai/web/downloads/KONX-Worker-Setup.exe \
  | awk '{ print $1 }' \
  | sudo tee /srv/easyai/web/downloads/KONX-Worker-Setup.exe.sha256 >/dev/null
```

### Publish the macOS DMGs

Build both DMGs on macOS or download them from the release workflow, then copy
them to the deploy host. The CI artifacts keep Tauri's names, which contain
spaces; rename them to the documented download names first. Do **not** commit
the DMGs; the hosted files are server state.

```bash
# Run on the deploy host. Copy the built DMGs there first.
mv "KONX Worker_0.1.1_aarch64.dmg" KONX-Worker-0.1.1-arm64.dmg
mv "KONX Worker_0.1.1_x64.dmg" KONX-Worker-0.1.1-x64.dmg

sudo mkdir -p /srv/easyai/web/downloads
sudo install -m 0644 KONX-Worker-0.1.1-arm64.dmg \
  /srv/easyai/web/downloads/KONX-Worker-0.1.1-arm64.dmg
sudo install -m 0644 KONX-Worker-0.1.1-x64.dmg \
  /srv/easyai/web/downloads/KONX-Worker-0.1.1-x64.dmg

# Regenerate the published checksums from the renamed files, after the rename.
for file in KONX-Worker-0.1.1-arm64.dmg KONX-Worker-0.1.1-x64.dmg; do
  sha256sum "/srv/easyai/web/downloads/$file" \
    | awk '{ print $1 }' \
    | sudo tee "/srv/easyai/web/downloads/$file.sha256" >/dev/null
done
```

`/srv/easyai/web/downloads/` and `/srv/easyai/web/updates/` are not part of
`apps/web/dist/`, so every site deploy must exclude both from `rsync`
(`--exclude=/downloads --exclude=/updates`; see
[`docs/runbooks/public-site.md`](public-site.md)). After publishing the three
artifacts, run the remote deploy gate from the repository root:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

The gate streams each served artifact (the installer and both DMGs), hashes the
served bytes, and fails unless each digest matches the checksum in the served
`.sha256`. Publish each artifact and its checksum together and re-run the gate
after every replacement.

## Troubleshooting

- **`missing repository secret`** — add the secret listed in the error. Forked
  repositories and pull requests do not receive repository secrets.
- **`security import` fails** — the base64 value is usually wrapped or includes
  a trailing newline that broke the single line, or the `.p12` password is
  wrong. Re-export and re-encode with `openssl base64 -A`. The workflow imports
  with `-f pkcs12 -t agg`; if the error mentions an unsupported PKCS#12
  algorithm or MAC (common with OpenSSL 3/PBES2-encrypted exports), re-export
  the certificate with a compatible `.p12` (for example `openssl pkcs12
  -export -legacy`) and upload that value.
- **`no identity found` / identity check fails** — the `.p12` was exported
  without its private key, or `APPLE_SIGNING_IDENTITY` does not exactly match
  the certificate name and team ID printed by `security find-identity`. In
  Keychain Access, select the certificate **and private key** and export
  **2 items**.
- **Notarization status `Invalid`** — the workflow prints the notary log. Common
  causes are a Development certificate instead of Developer ID Application, a
  missing hardened runtime, or an unsigned nested binary (the sidecar).
- **macOS says the DMG “is damaged” or “Apple cannot check it”** — this is
  Gatekeeper rejecting an unnotarized or unstapled build, not necessarily a
  corrupt download. Verify with
  `spctl --assess --type open --context context:primary-signature -v <dmg>`
  and confirm the DMG notarization/stapling step ran. If the file was only
  signed (for example a local build without Apple credentials), it is expected
  to be blocked on other Macs.
- **Artifacts missing** — `workflow_dispatch` runs keep artifacts on the run
  page; only `worker-v*` tags create a GitHub Release.

## Known limits

- No universal macOS binary in this slice; Apple Silicon and Intel users get
  separate DMGs.
- The Windows installer is not Authenticode code-signed; for updater
  downloads the Tauri updater signature is the trust gate. In-app updates are
  user-confirmed (no silent installs, forced updates, or downgrades).
- The macOS pipeline is proven by run `44881360621`, which built, signed,
  notarized, and stapled both DMGs. Each new release run remains the gate for
  its own build; there is no separate Mac GUI test.
