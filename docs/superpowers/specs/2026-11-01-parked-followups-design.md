# Parked follow-ups short design (native worker app I-1s)

## Intent

Two review-parked gaps from the native-worker-app slice, both with the
hard parts already built. This doc closes them.

1. **Policy gate wire (Task 3 I-1).** `isAssignmentWithinPolicy` is wired
   into the pre-accept path but the poll payload carries no `model` /
   `estimatedVramMb`, so the gate always passes at runtime.
2. **Revoke affordance (Task 6 I-1).** Uninstall wipes local credentials
   but leaves the server-side worker row enrolled; there is no UI path to
   `POST /v1/worker/revoke-self`.

## Goals / non-goals / anti-goals

- Goals: the local policy gate actually vetoes over-budget/off-list work;
  an operator can revoke enrollment from the app in plain language.
- Non-goals: new policy dimensions; server-driven revocation; changing
  uninstall behavior (it cannot authenticate — stays a local wipe).
- Anti-goals: pushing secrets or model weights anywhere new; changing
  existing wire shapes incompatibly (all additions optional).

## Follow-up 1: poll view carries model + VRAM estimate

- Server: `listClaimableAssignments` joins `inference_jobs.model_id →
  models.model_key` and sums `model_shards.size_bytes` per model.
  `ClaimableAssignment` gains optional `model?: string` (the model key)
  and `estimatedVramMb?: number` (`ceil(totalShardBytes / MiB)`, weights
  only — excludes KV cache; omitted when the model has no shards, so the
  worker stays fail-open exactly as today). `GET /v1/worker/assignments`
  serializes both through untouched otherwise.
- Worker: `AssignmentSummary` in `client.ts` gains the same two optional
  fields; the poll parser passes them through. `index.ts` needs no change
  — it already calls `isAssignmentWithinPolicy(config, assignment)` and
  structural typing picks the fields up.
- Semantics preserved: unknown model/estimate → gate passes, scheduler
  stays authoritative (spec §5.4). No migration (read-time join only).

## Follow-up 2: Revoke button

- Sidecar: new `WorkerClient.revokeSelf()` → `POST
  /v1/worker/revoke-self` with the in-memory session token; new local
  `POST /revoke` on the Task 3 status server under the same per-launch
  bearer (refuses non-POST, bad token, and no-session exactly like
  `/status` refuses today).
- Core: new `revokeWorker` Tauri command — calls sidecar `/revoke`, then
  wipes credentials (refresh-token file + session artifacts; never the
  model cache), then stops the sidecar. Fails safe: if the server call
  fails, credentials are kept and the UI shows the error.
- UI: Revoke button on the Status screen behind a plain-language confirm
  ("Stop contributing and remove this worker from the network?"), using
  the existing `run()` helper + `controller.revoke()` pattern. Copy
  reviewed for plain language before merge.
- Uninstall hook unchanged; README states uninstall wipes local data but
  revocation needs the in-app button while the worker is running.

## What's left to the builder

Exact test names/assertions, the shard-sum query shape, and the credential
file list — pinned in the plan.
