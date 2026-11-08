# Public Website Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the invite-only EasyAI public site: marketing, how-it-works, models, browser qualification, waitlist, docs, FAQ, status, and legal pages, plus the two small public server endpoints it needs.

**Architecture:** A static Astro app in `apps/web`, built to plain HTML/CSS/JS and served by the existing Caddy VM on the same origin as the Fastify API. Vanilla TypeScript islands handle the menu, theme, code copy, qualification benchmark, waitlist form, and status polling. The server gains `POST /v1/waitlist`, `GET /v1/public/status`, a `waitlist_entries` table, and a `time_to_first_token_ms` job metric.

**Tech Stack:** Astro 5+, TypeScript, plain CSS custom properties, vanilla TS/Web Workers, Vitest, Playwright, `@axe-core/playwright`; Fastify 5, Drizzle ORM, Zod, Vitest, PostgreSQL 16, Redis 7, Caddy 2.

**Spec:** `docs/superpowers/specs/2026-11-08-public-website-design.md`

## Global Constraints

- Node >=22; pnpm 10.34.9; workspace includes `apps/*`.
- Astro `output: 'static'`; no React, Vue, Next.js, or Tailwind.
- Site and API share one origin; no CORS in production.
- **C1 trust-verification merges before this work.** Status queries exclude `purpose='verification'` jobs and quarantined workers; the waitlist migration is `0005_waitlist.sql` (C1 owns `0004`).
- **Production never runs `db:seed`.** The dev seed's `m27/r1` and `m-pp/r1` fixtures are not public models. LFM3 is registered explicitly as a signed `lfm3/r1` manifest.
- Invite-only: no public signup, login, API-key creation, enrollment-token generation, or public installer download.
- LFM3-1.7B is the only live model. Qwen3-8B/14B/30B-A3B/32B are planned; never label them live.
- No fake live data. Zero active workers/models means `degraded`, never green. Unknown data shows `—` or "Data delayed."
- No analytics, tracking cookies, or cookie banner in v1.
- WCAG 2.2 AA; LCP < 2.0s, CLS < 0.05, INP < 200ms; initial JS <= 120 KB gzip; benchmark chunk <= 30 KB gzip.
- Copy bans: revolutionary, AI-powered, democratize, unleash, seamless, effortless, next-generation, cutting-edge, AGI, superintelligence, DePIN, web3, token, mining, wallet, staking, yield, passive income, earn while you sleep, free, unlimited, private, secure, trustless, 99.9%, fastest.
- No worker map, no per-worker location, no PII in public endpoints.
- `SITE_URL` parameterizes canonical/OG/sitemap URLs; default `http://localhost:4321`.

## Review Focus

1. **Status with zero workers or Redis down** — a reachable API must report `degraded`/`unknown`, never `operational`; the UI must not show green. Test: `deriveOverallStatus` cases in Task 8.
2. **Waitlist abuse/enumeration** — duplicate email, honeypot, missing consent, and rate limit must not reveal whether an email exists or write PII to logs. Test: route tests in Task 7.
3. **Qualification failure paths** — unsupported browser, WebGPU absent, cancel, and hidden tab must terminate cleanly without uploads or a stuck UI. Test: Playwright cases in Task 4.
4. **Caddy route split** — `/v1/*` and `/health` proxy to Fastify, every site route resolves, unknown paths return the static 404, hashed assets cache forever. Test: Caddy smoke in Task 9.
5. **Docs honesty** — every API page carries the invite-only callout and examples use `$EASYAI_API_KEY`, never a fake `oc_sk_` secret. Test: docs Playwright check in Task 5.

---

### Task 1: Scaffold `apps/web` and the design foundation

**Files:**
- Create: `apps/web/package.json`
- Create: `apps/web/astro.config.mjs`
- Create: `apps/web/tsconfig.json`
- Create: `apps/web/src/env.d.ts`
- Create: `apps/web/src/styles/tokens.css`
- Create: `apps/web/src/styles/global.css`
- Create: `apps/web/src/layouts/BaseLayout.astro`
- Create: `apps/web/src/components/SiteHeader.astro`
- Create: `apps/web/src/components/SiteFooter.astro`
- Create: `apps/web/src/components/ThemeToggle.astro`
- Create: `apps/web/src/components/MobileMenu.astro`
- Create: `apps/web/src/components/StatusChip.astro`
- Create: `apps/web/src/scripts/theme.ts`
- Create: `apps/web/src/scripts/menu.ts`
- Create: `apps/web/src/pages/index.astro` (temporary scaffold)
- Create: `apps/web/tests/smoke.spec.ts`
- Create: `apps/web/playwright.config.ts`
- Modify: `package.json` (root scripts and workspace filters)

**Interfaces:**
- Produces: `@easyai/web` package with `dev`, `build`, `preview`, `typecheck`, `test`, `test:e2e` scripts.
- Produces: `BaseLayout.astro` props `{ title: string; description: string; canonicalPath?: string; noindex?: boolean }`.
- Produces: CSS tokens named exactly as spec §11.2 (`--canvas`, `--surface`, `--ink`, `--muted`, `--line`, `--accent`, `--focus`, etc.) and type tokens from §11.1.
- Produces: `SiteHeader` with links How it works, Models, Contribute, Docs, Status, theme toggle, Request access, Check your PC; `SiteFooter` with the four columns from spec §8.

- [ ] **Step 1: Create the package and configuration**

Create `apps/web/package.json` with `"name": "@easyai/web"`, `"private": true`, `"type": "module"`, and scripts:

```json
{
  "dev": "astro dev",
  "build": "astro build",
  "preview": "astro preview",
  "typecheck": "astro check",
  "test": "vitest run",
  "test:e2e": "playwright test"
}
```

Add dependencies: `astro`, `@astrojs/sitemap`, `@fontsource-variable/archivo`, `@fontsource-variable/public-sans`, `@fontsource/ibm-plex-mono`. Add dev dependencies: `@astrojs/check`, `typescript`, `vitest`, `@playwright/test`, `@axe-core/playwright`.

Create `apps/web/astro.config.mjs`:

```js
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: process.env.SITE_URL ?? 'http://localhost:4321',
  output: 'static',
  integrations: [sitemap()],
  vite: {
    server: {
      proxy: {
        '/v1': 'http://localhost:3000',
        '/health': 'http://localhost:3000',
      },
    },
  },
});
```

Create `apps/web/tsconfig.json` extending `astro/tsconfigs/strict` and including `.astro/types.d.ts`. Create `src/env.d.ts` with `/// <reference types="astro/client" />`.

- [ ] **Step 2: Add the token and global styles**

Create `src/styles/tokens.css` with the exact light/dark values from spec §11.2, type tokens from §11.1, spacing scale, radii, motion tokens, and `color-scheme: light dark`.

Create `src/styles/global.css` with reset, `body` background/ink, font families, `text-wrap` rules, tabular nums, focus-visible ring, skip link, `.container` (max 1200px, 24px gutter, 40/20px margin), section spacing, and `prefers-reduced-motion` overrides. Import both in `BaseLayout`.

- [ ] **Step 3: Build the shared layout and header/footer**

`BaseLayout.astro` renders:

```astro
<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{title} · EasyAI</title>
    <meta name="description" content={description} />
    <link rel="canonical" href={new URL(canonicalPath ?? Astro.url.pathname, Astro.site)} />
    <link rel="icon" href="/favicon.svg" />
    <script is:inline>{/* set data-theme from localStorage before paint */}</script>
  </head>
  <body>
    <a class="skip-link" href="#main">Skip to content</a>
    <SiteHeader />
    <main id="main"><slot /></main>
    <SiteFooter />
    <script>{/* import theme.ts and menu.ts */}</script>
  </body>
</html>
```

Use the inline head script to read `localStorage.theme` and set `documentElement.dataset.theme`; default to `prefers-color-scheme`.

Header: 64px desktop/56px mobile, sticky, surface with 88–92% opacity + 10px blur, 1px bottom border. Desktop links exactly: How it works, Models, Contribute, Docs, Status with `StatusChip`; theme toggle; quiet "Request access" link to `/contribute#invite`; primary "Check your PC" to `/contribute#qualify`. Active link gets a 2px accent underline.

Mobile below 1024px: logo, theme toggle, menu button. `MobileMenu` is a full-height `dvh` sheet with focus trap, Esc close, focus return, all links, Request access, Check your PC, and a status line.

Footer: four columns Network / Contribute / Developers / Legal, status chip, no newsletter. Use real links from spec §8.

`theme.ts`: toggle `data-theme`, persist `easyai-theme`, update `aria-label`, respect reduced motion. `menu.ts`: open/close, focus trap, Esc, body scroll lock.

- [ ] **Step 4: Add the temporary home scaffold and tests**

`src/pages/index.astro` uses `BaseLayout` with H1 "One API. A network of ordinary computers." and a placeholder section. This is replaced in Task 2.

`playwright.config.ts` uses `webServer: { command: 'pnpm --filter @easyai/web dev', url: 'http://localhost:4321', reuseExistingServer: !process.env.CI }`, `baseURL`, Chromium, and a `tests` directory.

`tests/smoke.spec.ts`:

```ts
import { test, expect } from '@playwright/test';

test('home renders and header is usable', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('One API');
  await expect(page.getByRole('link', { name: 'Check your PC' }).first()).toBeVisible();
});

test('theme choice persists', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /switch to dark theme/i }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
```

- [ ] **Step 5: Run install, typecheck, build, and the smoke test**

Run:
```bash
pnpm install
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web exec playwright install chromium
pnpm --filter @easyai/web test:e2e
```
Expected: typecheck and build pass; two Playwright tests pass.

- [ ] **Step 6: Wire root scripts and commit**

In root `package.json`, add `./apps/web` to the `test` and `typecheck` filters, and add `web:dev`, `web:build`, `web:typecheck` scripts.

```bash
git add apps/web package.json pnpm-lock.yaml
git commit -m "feat(web): scaffold Astro site and design foundation"
```

---

### Task 2: Home page, network panel, and status client

**Files:**
- Create: `apps/web/src/lib/public-api.ts`
- Create: `apps/web/src/scripts/status.ts`
- Create: `apps/web/src/components/NetworkPanel.astro`
- Create: `apps/web/src/components/StatStrip.astro`
- Create: `apps/web/src/components/ModelCard.astro`
- Create: `apps/web/src/components/CodeBlock.astro`
- Create: `apps/web/src/components/SectionLabel.astro`
- Modify: `apps/web/src/pages/index.astro`
- Test: `apps/web/tests/home.spec.ts`

**Interfaces:**
- Produces: `PublicStatus` type from `src/lib/public-api.ts` matching the endpoint response in spec §12.2.
- Produces: `fetchPublicStatus(signal?: AbortSignal): Promise<PublicStatus | null>`; returns `null` on network/parse failure.
- Produces: `startStatusPolling(root: HTMLElement): () => void`; updates `[data-status-value]` elements, polls every 30s only when visible, pauses on `visibilitychange`.
- Produces: `ModelCard` props `{ name: string; status: 'live' | 'planned' | 'qualification'; params: string; vram: string; ram: string; backend: string; fit: string; href?: string }`.
- Consumes: Task 1 tokens, header/footer, `StatusChip`.

- [ ] **Step 1: Write the failing home test**

`tests/home.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('home shows both audience paths and no fake live numbers', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: 'degraded', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 0, total: 0 }, models: [], jobs24h: 0, tokens24h: 0,
      components: { gateway: 'operational', scheduler: 'operational', workerNetwork: 'degraded' }
    })
  }));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /one api/i })).toBeVisible();
  await expect(page.getByText('Check your PC').first()).toBeVisible();
  await expect(page.getByText('Request API access').first()).toBeVisible();
  await expect(page.getByText('LIVE · updated')).toBeVisible();
  await expect(page.getByText('0', { exact: true }).first()).toBeVisible();
});

test('status failure shows a dash and delayed label', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/');
  await expect(page.getByText('Data delayed')).toBeVisible();
  await expect(page.getByText('—').first()).toBeVisible();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm --filter @easyai/web test:e2e -- home.spec.ts`
Expected: FAIL because the home sections and status client do not exist.

- [ ] **Step 3: Implement the status client and components**

`public-api.ts` exports the `PublicStatus` interface and `fetchPublicStatus`. `status.ts` formats numbers, updates text, adds `data-stale` when `status !== 'operational'`, and polls only when `document.visibilityState === 'visible'`. It aborts on pagehide.

`NetworkPanel` renders the header (`LIVE · updated 12s`, `Data delayed`, or `Status unavailable`), the `Client → Gateway → Scheduler → Worker` schematic with 6px dots, and three stats. All numbers come from the endpoint; no hardcoded values. `StatStrip` renders four cells with label/value/context and `aria-label` full sentences. `CodeBlock` renders language tabs (cURL default, Python, JavaScript), a copy button, and a `<pre><code>` block; copy uses `navigator.clipboard` and announces "Copied" for 2s.

- [ ] **Step 4: Build the home page sections**

Implement in spec §9.1 order:
1. Hero 7/5 with eyebrow, H1 "One API. A network of ordinary computers.", lede, Check your PC, Read the API docs, micro-line, and NetworkPanel.
2. StatStrip.
3. Two ways in cards.
4. How it works: Check / Install / Set limits.
5. Models: live LFM3 card + planned Qwen3 strip with dashed borders and "Planned" chips.
6. Trust: limits, prompt logging caveat, replan, security-model link.
7. API band: dark inset with curl/python/js tabs and `POST /v1/chat/completions`.
8. Access band with a placeholder waitlist form container (`data-waitlist`), wired in Task 7.
9. Footer from layout.

Mobile: stack hero, panel after copy, full-width CTAs, 2×2 stats, one-column cards.

- [ ] **Step 5: Run the tests and build**

Run:
```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e -- home.spec.ts
```
Expected: PASS; the build contains `dist/index.html`.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src apps/web/tests/home.spec.ts
git commit -m "feat(web): add home page and live network panel"
```

---

### Task 3: How it works and Models pages

**Files:**
- Create: `apps/web/src/pages/how-it-works.astro`
- Create: `apps/web/src/pages/models.astro`
- Create: `apps/web/src/components/RequestPathDiagram.astro`
- Create: `apps/web/src/components/StepDiagram.astro`
- Create: `apps/web/src/components/SpecTable.astro`
- Test: `apps/web/tests/pages.spec.ts`

**Interfaces:**
- Produces: `/how-it-works` and `/models` static routes.
- Consumes: `ModelCard`, `StatusChip`, `SectionLabel`, `CodeBlock`.
- Produces: `StepDiagram` props `{ steps: Array<{ title: string; detail: string }>; ariaLabel: string }`; `RequestPathDiagram` props `{ active?: boolean }`.

- [ ] **Step 1: Write the failing page tests**

`tests/pages.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('how it works shows both flows and honest limits', async ({ page }) => {
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { name: /how a request moves/i })).toBeVisible();
  await expect(page.getByRole('tab', { name: /contribute capacity/i })).toBeVisible();
  await expect(page.getByText('What the network can’t do yet')).toBeVisible();
  await expect(page.getByText(/Windows only/i)).toBeVisible();
});

test('models marks planned models as planned', async ({ page }) => {
  await page.goto('/models');
  await expect(page.getByRole('heading', { name: /models on the network/i })).toBeVisible();
  await expect(page.getByText('LFM3-1.7B')).toBeVisible();
  await expect(page.getByText('Planned').first()).toBeVisible();
  await expect(page.getByText('Qwen3-32B')).toBeVisible();
  await expect(page.getByText('Live now').first()).toBeVisible();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/web test:e2e -- pages.spec.ts`
Expected: FAIL (404 / missing headings).

- [ ] **Step 3: Implement `/how-it-works`**

Use the spec §9.2 structure: intro, two tabs (Contribute capacity default, Call the API) with `role="tablist"`, `aria-selected`, arrow-key navigation; 5-step contributor flow; 4-step API flow; shared scheduler filters, worker-drop timeline, and "What the network can't do yet." Add a one-line bridge: "Both paths meet at the scheduler." Use `StepDiagram` and `RequestPathDiagram` (SVG `aria-hidden`, labels in HTML). CTA band Check your PC / Request access.

- [ ] **Step 4: Implement `/models`**

Use spec §9.3: intro, legend, live LFM3 feature card with specs and "Fits: CPU / 4–7 GB GPU", planned Qwen3 cards (8B, 14B, 30B-A3B, 32B) with dashed borders and "Notify me" links to `/contribute#invite`, comparison table that becomes definition-list cards below 768px, and the fit band. Add the footnote about 4-bit estimates + ~15% headroom and "manifest is authoritative." Do not use `Live now` for planned models.

- [ ] **Step 5: Run tests and build**

Run:
```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e -- pages.spec.ts
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/pages apps/web/src/components apps/web/tests/pages.spec.ts
git commit -m "feat(web): add how-it-works and models pages"
```

---

### Task 4: Contribute page and qualification engine

**Files:**
- Create: `apps/web/src/pages/contribute.astro`
- Create: `apps/web/src/components/QualificationModule.astro`
- Create: `apps/web/src/components/TierResultCard.astro`
- Create: `apps/web/src/scripts/qualify/index.ts`
- Create: `apps/web/src/scripts/qualify/detect.ts`
- Create: `apps/web/src/scripts/qualify/benchmark.worker.ts`
- Create: `apps/web/src/scripts/qualify/tiers.ts`
- Create: `apps/web/src/scripts/qualify/tiers.test.ts`
- Test: `apps/web/tests/qualify.spec.ts`

**Interfaces:**
- Produces: `detectHardware(): Promise<HardwareEstimate>` where `HardwareEstimate = { platform: 'windows'|'macos'|'linux'|'other'; mobile: boolean; cores: number; ramGb: number | null; vramGb: number | null; gpuName: string | null; webgpu: boolean; webgl: boolean; wasm: boolean }`.
- Produces: `runBenchmark(worker: Worker, timeoutMs = 20000): Promise<{ score: number; samples: number[]; kind: 'webgpu'|'wasm' }>`.
- Produces: `classifyTier(input: { vramGb: number | null; ramGb: number | null; cores: number; mobile: boolean; platform: string }): Tier`.
- `Tier = 'cpu' | 'entry' | 'standard' | 'large' | 'xl' | 'xl-plus' | 'below-floor' | 'phone'`.
- Produces: `startQualification(root: HTMLElement): void`; renders states from spec §10.2, stores `{ tier, at }` in `localStorage` under `easyai-qualification`.

- [ ] **Step 1: Write failing tier unit tests**

`tiers.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { classifyTier } from './tiers';

describe('classifyTier', () => {
  it('routes phones away from worker install', () => {
    expect(classifyTier({ vramGb: null, ramGb: 8, cores: 8, mobile: true, platform: 'other' })).toBe('phone');
  });
  it('respects the 8 GB RAM floor', () => {
    expect(classifyTier({ vramGb: 8, ramGb: 4, cores: 8, mobile: false, platform: 'windows' })).toBe('below-floor');
  });
  it('maps GPU tiers', () => {
    expect(classifyTier({ vramGb: null, ramGb: 16, cores: 4, mobile: false, platform: 'windows' })).toBe('cpu');
    expect(classifyTier({ vramGb: 4, ramGb: 16, cores: 8, mobile: false, platform: 'windows' })).toBe('entry');
    expect(classifyTier({ vramGb: 8, ramGb: 16, cores: 8, mobile: false, platform: 'windows' })).toBe('standard');
    expect(classifyTier({ vramGb: 12, ramGb: 24, cores: 8, mobile: false, platform: 'windows' })).toBe('large');
    expect(classifyTier({ vramGb: 20, ramGb: 32, cores: 12, mobile: false, platform: 'windows' })).toBe('xl');
    expect(classifyTier({ vramGb: 24, ramGb: 32, cores: 12, mobile: false, platform: 'windows' })).toBe('xl-plus');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/web test -- tiers.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement detection, tiers, and benchmark**

`detect.ts` checks `navigator.userAgent`/platform mobile first, `navigator.hardwareConcurrency`, `navigator.deviceMemory`, `navigator.gpu.requestAdapter()` and adapter info/limits, then a WebGL renderer string fallback. Estimate VRAM only when the renderer is known; otherwise `null`. Never send data.

`tiers.ts` implements the table in spec §10.3 exactly; below 8 GB RAM or no usable compute is `below-floor`; phones are `phone`; no GPU + 8 GB RAM + 4 cores is `cpu`.

`benchmark.worker.ts` runs a fixed-size WebGPU matmul when available (2s warmup, 3×4s measured, median) and a deterministic JS numeric loop otherwise; posts `{ type: 'result', score, samples, kind }` or `{ type: 'error', message }`. Hard cap 20s. No network, no model weights.

`index.ts` drives pre-flight → scanning → benchmarking → result, with cancel, `aria-live="polite"` step announcements, hidden-tab pause (visibilitychange >5s), timeout retry, and focus to the result heading. The result card shows tier, best-fit model, detected specs, confidence (`Estimated` / `Low confidence`), capacity meter, and next-step buttons.

- [ ] **Step 4: Build the page**

Use spec §9.4: hero 7/5 with the qualification module in the right column (full width after copy on mobile), pre-flight copy, result-in-place, requirements table, install section ("invited contributors receive the installer and a one-time enrollment token by email"), control & safety, mini FAQ. Add `id="qualify"` and `id="invite"` anchors. Do not add a download button.

- [ ] **Step 5: Add Playwright coverage for failure paths**

`tests/qualify.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('qualification shows a result or a manual path', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByRole('heading', { name: /your result/i })).toBeVisible({ timeout: 25000 });
  await expect(page.getByText(/estimated/i).first()).toBeVisible();
});

test('unsupported browser has a manual route', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'gpu', { value: undefined });
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 0 });
  });
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByText(/couldn’t finish|enter specs manually/i).first()).toBeVisible({ timeout: 25000 });
});
```

Also test Cancel returns to pre-flight with "Nothing was uploaded."

- [ ] **Step 6: Run tests, typecheck, build**

Run:
```bash
pnpm --filter @easyai/web test
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e -- qualify.spec.ts
```
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/pages/contribute.astro apps/web/src/components/QualificationModule.astro apps/web/src/components/TierResultCard.astro apps/web/src/scripts/qualify apps/web/tests/qualify.spec.ts
git commit -m "feat(web): add contributor qualification check"
```

---

### Task 5: Docs collection and pages

**Files:**
- Create: `apps/web/src/content/config.ts`
- Create: `apps/web/src/content/docs/*.md` (10 pages)
- Create: `apps/web/src/layouts/DocsLayout.astro`
- Create: `apps/web/src/pages/docs/[...slug].astro`
- Create: `apps/web/src/pages/docs/index.astro` (or redirect to quickstart)
- Create: `apps/web/src/components/DocsSidebar.astro`
- Create: `apps/web/src/components/OnThisPage.astro`
- Test: `apps/web/tests/docs.spec.ts`

**Interfaces:**
- Produces: content collection `docs` with frontmatter `{ title: string; description: string; order: number; group: 'Getting started'|'API'|'Worker' }`.
- Produces: docs routes `/docs/quickstart`, `/docs/api/authentication`, `/docs/api/chat-completions`, `/docs/api/streaming`, `/docs/api/models`, `/docs/api/errors`, `/docs/worker/install`, `/docs/worker/limits`, `/docs/worker/troubleshooting`, `/docs` overview.
- Produces: `DocsLayout` with 240px sidebar, 680px article, 200px TOC at ≥1200px; drawer below 1024px; TOC disclosure below 1200px.

- [ ] **Step 1: Write failing docs tests**

`tests/docs.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('every docs page has the invite-only callout', async ({ page }) => {
  const paths = [
    '/docs/quickstart', '/docs/api/authentication', '/docs/api/chat-completions',
    '/docs/api/streaming', '/docs/api/models', '/docs/api/errors',
    '/docs/worker/install', '/docs/worker/limits', '/docs/worker/troubleshooting'
  ];
  for (const path of paths) {
    await page.goto(path);
    await expect(page.getByText(/access is invite-only/i).first()).toBeVisible();
  }
});

test('quickstart uses a key placeholder, not a fake key', async ({ page }) => {
  await page.goto('/docs/quickstart');
  await expect(page.getByText('$EASYAI_API_KEY').first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText('oc_sk_');
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/web test:e2e -- docs.spec.ts`
Expected: FAIL (404).

- [ ] **Step 3: Implement the collection and layout**

`content/config.ts` defines the schema with `z.object({...})`. Add the ten Markdown files. Every API page starts with the callout component/section: "Access is invite-only. Request access; you'll receive a key when a slot opens." Use `$EASYAI_API_KEY` and `https://<your-domain>` placeholders. Never include a real key.

Content sources: `README.md`, `docs/SECURITY_MODEL.md`, `docs/SYSTEM_ARCHITECTURE.md`, `docs/WORKER_SPECIFICATION.md`, `docs/SCHEDULER_DESIGN.md`, `docs/NETWORK_PROTOCOL.md`, and `apps/server/src/routes/*`. If a feature is not implemented, say "planned" or omit it.

`DocsLayout` renders the sidebar grouped Getting started / API / Worker, article prose, and an on-this-page list from headings. Use Shiki (Astro default) for code; code blocks use 13/22 mono and horizontal scroll. Add prev/next links.

- [ ] **Step 4: Add code tabs and copy behavior**

Use `CodeBlock` from Task 2 for cURL/Python/JS examples. Copy copies raw code, not line numbers; announces "Copied" for 2s. No fake base URL that looks live; use `https://<your-domain>`.

- [ ] **Step 5: Run tests, typecheck, build**

Run:
```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e -- docs.spec.ts
```
Expected: PASS; `dist/docs/quickstart/index.html` exists.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/content apps/web/src/layouts/DocsLayout.astro apps/web/src/pages/docs apps/web/src/components/DocsSidebar.astro apps/web/src/components/OnThisPage.astro apps/web/tests/docs.spec.ts
git commit -m "feat(web): add docs collection and API/worker guides"
```

---

### Task 6: FAQ, legal pages, and 404

**Files:**
- Create: `apps/web/src/pages/faq.astro`
- Create: `apps/web/src/pages/privacy.astro`
- Create: `apps/web/src/pages/terms.astro`
- Create: `apps/web/src/pages/security.astro`
- Create: `apps/web/src/pages/404.astro`
- Test: `apps/web/tests/content.spec.ts`

**Interfaces:**
- Produces: `/faq`, `/privacy`, `/terms`, `/security`, `/404`.
- Consumes: `BaseLayout`, `SectionLabel`, `StatusChip`.

- [ ] **Step 1: Write failing content tests**

`tests/content.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('FAQ answers the credit and privacy questions honestly', async ({ page }) => {
  await page.goto('/faq');
  await expect(page.getByRole('heading', { name: /questions, answered plainly/i })).toBeVisible();
  await page.getByText('Do I earn credits?').click();
  await expect(page.getByText(/not live in this release/i)).toBeVisible();
  await page.getByText('Can workers see my data?').click();
  await expect(page.getByText(/assigned worker sees the prompt/i)).toBeVisible();
});

test('legal pages exist and 404 is useful', async ({ page }) => {
  for (const path of ['/privacy', '/terms', '/security']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  }
  const response = await page.goto('/not-a-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByText(/that page isn’t here/i)).toBeVisible();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/web test:e2e -- content.spec.ts`
Expected: FAIL (404/missing headings).

- [ ] **Step 3: Implement FAQ**

Use native `<details>`/`<summary>` grouped by category, multiple open, deep-link anchors, 760px column. Questions and answers from spec §9.6. Credits answers: "Credits are not live in this release. We won't publish rates until they are." Privacy answers: "The assigned worker sees the prompt and intermediate inference data. No prompt logging by default; the service is not end-to-end private." Add FAQPage JSON-LD only for approved answers.

- [ ] **Step 4: Draft legal pages**

`/privacy`: data collected (waitlist email, optional tier/OS/GPU/note, server logs), purpose, retention, deletion contact, Azure as processor, no analytics cookies, worker-prompt caveat. `/terms`: invite-only pilot, acceptable use, no SLA, no credits/payouts, API limits, termination. `/security`: trust model summary, worker signatures, prompt exposure, reporting contact, no absolute "secure/private" claims. Mark each page "Draft for review" in the frontmatter or a visible note until the user approves.

- [ ] **Step 5: Implement 404**

Static `404.astro` with "That page isn't here." and links Home / Docs / Status. Caddy serves it with status 404 in Task 9.

- [ ] **Step 6: Run tests, typecheck, build**

Run:
```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e -- content.spec.ts
```
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/pages/faq.astro apps/web/src/pages/privacy.astro apps/web/src/pages/terms.astro apps/web/src/pages/security.astro apps/web/src/pages/404.astro apps/web/tests/content.spec.ts
git commit -m "feat(web): add FAQ, legal drafts, and 404"
```

---

### Task 7: Waitlist persistence and `POST /v1/waitlist`

**Files:**
- Create: `apps/server/src/db/migrations/0005_waitlist.sql`
- Modify: `apps/server/src/db/schema.ts`
- Create: `apps/server/src/routes/publicSite.ts`
- Create: `apps/server/src/waitlist/rateLimit.ts`
- Modify: `apps/server/src/app.ts`
- Create: `apps/server/tests/publicSite.test.ts`
- Modify: `apps/server/tests/db.schema.test.ts`

**Interfaces:**
- Produces: Drizzle table `waitlistEntries` with columns `id`, `email`, `audience`, `tier`, `os`, `gpu`, `note`, `source`, `status`, `createdAt`.
- Produces: `registerPublicSiteRoutes(app: FastifyInstance, deps?: PublicSiteDeps): void` with `PublicSiteDeps = { loadStatus?: typeof loadPublicStatus; now?: () => Date }` (status added in Task 8).
- Produces: `POST /v1/waitlist` accepting `{ email, audience, tier?, os?, gpu?, note?, source, consent, website }` and returning `{ ok: true }`; errors use `{ error: { code, message? } }`.
- Produces: `resetWaitlistRateLimit(): void` for tests.

- [ ] **Step 1: Write the failing endpoint tests**

`apps/server/tests/publicSite.test.ts`:
```ts
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { waitlistEntries } from '../src/db/schema.js';
import { resetWaitlistRateLimit } from '../src/waitlist/rateLimit.js';

const app = buildApp();

beforeEach(() => resetWaitlistRateLimit());
afterAll(async () => { await app.close(); await closeDb(); });

describe('POST /v1/waitlist', () => {
  it('stores a valid request', async () => {
    const email = `waitlist-${Date.now()}@example.com`;
    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email, audience: 'api', source: '/contribute', consent: true, website: ''
    }});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(1);
  });

  it('rejects invalid email and missing consent', async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: 'nope', audience: 'api', source: '/', consent: true
    }});
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_EMAIL');
    const noConsent = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: 'ok@example.com', audience: 'api', source: '/', consent: false
    }});
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.json().error.code).toBe('CONSENT_REQUIRED');
  });

  it('silently accepts the honeypot and stores nothing', async () => {
    const email = `bot-${Date.now()}@example.com`;
    const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email, audience: 'api', source: '/', consent: true, website: 'spam'
    }});
    expect(res.statusCode).toBe(200);
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(0);
  });

  it('deduplicates email and audience', async () => {
    const email = `dup-${Date.now()}@example.com`;
    for (let i = 0; i < 2; i++) {
      await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
        email, audience: 'contributor', source: '/contribute', consent: true
      }});
    }
    const rows = await db.select().from(waitlistEntries).where(eq(waitlistEntries.email, email));
    expect(rows).toHaveLength(1);
  });

  it('rate limits after three requests per hour', async () => {
    const email = `rate-${Date.now()}@example.com`;
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
        email: `${i}-${email}`, audience: 'api', source: '/', consent: true
      }});
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: {
      email: `last-${email}`, audience: 'api', source: '/', consent: true
    }});
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/server test -- publicSite`
Expected: FAIL, `waitlistEntries`/route missing.

- [ ] **Step 3: Add the migration and schema**

`0005_waitlist.sql`:
```sql
CREATE TABLE IF NOT EXISTS waitlist_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('api','contributor','both')),
  tier TEXT,
  os TEXT,
  gpu TEXT,
  note TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','invited','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email, audience)
);
CREATE INDEX IF NOT EXISTS waitlist_entries_status_created_idx
  ON waitlist_entries (status, created_at);
```

Add the Drizzle table with matching column names/types; export `waitlistEntries`. Reuse `citext` as `users.email` does. Add a schema test for the `(email, audience)` uniqueness if the existing test file has a suitable pattern.

- [ ] **Step 4: Implement the route and rate limiter**

`rateLimit.ts` exports `checkWaitlistRateLimit(ip: string, now = Date.now()): boolean` and `resetWaitlistRateLimit()`. Use a `Map<string, { count: number; resetAt: number }>`, 3 requests per 3_600_000 ms. It is in-memory and resets on restart.

`publicSite.ts`:
- Zod schema: email `.email().max(254).transform(v => v.trim().toLowerCase())`; audience enum; tier/os optional strings; gpu max 120; note max 500; source max 200; consent boolean; website max 200.
- If `website` is non-empty, return `{ ok: true }` without touching the DB.
- If `!consent`, 400 `CONSENT_REQUIRED`.
- Check rate limit using `request.ip`; 429 `RATE_LIMITED`.
- `db.insert(waitlistEntries).values(...).onConflictDoNothing()`.
- Always `{ ok: true }` on success/duplicate.
- Log only `{ route: 'waitlist', status: 200, emailHash: sha256(email).slice(0,8) }`; never the email, note, or GPU.

Register `registerPublicSiteRoutes(app)` in `app.ts` before the authenticated routes. Set Fastify `trustProxy` so `request.ip` is the Caddy client; use `trustProxy: true` only because the server binds behind Caddy on localhost, and document the firewall requirement.

- [ ] **Step 5: Run server tests, typecheck, and migration**

Run:
```bash
docker compose up -d postgres redis
pnpm --filter @easyai/server db:migrate
pnpm --filter @easyai/server test -- publicSite
pnpm --filter @easyai/server typecheck
```
Expected: PASS; `waitlist_entries` exists. If C1 has not merged, the migration number `0005` is still correct; do not renumber.

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/db/migrations/0005_waitlist.sql apps/server/src/db/schema.ts apps/server/src/routes/publicSite.ts apps/server/src/waitlist/rateLimit.ts apps/server/src/app.ts apps/server/tests/publicSite.test.ts apps/server/tests/db.schema.test.ts
git commit -m "feat(server): add invite waitlist endpoint"
```

---

### Task 8: Public status endpoint and TTFT metric

**Files:**
- Create: `apps/server/src/status/publicStatus.ts`
- Modify: `apps/server/src/routes/publicSite.ts`
- Modify: `apps/server/src/app.ts`
- Modify: `apps/server/src/jobs/service.ts`
- Create: `apps/server/tests/publicStatus.test.ts`
- Modify: `apps/server/tests/publicSite.test.ts`

**Interfaces:**
- Produces: `deriveOverallStatus(input: { postgresReachable: boolean; redisReachable: boolean; activeModels: number; activeWorkers: number }): 'operational' | 'degraded' | 'unknown'`.
- Produces: `loadPublicStatus(now?: Date): Promise<{ httpStatus: 200 | 503; body: PublicStatusBody }>`.
- Produces: `GET /v1/public/status` with `PublicStatusBody` from spec §12.2; `Cache-Control: public, max-age=30, stale-while-revalidate=30`; `ETag` from `generatedAt` + counts.
- Produces: `time_to_first_token_ms` job metric recorded once per job in `executeJob`.

- [ ] **Step 1: Write failing status tests**

`apps/server/tests/publicStatus.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { deriveOverallStatus } from '../src/status/publicStatus.js';

describe('deriveOverallStatus', () => {
  it('is unknown when Postgres is unreachable', () => {
    expect(deriveOverallStatus({ postgresReachable: false, redisReachable: true, activeModels: 1, activeWorkers: 2 })).toBe('unknown');
  });
  it('is degraded when Redis is unreachable', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: false, activeModels: 1, activeWorkers: 2 })).toBe('degraded');
  });
  it('is degraded with zero active workers', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: true, activeModels: 0, activeWorkers: 0 })).toBe('degraded');
  });
  it('is operational only with a model and a worker', () => {
    expect(deriveOverallStatus({ postgresReachable: true, redisReachable: true, activeModels: 1, activeWorkers: 1 })).toBe('operational');
  });
});
```

Add to `publicSite.test.ts`:
```ts
it('returns aggregate status without PII', async () => {
  const res = await app.inject({ method: 'GET', url: '/v1/public/status' });
  expect([200, 503]).toContain(res.statusCode);
  const body = res.json();
  expect(body).toHaveProperty('status');
  expect(body).toHaveProperty('generatedAt');
  expect(JSON.stringify(body)).not.toMatch(/workerId|email|devicePublicKey/);
});

it('returns 503 unknown when status loading fails', async () => {
  const failing = buildApp({ publicSiteDeps: { loadStatus: async () => ({
    httpStatus: 503,
    body: { status: 'unknown', generatedAt: new Date().toISOString(), staleAfterSeconds: 30,
      workers: { active: 0, total: 0 }, models: [], jobs24h: 0, tokens24h: 0,
      components: { gateway: 'operational', scheduler: 'unknown', workerNetwork: 'unknown' } }
  }) } });
  const res = await failing.inject({ method: 'GET', url: '/v1/public/status' });
  expect(res.statusCode).toBe(503);
  expect(res.json().status).toBe('unknown');
  await failing.close();
});
```

`buildApp` must accept optional `publicSiteDeps`; add it to the existing options type.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/server test -- publicStatus`
Expected: FAIL, `deriveOverallStatus` missing.

- [ ] **Step 3: Implement the status computation**

`publicStatus.ts`:
- Active worker: `workers.status = 'active'` and `lastSeenAt >= now - 60s`; exclude quarantined (`workerReputation.quarantinedAt` non-null).
- Active model: `models.status = 'active'` and at least one active worker whose latest `hardware_profiles.backendCapabilities.models` includes the model key.
- `jobs24h` and `tokens24h` count only `inference_jobs.purpose = 'user'` (C1 column). `tokens24h` sums `job_metrics` where `metricName='output_tokens'` and `observedAt >= now - 24h`; `null` if unavailable.
- `p50TtftMs`: p50 of `time_to_first_token_ms` job metrics in 24h; `null` if none.
- Components: `gateway: 'operational'` (handler reached); `scheduler: postgresReachable && redisReachable ? 'operational' : 'degraded'`; `workerNetwork: activeWorkers > 0 ? 'operational' : 'degraded'`.
- `deriveOverallStatus`: unknown if Postgres false; degraded if Redis false or activeModels/activeWorkers zero; operational only if both >0.
- Cache the result for 30s in module scope; `loadPublicStatus(now)` bypasses cache when `now` is provided. On DB failure return `{ httpStatus: 503, body: { status: 'unknown', ...zeroes } }`.

- [ ] **Step 4: Add the TTFT metric**

In `executeJob`, record the first token time relative to `job.startedAt` (or execution start if absent). Add `{ name: 'time_to_first_token_ms', value, unit: 'ms' }` to the `recordJobMetrics` call after completion. Record once per job, not per stage. Add a unit test for the pure helper if you extract one; otherwise verify via an existing job integration test that `job_metrics` contains the row.

- [ ] **Step 5: Add route caching and ETag**

In `publicSite.ts`, set `Cache-Control`, compute `ETag` as `W/"<generatedAt>-<workers>-<models>"`, honor `If-None-Match` with 304, and send 503 for `unknown`. Do not cache errors longer than 30s.

- [ ] **Step 6: Run tests, typecheck, build**

Run:
```bash
pnpm --filter @easyai/server test -- publicStatus
pnpm --filter @easyai/server test -- publicSite
pnpm --filter @easyai/server typecheck
```
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/server/src/status apps/server/src/routes/publicSite.ts apps/server/src/app.ts apps/server/src/jobs/service.ts apps/server/tests/publicStatus.test.ts apps/server/tests/publicSite.test.ts
git commit -m "feat(server): add public status endpoint and TTFT metric"
```

---

### Task 9: Wire the site forms/status to the API and add Caddy deployment

**Files:**
- Create: `apps/web/src/scripts/waitlist.ts`
- Create: `apps/web/src/components/WaitlistForm.astro`
- Modify: `apps/web/src/pages/index.astro`
- Modify: `apps/web/src/pages/contribute.astro`
- Create: `apps/web/src/pages/status.astro`
- Create: `apps/web/src/components/StatusBanner.astro`
- Create: `apps/web/src/components/StatusTable.astro`
- Create: `deploy/Caddyfile.site`
- Create: `deploy/README.md`
- Create: `scripts/smoke-site.mjs`
- Test: `apps/web/tests/waitlist.spec.ts`
- Test: `apps/web/tests/status.spec.ts`

**Interfaces:**
- Produces: `submitWaitlist(payload): Promise<{ ok: true } | { ok: false; code: string; message: string }>`.
- Produces: `WaitlistForm` with email, audience, optional context, consent, honeypot field, inline errors, success state.
- Produces: `/status` with banner, stats, components, model table, incidents, method.
- Produces: `deploy/Caddyfile.site` snippet with `/v1/*` and `/health` reverse proxy, static root, 404, cache headers, security headers.
- Produces: `scripts/smoke-site.mjs` that checks built routes and Caddy responses.

- [ ] **Step 1: Write failing form/status tests**

`tests/waitlist.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('waitlist validates and confirms without leaving the page', async ({ page }) => {
  await page.route('**/v1/waitlist', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.goto('/contribute#invite');
  await page.getByLabel('Email').fill('person@example.com');
  await page.getByLabel(/API access|Contributing|Both/).selectOption('api');
  await page.getByLabel(/email me about easyai/i).check();
  await page.getByRole('button', { name: /request an invite/i }).click();
  await expect(page.getByText(/you’re on the list/i)).toBeVisible();
});
```

`tests/status.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

test('status shows delayed data on failure and never fake green', async ({ page }) => {
  await page.route('**/v1/public/status', route => route.fulfill({ status: 503, body: '{}' }));
  await page.goto('/status');
  await expect(page.getByText(/data delayed/i)).toBeVisible();
  await expect(page.getByText(/all systems operational/i)).toHaveCount(0);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @easyai/web test:e2e -- waitlist.spec.ts status.spec.ts`
Expected: FAIL (forms/route missing).

- [ ] **Step 3: Implement the waitlist form**

`WaitlistForm` posts JSON to `/v1/waitlist`; required email + audience; optional `note`; consent unchecked; hidden `website` honeypot; `aria-describedby` errors; disable the button and set `aria-busy` during submit; on success replace the form with "You're on the list. We'll email you when access opens." No fake position or countdown. Map 400/429 responses to readable messages.

Wire the form into the home access band and `/contribute#invite`.

- [ ] **Step 4: Implement `/status`**

Use spec §9.7. Fetch the endpoint on load and every 30s only when visible. Show banner (operational/degraded/unknown), six stats, components with uptime placeholders ("history begins at launch"), model availability table, capacity chart with text fallback, incidents from a static content collection, and method definitions. On failure, keep last-known values and add "Data delayed"; never show green when unknown. No worker map.

- [ ] **Step 5: Add Caddy and smoke artifacts**

`deploy/Caddyfile.site`:
```caddy
example.com {
  encode zstd gzip

  handle /v1/* {
    reverse_proxy 127.0.0.1:3000
  }
  handle /health {
    reverse_proxy 127.0.0.1:3000
  }

  handle {
    root * /srv/easyai/web
    try_files {path} {path}.html {path}/index.html /404.html
    file_server
  }

  handle_errors {
    root * /srv/easyai/web
    rewrite * /404.html
    file_server
  }

  header {
    X-Content-Type-Options nosniff
    Referrer-Policy strict-origin-when-cross-origin
    Permissions-Policy "camera=(), microphone=(), geolocation=()"
    Strict-Transport-Security "max-age=31536000; includeSubDomains"
  }

  @hashed path /_astro/*
  header @hashed Cache-Control "public, max-age=31536000, immutable"
  @html path *.html
  header @html Cache-Control "no-cache"
}
```

`deploy/README.md` explains: build with `SITE_URL=https://<domain> pnpm --filter @easyai/web build`; copy `apps/web/dist` to `/srv/easyai/web`; include the snippet in the production Caddy config from roadmap Slice B; build on the PC or a larger machine, not on B1ms. If Slice B is not approved, this is a local smoke only.

`scripts/smoke-site.mjs`:
- Fail if `apps/web/dist/index.html`, `how-it-works/index.html`, `models/index.html`, `contribute/index.html`, `faq/index.html`, `status/index.html`, `docs/quickstart/index.html`, `privacy/index.html`, `terms/index.html`, `security/index.html`, `404.html` are missing.
- With `SITE_BASE_URL` set, fetch `/`, `/docs/quickstart`, `/v1/public/status`, `/health`, `/not-a-page`; assert 200/200/200 or 503/200/404; assert `/v1/chat/completions` is 401 without a key; assert `/_astro/` asset has `immutable`. Exit 1 on failure.

- [ ] **Step 6: Run site build, tests, and smoke**

Run:
```bash
pnpm --filter @easyai/web typecheck
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e
node scripts/smoke-site.mjs
```
Expected: all pass; smoke reports each route.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/scripts/waitlist.ts apps/web/src/components apps/web/src/pages deploy scripts/smoke-site.mjs apps/web/tests/waitlist.spec.ts apps/web/tests/status.spec.ts
git commit -m "feat(web): wire waitlist/status and add Caddy deployment"
```

---

### Task 10: Accessibility, responsive, and acceptance pass

**Files:**
- Modify: `apps/web/tests/*.spec.ts`
- Create: `apps/web/tests/a11y.spec.ts`
- Create: `apps/web/tests/responsive.spec.ts`
- Create: `docs/runbooks/public-site.md`

**Interfaces:**
- Produces: automated axe checks on `/`, `/how-it-works`, `/models`, `/contribute`, `/docs/quickstart`, `/faq`, `/status`.
- Produces: 320/360/768/1440 overflow checks, keyboard/menu checks, reduced-motion checks.

- [ ] **Step 1: Write the failing a11y/responsive tests**

`tests/a11y.spec.ts`:
```ts
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

for (const path of ['/', '/how-it-works', '/models', '/contribute', '/docs/quickstart', '/faq', '/status']) {
  test(`axe ${path}`, async ({ page }) => {
    await page.goto(path);
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations).toEqual([]);
  });
}
```

`tests/responsive.spec.ts`:
```ts
import { test, expect } from '@playwright/test';

for (const width of [320, 360, 768, 1440]) {
  test(`no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
  });
}

test('mobile menu traps focus and closes with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: /menu/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
```

- [ ] **Step 2: Run to find violations**

Run: `pnpm --filter @easyai/web test:e2e -- a11y.spec.ts responsive.spec.ts`
Expected: any violations/overflow are real failures; fix them.

- [ ] **Step 3: Fix accessibility and responsive issues**

Check: skip link, one H1, landmarks, focus rings, `aria-current`, menu focus trap/return, accordion semantics, status text not color-only, chart fallback, code copy announcement, form errors, 44px targets, 200% zoom, reduced motion. Ensure no fixed heights on text; reserve only media/panels/result cards.

- [ ] **Step 4: Run Lighthouse manually**

Run the site and audit `/`, `/docs/quickstart`, `/status` with Lighthouse mobile. Record scores and LCP/CLS/INP in `docs/runbooks/public-site.md`. Target 95+ performance, 100 accessibility/best-practices/SEO for static pages. Fix regressions before sign-off.

- [ ] **Step 5: Write the runbook**

`docs/runbooks/public-site.md`: local dev, build with `SITE_URL`, copy to `/srv/easyai/web`, Caddy snippet, cache headers, status semantics, waitlist review SQL (`SELECT ... FROM waitlist_entries WHERE status='pending' ORDER BY created_at`), invite steps, rollback (restore previous `dist`), and the C1-first launch gate. Include the Caddy smoke commands and expected statuses.

- [ ] **Step 6: Final verification**

Run:
```bash
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @easyai/web build
pnpm --filter @easyai/web test:e2e
node scripts/smoke-site.mjs
```
Expected: all pass. If `pnpm test` includes the web package and has no tests, keep the web `test` script separate; root `test` should not fail on a missing test file.

- [ ] **Step 7: Commit**

```bash
git add apps/web/tests docs/runbooks/public-site.md
git commit -m "test(web): add accessibility and responsive acceptance"
```

---

## Self-Review

**Spec coverage:**

- §1–5 intent/goals/non-goals/constraints: Global Constraints + Tasks 1–9.
- §6 approaches: Task 1 architecture; no separate code.
- §7 audience/access: Tasks 2, 3, 4, 9 (no public signup/download; invite-only callouts).
- §8 IA/nav: Task 1 header/footer, Task 6 legal, Task 5 docs.
- §9 pages: Tasks 2 (home), 3 (how/models), 4 (contribute), 5 (docs), 6 (FAQ/legal/404), 9 (status).
- §10 qualification: Task 4.
- §11 visual system: Task 1 tokens/components; Tasks 2–4 use them.
- §12 architecture/endpoints/migration/Caddy: Tasks 7, 8, 9.
- §13 content/claims: Tasks 5, 6, 9; copy bans in Global Constraints.
- §14 a11y/perf/privacy: Task 10 + Global Constraints.
- §15 testing/acceptance: Tasks 7–10.
- §16 decisions: C1 first, no public installer, in-page waitlist, draft legal, no analytics.

**Placeholder scan:** no TBD/"handle edge cases"/"add validation" steps; exact error codes and status semantics are pinned. The only intentionally open item is the exact benchmark shader body, which the implementer can write from the fixed input/output contract.

**Type consistency:** `PublicStatus`, `PublicStatusBody`, `deriveOverallStatus`, `loadPublicStatus`, `registerPublicSiteRoutes`, `waitlistEntries`, `resetWaitlistRateLimit`, `classifyTier`, `startQualification`, `submitWaitlist` are named consistently across tasks. `registerPublicRoutes` (existing `/v1/models`) stays distinct from `registerPublicSiteRoutes`.

**Review Focus coverage:** status zero-workers/Redis in Task 8; waitlist abuse in Task 7; qualification failure in Task 4; Caddy split in Task 9; docs honesty in Task 5. Responsive/axe in Task 10.

**Proportion:** tasks follow the spec's page and endpoint boundaries; the plan does not transcribe page markup, only the decisions and tests.
