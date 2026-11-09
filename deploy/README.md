# EasyAI public site deployment

This directory contains the Caddy snippet and artifact-copy notes for the
public website. It is **not** a full production deployment.

## Scope

- The website slice owns the Astro build, the Caddy site snippet, the artifact
  copy, and a local Caddy/static smoke test.
- Production roadmap Slice B owns provisioning, DNS, TLS, the full Caddy
  config, and firewall changes. If Slice B is not approved, the website stops
  at "build + local smoke test" and production acceptance stays blocked.
- `apps/server` is unchanged by this task. The API already exposes
  `GET /v1/public/status`, `POST /v1/waitlist`, and `GET /health`.

## Build

Build on the PC or in CI, not on the B1ms VM. The VM only serves static files
and runs the API; it does not need Node for the site.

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
sudo rsync -a --delete apps/web/dist/ /srv/easyai/web/
```

The trailing slash matters: `dist/` contents are copied into
`/srv/easyai/web/`, not into a nested `dist` directory. `--delete` is safe only
because the target directory is dedicated to the site.

## Include the Caddy snippet

`Caddyfile.site` is a standalone site block. Slice B includes it from the
production Caddyfile and replaces `example.com` with the approved hostname:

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

That checks `/`, `/docs/quickstart`, `/v1/public/status`, `/health`,
`/not-a-page`, the unauthenticated chat 401, and an immutable `_astro/` asset.
Use the local smoke only until Slice B is approved; do not describe the site as
production-deployed from this task.
