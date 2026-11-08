# Trust and Verification Design

**Status:** revised after builder check (2026-11-08). Calls are listed in §12.
**Slice:** C of `docs/superpowers/plans/2026-11-05-production-roadmap.md`.
**Delivery:** three plans, C1 trust core, C2 revocation, C3 abuse and log hygiene.
This document covers all three; only C1 is planned in detail first.

## 1. Intent

A volunteer receives someone else's plaintext prompt and can return anything.
Manifest and device signatures protect weights, not results. Today a worker
that returns garbage or fabricates a completion is paid and the user gets a
wrong answer.

This slice makes that detectable, punishes it, and removes the obvious
retention and abuse holes. Deployment is out of scope.

## 2. Goals

- Detect a worker whose output disagrees with an independent re-execution, and
  quarantine it automatically.
- Make quarantine reversible by an operator and enforced by the scheduler.
- Revoke a worker on uninstall, not only from a button inside the app.
- Prove prompt text never lands in Postgres or logs, and stop leaving
  completion text in Redis after a job ends.
- Bound abuse with per-key concurrency and a global kill switch.

## 3. Non-goals

- Pre-delivery gating; the user's answer is never held for verification.
- Zero-knowledge proofs or trusted execution.
- Clawing back credits already granted.
- Verifying multi-stage pipeline jobs (their cost is the whole pipeline).
- Cross-worker determinism guarantees for sampled backends.
- A background sweeper or retry queue. None exists in the server and C1 does
  not add one.
- A human appeal UI. Release is an operator endpoint.

## 4. Threat model

| Adversary | Capability | Mitigation |
|---|---|---|
| Lazy worker | Returns truncated, empty or lazy output | Length ratio against an independent run |
| Malicious worker | Returns plausible but wrong text | Sampled re-execution with word agreement |
| Copycat | Runs the same model with a different build | Shadow must match the source worker's backend and build when advertised |
| Colluding pair | Two workers agree on a wrong answer | Sampling is not a quorum; reputation limits value; residual risk documented |
| Prompt thief | Reads Redis or logs | Encryption at rest, short TTL, redaction, no Postgres writes |
| Sybil | Many cheap identities | Out of scope; enrollment stays operator-gated |

## 5. Verification core (C1)

**Chosen: asynchronous sampled re-execution with word-agreement comparison,
backed by reputation and quarantine.** Rejected: deterministic replay alone
(same mechanism plus build pinning), commitments (prove a claim, not its
truth), reputation alone (never catches a first bad answer).

The check runs **after** the user's job completes. The user is not delayed; a
bad worker is caught and quarantined for future work. This is weaker than
pre-delivery validation and is documented as such.

### 5.1 Completion hook

- A single hook in `executeWorkerJob` (`apps/server/src/routes/chat.ts:192-221`),
  started **after** `executeJob` resolves and **before** the `finally` deletes
  the prompt hold.
- It is a detached task: not awaited by the response path, catches every
  error, and logs job ids only. `[DONE]` and the non-streaming response are
  never delayed.
- A test-only drain promise is exposed so tests can await the hook before
  closing the app or cleaning the database.
- Existing suites set `VERIFICATION_SAMPLE_RATE=0` so no test accidentally
  creates a shadow job.

### 5.2 Sampling

- Deterministic: `first32(sha256(jobId)) / 2^32 < VERIFICATION_SAMPLE_RATE`.
- Default `0.01`; `0` disables; tests set `1` when exercising verification.
- Eligible only when: job completed normally, exactly one stage, at least
  `VERIFICATION_MIN_TOKENS = 8` output tokens, and the source assignment's
  worker advertised a backend.
- One shadow per sampled job. No cascading verification.

### 5.3 Shadow job submission

`submitJob` cannot be reused: it rebuilds the prompt from messages, mints the
job id internally, reserves credits, and has no exclusion seam. Add
`submitPreparedJob(input)` next to `submitJob`, sharing the existing
load-plan/mint/insert/transition helpers and taking:

- `userId` (the source job's user; `inference_jobs.user_id` is NOT NULL)
- `modelId` and `planId` (the **source assignment's** `execution_plan_id`)
- the exact source `prompt` and `maxOutputTokens`
- `purpose: 'verification'`, `verificationOfJobId`, `excludeWorkerIds`

It skips `ensureCreditAccount`, `reserveHold`, and any settlement. Writes a
normal prompt hold for the shadow job before dispatch.

### 5.4 Prompt handoff

- The coordinator writes `job:prompt:{shadowJobId}` (encrypted) before calling
  `submitPreparedJob`; the accept route already reads exactly that key.
- The source prompt is also copied to `job:verify-prompt:{sourceJobId}` with a
  10 minute TTL as a restart/retry backup. It is not a delivery key.
- If a retry is ever added, it must copy the backup into a new shadow hold.
  C1 does not retry.
- Both keys are deleted when the verdict is written.

### 5.5 Worker constraints

- The source worker is excluded through a new `excludeWorkerIds` parameter on
  `PlanRequest`, `findEligibleWorkers`, `stageEligibleWorkers`, and
  `scheduleAndReserve`. At verification time the source assignment is
  COMPLETED, so the busy-worker filter alone would let it verify itself.
- The shadow must match the source worker's latest advertised `backend`, and
  `llamacppBuild` when the source advertised one. If the source advertised a
  build, a shadow that omits it is ineligible.
- Single-worker eligibility today checks only model inventory; extend the
  candidate filter rather than relying on the pipeline-only checks.

### 5.6 Comparison

- Join tokens with single spaces, normalize whitespace, split into words, and
  compare word sequences. Clamp each side to 4096 words; longer output is
  rejected before comparison and recorded `INCONCLUSIVE` reason `TOO_LONG`.
- `tokenCountRatio = min/max`; require `>= 0.90` (early exit).
- Agreement: two-row bounded LCS over words divided by the longer length;
  require `>= VERIFICATION_MATCH_THRESHOLD = 0.95`.
- Verdicts `MATCH`, `MISMATCH`, `INCONCLUSIVE` with reasons `NO_WORKER`,
  `SOURCE_WORKER_FAILED`, `SHADOW_FAILED`, `TIMEOUT`, `PROMPT_EXPIRED`,
  `TOO_LONG`, `NON_DETERMINISTIC_BACKEND`.
- Truncation is detected through the length ratio when the shadow produces
  normal output; no new finish-reason wire field is added in C1.

### 5.7 Determinism

Add a `deterministic` boolean to the worker's advertised backend capabilities:
CannedBackend and llama.cpp greedy runs advertise `true`; Ollama advertises
`false` or omits it. If the source worker did not advertise `deterministic:
true`, a disagreement is recorded `INCONCLUSIVE` reason
`NON_DETERMINISTIC_BACKEND` and penalises nobody. A skipped sample still
counts as a completed verification for coverage metrics.

### 5.8 No retry, no sweeper

The server has no background scheduler. A shadow that cannot be scheduled is
`INCONCLUSIVE` reason `NO_WORKER` immediately. A row left `PENDING` by a crash
stays `PENDING`; an operator can ignore it. This is a documented limitation,
not a silent gap.

## 6. Reputation and quarantine

`worker_reputation` rows are not created today. C1:

- Adds `verification_matches`, `verification_mismatches`, `quarantined_at`,
  `quarantine_reason`, `last_verified_at`.
- Backfills one row per existing worker in the migration.
- Upserts on every verdict (`INSERT ... ON CONFLICT (worker_id) DO UPDATE`), so
  a missing row cannot silently absorb counters.
- Adds `ON DELETE CASCADE` on the worker FK, because every test helper deletes
  workers.

Rules:

- MATCH: matches + 1, `last_verified_at = now()`.
- MISMATCH: mismatches + 1; if mismatches `>= 3` and
  `mismatches / (matches + mismatches) >= 0.5`, set `quarantined_at` and reason
  `VERIFICATION_MISMATCH`.
- The scheduler excludes quarantined workers in `loadCandidatePool`, using a
  left join or `NOT EXISTS` so missing reputation rows do not exclude anyone.
- Operator release: `POST /v1/admin/workers/:id/release`, guarded by a new
  `authenticateAdminToken` preHandler comparing `ADMIN_TOKEN` with SHA-256 and
  `timingSafeEqual` (the pattern already used by the worker status server).
  Unset token returns 503. Clears quarantine, keeps counters, and writes a
  `worker_sessions` row with `ended_at = now()` and
  `disconnect_reason = 'quarantine_released'`.
- No automatic release, no clawback.

## 7. Revocation (C2)

- Persist the control-plane URL to `%APPDATA%\EasyAI\control-plane-url` when
  the UI saves it; localStorage is not readable by the uninstaller.
- Sidecar gains `--revoke-self`: parse argv before backend setup, read the
  refresh token, call `POST /v1/worker/revoke-self` with a 4 second request
  timeout and a 5 second overall deadline, exit `0` on success and `2` on any
  failure, then force exit. Do not load or create the device key.
- Extend the existing `NSIS_HOOK_PREUNINSTALL`
  (`apps/worker-ui/src-tauri/windows/hooks.nsh:12-24`); do not add a second
  macro with that name. Run the sidecar before the credential `Delete` lines.
  Ignore failure so uninstall always proceeds.
- Refresh tokens expire after 24 hours, so uninstall after a long offline
  period cannot revoke; document that.
- Add an operator route `POST /v1/admin/workers/:id/revoke` that revokes the
  worker **and** cancels its active assignments, failing affected jobs through
  the existing failure path instead of waiting for the stage deadline.
- This reverses the earlier parked decision that uninstall cannot authenticate.

## 8. Prompt privacy

- AES-256-GCM, `PROMPT_ENCRYPTION_KEY` base64 decoding to exactly 32 bytes.
  Ciphertext `v1:<base64 iv>:<base64 tag>:<base64 ciphertext>`, 12-byte random
  IV, job id as AAD. `readPromptHold` accepts legacy plaintext for rolling
  deploys and treats malformed ciphertext as absent.
- Missing key: allowed only when `NODE_ENV !== 'production'`, with one boot
  warning; production fails to boot.
- Sampled prompts keep the 10 minute backup copy; the normal hold keeps its
  120 second TTL.
- Token streams `job:tokens:{assignmentId}` are deleted when a job reaches a
  terminal state. Update `workerE2e.test.ts:445-450`, which currently reads the
  stream after completion.
- Pino redaction adds `err.prompt`, `err.messages`, `*.token`, `*.chunk`,
  `req.body.prompt`, `req.body.messages`; route error logs use a safe
  `{ name, message, stack }` projection.
- Privacy test: unique marker in the prompt, drive a job to completion, assert
  the marker is absent from Postgres, captured logs, and the token stream;
  assert the prompt hold is ciphertext while it exists. The in-memory Redis
  test double gains a `scan`/`keys` primitive for this assertion.

## 9. Abuse controls (C3)

- Atomic `acquireSlot`/`releaseSlot` on `RedisStore` and `InMemoryRedis`
  (`INCR` + `EXPIRE` on first increment, `DECR` floored at zero). Key
  `key:concurrent:{keyId}`, default 4, TTL 20 minutes (above the maximum
  pipeline job budget).
- Acquire in the chat route after validation and before `submitJob`; release in
  a `finally` around both stream and non-stream paths. Verification jobs are
  exempt because they carry no user key.
- `CHAT_ENABLED=false` checked in an `onRequest` hook before `authenticateUser`,
  returning 503 `SERVICE_DISABLED`.

## 10. Data model

- `inference_jobs`: `purpose text not null default 'user'` with a check in
  `('user','verification')`, `verification_of_job_id uuid references
  inference_jobs(id)`.
- New `verification_jobs`: `id`, `source_job_id` unique, `shadow_job_id`,
  `source_assignment_id`, `worker_id`, `verdict`, `reason`, `agreement`
  numeric, `token_count_ratio` numeric, `created_at`, `completed_at`.
- `worker_reputation`: five columns from §6, cascade FK.
- Migration lives at `apps/server/src/db/migrations/0004_trust_verification.sql`
  (the `apps/server/migrations` path does not exist).

## 11. Failure modes

- No eligible shadow: `INCONCLUSIVE` `NO_WORKER`.
- Shadow job fails or is cancelled: `INCONCLUSIVE` `SHADOW_FAILED`.
- Source worker's capabilities are not deterministic: `INCONCLUSIVE`
  `NON_DETERMINISTIC_BACKEND`.
- Prompt backup expired: `INCONCLUSIVE` `PROMPT_EXPIRED`.
- Comparison throws: log job ids only, write `INCONCLUSIVE` `INTERNAL`.
- Server restart: row stays `PENDING`; documented.
- Stale workers do not age out of `workers.status`; they simply stop passing
  heartbeat freshness. No aging is added.

## 12. Calls made (review after the fact)

1. Post-hoc sampling, not pre-delivery gating.
2. Detached completion hook, never awaited by the response path.
3. New `submitPreparedJob` instead of overloading `submitJob`.
4. Shadow prompt written to the shadow's own hold; backup key for restart only.
5. Scheduler gains `excludeWorkerIds` and backend/build constraints.
6. Word-level bounded LCS at 0.95 with a 0.90 length-ratio early exit.
7. Truncation is inferred from length disagreement; no finish-reason wire.
8. `deterministic` capability added; non-deterministic backends never
   penalised.
9. Quarantine at 3 mismatches and 50%, manual release only.
10. No sweeper, no retry; stuck rows are documented.
11. Encryption fails closed in production; plaintext only in development.
12. Stream deletion on terminal state (test update included).
13. Uninstall revocation needs a persisted control-plane URL and reverses a
    prior parked decision.
14. `verified_compute_units` counts output tokens of successful verifications.
15. C1, C2, C3 split so verification is not blocked by installer work.

## 13. Verification of each plan

C1:

- Unit: sampling determinism; word comparison thresholds; quarantine
  arithmetic; encryption round-trip, legacy plaintext, malformed ciphertext;
  eligibility exclusion and backend/build matching.
- Integration: a worker returning garbage is `MISMATCH`, quarantined, and
  excluded from the next scheduling pass; the source worker is never chosen as
  its own shadow; a sample rate of 0 creates no shadow.
- Privacy: marker absent from Postgres, logs, and token stream; hold is
  ciphertext while present.
- Existing suites stay green with `VERIFICATION_SAMPLE_RATE=0`, except the one
  updated stream assertion.

C2:

- `--revoke-self` exits 0 against a live server, 2 offline, within 5 seconds.
- Generated NSIS script runs the sidecar before deleting credentials.
- Operator revoke fails live jobs instead of waiting for the stage deadline.

C3:

- Concurrency cap returns `429 CONCURRENCY_LIMIT` on the fifth concurrent job
  and releases on success, failure and cancel.
- `CHAT_ENABLED=false` returns 503 before authentication.
