# KONX Rebrand Design

Status: **Approved — 2026-11-21** (builder check complete; user approved)

Approval: the user approved this design on 2026-11-21, including the one-time wallet copy, the KONX credits label, keeping the current domain, and regenerating the app icons.

## 1. Intent

Rebrand the visible product from EasyAI to **KONX** without moving the live site or re-enrolling existing contributors.

The current site stays at `https://easyai.easyportal.live`; the current bundle identifier stays; existing installs keep their credits through a one-time copy into a KONX data directory. A later release can cut over the domain and the remaining internal identity.

This is a branding change, not a redesign and not a token launch.

## 2. Goals

- Every user-facing surface says KONX: website, worker app, installer, docs, legal pages, README, and credits UI.
- Contributors see **KONX credits** in the app while the credits system stays unchanged.
- Existing worker wallets survive the upgrade, including after the old EasyAI app is uninstalled.
- Windows and macOS builds are produced from the rebranded source.
- The live site and downloads keep working during the change.

## 3. Non-goals

- No `$KONX` crypto token, contract, wallet address, exchange listing, transfer, or cash-out.
- No change to the credits economics in this release.
- No public signup, public API keys, or credit spending.
- No domain move; `easyai.easyportal.live` remains.
- No change to the app bundle identifier, API key prefix, package names, environment variables, database schema, or worker protocol. The wallet session is copied to a KONX data directory; it is not re-enrolled or reset.
- No visual redesign. The existing “Utility Paper” layout, typography, colors, and components stay; only branding and copy change.
- No rewrite of historical specs/plans that record the EasyAI era.

## 4. Anti-goals

- Shipping “KONX” as a spendable or transferable asset before the token exists.
- Breaking existing installs or orphaning contributor wallets for a cosmetic rename.
- Renaming internal identifiers that would force a database migration, API migration, or new signing identity.
- Pretending the site is on `konx.ai` before the domain is live.
- Telling users to uninstall EasyAI Worker before their wallet has been copied somewhere safe.

## 5. Constraints

- Current release base: `master` at `0690e32`.
- Live hostname: `https://easyai.easyportal.live`.
- Windows bundle identifier: `com.easyai.worker`.
- Worker wallet identity is the saved worker session. The legacy data directory is `%APPDATA%\EasyAI` on Windows and `~/Library/Application Support/EasyAI` on macOS. KONX copies that session into a new `KONX` data directory on first launch so the old EasyAI uninstaller cannot erase it.
- The current EasyAI NSIS uninstaller unconditionally deletes `%APPDATA%\EasyAI\device-key.json`, `refresh-token`, and `policy.json` (`apps/worker-ui/src-tauri/windows/hooks.nsh:12-16`). It cannot be changed retroactively.
- API keys use the `oc_sk_` prefix.
- Worker sidecar binary and package names use `easyai-worker` / `@easyai/*`.
- The live beta control plane auto-deletes at `2026-12-01T04:59:59Z` (30 November 2026, 11:59 PM ET). All user-facing beta dates must say that, not the stale 22 November 2026 date.
- Windows installer is unsigned; macOS builds are signed and notarized. The rebrand does not change signing.

## 6. Approaches considered

### A. Full big-bang rename (rejected)

Rename the domain, bundle identifier, data directory, package names, API prefix, and all visible branding in one release. Cleanest end state, but it risks orphaning wallets, breaking existing installs, invalidating API keys, and forcing a DNS/TLS cutover during a live beta.

### B. Phased visible rebrand with wallet copy (chosen)

Change only user-facing branding now, keep the current domain and bundle identifier, and copy the wallet session into a KONX data directory before the old app is removed. Existing contributors keep working; the KONX name appears everywhere users look.

### C. Marketing alias only (rejected)

Keep EasyAI in the product and use KONX only on the website. This does not satisfy the rebrand request and creates two names for one product.

## 7. Brand and naming

- Product name: **KONX**.
- Worker app: **KONX Worker**.
- API: **KONX API**.
- Credits display: **KONX credits**.
- Legal/company reference: **KONX** until the operator supplies a legal entity name.
- The user-facing wordmark is `KONX` in the existing display font, weight 700, with the existing letter-spacing.
- The existing abstract mark (vertical rail plus signal lines/dot) stays. It does not spell EasyAI and does not need a new visual identity.
- The website favicon already uses the abstract mark. The Tauri app icons are currently a generic blue ring, not the brand mark, so regenerate the full Windows `.ico`, PNG, macOS, tray, and installer icon set from the same rail/signal mark in the KONX colors. Do not introduce a second logo.
- Do **not** use `$KONX` in this release. `$KONX` implies a transferable asset; that belongs to the future token phase.
- Use “KONX credits” in explanatory copy, and “credits” for the unit after first mention.

## 8. Website changes

Replace user-facing EasyAI branding with KONX across `apps/web/src`, including:

- `Logo.astro`: wordmark `KONX`; accessible name `KONX home`.
- `BaseLayout.astro`: page title suffix, default description, Open Graph site name, Organization/WebSite JSON-LD name.
- Header, mobile menu, footer, copyright, and any brand-specific accessible labels.
- Home, how-it-works, models, contribute, download, docs, FAQ, status, chat, privacy, terms, security, and 404 copy.
- Docs content under `apps/web/src/content/docs`, including `$EASYAI_API_KEY` placeholders changed to `$KONX_API_KEY`.
- Qualification and chat scripts with user-facing brand text.

Keep unchanged:

- `https://easyai.easyportal.live` in canonical URLs, Open Graph URLs, sitemap, and JSON-LD.
- `SITE_URL` build behavior.
- API paths, API key prefix, and code examples’ technical values.
- The existing visual system, page structure, and navigation labels (except brand text).

The site will read “KONX” while living on the EasyAI beta hostname. That mismatch is intentional and temporary; the later domain release resolves it.

### Download page and artifact names

- Windows: `/downloads/KONX-Worker-Setup.exe` plus `.sha256`.
- macOS Apple Silicon: `/downloads/KONX-Worker-0.1.0-arm64.dmg` plus `.sha256`.
- macOS Intel: `/downloads/KONX-Worker-0.1.0-x64.dmg` plus `.sha256`.
- The page says “KONX Worker”, links the KONX artifacts, and keeps the existing unsigned/SmartScreen and signed/notarized copy.
- Replace the stale **22 November 2026** beta-deletion copy with the actual **30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC)** date in the download page, worker install docs, deploy README, release runbook, and download tests.
- The old EasyAI artifacts may remain in `/downloads` for old links, but the page stops linking them.
- Caddy already pins `.exe` and `.dmg` MIME types; no Caddy change is expected.
- `scripts/smoke-site.mjs` must check the new artifact names and checksums.

## 9. Worker app changes

### Visible

- Window title: `KONX Worker`.
- Tray tooltip/menu: `KONX Worker`.
- App header, tab-adjacent copy, notices, errors, setup copy, enrollment copy, diagnostics, and status text: KONX.
- Installer product name: `KONX Worker`; documented installer filename: `KONX-Worker-Setup.exe`.
- macOS app/DMG name: `KONX Worker`; published names `KONX-Worker-0.1.0-arm64.dmg` and `KONX-Worker-0.1.0-x64.dmg`.
- `apps/worker-ui/README.md` and the root `README.md` brand references.

### Credits UI

- Rename the Credits tab to `KONX`.
- Panel heading: `KONX credits`; chip stays `Beta - not spendable`.
- Balance label/value uses `KONX credits`; Today/Lifetime and recent activity keep their existing structure.
- Keep the existing explanation that credits are earned for completed jobs and a small availability bonus, are tied to this saved worker session, and are not transferable or spendable yet.
- The wallet API continues to return `currency: "credits"`; the UI maps that to the KONX display label. No API change.

### Internal identifiers that stay

- `identifier: "com.easyai.worker"`.
- `easyai-worker` sidecar binary and `@easyai/*` package names.
- `WORKER_*` environment variables and API key prefix `oc_sk_`.
- Worker protocol, server routes, database schema, and signing identity.

The app data directory changes from `EasyAI` to `KONX`; see the migration below. The main footer shows the KONX data folder. The Diagnostics screen may mention the legacy EasyAI folder only while the migration is pending.

### Install and migration behavior

- Changing `productName` to `KONX Worker` gives the NSIS installer a new install directory, `%LOCALAPPDATA%\KONX Worker`, alongside any existing EasyAI Worker install.
- On first launch, KONX checks for its own data directory. If it has no saved session and the legacy EasyAI directory has `device-key.json` or `refresh-token`, it copies `device-key.json`, `refresh-token`, and `policy.json` into the new KONX directory. It never deletes the legacy files.
- KONX then uses the new `%APPDATA%\KONX` (Windows) or `~/Library/Application Support/KONX` (macOS) directory. The saved worker session and credits balance survive.
- The user should close EasyAI Worker before opening KONX for the first time, so the copied refresh token is current. The download page says: close EasyAI Worker, install KONX Worker, open it, confirm the balance, then uninstall EasyAI Worker.
- The old EasyAI Worker uninstaller only deletes the legacy EasyAI credentials and optional cache. It cannot touch the KONX copy. The old app can therefore be removed safely after the copy.
- The new KONX uninstaller uses the KONX data path and removes KONX credentials; this is the same product behavior as before, not a wallet migration failure.
- Do not run both apps at the same time; they would both use the same worker identity.
- macOS behaves the same way: `KONX Worker.app` copies from the legacy Application Support folder, the KONX data path is used, and the old `EasyAI Worker.app` is removed manually.
- If the copy fails (permissions, disk, or malformed legacy files), KONX falls back to the legacy directory for that launch, shows a clear warning, and must not tell the user to uninstall EasyAI until the copy succeeds. A later launch retries the copy.
- The copy is one-time and idempotent: existing KONX credentials are never overwritten; only missing files are copied.

## 10. Server and technical surfaces

- No server code change is required for visible branding.
- Internal seed identities such as `seed@easyai.local`, package names, environment variables, logs that are not user-facing, and database values stay as they are.
- Public docs call the API “KONX API”; the key examples use `$KONX_API_KEY` as a documentation placeholder, while real keys still begin `oc_sk_`.
- The control plane and site remain at `easyai.easyportal.live`.
- No DNS, TLS, Caddy, database, or server migration changes. The app-data copy is a local client migration, not a server migration.

## 11. Copy rules

- Say KONX, not EasyAI, on every user-facing surface.
- Do not say `$KONX`, token, crypto, blockchain, exchange, cash out, or wallet address in this release.
- “KONX credits” is a beta balance, not a financial promise.
- Do not invent a `konx.ai` email address or legal entity. Keep the existing contact/legal placeholders and draft/noindex status.
- Keep the truthful claims about invite-only API access, unsigned Windows builds, signed macOS builds, and automatic Windows setup. Update the stale beta deletion date to 30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC).

## 12. Testing and acceptance

- Brand scan: no user-facing `EasyAI` remains on the built site or worker app. Allowlisted occurrences: `easyai.easyportal.live`, `com.easyai.worker`, `easyai-worker`, `@easyai/*`, `oc_sk_`, seed email, repository name, legacy-data compatibility text, and historical docs/specs.
- Web: typecheck, build, download/content/status/chat e2e, smoke script.
- Worker UI: Vitest, typecheck, build, Rust core tests, sidecar bundle smoke.
- Packaging: Windows NSIS produces `KONX-Worker-Setup.exe`; macOS CI produces both KONX DMGs, signed/notarized/stapled.
- Wallet migration: with an existing EasyAI wallet and EasyAI Worker closed, install KONX Worker; confirm it copies `device-key.json`, `refresh-token`, and `policy.json` into `%APPDATA%\KONX` (or macOS equivalent), shows the same worker ID and credits balance, and survives uninstalling EasyAI Worker. Test the copy-failure fallback and a second launch that does not overwrite KONX files.
- Beta date: no user-facing 22 November 2026 remains; all surfaces show 30 November 2026, 11:59 PM ET / 1 December 2026, 04:59 UTC.
- macOS lane: `workflow_dispatch` produces both KONX DMGs; update the stale runbook claim that the lane has never run.
- Download checks: all three KONX artifacts return 200 with the right MIME type and match their served `.sha256`.
- Remote smoke: all pages, API, security headers, and downloads pass after deployment.
- No regression in credits, enrollment, chat, or status behavior.

## 13. Deployment and rollback

1. Rebrand web and worker UI; add the one-time app-data copy and its tests; update the stale beta date; run focused tests.
2. Build web with `SITE_URL=https://easyai.easyportal.live`.
3. Rebuild the Windows installer; run `worker-release` via `workflow_dispatch` for both macOS DMGs. The lane is already proven (run `44881360621`); update the stale runbook that says it has never run. No GitHub tag/release is required to publish the artifacts to the site.
4. Upload KONX artifacts and checksums to `/srv/easyai/web/downloads`; deploy `apps/web/dist` preserving `/downloads`.
5. Run remote smoke with the new artifact names.
6. If anything regresses, restore the previous web `dist` and previous artifacts. The old EasyAI installer remains available. The app-data copy is additive and does not modify legacy data, so no rollback of wallet files is needed.

## 14. Deferred

- `konx.ai` DNS/TLS/domain cutover.
- App bundle identifier migration.
- `$KONX` token, crypto wallet, transfer, spending, and cash-out.
- Public accounts and API-key self-service.
- Legal entity/contact details.
- A different logo/icon design, if the user wants a new mark later.

## 15. Decisions for approval

1. **Credits label:** use `KONX credits`, not `$KONX`, until the token exists. Recommended.
2. **Installer/product name:** change `productName` to `KONX Worker`, keep the bundle identifier, and copy the wallet session to a new KONX data directory before the old EasyAI Worker is uninstalled. Recommended.
3. **Logo:** keep the existing abstract mark, change the wordmark to KONX, and regenerate the app icon set from that mark. Recommended.
4. **Domain:** keep `easyai.easyportal.live` for this release; plan a separate `konx.ai` cutover. Recommended.
5. **Beta date:** update the stale 22 November 2026 copy to 30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC). Required for truthfulness.

Open for user if they disagree: the credits label and the wallet-copy migration are the two choices that affect the visible install experience.

## 16. Builder-check resolutions (2026-11-21)

- **Old EasyAI uninstaller erases the wallet.** `hooks.nsh:12-16` deletes `%APPDATA%\EasyAI\{device-key.json,refresh-token,policy.json}`. Resolution: KONX copies those files to its own data directory on first launch; the old uninstaller then cannot erase the KONX copy. If the copy fails, KONX falls back and warns; do not instruct uninstall until it succeeds.
- **Beta date was stale.** The live Logic App deletes `rg-easyai-prod` at `2026-12-01T04:59:59Z`; the site/docs/tests still say 22 November 2026. Resolution: update every user-facing date to 30 November 2026, 11:59 PM ET / 1 December 2026, 04:59 UTC.
- **macOS lane claim was stale.** The lane is runnable and has produced signed/notarized DMGs (run `44881360621`); the runbook’s “never built” text is stale. Resolution: update the runbook and rebuild both KONX DMGs via `workflow_dispatch`.
- **App icon was off-brand.** The Tauri icons are a generic blue ring, not the website mark. Resolution: regenerate the full icon set from the existing rail/signal mark in KONX colors.
