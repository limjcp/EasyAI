# EasyAI Production Roadmap

**Status:** Proposed — awaiting approval of ordering
**Date:** 2026-11-05
**Supersedes:** the milestone ordering in `docs/IMPLEMENTATION_ROADMAP.md` for
everything after the engine work (that document remains the long-term vision).

## Where the project actually is

The engine works. Verified, not asserted:

- Control plane: auth, worker registry, manifests, deterministic scheduler,
  jobs + leases + credit holds, SSE gateway.
- Worker execution: real protocol, per-assignment token streams, Ollama and
  llama.cpp backends, front/rpc roles.
- Pipeline-parallel: proven layer split over llama.cpp RPC.
- Native worker app: Tauri 2 + Rust supervisor + Node SEA sidecar, NSIS
  installer, install/enroll/run/pause/revoke/uninstall.
- Live end-to-end: genuine LFM3 output through three workers, billed
  correctly (HOLD → HOLD_RELEASE → USAGE).

What is missing is not more engine. It is the **operational and trust layer**
that separates "impressive local demo" from "a stranger can safely use this".

## The six slices, in order

Each slice ends with working, testable software and a green suite. Slices C,
D, E and F each begin with a short design doc and an approval gate; A and B do
not need one.

### Slice A — Stabilization  *(no design needed — plan written)*

**Plan:** `docs/superpowers/plans/2026-11-05-stabilization-fixes.md`

Everything already known to be wrong or unproven, in one pass:

1. Poll payload sends whole-model VRAM so single-stage workers reject valid
   work (live demo bug).
2. Hardware probe can wedge a worker silently before first heartbeat (live
   demo bug).
3. Shared Redis connection contention on blocking `XREAD` (~1–1.6 s/request).
4. Hold-write failure after `submitJob` strands a job with held credits.
5. Root `typecheck`/`test` scripts skip packages.
6. Cosmetic and toolchain debt from the native-app review.

**Exit criteria:** three workers idle for an hour without wedging; a
single-stage worker accepts a three-shard pipeline model at its real stage
cost; full workspace `typecheck` and `test` green in one command; no job can
hold credits without a prompt hold.

**Why first:** cheap, unblocks trustworthy demos, and every later slice is
harder to debug on a flaky base.

---

### Slice B — Public deployment  *(light design: host, TLS, secrets, backups)*

Currently nothing is deployed and the free-tier search is exhausted (Oracle
Singapore Ampere unobtainable, Northflank signup closed, Hetzner Singapore out
of stock, Azure free tier used). The decision on the table is an **Azure B1s
VM in Southeast Asia (Singapore)** in a dedicated `easyai-rg`, using the
user's existing subscription at roughly $7.59/month — isolated from the
`rg-easyportal-prod` resources, and explicitly not sharing the easyportal
Postgres (our heartbeats would drain its burstable CPU credits).

Work: production compose (server + Postgres + Redis + Caddy TLS), secrets and
env handling, migration-on-boot, healthchecks, log rotation, nightly `pg_dump`
to blob storage, restart policy, firewall, and a written runbook. Plus a
remote-worker enrollment story that does not require editing the database.

**Exit criteria:** `https://<domain>/health` reachable; a worker on a home
network outside the operator's LAN enrolls and completes a job; a real
completion served over the internet; one restore-from-backup drill done.

**Not in this slice:** autoscaling, multi-region, Kubernetes, CDN.

---

### Slice C — Trust and verification  *(needs design — biggest gap)*

Today a volunteer receives someone else's plaintext prompt and returns
whatever it likes. Manifest and device signatures protect *weights*, not
*results*. Before strangers' prompts are allowed on strangers' machines this
must change.

Design must settle, at minimum:

- **Verification strategy.** Candidate approaches, to be weighed in the design
  doc: (a) sampled re-execution of a job on a second, independently-selected
  worker with token-level comparison; (b) deterministic-greedy replay with a
  pinned build and manifest hash; (c) commitment before execution (worker
  commits to a hash of its weights/build, then to output); (d) statistical
  spot checks plus reputation. Each has a different cost/throughput trade.
- **Reputation and quarantine.** Scores per device, thresholds, automatic
  quarantine, appeal/revocation, and how a bad worker's held credits are
  clawed back. Revocation must also fire on **uninstall** — today the
  uninstaller removes local credentials but leaves the server's worker row
  active (parked native-app finding I-1).
- **Prompt privacy.** Encrypt-at-rest in Redis, no prompt logging anywhere,
  worker-side non-persistence guarantees, documented retention.
- **Abuse controls.** Per-key rate limits, max prompt size, concurrent job
  caps, and a kill switch.

**Exit criteria:** a written threat model; a worker returning garbage or
truncated output is detected and quarantined in a test; prompt text provably
never lands in logs or Postgres; revocation takes effect on live jobs.

**Why before D:** accounts without trust just create more victims.

---

### Slice D — Accounts, keys and credits  *(needs design)*

The economics loop is currently open at both ends: users exist only as a
seeded API key, and contributors earn credits with nothing to spend them on.

Work: signup/login, email verification, API-key create/list/revoke UI, credit
purchase (payment provider decision required — Stripe vs manual top-up for a
Philippines-based operator), usage dashboards for consumers, earnings view for
contributors, and a minimal admin console (workers, jobs, ledger, refunds).

Design must also settle: whether credits are purchasable, earned-only, or
both; how refunds work when a job fails; tax/payout reality for contributors
(likely no cash-out at launch — credits only).

**Exit criteria:** a new user signs up, creates a key, tops up, runs a
completion, sees usage; a contributor sees their earnings; every credit
movement is auditable and idempotent.

---

### Slice E — Distribution and reach  *(needs design)*

Unsigned, Windows-only, no auto-update is acceptable for testers and not for
the public. Work: code signing (needs a certificate — budget decision),
auto-update channel with signature verification, macOS build, and a read-only
mobile-friendly dashboard (control surface only — phones do not compute).

- Honour the stored autostart preference (login registration + removal on
  uninstall).
- Enforce the model-cache quota: evict cached model files down to
  `modelStorageQuotaBytes` (today the budget is configured and shown, not
  applied).

**Exit criteria:** signed installer, verified auto-update from the previous
version, macOS artifact, dashboard usable on a phone.

---

### Slice F — Pipeline-parallel over the WAN  *(needs design)*

Proven on one box and on a LAN. Across homes it needs relay or overlay
networking. Candidate approaches: a managed overlay (Tailscale/WireGuard),
a self-hosted relay, or deferring pipeline-parallel to same-datacentre
workers. Design must measure whether WAN latency makes it worth doing at all
versus data-parallel replicas of smaller models.

**Exit criteria:** a two-machine pipeline across two home networks completes a
request with recorded latency and throughput; a documented decision on whether
to support it publicly.

---

## Dependency order and rationale

```
A (stabilize)
  └─ B (deploy)          ← needs a stable base to deploy
       └─ C (trust)      ← stranger prompts require verification
            └─ D (accounts + credits)
                 └─ E (signing, auto-update, reach)
                      └─ F (WAN pipeline) — optional, value-dependent
```

B before C is deliberate: a private, invite-only deployment is how trust work
gets tested against real remote workers. C before any public signup, because
signup multiplies exposure.

## Cross-cutting obligations (start tracking now, deliver with D)

- Terms of service, privacy policy, acceptable-use policy.
- Model licence notices (LFM3 is LFM Open License v1.0; commercial cap applies).
- Incident response: what happens when a bad worker or a breach is found.
- Contributor communication: status page, changelog, support channel.

## Explicit non-goals

Browser extension; P2P networking; phones as compute; training or fine-tuning
marketplace; multi-region from day one; Kubernetes. None of these are on the
path to a safe public beta, and each one costs weeks.

## Immediate next step

Slice A is fully specified and can start immediately. Slices C and D need
design docs before any implementation plan is written — writing them from the
current level of detail would produce fiction.
