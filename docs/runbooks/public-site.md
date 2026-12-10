# Public site runbook

Operational notes for the static KONX public site in `apps/web`. The site is
built with Astro, served by Caddy from `/srv/easyai/web`, and calls the Fastify
API on the same origin. It is live for the public worker beta at
`https://konx.ai`; the control plane is deleted on 30 November
2026, 11:59 PM ET (1 December 2026, 04:59 UTC). The public flow is `/download`:
the page links the hosted Windows installer and both macOS DMGs, publishes their
SHA-256 values, and issues one-time worker enrollment tokens. The inference API
remains invite-only.

Prerequisites: Node.js 22 or newer, pnpm 10.34.9, and access to the deploy host.

## Local development

```bash
pnpm install
pnpm --filter @easyai/web dev
```

The dev server listens on `http://localhost:4321` and proxies `/v1` and
`/health` to `http://localhost:3000`. Start the API separately if you need live
status or waitlist responses; without it, the status surfaces show
`Data delayed` and the waitlist form returns a network error.

Useful checks while developing:

```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web test
pnpm --filter @easyai/web test:e2e -- a11y.spec.ts responsive.spec.ts
```

## Build and publish

Build on the PC or in CI, not on the small VM. `SITE_URL` becomes the canonical,
sitemap, and social metadata origin.

```bash
SITE_URL=https://<approved-domain> pnpm --filter @easyai/web build
node scripts/smoke-site.mjs
```

Copy the built artifact; the trailing slash matters:

```bash
sudo mkdir -p /srv/easyai/web
sudo rsync -a --delete --exclude=/downloads --exclude=/updates apps/web/dist/ /srv/easyai/web/
```

`--exclude=/downloads` and `--exclude=/updates` are required.
`/srv/easyai/web/downloads` holds the Windows installer, both macOS DMGs, and
their `.sha256` files; `/srv/easyai/web/updates/` is server state alongside
`/downloads/` and holds the version-pinned updater artifacts, their `.sig`
files, and `latest.json`. None are part of `apps/web/dist/`, so `--delete`
without either exclusion removes the live downloads or updater artifacts
(every update check would 404). Keep the previous artifacts before the copy
if you want a fast rollback (see below).

### Restore or publish downloads

After a deploy or rollback, confirm `/srv/easyai/web/downloads/` still contains
the installer, both DMGs, and their checksums. If files are missing, restore
them from the previous artifact or publish a fresh build:

```bash
# CI DMG artifacts use Tauri's names. Rename them before publishing.
mv "KONX Worker_0.1.1_aarch64.dmg" KONX-Worker-0.1.1-arm64.dmg
mv "KONX Worker_0.1.1_x64.dmg" KONX-Worker-0.1.1-x64.dmg

sudo mkdir -p /srv/easyai/web/downloads
sudo install -m 0644 KONX-Worker-Setup.exe \
  /srv/easyai/web/downloads/KONX-Worker-Setup.exe
sudo install -m 0644 KONX-Worker-0.1.1-arm64.dmg \
  /srv/easyai/web/downloads/KONX-Worker-0.1.1-arm64.dmg
sudo install -m 0644 KONX-Worker-0.1.1-x64.dmg \
  /srv/easyai/web/downloads/KONX-Worker-0.1.1-x64.dmg

# Regenerate every checksum after the DMG rename and copy.
for file in KONX-Worker-Setup.exe \
  KONX-Worker-0.1.1-arm64.dmg \
  KONX-Worker-0.1.1-x64.dmg; do
  sha256sum "/srv/easyai/web/downloads/$file" \
    | awk '{ print $1 }' \
    | sudo tee "/srv/easyai/web/downloads/$file.sha256" >/dev/null
done
```

Build the installer and DMGs as described in
[`worker-release.md`](worker-release.md); do not commit the binaries. Then run
the remote deploy gate from the repository root:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

The gate hashes each served download and fails on a checksum mismatch. The
Windows installer is unsigned; the macOS DMGs are signed and notarized.

## Caddy snippet and cache headers

Use the committed snippet at `deploy/Caddyfile.site`; include it from the
production Caddyfile. It already targets `konx.ai` and redirects
`www.konx.ai` to the apex. The essential routing:

```caddy
konx.ai {
	encode zstd gzip

	handle /v1/* {
		reverse_proxy 127.0.0.1:3000
	}
	handle /health {
		reverse_proxy 127.0.0.1:3000
	}

	handle {
		root * /srv/easyai/web
		try_files {path} {path}.html {path}/index.html
		file_server
	}

	handle_errors {
		@notFound expression {http.error.status_code} == 404
		handle @notFound {
			root * /srv/easyai/web
			rewrite * /404.html
			file_server
		}
		respond "Service unavailable" {http.error.status_code}
	}

	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		Permissions-Policy "camera=(), microphone=(), geolocation=()"
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
	}

	@downloadsInstaller path /downloads/*.exe
	header @downloadsInstaller Content-Type application/octet-stream
	@downloadsDmg path /downloads/*.dmg
	header @downloadsDmg Content-Type application/x-apple-diskimage
	@downloadsChecksum path /downloads/*.sha256
	header @downloadsChecksum Content-Type text/plain
	@updatesInstaller path /updates/*.exe
	header @updatesInstaller Content-Type application/octet-stream
	@updatesTar path /updates/*.tar.gz
	header @updatesTar Content-Type application/octet-stream
	@updatesSig path /updates/*.sig
	header @updatesSig Content-Type text/plain

	@updates path /updates/*.exe /updates/*.tar.gz
	header @updates Cache-Control "public, max-age=31536000, immutable"
	@updatesManifest path /updates/latest.json
	header @updatesManifest Cache-Control "no-cache"

	@hashed path /_astro/*
	header @hashed Cache-Control "public, max-age=31536000, immutable"

	@html not path /_astro/* /fonts/* /images/* /favicon.svg /og-image.png /v1/* /health /updates/*
	header @html Cache-Control "no-cache"

	@static path /fonts/* /images/* /favicon.svg /og-image.png
	header @static Cache-Control "public, max-age=604800"
}

www.konx.ai {
	redir https://konx.ai{uri} permanent
}
```

Cache behavior:

- HTML, including extensionless routes such as `/status` and
  `/docs/quickstart`, is `no-cache`; a deploy or rollback is visible on the next
  request.
- `_astro/*` hashed assets are `immutable` for one year.
- Version-pinned `/updates/*.exe` and `/updates/*.tar.gz` updater artifacts are
  `immutable` for one year; `/updates/latest.json` is explicitly `no-cache`
  (the `@html` catch-all excludes `/updates/*` so it cannot override the
  immutable artifact caching, and the manifest keeps its own `no-cache` pin).
- Fonts, images, the favicon, and the social image are cached for one week.
- `header` runs before `try_files`, so the HTML matcher excludes hashed assets,
  media, and the proxied API paths instead of matching filenames.

Keep port 3000 firewalled. The API trusts proxy headers only because Caddy is
the sole process in front of it.

## Smoke test

Artifact check (no server needed):

```bash
pnpm --filter @easyai/web build
node scripts/smoke-site.mjs
```

**Deploy gate.** After every deploy or rollback of the hosted site, run:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

This is the deploy gate for the hosted installer, both DMGs, and their
checksums, the `/updates/latest.json` updater manifest (exactly
`windows-x86_64`, `darwin-aarch64`, and `darwin-x86_64`, each artifact URL
under `/updates/` returning 200 non-empty and each manifest `signature`
matching the published `<url>.sig`), as well as the public routes, the
unauthenticated chat 401, security headers, and cache behavior.
`--require-remote` exits 1 when `SITE_BASE_URL` is
unset instead of silently skipping the remote half; without the flag the script
is local-only.

For a local Caddy, or an equivalent server that reproduces the snippet, omit
the flag:

```bash
SITE_BASE_URL=http://localhost:8080 node scripts/smoke-site.mjs
```

Expected statuses:

| Request | Expected |
| --- | --- |
| `GET /` | 200 |
| `GET /status` | 200 |
| `GET /docs/quickstart` | 200 |
| `GET /v1/public/status` | 200 or 503 |
| `GET /health` | 200 |
| `GET /not-a-page` | 404 with `404.html` |
| `POST /v1/chat/completions` without a key | 401 |
| `GET /downloads/KONX-Worker-Setup.exe` | 200, non-empty body, binary content type |
| `GET /downloads/KONX-Worker-Setup.exe.sha256` | 200 with a 64-hex SHA-256 digest that matches the served installer, `text/plain` |
| `GET /downloads/KONX-Worker-0.1.1-arm64.dmg` | 200, non-empty body, `application/x-apple-diskimage` |
| `GET /downloads/KONX-Worker-0.1.1-arm64.dmg.sha256` | 200 with a 64-hex SHA-256 digest that matches the served arm64 DMG, `text/plain` |
| `GET /downloads/KONX-Worker-0.1.1-x64.dmg` | 200, non-empty body, `application/x-apple-diskimage` |
| `GET /downloads/KONX-Worker-0.1.1-x64.dmg.sha256` | 200 with a 64-hex SHA-256 digest that matches the served x64 DMG, `text/plain` |
| A hashed `/_astro/*` asset from `index.html` | 200 with `Cache-Control: immutable` |

The installer MIME check accepts `application/octet-stream`,
`application/x-msdownload`, `application/x-msdos-program`, or
`application/vnd.microsoft.portable-executable`; an empty or missing
`Content-Type` fails. The DMG check accepts `application/x-apple-diskimage` or
`application/octet-stream`. `deploy/Caddyfile.site` pins `/downloads/*.exe` to
`application/octet-stream`, `/downloads/*.dmg` to
`application/x-apple-diskimage`, and `/downloads/*.sha256` to `text/plain`
rather than relying on the host MIME table, so the checksum displays in the
browser instead of downloading. Each download check streams the response body
and fails when it is empty; it also hashes the served bytes and compares the
digest with the first 64-hex value in the served `.sha256`, so a stale
checksum fails the gate.

The smoke script also checks `Cache-Control: no-cache` on `/`, `/status`, and
`/docs/quickstart`. It checks `X-Content-Type-Options`, `Referrer-Policy`, and
`Permissions-Policy` on `/`, and validates `Strict-Transport-Security` when the
response includes it. Local Caddy over plain HTTP may omit HSTS by design;
production TLS must send `max-age` from the committed snippet.

## Status semantics

`GET /v1/public/status` is cached by the API for up to 30 seconds. The site
polls every 30 seconds only while the tab is visible and pauses when hidden.

- `operational` is the only green state. It requires the gateway, scheduler, and
  worker network to all report `operational`, at least one active worker, at
  least one live model, and a snapshot inside its freshness window.
- Zero active workers or zero live models is `degraded`, never green.
- An unreachable endpoint, an invalid payload, or a stale snapshot shows
  `Data delayed` or `Status unavailable`; preserved values are marked stale.
  Component and model chips switch to unavailable. No surface is painted green
  without a fresh `operational` snapshot.
- Queue depth and GPU-hours are not reported by the public endpoint and render
  as an em dash. Incidents come from the `incidents` content collection.
- The home network panel, stat strip, `/status` page, and the header,
  mobile-menu, and footer chips all consume the same shared status snapshot.
  The document-level subscriber keeps one request per page per 30 seconds and
  pauses with the tab, so the chips cannot disagree with the page about
  `operational` versus unavailable.

## Waitlist review and invites

Review pending requests:

```sql
SELECT id, email, audience, tier, os, gpu, note, source, created_at
FROM waitlist_entries
WHERE status = 'pending'
ORDER BY created_at;
```

The concise form from the plan:

```sql
SELECT * FROM waitlist_entries WHERE status = 'pending' ORDER BY created_at;
```

Mark a reviewed request:

```sql
UPDATE waitlist_entries
SET status = 'invited'
WHERE id = '<uuid>';
```

Use `status = 'rejected'` when the request is declined.

Invite steps by audience. Review and replies are manual: there is no admin UI,
no automated email provider, and no website endpoint for issuing API keys.

**API requests (`audience = 'api'`):**

1. Review the pending row and confirm the stated use case.
2. Issue the API key out of band and send it to the requester from an operator
   mailbox. The website never creates or displays user API keys.
3. Update the row to `invited` after the key is sent.

**Contributor requests (`audience = 'contributor'`):**

1. Review the pending row and confirm the tier and hardware context.
2. Point the contributor to `https://konx.ai/download`; the
   token panel is the `#token` section of that page. They self-issue their own
   one-time enrollment token there. The raw token is shown once and never
   stored, so do not create, email, or ask for an enrollment token.
3. Update the row to `invited` after the reply is sent.
4. Confirm the worker appears as active on `/status` after enrollment.
5. Do not create a public API-key UI; the worker enrollment token UI is public
   at `/download#token`.

Rows with `audience = 'both'` get both treatments in one reply: the API key
from the operator and the public download plus token-panel link.

Never run `pnpm db:seed` in production; it inserts development fixtures.

## Rollback

Keep the previous artifact before publishing:

```bash
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
sudo mv /srv/easyai/web /srv/easyai/web.$STAMP
sudo mkdir -p /srv/easyai/web
sudo rsync -a --delete --exclude=/downloads --exclude=/updates apps/web/dist/ /srv/easyai/web/
# The previous artifact kept /downloads and /updates; restore them into the
# recreated tree.
sudo mkdir -p /srv/easyai/web/downloads
sudo cp -a /srv/easyai/web.$STAMP/downloads/. /srv/easyai/web/downloads/
sudo mkdir -p /srv/easyai/web/updates
sudo cp -a /srv/easyai/web.$STAMP/updates/. /srv/easyai/web/updates/
```

To roll back, restore the previous directory:

```bash
sudo rm -rf /srv/easyai/web
sudo mv /srv/easyai/web.<stamp> /srv/easyai/web
```

HTML is `no-cache`, so the rollback takes effect on the next request. Hashed
assets are immutable; old HTML and new assets can coexist because asset names
change per build. Re-run the deploy gate after either direction:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

## C1-first launch gate (pre-launch record)

These were the pre-launch conditions for the beta; they remain the acceptance
record. The site is now live for the beta, so ongoing changes use the
deploy and rollback gate above.

Publish only after all of these are true:

- C1 trust verification is merged to `main`. The status queries depend on C1's
  `inference_jobs.purpose` and `worker_reputation.quarantined_at`; the waitlist
  migration is `0005` after C1's `0004`.
- Database migrations are applied, including `0005_waitlist.sql`.
- A signed LFM3 manifest is registered (do not use seeded fixtures), and at
  least one enrolled worker is advertising LFM3.
- `GET /v1/public/status` reports LFM3 with an active worker, or the site is
  deliberately launched in pre-launch mode with an unknown status and no green
  state.
- The legal drafts (`/privacy`, `/terms`, `/security`) are reviewed and
  approved; the waitlist must not be public before that review.
- The Caddy smoke test and the accessibility/responsive checks below pass.
- The Open Graph image (`/og-image.png`) is a designed asset deferred to
  pre-launch. `og:image` stays omitted until that file exists; do not point it
  at a missing path.

If C1 is not merged, stop: do not deploy the waitlist or status endpoints from
this slice.

## Accessibility and responsive acceptance

Automated checks:

```bash
pnpm --filter @easyai/web test:e2e -- a11y.spec.ts responsive.spec.ts status.spec.ts
```

- axe runs on `/`, `/how-it-works`, `/models`, `/contribute`, `/docs/quickstart`,
  `/faq`, and `/status`; zero violations is the pass condition.
- Responsive checks cover 320, 360, 768, and 1440 px with no horizontal
  overflow on `/`.
- The mobile menu moves focus to the `Close menu` button when opened.
  `Shift+Tab` from `Close menu` wraps to the last link, `Tab` from the last
  link wraps back to `Close menu`, and Escape closes the dialog and returns
  focus to the `Open menu` trigger with `aria-expanded="false"`.
- Reduced motion disables CSS animation/transition durations and smooth
  scrolling.
- Mocked status tests on `/status` and `/models` assert that one shared
  request updates the banner and all global chips, failure leaves the chips
  unavailable and never green, and zero active workers renders `Degraded`.

Manual checks performed for the acceptance pass (2026-11-09):

- 200% reflow: all seven pages were loaded at a 640 x 450 CSS-pixel viewport,
  the layout equivalent of 200% zoom on a 1280 x 900 window. No horizontal
  overflow; content reflowed without clipping.
- Keyboard walk: on all seven routes the first 12 Tab stops, starting with the
  skip link, were reachable and each focused control had a non-none visible
  focus ring (computed 2px `--focus` outline).
- Contrast: axe reported zero violations in light and dark themes on all seven
  routes.
- Target size: primary controls, form fields, code-block tabs/copy, mobile
  menu, docs navigation, and footer links are at least 44 CSS pixels in their
  shorter dimension. Inline links inside sentences are exempt.

## Lighthouse results

Measured on 2026-11-09 with Lighthouse 12.8.2, mobile form factor, simulated
throttling, and Playwright's bundled Chromium. The built `dist` was served by a
local static server that reproduces the Caddy routing and gzip compression.
`GET /v1/public/status` was mocked with a valid 200 snapshot because the
production API was not yet deployed in that measurement environment; the mock
was a measurement harness, not site data. The API is now live for the public
beta, so a re-run would read the real status endpoint (and can legitimately
return `503` when the network is unavailable).

```bash
CHROME_PATH=<chromium> npx --yes lighthouse@12 <url> \
  --only-categories=performance,accessibility,best-practices,seo \
  --form-factor=mobile --screenEmulation.mobile --output=json
```

| Page | Performance | Accessibility | Best practices | SEO | LCP | CLS | TBT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/` | 99 | 100 | 100 | 100 | 1.66 s | 0 | 0 ms |
| `/docs/quickstart` | 99 | 100 | 100 | 100 | 1.66 s | 0 | 0 ms |
| `/status` | 99 | 100 | 100 | 100 | 1.66 s | 0.027 | 0 ms |

INP is not reported by Lighthouse's lab run because the audit performs no user
interactions. TBT (0 ms) and maximum potential FID (16 ms) are the lab proxies;
field INP requires real-user monitoring, which this site does not collect. Re-run
the audit after deployment and record field INP if a monitoring source is added
later.

The first preview-server run (no compression, API route returning 404) scored
96 best practices on `/` because of the expected console 404. That run is not
representative of Caddy, which compresses responses and proxies the API.
