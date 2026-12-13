# KONX public site deployment

This directory contains the Caddy snippet and artifact-copy notes for the
public website. The site and API are live for the public worker beta at
`https://konx.ai`. Treat this deployment as temporary and do not present it as
long-lived support.

## Scope

- The website slice owns the Astro build, the Caddy site snippet, the artifact
  copy, and a local Caddy/static smoke test. Installers and checksums are not
  published on the VM; they are stable-named GitHub Release assets (see below).
- The current deployment serves the public site, proxies `/v1` and `/health` to
  the live API, and exposes `POST /v1/worker/enroll-token` for the `/download`
  page. Worker contribution is public during the beta; the inference API is
  invite-only.
- Installers and their `.sha256` files are published only as stable-named
  GitHub Release assets by `.github/workflows/worker-release.yml` on `worker-v*`
  tags. The download page links
  `https://github.com/limjcp/EasyAI/releases/latest/download/<name>`; no VM copy
  or checksum step is needed anymore. Any legacy files under
  `/srv/easyai/web/downloads/` are no longer linked or updated.
- `/srv/easyai/web/updates/` is server state alongside `/downloads/`: it holds
  the version-pinned updater artifacts, their `.sig` files, and
  `latest.json`. Exclude it from every `rsync --delete` too
  (`--exclude=/updates`); without the exclusion the next site deploy deletes
  the live updater artifacts and every update check 404s.

## Build

Build on the PC or in CI, not on the control-plane VM. The VM only serves static
files and runs the API; it does not need Node for the site.

```bash
SITE_URL=https://<domain> pnpm --filter @easyai/web build
```

`SITE_URL` becomes the canonical URL, sitemap origin, and social metadata. The
default is `http://localhost:4321`.

The output is `apps/web/dist/`. It contains one real file per route and hashed
assets under `_astro/`.

## Copy the artifact

```bash
sudo mkdir -p /srv/easyai/web
sudo rsync -a --delete --exclude=/downloads --exclude=/updates apps/web/dist/ /srv/easyai/web/
```

The trailing slash matters: `dist/` contents are copied into
`/srv/easyai/web/`, not into a nested `dist` directory. `--exclude=/downloads`
is kept only so `rsync --delete` does not touch any legacy files under
`/srv/easyai/web/downloads/`; installers are no longer published there, linked
from the site, or updated. `--exclude=/updates` is required because
`/srv/easyai/web/updates/` holds the version-pinned updater artifacts, their
`.sig` files, and `latest.json`; without it, `--delete` removes the live
updater artifacts and every update check 404s.

## Downloads (GitHub releases)

Installers and checksums are published only as stable-named GitHub Release
assets by `.github/workflows/worker-release.yml` on `worker-v*` tags:
`KONX-Worker-Setup.exe`, `KONX-Worker-macOS-arm64.dmg`, and
`KONX-Worker-macOS-x64.dmg`, each with a `.sha256` file. The download page
links `https://github.com/limjcp/EasyAI/releases/latest/download/<name>`, so
no VM copy or checksum step is needed anymore. Any legacy files under
`/srv/easyai/web/downloads/` are no longer linked or updated. The same workflow
also publishes the signed updater artifacts and their `.sig` files, which are
installed under `/srv/easyai/web/updates/` as described in the worker release
runbook.

Build the unsigned Windows installer and signed/notarized macOS DMGs as
described in
[`docs/runbooks/worker-release.md`](../docs/runbooks/worker-release.md), then
run the post-deploy gate from the repository root:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

The gate fetches each GitHub latest-release download (following redirects),
hashes it, and fails on a checksum mismatch.

## Include the Caddy snippet

`Caddyfile.site` is a standalone snippet that already targets `konx.ai` and
redirects `www.konx.ai` to the apex. The production Caddyfile includes it:

```caddy
import /etc/caddy/sites/easyai.caddy
```

Behavior in the snippet:

- `/v1/*` and `/health` reverse proxy to `127.0.0.1:3000`.
- Static files are served from `/srv/easyai/web` with directory-style route
  resolution.
- Missing paths return `404.html` with a 404 status.
- Every HTML response, including extensionless routes such as `/status` and
  `/docs/quickstart`, gets `Cache-Control: no-cache`. Hashed `_astro/*` assets
  are `immutable`; fonts and images get a one-week cache.
- Security headers are set on every response.

Keep port 3000 firewalled. The API trusts `X-Forwarded-For` only because Caddy
is the sole proxy in front of it.

## Smoke test

Local build and artifact check:

```bash
pnpm --filter @easyai/web build
node scripts/smoke-site.mjs
```

The artifact check verifies every required static route exists. With a running
Caddy instance (or any server that reproduces the snippet):

```bash
SITE_BASE_URL=http://localhost:8080 node scripts/smoke-site.mjs
```

**Post-deploy gate.** Run this after every deploy or rollback of the hosted
site:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

This is the deploy gate for the GitHub latest-release installer, both DMGs, and
their checksums, the `/updates/latest.json` updater manifest (all three
platforms, artifact URLs, and manifest signatures matching the published `.sig`
files), as well as the public routes, the unauthenticated chat 401, security
headers, and cache behavior. `--require-remote` exits 1 when
`SITE_BASE_URL` is unset, so a deploy cannot pass on the local artifact check
alone; without the flag the script is local-only.

The download checks fetch the absolute
`https://github.com/limjcp/EasyAI/releases/latest/download/<name>` URLs
(following redirects) and require a 200 with a non-empty body. The installer
accepts the common binary content types: `application/octet-stream`,
`application/x-msdownload`, `application/x-msdos-program`, and
`application/vnd.microsoft.portable-executable`. Both DMGs accept
`application/x-apple-diskimage` or `application/octet-stream`. An empty or
missing `Content-Type` still fails. The gate also hashes each downloaded
artifact and compares the digest with the first 64-hex value in the published
`.sha256`, so a stale checksum fails. The `/downloads` MIME pins in
`Caddyfile.site` no longer affect the linked downloads; they only apply to any
legacy files still served under `/downloads/`.

For local Caddy, keep using `SITE_BASE_URL=http://localhost:8080` without
`--require-remote`. After any deploy, rollback, or artifact publish, run the
remote gate above.
