# KONX public site deployment

This directory contains the Caddy snippet and artifact-copy notes for the
public website. The site and API are live for the public worker beta at
`https://konx.ai`; the control plane is deleted on
30 November 2026, 11:59 PM ET (1 December 2026, 04:59 UTC). Treat this
deployment as temporary and do not present it as long-lived support.

## Scope

- The website slice owns the Astro build, the Caddy site snippet, the artifact
  copy, the hosted Windows installer and both macOS DMGs under `/downloads`, and
  a local Caddy/static smoke test.
- The current deployment serves the public site, proxies `/v1` and `/health` to
  the live API, publishes `KONX-Worker-Setup.exe` and the two
  `KONX-Worker-0.1.1-*.dmg` files with their SHA-256 values, and exposes
  `POST /v1/worker/enroll-token` for the `/download` page. Worker contribution
  is public during the beta; the inference API is invite-only.
- `/srv/easyai/web/downloads/` is server state, not build output. Exclude it
  from every `rsync --delete` and never commit the binaries.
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
and `--exclude=/updates` are required because `/srv/easyai/web/downloads`
holds the Windows installer, both macOS DMGs, and their `.sha256` files, and
`/srv/easyai/web/updates/` holds the version-pinned updater artifacts, their
`.sig` files, and `latest.json`; none are in `apps/web/dist/`. Without the
exclusions, `--delete` removes the live downloads and updater artifacts.

## Publish or restore downloads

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

Build the unsigned Windows installer and signed/notarized macOS DMGs as
described in
[`docs/runbooks/worker-release.md`](../docs/runbooks/worker-release.md), then
run the post-deploy gate from the repository root:

```bash
SITE_BASE_URL=https://konx.ai node scripts/smoke-site.mjs --require-remote
```

The gate hashes each served download and fails on a checksum mismatch.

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

This is the deploy gate for the hosted installer, both DMGs, and their checksums,
the `/updates/latest.json` updater manifest (all three platforms, artifact URLs,
and manifest signatures matching the published `.sig` files), as well as the
public routes, the unauthenticated chat 401, security headers, and cache
behavior. `--require-remote` exits 1 when `SITE_BASE_URL` is unset, so
a deploy cannot pass on the local artifact check alone; without the flag the
script is local-only.

The download checks require a 200 with a non-empty body. The installer accepts
the common binary content types: `application/octet-stream`,
`application/x-msdownload`, `application/x-msdos-program`, and
`application/vnd.microsoft.portable-executable`. Both DMGs accept
`application/x-apple-diskimage` or `application/octet-stream`. An empty or
missing `Content-Type` still fails. The gate also hashes each served artifact
and compares the digest with the first 64-hex value in the served `.sha256`, so
a stale checksum fails. `Caddyfile.site` pins `/downloads/*.exe` to
`application/octet-stream`, `/downloads/*.dmg` to
`application/x-apple-diskimage`, and `/downloads/*.sha256` to `text/plain` so
neither the binaries nor the checksums depend on the host's MIME database and
the checksum displays instead of downloading.

For local Caddy, keep using `SITE_BASE_URL=http://localhost:8080` without
`--require-remote`. After any deploy, rollback, or artifact publish, run the
remote gate above.
