# Chat Template Fix — Design

**Date:** 2026-12-13
**Status:** Approved direction (user picked "Recommended fix"). Template sourced from LiquidAI/LFM3-1.7B `chat_template.jinja` + `generation_config.json` (HF): BOS `<|startoftext|>`, turns `<|im_start|>{role}\n…<|im_end|>\n`, sole EOS `<|im_end|>` (124900), official sampling temp 0.1 / top_k 50 / repetition_penalty 1.1. Rendering disables thinking (generation cue `<|im_start|>assistant\n<think></think>`) so visible chat answers straight away; residual `<think>` is still stripped downstream.

## Intent

Make both chats (public web chat and free worker desktop chat) noticeably
smarter, and stop the prompt/instructions from leaking into the visible
assistant response.

## Root cause (confirmed by recon)

1. `buildPrompt()` (`apps/server/src/jobs/service.ts:291`) flattens messages to
   raw `role: content` lines — no chat template, no assistant generation cue,
   no EOS. The model is doing transcript continuation, so it hallucinates
   further `user:`/`assistant:` turns until the token budget ends.
2. No stop sequences or sampling options reach either backend (Ollama
   `/api/generate`, llama.cpp `/completion`); only `num_predict`/`n_predict`.
3. Ollama `thinking` text is prepended to the visible answer
   (`apps/worker/src/backend.ts:330`); llama.cpp `<think>` blocks are kept.
4. Nothing sanitizes output downstream; the whitespace word-tokenizer +
   server re-join destroys newlines, so leaked turns appear inline in the
   same bubble and can be fed back as history next turn.
5. Web chat resends full history with no client truncation — hard 413 at
   >2048 estimated tokens.

## Goals

- Render a proper per-model chat template ending with the assistant cue.
- Stop sequences (EOS + turn markers) in both real backends.
- `thinking`/`<think>` never reaches the visible answer.
- Defense-in-depth: truncate output at the first leaked turn marker,
  including markers split across streamed tokens (holdback).
- Sane sampling defaults wired end-to-end (temperature/top_p/stop already
  accepted by the API schema, currently silently ignored).
- Web history truncated oldest-first client-side instead of hard 413s.

## Non-goals

- Full structured-`messages[]` refactor through prompt-hold/worker protocol
  (deferred; larger, touches encrypted hold format and fixtures).
- Markdown rendering, persisted history, model picker, tool calling.
- New/bigger model weights (Qwen cards are planned-not-live).

## Approaches considered

1. **Recommended minimal fix (chosen):** template + stops + thinking-strip +
   output truncation + sampling defaults + history truncation, keeping the
   existing `prompt: string` internal contract.
2. **Full native refactor:** pass structured messages to Ollama `/api/chat` /
   llama.cpp `/v1/chat/completions` so runtimes apply native templates.
   Cleaner long-term, much larger blast radius. Rejected for now.
3. **Sampling-only:** cannot fix transcript continuation. Rejected.

## Design

- **Server (`jobs/service.ts`, `jobs/types.ts`, routes):** `buildPrompt`
  renders the model's chat template (exact tokens sourced from the LFM3
  tokenizer config — never guessed) with a trailing assistant cue; sampling
  fields flow `ChatCompletionInput → GenerateOptions`; final output is
  truncated at the first turn marker before return/stream to clients.
  Per-model defaults live with the model definition/manifest, overridable by
  request params already accepted by the schema.
- **Worker (`backend.ts`):** Ollama gets `temperature/top_p/stop` (+`num_ctx`
  only if already plumbed); llama.cpp gets the same; Ollama `thinking` is
  dropped from visible tokens; `<think>…</think>` stripped on the llama.cpp
  path; generation halts on stop sequences, with a holdback so a stop marker
  split across word-tokens never leaks mid-stream.
- **Web (`scripts/chat.ts`):** truncate outgoing history oldest-first to a
  char/token budget aligned with the server limit, keeping at least the
  latest user turn; exclude failed/stopped partial assistant messages from
  resent history.
- **Tests (TDD, red first):** template rendering per role; stop-truncation
  incl. split-across-tokens; thinking-strip; leaked-turn regression
  (`\nuser:` cut); sampling reaches backend request bodies; web history
  truncation. Update the test that pins the naive prompt
  (`workerMode.test.ts:498`).

## Verification claims

1. A reply containing a leaked turn marker is cut before display (unit).
2. Backend requests carry stop + sampling options (unit, fake servers).
3. `thinking` text never appears in output tokens (unit).
4. Existing chat suites pass: server `chat`/`workerChat`/`workerMode`,
   worker loop/pipeline/status, web `chat.spec.ts`, worker-ui chat tests.
   Exact commands go in the plan.
5. Limitation: no live-model qualitative check in CI; template correctness
   rests on the sourced tokenizer config, noted in the plan.

## Constraints

- Keep internal `prompt: string` contract and encrypted prompt-hold format
  unchanged (this is what lets the fix land without protocol changes).
- Tokenizer/join behavior (whitespace word tokens) is cross-cutting:
  changes there affect non-chat jobs — keep truncation marker-based and
  chat-scoped where possible, and call out any shared-path change in review.
