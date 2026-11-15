# Public Worker Beta Implementation Plan

**Goal:** Let anyone download the EasyAI Worker, obtain a one-time enrollment token, and join the worker network, while the inference API stays invite-only.

**Architecture:** Add a public `POST /v1/worker/enroll-token` endpoint backed by a hashed, single-use token table. The existing `POST /v1/worker/register` accepts either the old `seed-enroll-*` dev token or a new `enr_` public token. Add a `/download` page that issues tokens and links to the Windows installer. Add a macOS CI lane separately; macOS binaries must be built on macOS.

**Tech stack:** Fastify 5, Drizzle, PostgreSQL, existing Astro site, Tauri 2, Node SEA sidecar, GitHub Actions.

## Global constraints

- The VM auto-deletes on 2026-11-22; this is a one-week public beta. The download page must say so.
- The inference API remains invite-only. Only worker contribution is public.
- Windows installer is unsigned; the page must warn about SmartScreen.
- macOS minimum: 11 Big Sur+; Apple Developer ID signing/notarization is required for a usable public build.
- No raw enrollment tokens, emails, IPs, prompts, or device keys in logs.
- Public enrollment tokens are single-use, expire in 30 minutes, and are stored only as peppered SHA-256 hashes.
- Rate limit token issuance to 3 per IP per hour; 4th request returns 429 `RATE_LIMITED`.
- No public API-key creation, no account signup, no fake live data.

## Task 1: Server public enrollment tokens

**Files:**
- Create: `apps/server/src/db/migrations/0006_worker_enroll_tokens.sql`
- Create: `apps/server/src/workers/enrollTokens.ts`
- Create: `apps/server/src/routes/workerEnroll.ts`
- Create: `apps/server/src/workers/enrollRateLimit.ts`
- Create: `apps/server/tests/workerEnrollment.test.ts`
- Modify: `apps/server/src/db/schema.ts`
- Modify: `apps/server/src/workers/registry.ts`
- Modify: `apps/server/src/app.ts`

**Table `worker_enroll_tokens`:**

```sql
CREATE TABLE IF NOT EXISTS worker_enroll_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_worker_id UUID REFERENCES workers(id)
);
CREATE INDEX IF NOT EXISTS worker_enroll_tokens_expiry_idx
  ON worker_enroll_tokens (expires_at);
```

**Endpoint:** `POST /v1/worker/enroll-token`
- No auth, same-origin.
- Rate limit 3/IP/hour, in-memory; `resetWorkerEnrollRateLimit()` for tests.
- Generate `enr_` + 32 base62 characters (same alphabet as API keys), hash with `hashApiKeySecret`, store `token_prefix` = first 12 chars.
- TTL 30 minutes.
- 201 `{ token, expiresAt }`; 429 `{ error: { code: 'RATE_LIMITED' } }`; 503 `ENROLL_UNAVAILABLE` on DB failure.
- Register before authenticated worker routes.

**Registration behavior:**
- `seed-enroll-*` keeps the existing in-memory single-use path.
- `enr_*` is looked up by hash in `worker_enroll_tokens`; only unconsumed, unexpired tokens are accepted.
- Consume the token and create the worker/session in one transaction. A second use returns 403 `ENROLL_TOKEN_USED`; invalid/expired returns 401 `INVALID_ENROLL_TOKEN`.
- Concurrent registration with the same token: exactly one succeeds.
- Preserve protocol check order: incompatible protocol still returns 410 before token errors.

**Tests:** issue token; register once; second use 403; expired 401; invalid 401; 4th issue 429; seed token still works; hash never equals raw token.

## Task 2: Public download page and copy

**Files:**
- Create: `apps/web/src/pages/download.astro`
- Create: `apps/web/src/scripts/download.ts`
- Create: `apps/web/src/components/EnrollTokenPanel.astro`
- Create: `apps/web/tests/download.spec.ts`
- Modify: `apps/web/src/components/SiteHeader.astro`
- Modify: `apps/web/src/components/MobileMenu.astro`
- Modify: `apps/web/src/components/SiteFooter.astro`
- Modify: `apps/web/src/pages/contribute.astro`
- Modify: `apps/web/src/content/docs/worker/install.md`

**Page content:**
- Hero: "Run EasyAI on your PC."
- Beta notice: control plane expires 22 Nov 2026; this is a temporary public beta.
- Windows card: Windows 10/11 x64; installer link `/downloads/EasyAI-Worker-Setup.exe`; SHA-256 link; unsigned SmartScreen warning.
- macOS card: Apple Silicon and Intel; macOS 11+; DMG link supplied by the GitHub release; signed/notarized when secrets are configured.
- Steps: download, install, get token, paste token, install Ollama and `lfm3`, keep app open.
- Enrollment panel: button "Get enrollment token"; POST `/v1/worker/enroll-token`; show token once, expiry, copy button; error states; no token stored.
- Requirements and truthful limits: only enable, idle-only, active hours, VRAM budget, model-cache quota are enforced; no CPU/GPU/temperature/bandwidth caps.
- API remains invite-only; worker contribution does not grant an API key.

**Copy updates:** remove "no public installer" from Contribute; link Download; keep API invite-only.

**Tests:** page renders both platform cards; token request mocked; token displayed and copy announced; 429/503 errors; nav link; no `oc_sk_`; no fake live status.

## Task 3: Windows installer and hosting

- Run `pnpm --filter @easyai/worker-ui package:app`.
- Locate `apps/worker-ui/src-tauri/target/release/bundle/nsis/*.exe`.
- Compute SHA-256.
- Copy to VM `/srv/easyai/web/downloads/EasyAI-Worker-Setup.exe` and `.sha256`.
- Do not commit the binary.
- Verify the public URL and checksum.

## Task 4: macOS CI lane

- Adapt `apps/worker-ui/scripts/bundle-sidecar.mjs` for darwin arm64/x64, no `.exe`.
- Add platform-specific sidecar lookup in `apps/worker-ui/src-tauri/src/lib.rs`.
- Add `apps/worker-ui/src-tauri/tauri.macos.conf.json` with DMG target and `.icns` icon.
- Add `.github/workflows/worker-release.yml`: Windows NSIS build; macOS matrix (`macos-15-intel` x64, `macos-15` arm64; GitHub retired macos-13/macos-14); Apple cert import; `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` secrets; upload DMG artifacts; release on `worker-v*` tags.
- Document: GitHub remote and secrets are required before the Mac job can run.
- macOS DMG installs to `/Applications`; minimum macOS 11; no universal binary in this slice (separate Intel/Apple Silicon DMGs).

## Acceptance

- Windows installer builds and is downloadable.
- A fresh Windows install can enroll with a token from `/download`.
- Token is single-use; expired/invalid tokens fail.
- API remains invite-only.
- Mac workflow is committed and documented; actual Mac artifact requires a macOS runner and Apple secrets.
- Download page clearly states the 22 Nov 2026 expiry and unsigned Windows warning.
