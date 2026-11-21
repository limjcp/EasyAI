# KONX Rebrand Design

Status: **Proposed for approval — 2026-11-21**

## 1. Intent

Rebrand the visible product from EasyAI to **KONX** without moving the live site or changing the worker identity that existing contributors depend on.

The release is a branding change, not a redesign and not a token launch. The current site stays at `https://easyai.easyportal.live`; the current app identifier and wallet data path stay in place; existing installs keep their credits. A later release can cut over the domain and app identity.

## 2. Goals

- Every user-facing surface says KONX: website, worker app, installer, docs, legal pages, README, and credits UI.
- Contributors see **KONX credits** in the app while the underlying credits system stays unchanged.
- Existing worker wallets survive the upgrade.
- Windows and macOS builds are produced from the rebranded source.
- The live site and downloads keep working during the change.

## 3. Non-goals

- No `$KONX` crypto token, contract, wallet address, exchange listing, transfer, or cash-out.
- No change to the credits economics in this release.
- No public signup, public API keys, or credit spending.
- No domain move; `easyai.easyportal.live` remains.
- No change to the app bundle identifier, wallet data path, API key prefix, package names, environment variables, database schema, or worker protocol.
- No visual redesign. The existing “Utility Paper” layout, typography, colors, and components stay; only branding and copy change.
- No rewrite of historical specs/plans that record the EasyAI era.

## 4. Anti-goals

- Shipping “KONX” as a spendable or transferable asset before the token exists.
- Breaking existing installs or orphaning contributor wallets for a cosmetic rename.
- Renaming internal identifiers that would force a database migration, API migration, or new signing identity.
- Pretending the site is on `konx.ai` before the domain is live.

## 5. Constraints

- Current release base: `master` at `0690e32`.
- Live hostname: `https://easyai.easyportal.live`.
- Windows bundle identifier: `com.easyai.worker`.
- Worker wallet identity is the saved worker session; the data directory is `%APPDATA%\EasyAI` on Windows and `~/Library/Application Support/EasyAI` on macOS.
- API keys use the `oc_sk_` prefix.
- Worker sidecar binary and package names use `easyai-worker` / `@easyai/*`.
- The live beta control plane auto-deletes around `2026-12-01T04:59:59Z`.
- Windows installer is unsigned; macOS builds are signed and notarized. The rebrand does not change signing.

## 6. Approaches considered

### A. Full big-bang rename (rejected)

Rename the domain, bundle identifier, data directory, package names, API prefix, and all visible branding in one release. Cleanest end state, but it risks orphaning wallets, breaking existing installs, invalidating API keys, and forcing a DNS/TLS cutover during a live beta.

### B. Phased visible rebrand (chosen)

Change only user-facing branding now, keep the current domain and identity, then move domain and identity in later releases. Existing contributors keep working; the KONX name appears everywhere users look. This is the safest release and matches the user’s choice to keep the current domain.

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
- The favicon and app icon keep the abstract mark. If the current icon assets contain the EasyAI name, regenerate them from the same mark; otherwise leave them.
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
- `%APPDATA%\EasyAI` and `~/Library/Application Support/EasyAI` data paths.
- `easyai-worker` sidecar binary and `@easyai/*` package names.
- `WORKER_*` environment variables and API key prefix `oc_sk_`.
- Worker protocol, server routes, database schema, and signing identity.

The Diagnostics screen may disclose the existing EasyAI data folder with a note that it is kept so the wallet survives. The main footer should not present the raw EasyAI path as a brand surface.

### Install and migration behavior

- Changing `productName` to `KONX Worker` gives the NSIS installer a new install directory, `%LOCALAPPDATA%\KONX Worker`, alongside any existing EasyAI Worker install.
- The new app keeps using the existing EasyAI data directory, so the saved worker session and credits balance survive.
- The old EasyAI Worker app remains installed until the user removes it. The download page tells users to install KONX Worker, confirm their balance, then uninstall EasyAI Worker.
- Do not run both apps at the same time; both would use the same saved worker session.
- macOS behaves the same way: `KONX Worker.app` is a new app, the data path stays, and the old `EasyAI Worker.app` is removed manually.
- No data migration is performed in this release. A future identity release may migrate the data directory to a KONX path with a wallet-safe copy.

## 10. Server and technical surfaces

- No server code change is required for visible branding.
- Internal seed identities such as `seed@easyai.local`, package names, environment variables, logs that are not user-facing, and database values stay as they are.
- Public docs call the API “KONX API”; the key examples use `$KONX_API_KEY` as a documentation placeholder, while real keys still begin `oc_sk_`.
- The control plane and site remain at `easyai.easyportal.live`.
- No DNS, TLS, Caddy, database, or migration changes.

## 11. Copy rules

- Say KONX, not EasyAI, on every user-facing surface.
- Do not say `$KONX`, token, crypto, blockchain, exchange, cash out, or wallet address in this release.
- “KONX credits” is a beta balance, not a financial promise.
- Do not invent a `konx.ai` email address or legal entity. Keep the existing contact/legal placeholders and draft/noindex status.
- Keep the existing truthful claims about invite-only API access, unsigned Windows builds, signed macOS builds, automatic Windows setup, and the beta deletion date.

## 12. Testing and acceptance

- Brand scan: no user-facing `EasyAI` remains on the built site or worker app. Allowlisted occurrences: `easyai.easyportal.live`, `com.easyai.worker`, `%APPDATA%\EasyAI`, `~/Library/Application Support/EasyAI`, `easyai-worker`, `@easyai/*`, `oc_sk_`, seed email, repository name, and historical docs/specs.
- Web: typecheck, build, download/content/status/chat e2e, smoke script.
- Worker UI: Vitest, typecheck, build, Rust core tests, sidecar bundle smoke.
- Packaging: Windows NSIS produces `KONX-Worker-Setup.exe`; macOS CI produces both KONX DMGs, signed/notarized/stapled.
- Wallet continuity: install KONX Worker on a machine with an existing EasyAI wallet; the saved worker session and credits balance are still visible.
- Download checks: all three KONX artifacts return 200 with the right MIME type and match their served `.sha256`.
- Remote smoke: all pages, API, security headers, and downloads pass after deployment.
- No regression in credits, enrollment, chat, or status behavior.

## 13. Deployment and rollback

1. Rebrand web and worker UI; run focused tests.
2. Build web with `SITE_URL=https://easyai.easyportal.live`.
3. Rebuild Windows installer; build macOS DMGs through `worker-release`.
4. Upload KONX artifacts and checksums to `/srv/easyai/web/downloads`; deploy `apps/web/dist` preserving `/downloads`.
5. Run remote smoke with the new artifact names.
6. If anything regresses, restore the previous web `dist` and previous artifacts. The old EasyAI installer remains available. No database rollback is needed.

## 14. Deferred

- `konx.ai` DNS/TLS/domain cutover.
- App identifier and data-directory migration.
- `$KONX` token, crypto wallet, transfer, spending, and cash-out.
- Public accounts and API-key self-service.
- Legal entity/contact details.
- New logo/icon design, if the user wants a different mark later.

## 15. Decisions for approval

1. **Credits label:** use `KONX credits`, not `$KONX`, until the token exists. Recommended.
2. **Installer/product name:** change `productName` to `KONX Worker`, keep the bundle identifier and wallet data path, and have users manually uninstall the old EasyAI Worker after confirming their balance. Recommended.
3. **Logo:** keep the existing abstract mark and change only the wordmark to KONX. Recommended.
4. **Domain:** keep `easyai.easyportal.live` for this release; plan a separate `konx.ai` cutover. Recommended.

Open for user if they disagree: the credits label and the installer/product-name migration are the two choices that affect the visible install experience.
