# Chat Template Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. In this repo the orchestrator dispatches one fixer lane per task (parallel where marked), each doing its own red→green cycle; the orchestrator reconciles and runs final verification. Lanes do not commit; the orchestrator commits only if the user asks.

**Goal:** Render a real LFM3 ChatML template with stop sequences, strip thinking/leaked turns from visible output, wire sampling defaults end-to-end, and truncate web history oldest-first — fixing prompt leakage in both chats and making replies noticeably smarter.

**Architecture:** Keep the internal `prompt: string` contract and encrypted prompt-hold unchanged. Server renders the template in `buildPrompt`, resolves sampling defaults, and truncates leaked turns from completed chat output. Worker receives sampling via the accept response, passes `stop`/sampling to both real backends, and filters thinking out of streamed text before word-tokenizing. Web truncates outgoing history client-side.

**Tech Stack:** TypeScript, Vitest (server/worker/web/worker-ui), Playwright (web `chat.spec.ts`), Ollama `/api/generate`, llama.cpp `/completion`.

**Spec:** `docs/superpowers/specs/2026-12-13-chat-template-fix-design.md`

## Global Constraints

- Exact template tokens come from LiquidAI/LFM3-1.7B `chat_template.jinja` — never invent markers. BOS `<|startoftext|>`, EOS `<|im_end|>` (id 124900), turn wrappers `<|im_start|>{role}\n{content}<|im_end|>\n`.
- Generation cue is `<|im_start|>assistant\n<think></think>` (thinking disabled for visible chat). Do NOT stop on `</think>`.
- Always-on stop sequences: `["<|im_end|>", "<|im_start|>"]`, plus any caller `stop` (clamped: max 8 entries, max 64 chars each).
- Official sampling defaults: `temperature: 0.1`, `top_k: 50`, `repetitionPenalty: 1.1`; `top_p` only when caller supplies it. Clamps: temperature 0–2, top_p 0–1 (exclusive of 0), top_k 0–200, repetitionPenalty 1–2.
- No protocol break: prompt-hold stays `prompt: string`; accept response gains one additive `sampling` field. Older workers ignore unknown fields (verify the accept parser tolerates absent `sampling`); older servers' absence must default worker-side.
- PII redaction in `buildPrompt` (`redactPii` per message content) is preserved.
- Output truncation is chat-scoped: never cut non-chat job output except `<think>` handling already scoped to chat paths. If `executeJob` cannot tell chat from other jobs at the join site, gate on the job record's kind/purpose field — inspect before coding.
- TDD: failing test first, watched fail, then minimal code. Update the test pinning the naive prompt (`apps/server/tests/workerMode.test.ts:498`).
- No new dependencies. No markdown/persistence/model-picker (non-goals in spec).

## Review Focus

- Model emits `<|im_start|>user` mid-answer despite stop — completed output must be cut there, streamed output must not contain it (native stop is primary; server truncation is backup).
- A `<think>…</think>` block split across streamed chunks must never leak a partial `<think>` to the client.
- Legitimate assistant prose containing the word "user:" mid-sentence must not be truncated — legacy-marker cut applies only at line start.
- Requesting extreme sampling (temp 99, top_p 0, 20 stop strings) must clamp/ignore, never 500 or pass through unbounded.
- Long web conversation: oldest turns drop first, latest user turn always sent, failed/stopped partial assistant turns never resent.

## Interface Contract (pinned — lanes build against this)

Server (`apps/server/src/jobs/types.ts`):

```ts
export interface ChatSampling {
  temperature?: number; top_p?: number; top_k?: number;
  repetitionPenalty?: number; stop?: string[];
}
export interface ResolvedSampling {
  temperature: number; top_k: number; repetitionPenalty: number;
  top_p?: number; stop: string[];
}
ChatCompletionInput.sampling?: ChatSampling
SubmittedJob.sampling: ResolvedSampling   // always resolved by submitJob
```

New file `apps/server/src/jobs/chatTemplate.ts`:

```ts
export const CHAT_STOP_SEQUENCES: readonly string[]; // ["<|im_end|>", "<|im_start|>"]
export const DEFAULT_SAMPLING: ResolvedSampling;     // temp .1, top_k 50, repPen 1.1, stop = CHAT_STOP_SEQUENCES
export function resolveSampling(input?: ChatSampling): ResolvedSampling; // defaults + clamps + always-on stops
export function renderChatPrompt(messages: readonly ChatMessage[]): string; // ChatML render, generation cue, redaction stays caller's or moves here (keep single redaction site)
export function stripThinking(text: string): string;      // removes <think>...</think> blocks (incl. unterminated trailing)
export function truncateLeakedTurns(text: string): string; // stripThinking + cut at first <|im_start|> role marker or line-start user:/assistant:/system:
```

`buildPrompt` in `service.ts` delegates to `renderChatPrompt` (keep the exported name; `workerMode.test.ts` imports it).
Accept response (`apps/server/src/routes/workerExec.ts:600-628`) adds `sampling: ResolvedSampling`.

Worker (`apps/worker/src/backend.ts`):

```ts
export interface GenerateOptions {
  maxTokens: number; signal: AbortSignal;
  sampling?: { temperature: number; top_k: number; repetitionPenalty: number; top_p?: number; stop: string[] };
}
export function createVisibleTextFilter(): { push(text: string): string; flush(): string };
```

`push` returns only the safe-to-emit prefix: drops `<think>…</think>` content across chunk boundaries, cuts at stop markers, and holds back any suffix that is a partial marker/`</think>` prefix. `flush()` returns the remaining safe text (still thinking-stripped) at stream end. Backends feed raw streamed text through the filter, then word-split the filtered output with the existing splitter.

---

### Task 1: Server template, sampling resolution, output truncation (server lane)

**Files:**
- Create: `apps/server/src/jobs/chatTemplate.ts`
- Create: `apps/server/tests/chatTemplate.test.ts`
- Modify: `apps/server/src/jobs/types.ts:67-87,123-135` (add sampling types; `SubmittedJob.sampling`)
- Modify: `apps/server/src/jobs/service.ts:291-295` (`buildPrompt` → delegate), `:1476-1525` (`submitJob` resolves sampling into `SubmittedJob`), `:2039` (`executeJob` chat-only `truncateLeakedTurns` on joined output)
- Modify: `apps/server/src/routes/chat.ts:122-130,299-312` (`toJobInput` passes validated `sampling`; accept `temperature/top_p/top_k/repetition_penalty|repetitionPenalty/stop` — define explicit optional fields with clamp ranges in zod, keep `.passthrough()` for compat)
- Modify: `apps/server/src/routes/workerChat.ts:52-57` (add same optional sampling fields to the strict schema; pass through at `:389-404`)
- Modify: `apps/server/src/routes/workerExec.ts:600-628` — **owned by Task 2 lane**, not this one (avoid double-edit; see Interfaces)
- Test: `apps/server/tests/chatTemplate.test.ts`, update `apps/server/tests/workerMode.test.ts:498-500` pin, extend `apps/server/tests/chat.test.ts` (sampling passthrough → job input) if harness allows

**Interfaces:**
- Consumes: `ChatMessage{role,content}`, existing `redactPii`, `assertChatInput` (add sampling shape check or clamp silently — clamp, don't reject, for public API compat; document choice in code comment).
- Produces: `ResolvedSampling` on `SubmittedJob`; `renderChatPrompt` output exactly:
  `<|startoftext|>` + per message `<|im_start|>{role}\n{content}<|im_end|>\n` + `<|im_start|>assistant\n<think></think>`.
  Prior assistant contents are thinking-stripped before rendering. No default system prompt injected (template doesn't; callers may send `system`).
  `truncateLeakedTurns`: cut at first `<|im_start|>` occurrence, or first line-start `(user|assistant|system):` (case-sensitive lowercase, matching the legacy leak format), whichever is earlier; then `stripThinking` on the remainder; trim trailing whitespace only at the cut.

- [ ] **Step 1: Write failing tests** in `chatTemplate.test.ts`: (a) single user turn renders exact ChatML incl. BOS + `<think></think>` cue; (b) system+user+assistant+user sequence, prior assistant `<think>` stripped in render; (c) `resolveSampling(undefined)` = defaults incl. both stops; (d) clamping: temp 99→2, top_p 0→ dropped, 20 stops→8 longest-preserved-first-8, caller stop appended after always-on stops; (e) `truncateLeakedTurns("Answer.\nuser: fake")` → `"Answer."`; (f) mid-sentence `"the user: said hi"` NOT cut; (g) `"<think>reason</think>Answer<|im_start|>user\nx"` → `"Answer"`.
- [ ] **Step 2: Run** `pnpm --filter @easyai/server exec vitest run tests/chatTemplate.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `chatTemplate.ts` + wiring in `types.ts`/`service.ts`/routes per Interfaces. Keep `buildPrompt` exported as thin delegate. In `executeJob`, apply truncation only for chat jobs (inspect job kind/purpose at join site).
- [ ] **Step 4: Run** focused: `pnpm --filter @easyai/server exec vitest run tests/chatTemplate.test.ts tests/chat.test.ts tests/workerChat.test.ts tests/workerMode.test.ts` — Expected: PASS (update the `:498` pin to the ChatML literal). Note: server tests may need Postgres/Redis fixtures per existing harness; if the environment lacks them, report exact error — do not fake greens.
- [ ] **Step 5:** Self-check clamps + chat-only gating; leave changes uncommitted for orchestrator reconciliation.

### Task 2: Worker accept plumbing + backend stop/sampling/thinking filter (worker lane; parallel with Task 1 against pinned contract)

**Files:**
- Modify: `apps/server/src/routes/workerExec.ts:600-628` (add `sampling` to accept response from the assignment's job — trace where `SubmittedJob`/job row carries it; if the accept path reads the DB job row, `createPendingJob` (`service.ts:850-891`) may need the sampling persisted — inspect and take the smallest path: in-memory assignment state vs DB column. If a DB column is required, that is a migration — STOP and report to orchestrator instead of improvising schema.)
- Modify: `apps/worker/src/client.ts:134-162,832-845` (parse optional `sampling`, default to official defaults when absent)
- Modify: `apps/worker/src/index.ts:797-851` (`streamAssignment` gains sampling param; sole `generate()` call passes it in `GenerateOptions`)
- Modify: `apps/worker/src/backend.ts:27-31` (`GenerateOptions.sampling`), `:330-334` (Ollama: stop concatenating `thinking`), `:383-388` (Ollama body `options:{num_predict,temperature,top_p?,top_k,stop}` + `repeat_penalty`), `:753-757` (llama.cpp body `{temperature,top_p?,top_k,repeat_penalty,stop}`), `:565-584` (llama parse no longer needs think-keeping once filter sits downstream)
- Create: `apps/worker/src/visibleTextFilter.ts` (pure helper per contract) + `apps/worker/tests/visibleTextFilter.test.ts`
- Test: extend `apps/worker/tests/pipeline.test.ts:198-265` fake-llama assertions (body gains sampling/stop); add Ollama fake-server test if harness permits, else unit-test `parseOllamaLine` behavior via exported functions only if already exported — do not export internals solely for tests without flagging it.

**Interfaces:**
- Consumes: server `ResolvedSampling` shape exactly as pinned above (over the wire it's JSON: `{temperature,top_k,repetitionPenalty,top_p?,stop[]}`).
- Produces: `GenerateOptions.sampling` optional; backends omit undefined fields from request bodies (never send `top_p: undefined`); canned/subprocess backends ignore sampling (subprocess stdin shape unchanged unless trivially additive — prefer unchanged).

- [ ] **Step 1: Write failing tests:** filter: (a) `"Hello <think>secret</think>world"` → visible `"Hello world"` (whitespace behavior pinned by test); (b) think split across pushes (`"<thi"`/`"nk>sec"`/`"ret</th"`/`"ink>Ans"`) emits nothing until safe, final flush correct; (c) stop marker split across pushes (`"Ans<|im_st"`/`"art|>user"`) → only `"Ans"` ever emitted; (d) partial marker at flush (`"tail<|im"`) → flush returns `"tail"` (holdback released minus would-be marker? Pin: flush drops incomplete marker suffix); (e) llama fake-server body contains `temperature:0.1, top_k:50, repeat_penalty:1.1, stop:["<|im_end|>","<|im_start|>"]` when sampling passed.
- [ ] **Step 2: Run** `pnpm --filter @easyai/worker exec vitest run tests/visibleTextFilter.test.ts tests/pipeline.test.ts` — Expected: FAIL first.
- [ ] **Step 3: Implement** filter + plumbing. Feed each backend's raw text through the filter before the existing whitespace word-splitter; `flush()` at stream end. Ollama `thinking` field dropped at parse.
- [ ] **Step 4: Run** `pnpm --filter @easyai/worker test` — Expected: PASS (or exact env errors reported).
- [ ] **Step 5:** If accept-path sampling requires a DB migration, stop and report (see Files). Leave uncommitted.

### Task 3: Web history truncation + partial-turn exclusion (web lane; independent, parallel)

**Files:**
- Modify: `apps/web/src/scripts/chat.ts:368-370` (history snapshot), `:398-403` (request body)
- Test: `apps/web/tests/chat.spec.ts:132-137` (extend request-body assertions)

**Interfaces:**
- Consumes: server context estimate `ceil(chars/4) > 2048 → 413` (`routes/chat.ts:141-148,474`).
- Produces: outgoing `messages` = newest-first-kept suffix of history: drop oldest messages (preserving role alternation isn't required by server) while estimated tokens > 1500 (≈6000 chars headroom under the 2048 cap, leaving room for system + growth), always keeping the final user message even if alone over budget. Only messages in a completed state are resent — inspect the `Message` type in `chat.ts` for its status/state field and filter to completed assistant + user turns; if no such field exists, add the minimal one.

- [ ] **Step 1: Write failing test:** seed >1500-token history via the existing mock-SSE harness, send one message, assert request body contains only the newest suffix + latest user turn, oldest absent, and a failed/stopped partial assistant turn absent.
- [ ] **Step 2: Run** `pnpm --filter @easyai/web exec playwright test tests/chat.spec.ts` — Expected: FAIL (full history sent today).
- [ ] **Step 3: Implement** truncation helper in `chat.ts` next to existing constants (`CHAT_MODEL` area), used by the send path only (displayed transcript unchanged).
- [ ] **Step 4: Run** `pnpm --filter @easyai/web test` and the focused Playwright spec above — Expected: PASS.
- [ ] **Step 5:** Leave uncommitted.

### Task 4: Reconciliation + final verification (orchestrator)

- [ ] **Step 1:** Read every lane's diff; confirm no out-of-scope files, contract shapes match the pinned Interfaces byte-for-byte, `workerMode.test.ts` pin updated once (not twice).
- [ ] **Step 2:** Run focused suites: server (`chatTemplate/chat/workerChat/workerMode`), worker (full), web (vitest + `chat.spec.ts`), worker-ui (`test:ui` — unchanged code, regression check only).
- [ ] **Step 3:** If env-blocked suites (Postgres/Redis for server) can't run, report exact commands + errors; never claim green without output.
- [ ] **Step 4:** Typecheck per package scripts if present (`pnpm --filter @easyai/server build` or existing typecheck script — check `package.json`).
- [ ] **Step 5:** Persist a Lemma memory fragment (root cause + template/tokens + where sampling lives). Commit only on user request.

## Self-Review

- Spec coverage: template ✓ T1, stops ✓ T1+T2, thinking-strip ✓ T2 filter + T1 render/truncate, sampling end-to-end ✓ T1+T2, web truncation ✓ T3, tests/TDD ✓ each task, non-goals excluded ✓.
- Type consistency: `ResolvedSampling` defined once (Task 1), consumed verbatim by worker (Task 2) and accept route (Task 2 files). `buildPrompt` name preserved for existing importers.
- Known risk flagged in-plan: sampling persistence through accept path may need migration (Task 2 stop-and-report). Streaming server-side holdback relies on worker native stop + filter; server truncation covers completed output.
- Proportion: plan ≈ code size; bodies left to implementers where signatures+tests pin behavior.
