# KONX Rebrand Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebrand the visible product from EasyAI to KONX while keeping the live `easyai.easyportal.live` hostname, the `com.easyai.worker` bundle identifier, and existing contributor wallets.

**Architecture:** Change only user-facing branding on the Astro site and Tauri worker app. Add a one-time wallet copy from the legacy `EasyAI` data directory to a new `KONX` data directory before the old EasyAI app is uninstalled. Keep all server, database, API, package, sidecar, and signing identifiers unchanged.

**Tech Stack:** Astro 5, TypeScript, plain CSS, Tauri 2, Rust, pnpm workspace, Playwright, Vitest, Cargo tests, NSIS, GitHub Actions macOS builds.

**Spec:** `docs/superpowers/specs/2026-11-21-konx-rebrand-design.md`

## Global Constraints

- Current code base: `master` at `0690e32`; this plan is committed on top of the design commits `7d7d94a` and `5f01e73`. Create the implementation branch from the plan commit.
- Brand names: **KONX**, **KONX Worker**, **KONX API**, **KONX credits**. Never `$KONX`, token, crypto, blockchain, exchange, cash-out, or wallet address in this release.
- Keep `https://easyai.easyportal.live`, `SITE_URL`, `com.easyai.worker`, `oc_sk_`, `@easyai/*`, `easyai-worker`, `WORKER_*`, existing API routes, database schema, signing identity, and existing localStorage keys (`easyai.worker.controlPlaneUrl`, `easyai-theme`, `easyai-qualification`).
- Data migration: copy `device-key.json`, `refresh-token`, and `policy.json` from the legacy EasyAI data directory to the new KONX data directory. Never delete or overwrite legacy files. Copy only missing KONX files. If the copy fails, run from the legacy directory for that launch and show a warning; never tell the user to uninstall EasyAI until the copy succeeds.
- Old EasyAI uninstaller deletes `%APPDATA%\EasyAI\{device-key.json,refresh-token,policy.json}`. The copy must happen before the user uninstalls EasyAI. The old app must be closed before the first KONX launch.
- Beta deletion is `2026-12-01T04:59:59Z`; user-facing copy is **30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC)**. Remove every stale **22 November 2026** reference.
- KONX artifacts: `KONX-Worker-Setup.exe`, `KONX-Worker-0.1.0-arm64.dmg`, `KONX-Worker-0.1.0-x64.dmg`, each with a `.sha256`. Old EasyAI artifacts may remain but the page must not link them.
- Windows installer remains unsigned; macOS builds remain signed/notarized. No Mac GUI test exists; the CI workflow is the macOS build gate.
- App icons regenerate from the existing website rail/signal mark. Do not introduce a second logo.
- No server-side, database-schema, API, DNS, TLS, or Caddy changes. The app-data copy is a local client migration.
- No user-facing `EasyAI` remains. Allowlist: `easyai.easyportal.live`, `com.easyai.worker`, `easyai-worker`, `@easyai/*`, `oc_sk_`, `seed@easyai.local`, legacy-data compatibility text, repository name, and historical docs/specs.
- No fake live data, no public signup, no public API keys, no credit spending.

## Review Focus

1. **Existing wallet upgrade:** a contributor with an old EasyAI wallet and installed EasyAI app must close EasyAI, install KONX, get a copied session, see the same worker ID and balance, uninstall EasyAI, reopen KONX, and still see the balance. The copy-failure fallback must show a warning and must not recommend uninstalling EasyAI.
2. **Download artifacts:** all three KONX files return 200 with the right MIME type, non-empty bodies, and hashes matching their served `.sha256`. Old EasyAI artifacts may exist but must not be linked.
3. **Brand leaks and false claims:** no user-facing `EasyAI` remains; no `$KONX`/crypto language appears; the visual mark and icon are consistent.
4. **Beta date truthfulness:** every user-facing page, doc, test, and runbook says 30 November 2026, 11:59 PM ET / 1 December 2026, 04:59 UTC, never 22 November 2026.
5. **macOS and packaging:** both KONX DMGs are signed, notarized, stapled, and named correctly; the Windows NSIS installer is named `KONX-Worker-Setup.exe` and installs the KONX app alongside the old app.
6. **Credits/API regression:** `currency: "credits"` and all wallet behavior remain unchanged; the KONX label is presentation only.

---

### Task 1: Website Brand Shell

**Files:**
- Modify: `apps/web/src/components/Logo.astro`
- Modify: `apps/web/src/layouts/BaseLayout.astro`
- Modify: `apps/web/src/components/SiteHeader.astro`
- Modify: `apps/web/src/components/SiteFooter.astro`
- Modify: `apps/web/src/components/MobileMenu.astro`
- Test: `apps/web/tests/brand.spec.ts` (new)

**Interfaces:**
- Consumes: existing `Logo` props `{ href?, showWordmark?, class? }` and `BaseLayout` props `{ title, description, canonicalPath?, noindex? }`.
- Produces: the KONX site shell used by every page. Keep both component signatures unchanged.

- [ ] **Step 1: Write the failing shell test**

Add `apps/web/tests/brand.spec.ts`:

```ts
import { test, expect } from '@playwright/test';

test('the site shell is KONX', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'KONX home' })).toBeVisible();
  await expect(page.locator('header')).toContainText('KONX');
  await expect(page.locator('footer')).toContainText('KONX');
  await expect(page).toHaveTitle(/KONX/);
  await expect(page.locator('header')).not.toContainText('EasyAI');
  await expect(page.locator('footer')).not.toContainText('EasyAI');
});
```

- [ ] **Step 2: Run it and verify it fails**

Run: `pnpm --filter @easyai/web test:e2e -- brand.spec.ts`

Expected: FAIL because the wordmark, accessible name, title, or footer still says EasyAI.

- [ ] **Step 3: Update the shell**

- `Logo.astro`: change `aria-label="EasyAI home"` to `aria-label="KONX home"`, and the wordmark text to `KONX`.
- `BaseLayout.astro`: change the title suffix, default description, Open Graph site name, and Organization/WebSite JSON-LD name to KONX.
- `SiteHeader.astro`, `SiteFooter.astro`, `MobileMenu.astro`: replace visible EasyAI copy and copyright with KONX. Keep the existing logo mark SVG unchanged.
- Do not change the layout, colors, fonts, or component APIs.

- [ ] **Step 4: Run the shell tests**

Run:

```bash
pnpm --filter @easyai/web test:e2e -- brand.spec.ts
pnpm --filter @easyai/web test:e2e -- smoke.spec.ts
```

Expected: both pass; the rest of the home page may still contain EasyAI until Task 2.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/Logo.astro apps/web/src/layouts/BaseLayout.astro apps/web/src/components/SiteHeader.astro apps/web/src/components/SiteFooter.astro apps/web/src/components/MobileMenu.astro apps/web/tests/brand.spec.ts
git commit -m "feat(web): brand the site shell as KONX"
```

---

### Task 2: Website Pages, Docs, and Legal Copy

**Files:**
- Modify: `apps/web/src/pages/index.astro`
- Modify: `apps/web/src/pages/how-it-works.astro`
- Modify: `apps/web/src/pages/models.astro`
- Modify: `apps/web/src/pages/contribute.astro`
- Modify: `apps/web/src/pages/faq.astro`
- Modify: `apps/web/src/pages/status.astro`
- Modify: `apps/web/src/pages/chat.astro`
- Modify: `apps/web/src/pages/privacy.astro`
- Modify: `apps/web/src/pages/terms.astro`
- Modify: `apps/web/src/pages/security.astro`
- Modify: `apps/web/src/pages/404.astro`
- Modify: `apps/web/src/pages/docs/index.astro`
- Modify: every file under `apps/web/src/content/docs/`
- Modify: `apps/web/src/scripts/qualify/index.ts`
- Modify: `apps/web/src/scripts/chat.ts`
- Test: `apps/web/tests/brand.spec.ts`
- Test: `apps/web/tests/docs.spec.ts`
- Test: `apps/web/tests/content.spec.ts`
- Test: `apps/web/tests/pages.spec.ts`
- Test: `apps/web/tests/chat.spec.ts`

**Interfaces:**
- Consumes: the KONX shell from Task 1 and the existing page layouts.
- Produces: KONX user-facing copy on every public page and docs page. No API or route changes.

- [ ] **Step 1: Extend the failing brand test**

Add a route loop to `apps/web/tests/brand.spec.ts`:

```ts
for (const path of [
  '/',
  '/how-it-works',
  '/models',
  '/contribute',
  '/faq',
  '/status',
  '/privacy',
  '/terms',
  '/security',
  '/docs/quickstart',
]) {
  await page.goto(path);
  const text = (await page.locator('body').innerText()).replaceAll('easyai.easyportal.live', '');
  expect(text).toContain('KONX');
  expect(text).not.toContain('EasyAI');
  expect(text).not.toContain('EASYAI');
}
```

- [ ] **Step 2: Run it and verify it fails**

Run: `pnpm --filter @easyai/web test:e2e -- brand.spec.ts`

Expected: FAIL on the first page still containing EasyAI or `$EASYAI_API_KEY`.

- [ ] **Step 3: Replace user-facing copy**

- Replace EasyAI with KONX across the pages and docs. Keep the existing structure and claims.
- Change docs placeholders `$EASYAI_API_KEY` to `$KONX_API_KEY`; keep the real key prefix `oc_sk_`.
- Update the qualification and chat user-facing strings.
- Do not change `easyai.easyportal.live`, API paths, model keys, or technical examples.
- Update existing test expectations that assert EasyAI strings. `apps/web/tests/docs.spec.ts` must assert `$KONX_API_KEY` and must still reject `oc_sk_`.

- [ ] **Step 4: Run the web tests**

Run:

```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web test:e2e -- brand.spec.ts docs.spec.ts content.spec.ts pages.spec.ts chat.spec.ts
pnpm --filter @easyai/web build
```

Expected: all pass; the build includes the existing pages and no KONX route changes.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages apps/web/src/content/docs apps/web/src/scripts apps/web/tests
git commit -m "feat(web): rebrand public pages and docs as KONX"
```

---

### Task 3: KONX Downloads, Beta Date, and Smoke Checks

**Files:**
- Modify: `apps/web/src/pages/download.astro`
- Modify: `apps/web/src/content/docs/worker/install.md`
- Modify: `apps/web/src/pages/faq.astro`
- Modify: `apps/web/tests/download.spec.ts`
- Modify: `scripts/smoke-site.mjs`
- Modify: `deploy/README.md`
- Modify: `docs/runbooks/public-site.md`
- Modify: `docs/runbooks/worker-release.md`

**Interfaces:**
- Consumes: the download page and docs from Task 2.
- Produces: KONX artifact URLs and the corrected beta date everywhere users or operators see them.

- [ ] **Step 1: Update the failing download test**

Change `apps/web/tests/download.spec.ts` to assert:

- The page contains `KONX Worker`.
- Windows link `a[href="/downloads/KONX-Worker-Setup.exe"]` exists, and its checksum link targets `/downloads/KONX-Worker-Setup.exe.sha256`.
- Apple Silicon link `a[href="/downloads/KONX-Worker-0.1.0-arm64.dmg"]` exists, and its checksum targets `/downloads/KONX-Worker-0.1.0-arm64.dmg.sha256`.
- Intel link `a[href="/downloads/KONX-Worker-0.1.0-x64.dmg"]` exists, and its checksum targets `/downloads/KONX-Worker-0.1.0-x64.dmg.sha256`.
- The page contains `30 November 2026` and does not contain `22 November 2026`.

- [ ] **Step 2: Run it and verify it fails**

Run: `pnpm --filter @easyai/web test:e2e -- download.spec.ts`

Expected: FAIL because the page still links EasyAI files and the old beta date.

- [ ] **Step 3: Update the page, docs, and smoke table**

- `download.astro`: rename the Windows/macOS artifact links and filenames; keep the unsigned Windows warning and signed/notarized macOS copy; change the beta deletion date to `30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC)`.
- `install.md`: use the KONX download names, `Get-FileHash` / `shasum -a 256` instructions, and the same beta date.
- `faq.astro`: replace every stale 22 November date with the new date.
- `scripts/smoke-site.mjs`: change `checkDownloadArtifacts` to the three KONX names and checksum paths; keep the installer octet-stream and DMG `application/x-apple-diskimage` checks, non-empty body, and SHA-256 match.
- `deploy/README.md`, `docs/runbooks/public-site.md`, `docs/runbooks/worker-release.md`: update publish/restore commands, artifact names, and beta date. Keep `rsync -a --delete --exclude=/downloads`.
- Remove every user-facing `22 November 2026` reference in the repository.

- [ ] **Step 4: Run focused checks**

Run:

```bash
pnpm --filter @easyai/web test:e2e -- download.spec.ts
node --check scripts/smoke-site.mjs
pnpm --filter @easyai/web build
```

Expected: download tests pass; smoke script parses; build passes. The remote smoke is deferred to Task 8 because the new artifacts are not published yet.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/download.astro apps/web/src/content/docs/worker/install.md apps/web/src/pages/faq.astro apps/web/tests/download.spec.ts scripts/smoke-site.mjs deploy/README.md docs/runbooks/public-site.md docs/runbooks/worker-release.md
git commit -m "feat(web): publish KONX downloads and correct beta date"
```

---

### Task 4: Worker UI Visible KONX Branding

**Files:**
- Modify: `apps/worker-ui/index.html`
- Modify: `apps/worker-ui/src/main.ts`
- Modify: `apps/worker-ui/src/api.ts`
- Modify: `apps/worker-ui/src/controller.ts`
- Modify: `apps/worker-ui/src/dom.ts`
- Modify: `apps/worker-ui/src/statusText.ts`
- Modify: `apps/worker-ui/src/diagnostics.ts`
- Modify: `apps/worker-ui/src/screens/enroll.ts`
- Modify: `apps/worker-ui/src/screens/setup.ts`
- Modify: `apps/worker-ui/src/screens/credits.ts`
- Modify: `apps/worker-ui/src/screens/status.ts`
- Modify: `apps/worker-ui/src/screens/limits.ts`
- Modify: `apps/worker-ui/src/styles.css` (only if KONX tab sizing needs it)
- Test: `apps/worker-ui/tests/brand.test.ts` (new)
- Test: `apps/worker-ui/tests/credits.test.ts`

**Interfaces:**
- Consumes: the existing `mountCredits(controller)`, `StatusSnapshot`, and `StatusView` APIs.
- Produces: visible KONX copy and a `KONX` tab; no changes to controller or wallet data flow.

- [ ] **Step 1: Write the failing brand test**

Add `apps/worker-ui/tests/brand.test.ts`:

```ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STATE_HINT } from '../src/statusText';
import { diagnosticsFileName } from '../src/diagnostics';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('KONX worker branding', () => {
  it('uses KONX in the shell and credits tab', () => {
    expect(html).toContain('<title>KONX Worker</title>');
    expect(html).toContain('id="tab-credits"');
    expect(html).toContain('KONX credits');
    expect(html).not.toContain('EasyAI Worker');
  });

  it('uses KONX in status and diagnostics copy', () => {
    expect(STATE_HINT.IDLE).toContain('KONX');
    expect(STATE_HINT.IDLE).not.toContain('EasyAI');
    expect(diagnosticsFileName(new Date('2026-11-21T12:34:56.789Z'))).toMatch(/^konx-worker-diagnostics-/);
  });
});
```

If `diagnosticsFileName` is not exported, export it without changing its output format.

- [ ] **Step 2: Run it and verify it fails**

Run: `pnpm --filter @easyai/worker-ui test:ui -- brand.test.ts`

Expected: FAIL because the title/tab/status/diagnostic name still use EasyAI.

- [ ] **Step 3: Update the worker UI copy**

- `index.html`: title and header `KONX Worker`; Credits tab label `KONX`; panel heading `KONX credits`; footer label for the data folder; setup/enroll/status/diagnostics copy.
- `statusText.ts`: `The worker is connected and waiting for KONX to send a job.` and `KONX assigned a job; the worker is preparing it.`
- `controller.ts`: diagnostics `app: 'KONX Worker'`; revoke message `removed from the KONX network`; keep `CONTROL_PLANE_STORAGE_KEY = 'easyai.worker.controlPlaneUrl'` unchanged so saved settings survive.
- `diagnostics.ts`: `konx-worker-diagnostics-<stamp>.json`.
- `api.ts`, `dom.ts`, `main.ts`: KONX in user-facing errors.
- `screens/enroll.ts`: `Paste the enrollment token from the KONX download page first.` and `Enter the full address of your KONX server...`; keep the current control-plane URL.
- `screens/setup.ts`, `screens/status.ts`, `screens/limits.ts`: replace visible EasyAI copy with KONX.
- `screens/credits.ts`: ensure the panel heading is `KONX credits`; keep the beta/non-spendable and device/session copy.
- Do not change wallet behavior, the `currency: "credits"` API, or the credits view-model values.

- [ ] **Step 4: Run worker UI tests and build**

Run:

```bash
pnpm --filter @easyai/worker-ui test:ui
pnpm --filter @easyai/worker-ui typecheck
pnpm --filter @easyai/worker-ui build
```

Expected: all pass; the build emits the app assets.

- [ ] **Step 5: Commit**

```bash
git add apps/worker-ui/index.html apps/worker-ui/src apps/worker-ui/tests
git commit -m "feat(worker-ui): rebrand worker app as KONX"
```

---

### Task 5: Wallet Migration to the KONX Data Directory

**Files:**
- Modify: `apps/worker-ui/src-tauri/core/src/paths.rs`
- Modify: `apps/worker-ui/src-tauri/core/src/lib.rs`
- Modify: `apps/worker-ui/src-tauri/src/lib.rs`
- Modify: `apps/worker-ui/src-tauri/windows/hooks.nsh`
- Modify: `apps/worker-ui/src/api.ts`
- Modify: `apps/worker-ui/src/main.ts`
- Create: `apps/worker-ui/src/migration.ts`
- Create: `apps/worker-ui/tests/migration.test.ts`
- Modify: `apps/worker-ui/README.md`

**Interfaces:**
- Consumes: `apps/worker-ui/src-tauri/core/src/paths.rs` data-directory helpers and `AppState` in `apps/worker-ui/src-tauri/src/lib.rs`.
- Produces:
  - `pub const DATA_DIR_NAME: &str = "KONX";`
  - `pub const LEGACY_DATA_DIR_NAME: &str = "EasyAI";`
  - `pub fn legacy_data_dir() -> PathBuf;`
  - `pub fn legacy_data_dir_from(read: impl FnMut(&str) -> Option<OsString>) -> PathBuf;`
  - `pub fn migrate_legacy_session(legacy: &Path, target: &Path) -> io::Result<Vec<&'static str>>;`
  - `pub struct DataDirResolution { pub path: PathBuf, pub legacy_fallback: bool, pub warning: Option<String> }`
  - `pub fn resolve_data_dir() -> DataDirResolution;`
  - `pub fn resolve_data_dir_from(target: PathBuf, legacy: PathBuf) -> DataDirResolution;`
  - Tauri command `dataDirStatus` returning `{ path: string; legacyFallback: boolean; warning: string | null }`.
  - TS `DataDirStatus` and `migrationNotice(status: DataDirStatus): string | null`.

- [ ] **Step 1: Write the failing Rust migration tests**

Add tests in `paths.rs`:

```rust
#[test]
fn data_dir_is_konx_and_legacy_is_easyai() {
    assert_eq!(DATA_DIR_NAME, "KONX");
    assert_eq!(LEGACY_DATA_DIR_NAME, "EasyAI");
}

#[test]
fn migration_copies_session_files_and_never_overwrites() {
    let dir = TestDir::new("migration");
    let legacy = dir.0.join("EasyAI");
    let target = dir.0.join("KONX");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(device_key_path(&legacy), b"device").unwrap();
    fs::write(refresh_token_path(&legacy), b"refresh").unwrap();
    fs::write(policy_path(&legacy), b"policy").unwrap();

    let copied = migrate_legacy_session(&legacy, &target).unwrap();
    assert_eq!(copied.len(), 3);
    assert_eq!(fs::read(device_key_path(&target)).unwrap(), b"device");
    assert_eq!(fs::read(refresh_token_path(&target)).unwrap(), b"refresh");
    assert_eq!(fs::read(policy_path(&target)).unwrap(), b"policy");

    fs::write(device_key_path(&legacy), b"new-device").unwrap();
    let copied_again = migrate_legacy_session(&legacy, &target).unwrap();
    assert!(copied_again.is_empty());
    assert_eq!(fs::read(device_key_path(&target)).unwrap(), b"device");
    assert_eq!(fs::read(device_key_path(&legacy)).unwrap(), b"new-device");
}

#[test]
fn migration_failure_resolves_to_legacy_with_warning() {
    let dir = TestDir::new("migration-fallback");
    let legacy = dir.0.join("EasyAI");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(device_key_path(&legacy), b"device").unwrap();
    let blocked_target = dir.0.join("KONX");
    fs::write(&blocked_target, b"not-a-directory").unwrap();

    let resolution = resolve_data_dir_from(blocked_target, legacy.clone());
    assert_eq!(resolution.path, legacy);
    assert!(resolution.legacy_fallback);
    assert!(resolution.warning.unwrap().contains("EasyAI"));
}

#[test]
fn existing_konx_session_wins_without_copying() {
    let dir = TestDir::new("existing-konx");
    let legacy = dir.0.join("EasyAI");
    let target = dir.0.join("KONX");
    fs::create_dir_all(&legacy).unwrap();
    fs::create_dir_all(&target).unwrap();
    fs::write(device_key_path(&legacy), b"legacy-device").unwrap();
    fs::write(device_key_path(&target), b"konx-device").unwrap();

    let resolution = resolve_data_dir_from(target.clone(), legacy);
    assert_eq!(resolution.path, target);
    assert!(!resolution.legacy_fallback);
    assert_eq!(fs::read(device_key_path(&resolution.path)).unwrap(), b"konx-device");
}
```

- [ ] **Step 2: Run the Rust tests and verify they fail**

Run: `cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml`

Expected: FAIL because the KONX/legacy constants, copy function, and resolution helpers do not exist.

- [ ] **Step 3: Implement the data-directory migration**

In `paths.rs`:

- Keep `DATA_DIR_NAME` as the KONX name; add `LEGACY_DATA_DIR_NAME`.
- Keep `data_dir()` / `data_dir_from()` on KONX; add `legacy_data_dir()` / `legacy_data_dir_from()` on EasyAI.
- `migrate_legacy_session` creates the target directory and copies each of `device-key.json`, `refresh-token`, `policy.json` only when the target file is missing and the legacy file exists. Return the copied filenames. Never delete or overwrite the legacy side.
- `resolve_data_dir_from(target, legacy)` returns the target when it already has `device-key.json` or `refresh-token`; otherwise attempts the copy. On success, return the target. On error, return the legacy path with `legacy_fallback: true` and a warning that names the legacy folder and says the wallet is still in use and EasyAI must not be uninstalled yet.
- `resolve_data_dir()` calls `resolve_data_dir_from(data_dir(), legacy_data_dir())`.
- Update `paths.rs` docs and tests from EasyAI paths to KONX, preserving the legacy-data tests.

In `src-tauri/src/lib.rs`:

- Change `AppState` to hold `data_dir: PathBuf`, `data_dir_legacy_fallback: bool`, `data_dir_warning: Option<String>`, plus the existing supervisor fields. Add `AppState::new(resolution: DataDirResolution)`.
- In `run()`, call `resolve_data_dir()` before building the app and manage `AppState::new(resolution)`.
- Replace every `data_dir()` call in commands with `state.data_dir` (policy load/save, sidecar spawn, log tail, dataDir).
- In `.setup`, call `ensure_layout(&state.data_dir)` and keep the shutdown cleanup.
- Add `dataDirStatus` command:
  ```rust
  #[derive(serde::Serialize)]
  #[serde(rename_all = "camelCase")]
  struct DataDirStatus {
      path: String,
      legacy_fallback: bool,
      warning: Option<String>,
  }
  ```
  Return the state's path and warning. Register it next to `dataDir` and add `dataDirStatus` to the `tauri::generate_handler!` list.
- Keep `dataDir` returning the same path string for backwards compatibility.

In `core/src/lib.rs`, re-export the new path functions/types if the shell imports them.

In `hooks.nsh`:

- Replace `$APPDATA\EasyAI` with `$APPDATA\KONX` in the uninstall hook and the model-cache prompt. The new KONX uninstaller removes KONX credentials; the old EasyAI uninstaller remains installed with its old path and cannot touch KONX.
- Update the comment and `apps/worker-ui/README.md` uninstall section to explain the two installs and the safe migration order.

- [ ] **Step 4: Add the TS migration notice**

Create `apps/worker-ui/src/migration.ts`:

```ts
export interface DataDirStatus {
  path: string;
  legacyFallback: boolean;
  warning: string | null;
}

export function migrationNotice(status: DataDirStatus): string | null {
  if (!status.legacyFallback) return null;
  return 'KONX could not copy your EasyAI wallet. Your existing wallet is still in use; do not uninstall EasyAI Worker until the copy succeeds.';
}
```

Add `api.dataDirStatus()` in `api.ts`. In `main.ts`, after `api.dataDir()`, call `api.dataDirStatus()`, set `#data-dir` to the returned path, and if `migrationNotice(status)` is non-null, unhide the existing `#notice` and set its text. Add `tests/migration.test.ts` asserting the fallback text and `null` for a successful migration.

- [ ] **Step 5: Run the migration and worker UI tests**

Run:

```bash
cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml
pnpm --filter @easyai/worker-ui test:ui
pnpm --filter @easyai/worker-ui typecheck
pnpm --filter @easyai/worker-ui build
```

Expected: all pass. The Rust tests cover copy, no overwrite, and fallback; the UI test covers the warning.

- [ ] **Step 6: Commit**

```bash
git add apps/worker-ui/src-tauri/core/src/paths.rs apps/worker-ui/src-tauri/core/src/lib.rs apps/worker-ui/src-tauri/src/lib.rs apps/worker-ui/src-tauri/windows/hooks.nsh apps/worker-ui/src/api.ts apps/worker-ui/src/main.ts apps/worker-ui/src/migration.ts apps/worker-ui/tests/migration.test.ts apps/worker-ui/README.md
git commit -m "feat(worker-ui): migrate EasyAI wallet data to KONX"
```

---

### Task 6: KONX App Icons

**Files:**
- Create: `apps/worker-ui/scripts/generate-konx-icon.mjs`
- Modify: `apps/worker-ui/package.json` (add `sharp` as a devDependency and an `icon` script)
- Generate/Modify: `apps/worker-ui/src-tauri/icons/*` (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.ico`, `icon.icns`, generated Windows Store assets)
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` `bundle.icon`
- Modify: `apps/worker-ui/src-tauri/tauri.macos.conf.json` if its icon list is explicit

**Interfaces:**
- Consumes: the existing rail/signal mark from `apps/web/src/components/Logo.astro`.
- Produces: one KONX icon set used by the app window, tray, installer, and macOS bundle. No second logo.

- [ ] **Step 1: Add the icon source generator**

Create `apps/worker-ui/scripts/generate-konx-icon.mjs` that uses `sharp` to render a 1024×1024 PNG from an inline SVG. Use the existing mark geometry and brand colors:

```js
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 24 24">
  <rect width="24" height="24" rx="4" fill="#f7f7f5"/>
  <path d="M4 3v18" stroke="#1c1c1a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 7h10" stroke="#1f6f4a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 12h16" stroke="#1c1c1a" stroke-width="2" stroke-linecap="round"/>
  <path d="M6 17h12" stroke="#1f6f4a" stroke-width="2" stroke-linecap="round"/>
  <circle cx="18" cy="12" r="2" fill="#1f6f4a"/>
</svg>`;
```

Write it to `apps/worker-ui/src-tauri/icons/konx-source.png`.

- [ ] **Step 2: Generate the Tauri icon set**

Run:

```bash
pnpm --filter @easyai/worker-ui exec tauri icon src-tauri/icons/konx-source.png
```

Expected: Tauri writes the Windows `.ico`, macOS `.icns`, PNG sizes, and Store assets under `src-tauri/icons/`.

- [ ] **Step 3: Wire the generated icons**

- `tauri.conf.json`: set `bundle.icon` to the generated `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns`, and `icon.ico`.
- `tauri.macos.conf.json`: keep the PNG/ICNS list consistent with the generated files.
- Do not change the logo mark or the website favicon.

- [ ] **Step 4: Verify the assets**

Run:

```bash
Get-Item apps/worker-ui/src-tauri/icons/icon.ico, apps/worker-ui/src-tauri/icons/icon.icns | Select-Object Name, Length
```

Expected: both files exist and are non-empty. The Windows packaging build in Task 7 will exercise the `.ico`; the macOS workflow will exercise the `.icns`.

- [ ] **Step 5: Commit**

```bash
git add apps/worker-ui/scripts/generate-konx-icon.mjs apps/worker-ui/package.json apps/worker-ui/src-tauri/icons apps/worker-ui/src-tauri/tauri.conf.json apps/worker-ui/src-tauri/tauri.macos.conf.json
git commit -m "feat(worker-ui): add KONX app icons"
```

---

### Task 7: KONX Worker Packaging and Release Docs

**Files:**
- Modify: `apps/worker-ui/src-tauri/tauri.conf.json` (`productName`, window title, `startMenuFolder`)
- Modify: `apps/worker-ui/scripts/name-installer.mjs`
- Modify: `apps/worker-ui/package.json` description if it names EasyAI
- Modify: `apps/worker-ui/src-tauri/tauri.macos.conf.json` if product/icon naming is explicit
- Modify: `.github/workflows/worker-release.yml`
- Modify: `docs/runbooks/worker-release.md`
- Modify: `apps/worker-ui/README.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: the KONX icons from Task 6 and the KONX data migration from Task 5.
- Produces: the Windows installer named `KONX-Worker-Setup.exe` and the two `KONX-Worker-0.1.0-*.dmg` artifacts.

- [ ] **Step 1: Update the Tauri product identity**

In `tauri.conf.json`:

- `productName`: `KONX Worker`
- Window `title`: `KONX Worker`
- `bundle.windows.nsis.startMenuFolder`: `KONX Worker`
- Keep `identifier`: `com.easyai.worker`.
- Keep `externalBin`: `binaries/easyai-worker`.
- Keep the current window dimensions, CSP, NSIS install mode, and hooks.

In `name-installer.mjs`, change the documented destination to `KONX-Worker-Setup.exe` and update its comments. Keep copying the newest Tauri NSIS setup binary.

- [ ] **Step 2: Update the release workflow and runbook**

- `.github/workflows/worker-release.yml`: update any EasyAI app/artifact names in the Windows upload, macOS upload, and release asset paths. The workflow may keep the internal `easyai-worker` sidecar name.
- `docs/runbooks/worker-release.md`: use the KONX artifact names; state that the macOS lane is proven by run `44881360621` and is not “never built”; keep the seven Apple secrets; update the beta date to 30 November 2026 / 1 December 2026 04:59 UTC; state that `workflow_dispatch` is sufficient and no tag is required to publish to the site.
- `apps/worker-ui/README.md`: update the installer name, product name, uninstall section, and the wallet-preservation note. The old EasyAI uninstaller deletes legacy files; the KONX app uses the copied KONX data folder.
- `README.md`: update the installer name and the KONX download references.

- [ ] **Step 3: Build and inspect the Windows installer**

Run:

```bash
pnpm --filter @easyai/worker-ui package:app
Get-Item apps/worker-ui/src-tauri/target/release/bundle/nsis/KONX-Worker-Setup.exe
Get-FileHash apps/worker-ui/src-tauri/target/release/bundle/nsis/KONX-Worker-Setup.exe -Algorithm SHA256
```

Expected: the build succeeds; the KONX installer exists; record its size and SHA-256.

- [ ] **Step 4: Install and smoke the app**

Run the installer silently, launch the app, confirm the window title is `KONX Worker`, the tray says `KONX Worker`, and the Credits tab says `KONX`. Do not yet exercise the wallet migration E2E; that is Task 8.

- [ ] **Step 5: Run the macOS workflow**

Dispatch `.github/workflows/worker-release.yml` via `workflow_dispatch`. Expected: Windows, macOS arm64, and macOS x64 jobs succeed; download both DMGs; confirm they are signed/notarized/stapled. Publish is deferred to Task 8.

- [ ] **Step 6: Commit**

```bash
git add apps/worker-ui/src-tauri/tauri.conf.json apps/worker-ui/scripts/name-installer.mjs apps/worker-ui/package.json apps/worker-ui/src-tauri/tauri.macos.conf.json .github/workflows/worker-release.yml docs/runbooks/worker-release.md apps/worker-ui/README.md README.md
git commit -m "feat(worker-ui): package KONX Worker"
```

---

### Task 8: Verification, Wallet Migration E2E, and Release

**Files:**
- No product code beyond fixes exposed by verification.
- Modify: `docs/runbooks/public-site.md` and `docs/runbooks/worker-release.md` only if the verified release steps need final corrections.

**Interfaces:**
- Consumes: all prior tasks and the current live control plane.
- Produces: a deployed KONX site, KONX downloads with checksums, and evidence that an existing EasyAI wallet survives the migration and old-app uninstall.

- [ ] **Step 1: Run the full local verification**

Run:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
$env:DATABASE_URL = 'postgres://postgres:postgres@localhost:5433/easyai'
$env:REDIS_URL = 'redis://localhost:6379'
pnpm test
pnpm --filter @easyai/web test:e2e
cargo test -p easyai-worker-core --manifest-path apps/worker-ui/src-tauri/Cargo.toml
```

Expected: server 267, worker 107, web 10, worker-ui 34 Vitest + 44 Rust + 10 lifecycle, all green; web e2e green.

- [ ] **Step 2: Run the brand scan**

Search user-facing source for EasyAI and verify only allowlisted technical occurrences remain:

```bash
Get-ChildItem apps/web/src, apps/worker-ui/src, apps/worker-ui/index.html, apps/worker-ui/src-tauri, apps/web/src/content/docs, README.md, apps/worker-ui/README.md, deploy, docs/runbooks -Recurse -File -ErrorAction SilentlyContinue |
  Select-String -Pattern 'EasyAI|EASYAI'
```

Expected: no KONX user-facing copy contains EasyAI; allow only `easyai.easyportal.live`, `com.easyai.worker`, `easyai-worker`, `@easyai/*`, `oc_sk_`, `seed@easyai.local`, legacy-data compatibility text, existing localStorage keys (`easyai.worker.controlPlaneUrl`, `easyai-theme`, `easyai-qualification`), and historical specs/plans. Also verify no `22 November 2026` remains in user-facing copy.

- [ ] **Step 3: Exercise the real wallet migration**

1. Close any running EasyAI Worker.
2. Confirm the existing wallet data exists under `%APPDATA%\EasyAI` (`device-key.json`, `refresh-token`, `policy.json`). If no wallet is present, enroll a fresh worker with the current EasyAI build first, then continue.
3. Install `KONX-Worker-Setup.exe`, launch KONX, and confirm:
   - `%APPDATA%\KONX` now contains the three copied files;
   - the app shows the same worker identity and credits balance;
   - the old `%APPDATA%\EasyAI` files still exist.
4. Uninstall EasyAI Worker, reopen KONX, and confirm the balance is still visible.
5. Test the fallback path once with a temporary blocked target or a simulated copy failure; the app must show the warning and use the legacy folder, not prompt an uninstall.

Expected: the balance survives the copy and the old uninstall; the fallback warning is visible when the copy cannot run.

- [ ] **Step 4: Build and deploy the site and artifacts**

```bash
$env:SITE_URL = 'https://easyai.easyportal.live'
pnpm --filter @easyai/web build
```

Upload `apps/web/dist` to `/srv/easyai/web` preserving `/downloads`; upload the three KONX artifacts and `.sha256` files to `/srv/easyai/web/downloads`. Do not delete the old EasyAI artifacts.

- [ ] **Step 5: Run the remote release gate**

```bash
$env:SITE_BASE_URL = 'https://easyai.easyportal.live'
node scripts/smoke-site.mjs --require-remote
```

Expected: all pages, API, security headers, and downloads pass; each KONX artifact returns 200 with the right MIME type and its hash matches the served `.sha256`.

- [ ] **Step 6: Verify the live KONX surfaces**

```bash
(Invoke-WebRequest https://easyai.easyportal.live/download).Content | Select-String 'KONX Worker|KONX-Worker-Setup|30 November 2026'
(Invoke-WebRequest https://easyai.easyportal.live/status).Content | Select-String 'KONX'
(Invoke-WebRequest https://easyai.easyportal.live/).Content | Select-String 'KONX'
```

Expected: no EasyAI-branded visible copy; the correct beta date; KONX artifact links.

- [ ] **Step 7: Commit any final doc corrections and report**

```bash
git add docs/runbooks/public-site.md docs/runbooks/worker-release.md
git commit -m "docs: document KONX release checks"
```

Report the live URLs, the three artifact sizes/hashes, the migration evidence, the beta deletion date, and the macOS CI run.
