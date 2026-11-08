# Public Website Design

**Status:** builder check complete; user decisions recorded; awaiting final approval (2026-11-08).
**Scope:** the first public EasyAI website: marketing, how it works, models,
browser qualification, invite waitlist, docs, FAQ, status, legal pages.
**Delivery:** one implementation plan for `apps/web` plus two small public
server endpoints and Caddy serving.
**Depends on:** the existing server, Postgres, Redis, and the production
deployment slice in `docs/superpowers/plans/2026-11-05-production-roadmap.md`.
The site can be built and tested locally before that slice lands.

## 1. Intent

EasyAI has a working control plane, a verified LFM3 path, and a Windows worker
app, but no public face. A contributor cannot find out whether their PC is
useful, and an API user cannot read the rules without opening the repository.

This site explains the network plainly, lets a visitor check their own machine,
and collects invite requests. It does not pretend the product is further along
than it is. The visitor should leave knowing three things: what EasyAI is, what
their PC can host, and how to ask for access.

The visual direction is **Utility Paper**: warm paper, dark ink, precise rules,
one green signal for "available." It extends the worker app's existing palette
instead of inventing a separate brand. It is deliberately not a crypto/DePIN
site and not a generic AI-startup landing page.

## 2. Goals

- Explain the product in one page: contributed inference, a worker PC, an
  OpenAI-compatible API, and the scheduler.
- Let a visitor run a browser-only qualification check and see a tier, a
  best-fit model, and the next step without creating an account.
- Collect API-access and contributor-invite requests in one waitlist.
- Publish honest documentation for the API and the Windows worker.
- Publish a live status page using aggregate data only.
- Establish a visual system, copy voice, and component set that can grow into
  the account/chat product later.
- Cost approximately $0 in additional Azure spend: static files on the same
  VM, no extra managed service.
- Meet WCAG 2.2 AA and the performance budgets in §14.

## 3. Non-goals

- Public signup, login, password reset, dashboard, API-key creation, or
  enrollment-token generation.
- A chat playground or hosted model UI.
- Payments, credits purchase, payout estimates, or a pricing page.
- Public distribution of an unsigned Windows installer. The installer is sent
  to invited contributors until code signing and the release pipeline exist.
- Phone workers, macOS/Linux workers, browser-extension workers, P2P, or
  multi-region routing.
- Docs search, a blog, i18n, a changelog, customer logos, or testimonials.
- A worker map or any per-worker location display.
- Server-side rendering or a second Node process in production. The site is
  static; the status page fetches a cached public endpoint.
- Analytics that require a cookie banner. No third-party trackers in v1.

## 4. Anti-goals

These are failure conditions even if the site technically works:

- It looks like a crypto/DePIN project: coins, wallets, "mining," "staking,"
  "yield," "passive income," or network-effect charts.
- It looks like a generic AI startup: purple/blue neon, glassmorphism, floating
  GPUs, brains, robots, sparkles, or orbiting nodes.
- It shows fake live data, fake uptime, fake testimonials, or invented model
  availability.
- It hides the limits: invite-only access, Windows-only worker, browser
  estimates, credits not live, independent workers seeing prompts.
- It uses a dark-pattern waitlist: email required before the result, fake queue
  positions, countdowns, prechecked consent, or exit-intent modals.
- It promises "private," "secure," "unlimited," "free," "99.9% uptime," or
  earnings without an approved policy.

## 5. Constraints

- **Hosting:** the existing Azure B1ms/B2s VM runs Caddy, Postgres, Redis, and
  the Fastify server. The site must be static files served by Caddy; no second
  Node process. B1ms has 2 GB RAM, so a static site is the safe choice.
- **Origin:** the site and API share one origin. No CORS in production.
  `/v1/*` and `/health` proxy to Fastify; everything else is `file_server`.
- **API surface:** only `/health` and `/metrics` are currently public.
  `/v1/models` and `/v1/jobs/:id` require a user API key. There is no public
  status or waitlist route yet.
- **Data:** Postgres has `users`, `api_keys`, `workers`, `hardware_profiles`,
  models/plans/jobs, but no waitlist table. The site adds one table and two
  public routes.
- **Auth:** no account system is exposed. The operator creates users, API keys,
  and enrollment tokens manually. The site must not imply otherwise.
- **Worker:** Windows 10/11 x64 only. LFM3 is the only verified model. The
  seeded `m27/r1` 3-stage plan is a fixture; it is not a public model claim.
- **Models:** LFM3-1.7B is live. Qwen3-8B/14B/30B-A3B/32B are planned or in
  qualification, not available. Model specs are estimates until manifests are
  final.
- **Email:** no email provider is configured. The waitlist stores requests and
  shows an in-page confirmation. Double opt-in is deferred; see §16.
- **Installer:** the repo contains the worker app source but no signed release
  artifact. The download section must say "invited contributors receive the
  installer" rather than link to a missing binary.
- **Privacy:** the control plane stages prompts in Redis for the assigned
  worker and does not persist prompt text in Postgres. Workers see the prompt
  and intermediate data. The site must say this plainly and must not call the
  service "private."
- **Content:** claims must be traceable to the README, specs, or code. If a
  number is not measured, show "—" or "not measured," not an estimate dressed
  as live data.
- **Trust-verification ordering:** C1 (`docs/superpowers/plans/
  2026-11-08-trust-verification-c1.md`, worktree
  `.worktrees/sdd-trust-verification`) is the active server change. It adds
  `inference_jobs.purpose`, `verification_jobs`,
  `worker_reputation.quarantined_at`, and migration `0004`. The website plan
  assumes C1 merges first. Its status queries exclude verification jobs and
  quarantined workers, and its waitlist migration follows C1.
- **Production data:** production must not run `db:seed`. The seed inserts the
  `m27/r1` and `m-pp/r1` fixtures as active models; a production status page
  must never advertise them. LFM3 needs an explicit signed registration step
  (see §12.6). Until that step exists, the site says "catalog: live, serving:
  waiting for workers" rather than claiming live capacity.
- **Public visibility:** the public site's model catalog is a hardcoded,
  reviewed list (LFM3 plus planned Qwen3 cards), not a dump of the `models`
  table. The status endpoint reports only active models with at least one
  active worker; fixtures and test models are therefore invisible even if a
  test worker advertises them.

## 6. Approaches considered

### 6.1 Astro static site in `apps/web`, served by Caddy on the API VM (chosen)

Astro renders the marketing pages, docs, FAQ, and legal pages to static HTML.
Small vanilla TypeScript islands handle the header menu, theme toggle, copy
buttons, qualification benchmark, waitlist form, and status polling. The build
output is a directory of HTML/CSS/JS that Caddy serves directly.

**Why:** cheapest and simplest operationally; same origin removes CORS; no
second runtime on a 2 GB VM; excellent static performance; content collections
fit docs; the worker app already uses plain CSS tokens, so the visual language
carries over without a new framework.

**Trade-offs:** deployment is tied to the VM; no CDN in v1; the status page is a
client fetch, not server-rendered. These are acceptable at pilot scale.

### 6.2 Next.js unified app (rejected)

One Next.js app could render the site and host API routes, with a single
deployment. Rejected because it adds a second Node runtime and framework
overhead to a 2 GB VM, duplicates the existing Fastify API, and makes the
marketing site heavier than the content requires. The site does not need React.

### 6.3 Static site on Cloudflare Pages or Azure Static Web Apps (alternative)

Host the Astro build on a free static host and point the API at
`api.easyai.example`. This gives a CDN, independent deploys, and no VM
bandwidth for the site. It needs CORS, a second DNS record, and a deploy
pipeline; the status page still fetches the API cross-origin. Good future
option, not worth the extra moving parts for the first release. The Astro build
is portable to this later.

### 6.4 Styling: plain CSS tokens (chosen) vs Tailwind

Use global CSS custom properties for color, type, spacing, and components,
with Astro scoped styles for page-specific layout. No Tailwind dependency.
**Why:** the designer's system is token-first; the worker app already uses CSS
variables; plain CSS keeps the initial JS/CSS small and makes dark mode and
reduced motion straightforward. Tailwind would be faster for a large app but
adds config and class noise for a content site. This is a builder call, not a
user decision.

## 7. Audience and access model

| Audience | What they need | Primary action |
|---|---|---|
| Curious visitor | What is this? Is it real? What are the limits? | Read how it works / check PC |
| Potential contributor | Can my PC host a model? What do I install? What control do I have? | Check this PC |
| API user / developer | Is it OpenAI-compatible? How do I request access? What models? | Read docs / request access |
| Invited contributor | How do I install and enroll? | Open invite email |
| Operator | Review waitlist, send invites, watch status | Database / logs (no admin UI) |

**Access rules**

- Everything is invite-only for enrollment and API keys. Say this early and
  often: hero micro-line, access band, docs callout, FAQ.
- No public account, key creation, or token generation UI. Do not link to
  flows that do not exist.
- The browser check is free and account-free. The result appears before any
  email form.
- The Windows installer is not publicly linked in v1. `/contribute` explains
  that invited contributors receive the installer and a one-time enrollment
  token by email.
- The waitlist has two audiences: API access and contributor invite. A visitor
  may choose both.
- No fake scarcity, countdowns, or queue positions.

## 8. Information architecture

```text
/
/how-it-works          #contribute, #api
/models                #live, #planned, #specs
/contribute            #qualify, #requirements, #install, #invite, #control
/docs
  /docs/quickstart
  /docs/api/authentication
  /docs/api/chat-completions
  /docs/api/streaming
  /docs/api/models
  /docs/api/errors
  /docs/worker/install
  /docs/worker/limits
  /docs/worker/troubleshooting
/faq                   #contributing, #hardware, #api, #credits, #privacy, #phones
/status                #overview, #models, #incidents, #method
/privacy
/terms
/security
/404
```

**Header (desktop, 64px, sticky):** mark + EasyAI · How it works · Models ·
Contribute · Docs · Status (dot) · theme toggle · quiet "Request access" ·
primary "Check your PC."

**Header (below 1024px):** logo, theme toggle, menu. The sheet contains all
links, Request access, Check your PC, and a status line. Focus trap, Esc closes,
focus returns to the trigger.

**Footer:** mark, one-line description, live/stale status chip, then columns:
Network (How it works, Models, Status), Contribute (Check your PC, Requirements,
Worker docs), Developers (Docs, API reference, Request access), Legal (Privacy,
Terms, Security). No newsletter form.

**CTA hierarchy**

| Page | Primary | Secondary | Tertiary |
|---|---|---|---|
| Home | Check your PC | Request API access | Read docs / See models |
| How it works | Check your PC | Read quickstart | Request access |
| Models | Check your PC | Request API access | Model docs |
| Contribute | Start the check | Request an invite | Worker docs |
| Docs | Copy / Request access | Next page | Back to docs |
| FAQ | Check your PC | Request access | Read docs |
| Status | — | Request access | Docs |
| Legal | — | Privacy/Terms/Security nav | Contact |

## 9. Page specifications

The designer's full wireframes are the visual input. This section records the
content and behavior the builder must preserve; exact spacing follows §11.

### 9.1 Home

**Purpose:** explain the product and route the two audiences in one screen.

- Hero, 7/5 split at ≥1024px:
  - Left: mono eyebrow `CONTRIBUTED INFERENCE NETWORK`; H1
    "One API. A network of ordinary computers."; lede "EasyAI routes
    OpenAI-compatible chat requests to spare GPUs on ordinary PCs. Contributors
    set the limits; the scheduler does the rest."; primary "Check your PC";
    secondary "Read the API docs"; micro-line "Windows 10/11 · invite-only ·
    LFM3 live now."
  - Right: **Network panel** — a real-data object, not decoration. Header
    "LIVE · updated 12s" (or "Data delayed"), a simple
    `Client → Gateway → Scheduler → Worker` schematic with status dots, and
    three stats: workers online, models live, p50 first token. If data is
    unavailable, show `—`, "Last updated," and a link to `/status`. Never
    hardcode live numbers.
- Stat strip: Workers online · Models live · Jobs 24h · p50 first token.
  Values are tabular; count up once; stale values are muted.
- Two ways in: contributor card (3 bullets, "Check your PC") and API card
  (3 bullets, "Request API access").
- How it works: 3 steps — Check, Install, Set limits — with a link.
- Models: one live card (LFM3-1.7B) and a planned strip (Qwen3-8B, 14B,
  30B-A3B, 32B) clearly marked planned. No download promise for planned models.
- Trust: limits enforced · no prompt logging by default · failed workers
  replan · link to the security model.
- API band (dark inset in light mode): curl/Python/JS tabs, a 10–12 line
  `POST /v1/chat/completions` example, "Request access" CTA.
- Access band: "Access is invite-only." plus the waitlist form.
- Footer.

### 9.2 How it works

**Purpose:** make the request path and the contributor path legible.

- Intro: H1 "How a request moves"; lede; one-paragraph definition of
  inference, worker, and scheduler.
- Tabs: **Contribute capacity** (default) and **Call the API**. Both meet at
  the scheduler; say so in one line.
- Contribute flow: 01 Check → 02 Get an invite → 03 Install → 04 Set limits →
  05 Go online. Each step: title, 2-line detail, diagram/panel. The invite gate
  is shown honestly.
- API flow: 01 Request access → 02 Send a request → 03 Route → 04 Stream and
  account. Show the request path and the scheduler filters.
- Shared sections:
  - "What the scheduler sees": fresh heartbeat, declared model/backend,
    VRAM/RAM safety margin, network limits. Four rows.
  - "When a worker drops": heartbeat freshness, leases, bounded replan
    (max 2 attempts), clean failure. A short timeline.
  - "What the network can't do yet": Windows only, LFM3 only, invite-only,
    no phones, pipeline parallelism in progress, credits not live.
- CTA band: Check your PC / Request access.

### 9.3 Models

**Purpose:** show what is actually available and what is planned, without
implying availability.

- Intro H1 "Models on the network"; legend: Catalog live · In qualification ·
  Planned. "Catalog live" means the model is registered and supported by the
  current worker build; it does not guarantee a worker is online. The status
  chip next to the card says "Serving now" only when the public status
  endpoint reports at least one active worker for that model, otherwise
  "Waiting for workers" or "Status unavailable."
- Catalog live: LFM3-1.7B card. Specs: 1.7B params, Q4 ≈1.2 GB / Q8 ≈1.8 GB,
  ~4 GB VRAM or CPU, 8 GB RAM, Ollama backend.
- Fit card: "Fits: CPU / 4–7 GB GPU" and "Check your PC."
- Planned / in qualification: Qwen3-8B, Qwen3-14B, Qwen3-30B-A3B, Qwen3-32B.
  Each card: status chip, params, min VRAM/RAM, tier fit, "Notify me" link to
  the waitlist. Planned cards use a dashed border and muted meta; no download.
- Comparison table: Model · Params · Min VRAM · Min RAM · Backend · Status ·
  Tier fit. On mobile, table becomes definition-list cards.
- Footnote: "Specs are estimates from 4-bit footprints plus ~15% headroom.
  The signed manifest is authoritative. Minimum specs are per worker, not per
  request."
- Fit band: "Not sure what your PC can host?" → `/contribute#qualify`.

### 9.4 Contribute / qualification

**Purpose:** let a visitor know in 30 seconds whether their PC is useful, then
collect an invite request.

- Hero 7/5: left copy ("See what your PC can do"), lede, three bullets,
  privacy line "The check runs locally. Nothing is uploaded until you ask for
  an invite." Right: **qualification module** in a reserved 420px-min panel.
- Pre-flight: "Check this PC"; "We read: browser, graphics adapter or CPU,
  memory estimate, OS"; primary "Start the check"; disclosure "The browser
  can't read exact VRAM. The Windows app confirms it after install."
- Scanning (2–4s): four step rows with pending/active/done/error states;
  cancel always available; `aria-live="polite"`.
- Benchmark (10–20s): WebGPU compute if available, otherwise a JS/WASM CPU
  microbenchmark in a Web Worker; elapsed time; cancel; pause when the tab is
  hidden for >5s; hard cap 20s. No network calls, no model weights.
- Result: tier card replaces pre-flight in place; focus moves to the result
  heading; show tier, best-fit model, detected specs, confidence, capacity
  meter, next step. No confetti.
- Next step: "Request an invite" expands inline (email + optional details,
  prefilled tier/OS); success replaces form with confirmation and "what
  happens next." "Run it again" resets.
- Requirements table: Windows 10/11 64-bit · 8 GB RAM minimum · 4 GB VRAM or
  CPU · ~5 GB free disk (LFM3 + app) · broadband, unmetered preferred.
- Install section: "Invited contributors receive the Windows installer and a
  one-time enrollment token by email. The installer is not publicly linked
  until it is code-signed." No fake download button.
- Control & safety: pause, CPU/GPU/RAM limits, idle-only option, uninstall,
  electricity note, "you can stop at any time."
- Mini FAQ: 3 questions linking to `/faq`.

### 9.5 Docs

**Purpose:** answer the API and worker questions without requiring the repo.

- Three-column layout ≥1200px: 240px sidebar, 680px article, 200px on-this-page.
  At <1200px drop the right rail; at <1024px the sidebar becomes a drawer.
- First content block on every API page is the access callout: "Access is
  invite-only. Request access; you'll receive a key when a slot opens."
- Code tabs: cURL (default), Python/OpenAI SDK, JavaScript. Copy button.
  Base URL placeholder; never a fake live key.
- Pages:
  - `/docs` — overview, what is live, limits.
  - `/docs/quickstart` — request access, set key, first call, stream.
  - `/docs/api/authentication` — `Authorization: Bearer`, scopes, 401/403.
  - `/docs/api/chat-completions` — request/response, `model`, `messages`,
    `max_tokens`, `stream`, usage.
  - `/docs/api/streaming` — SSE `chat.completion.chunk`, `[DONE]`,
    disconnect/cancel.
  - `/docs/api/models` — list and model keys; LFM3 live, others planned.
  - `/docs/api/errors` — error envelope, common codes, retry rules.
  - `/docs/worker/install` — Windows requirements, invite, install, enroll.
  - `/docs/worker/limits` — VRAM/RAM, idle-only, pause, network.
  - `/docs/worker/troubleshooting` — Ollama, enrollment, heartbeat, logs.
- No docs search in v1; eight to ten pages do not justify it.
- Use Astro content collections (Markdown/MDX) and Shiki. Code blocks use the
  same 13/22 mono as the rest of the site.

### 9.6 FAQ

**Purpose:** answer the questions that block trust.

- Intro H1 "Questions, answered plainly"; category chips: All · Contributing ·
  Hardware · API & access · Credits & costs · Privacy & security · Phones &
  other devices.
- Native `<details>` accordions, multiple open, deep-link anchors.
- Questions:
  - Contributing: Do I need a GPU? Can I contribute from a laptop? What
    happens when I turn off my PC? Can I set hours and limits? Can I use
    multiple PCs? How do I uninstall?
  - Hardware: Which Windows versions? How much VRAM does each model need? Will
    it use my whole GPU? Do integrated, AMD, or Intel GPUs work?
  - API & access: Is there a free tier? How do I get a key? Is it
    OpenAI-compatible? What models and limits? What happens if a worker fails?
  - Credits & costs: Do I earn credits? Are credits live? How much does
    electricity cost? Will I be paid?
  - Privacy & security: Are prompts stored? Can workers see my data? Is
    inference private? How are workers verified?
  - Phones & devices: Can I contribute from my phone? macOS or Linux? Will
    there be a mobile app?
- Credits answers must say rates and payouts are not live in this release. No
  dollar estimates.
- Privacy answers must say independent workers process prompts and
  intermediate data; do not call the service private.
- FAQPage structured data only for approved answers.

### 9.7 Status

**Purpose:** show whether the network is actually working, with honest
aggregates and no worker locations.

- Banner: `● All systems operational` / `Degraded` / `Data delayed`; updated
  timestamp; 30s refresh.
- Stats: Workers online · Models live · Jobs 24h · Tokens 24h · p50 first
  token · Queue (if available; otherwise `—`).
- Components: Gateway API, Scheduler, Worker network, each with status and
  30-day uptime bars (static placeholder until history exists; show "history
  begins at launch").
- Model availability table: model · status · active workers · p50 TTFT.
- Capacity chart: by model/tier, GPU-hours 24h if available; text/table
  fallback. No map.
- Incidents: static content collection; empty state "No incidents recorded."
- Method: definitions (p50 TTFT = time from request accepted to first token;
  active = heartbeat within 60s; freshness; timezone), link to docs.
- If the endpoint fails: last-known values with "Data delayed" and timestamp;
  never green when unknown.

### 9.8 Legal

- `/privacy`: what is collected (waitlist email, optional tier/OS/GPU/note;
  server logs; no benchmark upload until submit), why, retention, deletion
  contact, processors (Azure), cookies (none for analytics), worker-prompt
  caveat.
- `/terms`: invite-only pilot, acceptable use, no SLA, no credits/payouts,
  API limits, termination.
- `/security`: trust model summary, worker signatures, prompt exposure,
  reporting contact, no "secure/private" absolute claims.
- These are drafts for user/legal review. Do not launch the waitlist without
  the privacy notice.

### 9.9 404

Plain "That page isn't here." Links to Home, Docs, Status. No joke copy that
obscures navigation.

## 10. Qualification flow

### 10.1 Principles

1. **Result before email.** The check never requires an account.
2. **Local until submit.** The benchmark runs in the browser; nothing is
   uploaded until the invite form is submitted.
3. **Honest confidence.** Browser results are estimates; the Windows app
   verifies exact VRAM and model load.
4. **No dead ends.** Unsupported browser, phone, low score, and failure all
   have a next step.
5. **Non-blocking.** Web Worker, hard cap, cancel, pause when hidden.
6. **No money promises.**

### 10.2 States

| State | Trigger | What shows | Primary | Secondary |
|---|---|---|---|---|
| Ready | Page load / return | Pre-flight, what we read, last check if any | Start the check | What we detect |
| Scanning | Start | 4 step rows, progress, cancel | Cancel | — |
| Benchmarking | Scan done | Trace/bars, elapsed, pause note | Cancel | — |
| Eligible | Specs within tier | Tier card, model, specs, confidence, meter | Request an invite | Run again |
| CPU-only | No usable GPU, CPU floor met | CPU contributor card, LFM3, lower-priority note | Request an invite | Run again |
| Below floor | Score/RAM below floor | Reasons, "smaller models later" | Notify me | Request API access |
| Phone / other OS | Mobile or non-Windows | "Windows worker only today" | Notify me | How it works |
| Unsupported browser | No WebGPU/WebGL/WASM | Manual route | Enter specs manually | Try another browser |
| Error / timeout | Benchmark fails | Retry/manual | Try again | Enter specs manually |
| Cancelled | User cancels | Back to pre-flight, "Nothing was uploaded" | Start again | — |

Low score is amber, not red. Red is only technical failure/outage.

### 10.3 Tiers (versioned; validate with engineering)

| Tier | Estimate | Best fit | Notes |
|---|---|---|---|
| CPU | No usable GPU; 8+ GB RAM, 4+ cores | LFM3-1.7B | Lower throughput, lower priority; desktops that stay plugged in |
| Entry GPU | 4–7 GB VRAM | LFM3-1.7B | Small GPU / laptop |
| Standard GPU | 8–11 GB VRAM | Qwen3-8B (planned) | Mainstream GPU; LFM3 today |
| Large GPU | 12–19 GB VRAM | Qwen3-14B (planned) | High-end consumer |
| XL GPU | 20–23 GB VRAM | Qwen3-30B-A3B (planned) | Workstation |
| XL+ GPU | 24 GB+ VRAM | Qwen3-32B (planned) | Workstation with headroom |
| Below floor | <8 GB RAM or no usable compute | None | Waitlist for smaller models |

The app re-checks with the native backend and can revise the tier. The result
disclosure says so.

### 10.4 Detection and benchmark

- Detect `navigator.gpu`, adapter limits and info where exposed; fall back to
  WebGL renderer string; `navigator.hardwareConcurrency`,
  `navigator.deviceMemory`; platform/mobile before a heavy benchmark.
- Estimate VRAM from adapter limits + renderer lookup. Label everything
  "Estimated." Do not show a precise GB value at low confidence.
- Web Worker: 2s warmup, 3×4s measured WebGPU matmul; median; hard cap 20s.
  If WebGPU is unavailable, run a JS numeric microbenchmark and label low
  confidence.
- Store only coarse tier + timestamp in `localStorage`. No hardware strings in
  URLs or analytics.
- Dynamic-import the benchmark module on "Start the check"; pre-flight card is
  static HTML.
- The native app is authoritative: `nvidia-smi`/OS APIs + actual Ollama model
  load.

### 10.5 Privacy

- Benchmark runs locally; no upload during the check.
- On invite submit only: email, audience, tier estimate, OS, optional GPU,
  optional note, source page.
- No account needed; no cookies for the benchmark; no third-party scripts in
  the benchmark chunk.
- Provide a "clear my result" path and a privacy-contact deletion path.

## 11. Visual system

**Direction:** Utility Paper. Warm paper, dark ink, one green signal. The
worker app's palette is the anchor; the site adds display typography and
schematics, not a new brand.

### 11.1 Type

| Role | Family | Notes |
|---|---|---|
| Display | Archivo | 600 headings, 700 wordmark |
| Body/UI | Public Sans | 400/500/600 |
| Labels/code/stats | IBM Plex Mono | 400/500 |
| Fallback | Segoe UI / system sans | Continuity with worker app |

Self-host via Fontsource, subset Latin, `font-display: swap`. Use
`text-wrap: balance` on headings, `pretty` on body, tabular nums on stats.

| Token | Size / line-height | Use |
|---|---|---|
| `--text-display` | `clamp(2.25rem, 6.5vw, 4.5rem)` / 1.02 | Hero H1 |
| `--text-h2` | `clamp(1.75rem, 3.2vw, 3rem)` / 1.08 | Section heading |
| `--text-h3` | `1.75rem` / 1.2 | Sub-section |
| `--text-h4` | `1.25rem` / 1.35 | Card title |
| `--text-lede` | `1.1875rem` / 1.55 | Hero/doc lede |
| `--text-body` | `1rem` / 1.625 | Body |
| `--text-sm` | `0.875rem` / 1.5 | Meta |
| `--text-label` | `0.6875rem` / 1.2, tracking `.08em` | Mono labels |
| `--text-code` | `0.8125rem` / 1.7 | Code |

### 11.2 Color tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#F7F7F5` | `#17171A` | Page |
| `--surface` | `#FFFFFF` | `#202024` | Cards/header |
| `--surface-sunken` | `#F0F0EB` | `#1B1B1F` | Code/wells |
| `--ink` | `#1C1C1A` | `#F2F2EE` | Primary text |
| `--muted` | `#5F5F5A` | `#A6A6A0` | Secondary |
| `--faint` | `#8A8A82` | `#75757D` | Decorative only |
| `--line` | `#DDDCD6` | `#33333A` | Borders |
| `--line-strong` | `#C7C6BE` | `#4A4A53` | Inputs/secondary |
| `--accent` | `#1F6F4A` | `#56B98A` | Primary/live |
| `--accent-hover` | `#185A3B` | `#6FCCA0` | Hover |
| `--accent-soft` | `#E6F0E9` | `#173023` | Access band |
| `--accent-ink` | `#FFFFFF` | `#0D1A13` | On accent |
| `--warn-bg` | `#FFF4D6` | `#3A2F12` | Limited/estimated |
| `--warn-ink` | `#6B4B00` | `#F4D792` | On warning |
| `--warn-line` | `#E3CD94` | `#5C4A1E` | Warning border |
| `--danger` | `#A12A1F` | `#FF9C90` | Errors/outage |
| `--danger-bg` | `#FDECEA` | `#3A1D1A` | Error bg |
| `--focus` | `#2B7DE9` | `#7DB4FF` | Focus ring only |
| `--grid` | `rgba(28,28,26,.055)` | `rgba(242,242,238,.06)` | Texture |
| `--shadow` | `0 12px 32px rgba(20,20,18,.10)` | `0 16px 40px rgba(0,0,0,.45)` | Overlays |

Rules: green is never decorative; amber means limited/estimated; red is only
error/outage; blue is focus only; neutrals carry ~90% of the page. Dark mode is
first-class, not an inversion.

### 11.3 Layout, shape, motion

- 12 columns, max 1200px, 24px gutter, 40px desktop / 20px mobile margin.
  Docs prose max 680px.
- 4px spacing scale; section padding 96px desktop / 64px mobile; card padding
  24/20px.
- Radius: 4px tags, 6px chips, 8px inputs, 10px buttons, 12px cards, 16px
  feature panels. Borders 1px; 3px accent rail on live/result cards. Cards get
  no shadow; shadows only for overlays.
- Texture: 24px graph-paper grid at low opacity, masked at edges; hero, access
  band, status header only. Registration marks and 1px tick rules are signature
  details; hide below 768px.
- Motion: 120ms fast, 180ms base, 240ms slow, 500ms hero enter; easing
  `cubic-bezier(.2,.8,.2,1)`. One hero entrance, 60ms stagger, 8px translate +
  fade. Section headers fade once. Stat count-up 600ms once. Status dot pulses
  only when fresh. No parallax, scroll-jacking, marquee, or bouncing. All
  disabled under `prefers-reduced-motion`.

### 11.4 Components

Implement as Astro components with scoped styles:

`SiteHeader`, `SiteFooter`, `StatusChip`, `Button`, `Input`, `Field`,
`SectionLabel`, `StatStrip`, `NetworkPanel`, `RequestPathDiagram`,
`StepDiagram`, `ModelCard`, `TierResultCard`, `CodeBlock` (tabs + copy),
`FaqAccordion` (native details), `WaitlistForm`, `ThemeToggle`,
`MobileMenu`, `QualificationModule`, `StatusBanner`, `StatusTable`.

Component rules:

- Buttons: 44px desktop / 48px mobile; radius 10px; primary accent, secondary
  outline, tertiary text arrow; focus 2px `--focus` offset 2px; loading keeps
  width and `aria-busy`.
- Inputs: 44px; visible label; 1px `--line-strong`; focus accent + ring; inline
  error with `aria-describedby`; no placeholder-only labels.
- Status chip: 6px dot + 11px mono label; live/limited/planned/offline/delayed;
  text always present.
- Code block: header 36px, language tabs, copy; sunken surface, 1px border,
  12px radius, 13/22 mono, horizontal scroll; copy announces "Copied" 2s.
- FAQ: native `<details>`/`<summary>`; 1px top rule; 16/600 question, 15/26
  muted answer; multiple open; no auto-close.
- Waitlist: panel 12px radius, 1px border, 24px padding, max 520px; email +
  audience required; optional context; consent unchecked; inline errors;
  success replaces form.
- Header: 64px desktop/56px mobile; surface at 88–92% + 10px blur, fallback
  solid; 1px bottom border; active link 2px accent underline; status dot real
  data only.
- Mobile menu: full-height `dvh` sheet; focus trap; Esc; 44px targets; CTAs
  pinned at bottom.
- Theme toggle: 40×40px; `aria-label` updates; system default; localStorage
  choice; inline head script prevents flash; `color-scheme` set.
- Logo: 24px "bus" mark — 2px vertical spine, three horizontal traces
  (10/16/12px), 4px dot on the middle trace; inline SVG, accent + ink.
  Wordmark Archivo 700, `-0.03em`.

### 11.5 Imagery

No stock photos, 3D GPUs, robots, brains, or glowing chips. Use inline SVG
schematics with 1px strokes and mono labels, plus a real worker-app screenshot
if available. If no clean screenshot exists, use an annotated UI panel built
from real app elements; do not fake OS chrome. Diagrams: `Client → Gateway →
Scheduler → Worker`; active path accent, inactive muted; labels in HTML, SVG
`aria-hidden`.

## 12. Technical architecture

### 12.1 `apps/web`

```text
apps/web/
  astro.config.mjs
  package.json
  tsconfig.json
  src/
    layouts/BaseLayout.astro
    layouts/DocsLayout.astro
    components/*.astro
    pages/index.astro
    pages/how-it-works.astro
    pages/models.astro
    pages/contribute.astro
    pages/faq.astro
    pages/status.astro
    pages/privacy.astro
    pages/terms.astro
    pages/security.astro
    pages/404.astro
    pages/docs/[...slug].astro
    content/docs/*.md
    content/incidents/*.md (empty collection initially)
    styles/tokens.css
    styles/global.css
    scripts/theme.ts
    scripts/menu.ts
    scripts/copy.ts
    scripts/status.ts
    scripts/waitlist.ts
    scripts/qualify/index.ts
    scripts/qualify/detect.ts
    scripts/qualify/benchmark.worker.ts
    scripts/qualify/tiers.ts
    lib/public-api.ts
  public/fonts, favicon.svg, og-image.png
```

- Astro `output: 'static'`. No adapter in production.
- Package name `@easyai/web`; add to the pnpm workspace automatically via
  `apps/*`.
- Dev proxy in `astro.config.mjs`: `/v1` and `/health` → `http://localhost:3000`.
- Fonts from `@fontsource-variable/archivo`, `@fontsource-variable/public-sans`,
  `@fontsource/ibm-plex-mono`; import only used weights; subset Latin.
- No React/Vue/Tailwind. Vanilla TS for islands. Astro `<script>` bundling.
- Content collections for docs and incidents; Shiki for code; draft pages
  excluded from build via `draft` frontmatter.
- `BaseLayout` owns `<head>` metadata, theme script, skip link, header/footer,
  status chip slot. `DocsLayout` adds sidebar/TOC.
- JSON-LD: Organization + WebSite on home; FAQPage on `/faq` only for approved
  answers; BreadcrumbList on docs/model pages. No fake ratings.

### 12.2 Public server endpoints

Add `apps/server/src/routes/public.ts` and register it in `app.ts` without
`authenticateUser`.

**`POST /v1/waitlist`**

Request:

```json
{
  "email": "person@example.com",
  "audience": "api" | "contributor" | "both",
  "tier": "standard" | null,
  "os": "windows" | "macos" | "linux" | "other" | null,
  "gpu": "optional free text" | null,
  "note": "optional free text" | null,
  "source": "/contribute",
  "consent": true,
  "website": ""
}
```

- Zod validation; email normalized lowercase/trim; max lengths (email 254,
  note 500, gpu 120, source 200).
- `website` is a honeypot; if non-empty, return `{ ok: true }` and store
  nothing.
- `consent` must be `true`; otherwise 400 `CONSENT_REQUIRED`.
- Store in `waitlist_entries`; dedupe on `(email, audience)` with
  `onConflictDoNothing`; always return `{ ok: true }` so the endpoint cannot be
  used to enumerate emails.
- Rate limit: in-memory per-IP token bucket, 3 requests/hour; behind Caddy use
  Fastify `trustProxy` so `request.ip` is the client. Return 429
  `RATE_LIMITED`. A server restart resets the bucket; acceptable for v1.
- No email is sent. The success state says "You're on the list. We'll email
  you when access opens." The operator reviews the table and sends invites
  manually.
- Log only route, status, and a hashed email prefix; never the email body.

**`GET /v1/public/status`**

Response:

```json
{
  "status": "operational" | "degraded" | "unknown",
  "generatedAt": "2026-11-08T12:04:00.000Z",
  "staleAfterSeconds": 30,
  "workers": { "active": 12, "total": 20 },
  "models": [
    {
      "key": "lfm3",
      "revision": "r1",
      "status": "active",
      "activeWorkers": 12,
      "p50TtftMs": 840
    }
  ],
  "jobs24h": 134,
  "tokens24h": 182400,
  "components": {
    "gateway": "operational",
    "scheduler": "operational",
    "workerNetwork": "operational"
  }
}
```

- **Active worker:** `workers.status = 'active'`, `lastSeenAt >= now - 60s`,
  and no `worker_reputation.quarantined_at` (C1). Quarantined workers are not
  part of public capacity.
- **Active model:** `models.status = 'active'` and at least one active worker
  whose latest `hardware_profiles.backendCapabilities.models` contains the
  model key. Models with zero active workers are omitted from the `models`
  array, not reported as live. Production fixtures (`m27`, `m-pp`) are
  therefore invisible. `workers.total` is all non-revoked workers; `active`
  is the filtered set above.
- **Top-level status:** `operational` when the API, Postgres, and Redis are
  reachable and at least one active model has at least one active worker;
  `degraded` when the API and Postgres are reachable but there are zero active
  workers, zero active models, or Redis is unavailable (heartbeat/lease
  certainty is lost); `unknown` when Postgres or the status computation fails,
  returning HTTP 503 with `generatedAt`. A reachable API with zero workers is
  **degraded**, never green.
- **Components:** `gateway` = the request reached this handler; `scheduler` =
  Postgres and Redis are reachable and the job tables are queryable (the
  scheduler is in-process, so there is no separate process to probe);
  `workerNetwork` = at least one active worker. Component values use the same
  operational/degraded/unknown vocabulary.
- **`jobs24h`:** user-purpose jobs (`purpose = 'user'`, excluding
  verification shadows) created in the last 24h. **`tokens24h`:** sum of
  `output_tokens` metrics for those jobs. If C1 is not present, the query
  treats all jobs as user jobs; the plan assumes C1 is merged.
- **`p50TtftMs`:** add a `time_to_first_token_ms` job metric in `executeJob`
  when the first token is emitted; compute p50 over user jobs in the last 24h.
  If none, `null` and the UI shows `—`. Per-model p50 uses the same filter and
  `job_assignments.workerId`/model join; omit it if the query is too costly.
- **Caching:** in-process 30s; `Cache-Control: public, max-age=30,
  stale-while-revalidate=30`; `ETag` from `generatedAt` + counts. On DB/Redis
  failure return 503 `{ status: 'unknown', generatedAt }`; the client shows
  "Data delayed."
- **Privacy:** no worker IDs, IPs, regions, prompt text, emails, or user IDs.

### 12.3 Database

Add `waitlist_entries` to `apps/server/src/db/schema.ts` and a new migration
`apps/server/src/db/migrations/0005_waitlist.sql`. Main currently has `0001`–
`0003`; C1 adds `0004`, so `0005` is the next free number and stays valid
whether C1 merges before or after this slice.

```sql
CREATE TABLE waitlist_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('api','contributor','both')),
  tier TEXT,
  os TEXT,
  gpu TEXT,
  note TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','invited','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email, audience)
);
```

`citext` is already used by `users.email`; reuse the extension. No admin UI;
the operator uses SQL. Add an index on `(status, created_at)` for review.

### 12.4 Caddy and deployment

The static build is `apps/web/dist`. Caddy config:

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

  header {
    X-Content-Type-Options nosniff
    Referrer-Policy strict-origin-when-cross-origin
    Permissions-Policy "camera=(), microphone=(), geolocation=()"
    Strict-Transport-Security "max-age=31536000; includeSubDomains"
  }
}
```

- Hashed assets: `Cache-Control: public, max-age=31536000, immutable`.
- HTML: `Cache-Control: no-cache`.
- Fonts/images: `public, max-age=604800`.
- 404: `handle_errors` serves `/404.html` with status 404.
- No SPA fallback; every route is a real file.
- The site build is copied to `/srv/easyai/web`; the VM does not need Node for
  the site. Build locally or in a small CI job, then copy the artifact.
- Dev: `pnpm --filter @easyai/web dev` with the Astro proxy to
  `localhost:3000`; run the API with `WORKER_EXECUTED_JOBS=true` and
  Postgres/Redis from `docker compose`.
- Production compose continues to run Postgres, Redis, and the server; Caddy
  is added per the production roadmap. The website slice does not change the
  API container.
- **Deployment ownership:** this plan owns the Astro build, the Caddy site
  block above, artifact copy, and a local Caddy smoke test. It does **not**
  own provisioning/TLS/DNS; those are production roadmap Slice B. If Slice B
  is not approved yet, the website plan stops at "build + local Caddy smoke
  test" and marks production acceptance blocked on B. The Caddy block is
  written as a snippet that B can include, not a competing full config.
- **Hostname:** no production hostname exists in the repo. Use a `SITE_URL`
  build variable (default `http://localhost:4321`) for canonical URLs, OG
  tags, sitemap, and JSON-LD. Use `privacy@example.com` /
  `security@example.com` placeholders until the operator supplies real
  contacts. Production acceptance is parameterized on the real domain.

### 12.5 Data flows

**Qualification:** static page → user clicks Start → dynamic import worker →
detect + benchmark locally → tier result in DOM/localStorage. No network.

**Waitlist:** form → `POST /v1/waitlist` same origin → Zod/honeypot/rate limit
→ Postgres → `{ok:true}` → in-page confirmation. No email.

**Status:** page load → `GET /v1/public/status` → 30s server cache → render
stats/components. Poll every 30s only when visible; pause on hidden; on error
show last-known values with "Data delayed." The home network panel uses the
same endpoint with a smaller subset.

**Docs:** static content collections; no runtime data.

### 12.6 Production bootstrap and LFM3 registration

This is a launch-blocking operator task, not a website feature.

- **Never run `pnpm db:seed` in production.** It inserts `m27/r1` and
  `m-pp/r1` as active fixtures. The public status endpoint hides models with
  no active worker, but the catalog and any admin view must not depend on
  fixtures.
- **Register LFM3 explicitly.** Create a signed manifest for `lfm3` revision
  `r1` with one shard covering all layers, `parameterCount: 1700000000`,
  `quantization: "q4_k_m"` (or the exact shipped quant), license metadata, and
  a one-stage plan with `requiredVramMb` around 4,000 and
  `estimatedComputeSeconds` based on the benchmark. Sign it with the key whose
  public half is `TRUSTED_MANIFEST_PUBKEY`, then
  `POST /v1/admin/models` with an admin-scoped API key.
- The worker advertises `WORKER_MODELS=lfm3` and `BACKEND=ollama
  OLLAMA_MODEL=lfm3`; the server schedules the one-stage plan on one worker.
  The old `m27` three-stage path remains a development fixture only.
- Until an LFM3 model row and at least one active worker exist, the site shows
  "catalog: live, serving: waiting for workers" and the status page reports
  zero models. That is the honest launch state.
- Add a deployment checklist item: run migrations, register the model, enroll
  the first worker, verify `GET /v1/public/status` reports `lfm3` with one
  active worker, then publish the site.

If the signed-manifest tooling is not ready, the site can launch in
"pre-launch" mode with the status endpoint returning `unknown` and a banner
"Status data is not live yet." Do not fake a green state.

## 13. Content requirements

### 13.1 Voice

Plain, specific, calm, second person. Lead with the fact or limit, then the
benefit. Short sentences. Numbers with units and dates. Define jargon once:
"inference," "worker," "credits." No superlatives, hype, or
anthropomorphism.

Avoid: revolutionary, AI-powered, democratize, unleash, seamless, effortless,
next-generation, cutting-edge, AGI, superintelligence, DePIN, web3, token,
mining, wallet, staking, yield, passive income, earn while you sleep, free,
unlimited, private, secure, trustless, 99.9%, fastest.

Prefer: contributed inference, spare capacity, worker PC, request, model,
estimate, invite-only, limits, measured, verified.

### 13.2 Claims policy

- "Live" only for LFM3 and only if the status endpoint says so.
- "OpenAI-compatible" is a compatibility statement, not a partnership.
- "No prompt logging by default" must match the code; qualify with "the
  assigned worker sees the prompt."
- Credits: "not live in this release"; no rates, no earnings, no payout dates.
- Uptime: no SLA; show measured status, not a guaranteed percentage.
- Model specs: estimates, manifest authoritative.
- Worker requirements: Windows 10/11 x64, 8 GB RAM, 4 GB VRAM or CPU, ~5 GB
  disk. If these change, update the manifest and the page together.

### 13.3 Docs source material

Use `README.md`, `docs/SECURITY_MODEL.md`,
`docs/SYSTEM_ARCHITECTURE.md`, `docs/WORKER_SPECIFICATION.md`,
`docs/SCHEDULER_DESIGN.md`, `docs/NETWORK_PROTOCOL.md`, and the actual route
schemas. Do not invent endpoint fields. If a feature is not implemented, say
"planned" or omit it.

## 14. Accessibility, performance, privacy

### 14.1 Accessibility (WCAG 2.2 AA)

- Skip link; one H1 per page; landmarks; logical heading order.
- `aria-current="page"`; `aria-expanded`/`aria-controls` on menu/accordions;
  tabs use arrow keys + `aria-selected`.
- Focus ring never removed; 2px `--focus`, offset 2px; sticky header does not
  obscure anchors (`scroll-padding-top: 88px`).
- Mobile menu focus trap, Esc, focus return.
- Status chips include text; charts have text/table fallback; decorative SVG
  `aria-hidden`.
- Benchmark step changes and result announced politely; not every timer tick.
- Code copy announces "Copied"; form errors linked with `aria-describedby`.
- All motion disabled under `prefers-reduced-motion`.
- Body text ≥16px; muted text ≥4.5:1; focus ring ≥3:1.
- Test at 320px, 360px, 200% zoom, keyboard only, and a screen reader.

### 14.2 Performance

- LCP < 2.0s on a mid-tier mobile device; LCP is the hero H1, not an image.
- CLS < 0.05; INP < 200ms; TBT < 200ms.
- Initial JS ≤ 120 KB gzip; benchmark chunk ≤ 30 KB gzip; fonts ≤ 120 KB
  total; above-fold SVG ≤ 20 KB.
- Static-first; hydrate only menu, theme, copy, qualification, waitlist, status.
- Reserve aspect ratios for hero panel, code blocks, result card, stat values.
- Preload only two font files; metric-compatible fallbacks.
- No cookie banner because no tracking cookies.
- Status polling 30s, ETag, pause hidden, update in place.
- Lighthouse targets on home/docs/status: 95+ performance, 100 accessibility,
  100 best practices, 100 SEO for static pages.

### 14.3 Privacy

- No analytics/trackers in v1. Server logs are operational only.
- Benchmark data stays local until submit.
- Waitlist stores email + optional coarse hardware; no fingerprints.
- Privacy notice covers retention (e.g., 12 months or until invite decision),
  deletion contact, Azure as processor, and the worker-prompt caveat.
- Do not put emails or hardware strings in URLs.
- Do not display worker locations.

## 15. Testing and acceptance

### 15.1 Commands

- `pnpm --filter @easyai/web build`
- `pnpm --filter @easyai/web typecheck` (Astro check + tsc)
- `pnpm --filter @easyai/server test` (new endpoint tests)
- `pnpm --filter @easyai/server typecheck`
- Root `pnpm test` / `pnpm typecheck` after wiring.

### 15.2 Endpoint tests

- Waitlist: valid submit, invalid email, missing consent, honeypot, duplicate
  email/audience, rate limit, oversized fields, no email in logs.
- Status: active/inactive worker counts, stale heartbeat, model status, p50
  null, DB failure → 503 unknown, cache/ETag, no PII fields.
- Migration: fresh DB + existing DB both apply.

### 15.3 Site tests

- Build all routes; no broken internal links; docs collection renders.
- Playwright at 360/768/1440, light/dark, reduced motion: no horizontal
  overflow, header/menu, FAQ, theme persistence, code copy.
- Qualification: WebGPU path (Chromium), fallback path (Firefox/unsupported),
  cancel, tab-hidden pause, timeout, result focus, localStorage clear.
- Waitlist: validation, success, duplicate, network error, rate limit.
- Status: live, stale, endpoint failure, no green when unknown.
- Accessibility: axe on home/docs/contribute/status; keyboard run; screen
  reader spot check.
- Lighthouse budgets on home/docs/status.
- Caddy smoke test: `/`, `/docs/quickstart`, `/v1/public/status`, `/health`,
  `/404`, hashed asset cache, `/v1/chat/completions` still requires auth.

### 15.4 Acceptance

- With `SITE_URL` set to the real domain (after Slice B), `https://<domain>/`
  renders the full marketing site; before B, the local Caddy smoke test passes.
- `/contribute` runs the check and submits a waitlist entry; a row appears in
  Postgres.
- `/status` shows real aggregates, or "Data delayed" on failure; zero workers
  is degraded, never green.
- `/docs/quickstart` is accurate and links to the real API; no fake keys.
- No public signup/key/token UI; no public installer link.
- Lighthouse targets met; no PII in public endpoint; privacy page published.
- `pnpm test` and `pnpm typecheck` pass.

## 16. Decisions

### User decisions

1. **Launch order:** wait for C1 trust verification to merge. The website plan
   assumes C1 is in `main`; status queries exclude `purpose='verification'`
   jobs and `worker_reputation.quarantined_at` workers. The waitlist migration
   is `0005`, after C1's `0004`.
2. **Installer access:** no public download in v1. Invited contributors receive
   the unsigned Windows installer and a one-time enrollment token by email.
   Revisit a public download after code signing and the release pipeline.
3. **Waitlist email:** in-page confirmation only. Store the request, show
   "You're on the list," and invite manually. No email provider or double
   opt-in in v1.
4. **Legal pages:** draft Privacy, Terms, and Security pages in this repo for
   user review. They must be reviewed and approved before the waitlist is
   public.

### Builder decisions

- **Astro static + plain CSS**, not Next.js/Tailwind/React.
- **Same-origin Caddy hosting** on the existing VM; no CDN in v1.
- **No analytics/trackers** in v1.
- **Status page is client-fetched** from a cached public endpoint; no SSR.
- **LFM3 is the only catalog-live model**; Qwen3 cards are planned. "Catalog
  live" does not mean a worker is online; the status chip does.
- **Qualification tiers are versioned estimates**; native app is authoritative.
- **Production never seeds:** production registers a signed `lfm3/r1` model
  and enrolls workers; the public status endpoint only reports models with an
  active worker.
- **Status semantics are fixed:** reachable API with zero active workers is
  `degraded`, not `operational`; `unknown` is a 503 and never green.
- **Deployment scope:** this plan owns the site build, Caddy snippet, artifact
  copy, and local smoke test; provisioning/TLS/DNS remain production roadmap
  Slice B. `SITE_URL` is parameterized.

Everything else (layout, components, benchmark thresholds, copy, docs content)
is delegated to the builder within this design.
