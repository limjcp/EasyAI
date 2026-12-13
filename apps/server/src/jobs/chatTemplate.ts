import type {
  ChatMessage,
  ChatSampling,
  ResolvedSampling,
} from './types.js';

/**
 * LFM3 ChatML rendering, sampling resolution, and leaked-turn truncation
 * (2026-12-13 chat-template fix).
 *
 * Template tokens come from LiquidAI/LFM3-1.7B `chat_template.jinja`:
 * BOS `<|startoftext|>`, EOS `<|im_end|>` (id 124900), and per-turn wrappers
 * `<|im_start|>{role}\n{content}<|im_end|>\n`. The generation cue disables
 * thinking for visible chat (`<|im_start|>assistant\n<think></think>`); any
 * residual `<think>` output is still stripped by `stripThinking` /
 * `truncateLeakedTurns` downstream.
 */

export const CHAT_STOP_SEQUENCES: readonly string[] = [
  '<|im_end|>',
  '<|im_start|>',
];

/** Official LFM3 sampling defaults; `top_p` is only sent when a caller supplies it. */
export const DEFAULT_SAMPLING: ResolvedSampling = {
  temperature: 0.1,
  top_k: 50,
  repetitionPenalty: 1.1,
  stop: [...CHAT_STOP_SEQUENCES],
};

const MAX_CALLER_STOPS = 8;
const MAX_STOP_CHARS = 64;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const E164_PHONE_PATTERN = /\+\d[\d\s().-]{6,18}\d/g;
const NANP_PHONE_PATTERN =
  /\b(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;

/**
 * PII redaction, applied per message content inside `renderChatPrompt` — the
 * single redaction site for every rendered prompt. Prompts only ever live in
 * memory; this keeps emails/phones out of the executor and any future trace.
 */
export function redactPii(text: string): string {
  return text
    .replace(EMAIL_PATTERN, '[EMAIL_REDACTED]')
    .replace(E164_PHONE_PATTERN, '[PHONE_REDACTED]')
    .replace(NANP_PHONE_PATTERN, '[PHONE_REDACTED]');
}

function clampOrDefault(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolves caller sampling to the always-on defaults with silent clamps
 * (never rejects): temperature 0–2, top_k 0–200, repetitionPenalty 1–2,
 * top_p dropped when ≤ 0 and capped at 1 otherwise, stop entries capped at
 * the first 8 (max 64 chars each) and appended after the always-on stops.
 */
export function resolveSampling(input?: ChatSampling): ResolvedSampling {
  const resolved: ResolvedSampling = {
    temperature: clampOrDefault(input?.temperature, 0, 2, 0.1),
    top_k: clampOrDefault(input?.top_k, 0, 200, 50),
    repetitionPenalty: clampOrDefault(input?.repetitionPenalty, 1, 2, 1.1),
    stop: [...CHAT_STOP_SEQUENCES],
  };

  if (
    typeof input?.top_p === 'number' &&
    Number.isFinite(input.top_p) &&
    input.top_p > 0
  ) {
    resolved.top_p = Math.min(1, input.top_p);
  }

  if (Array.isArray(input?.stop)) {
    const callerStops = input.stop
      .filter(
        (stop): stop is string =>
          typeof stop === 'string' && stop.length > 0,
      )
      .slice(0, MAX_CALLER_STOPS)
      .map((stop) => stop.slice(0, MAX_STOP_CHARS));
    // Dedupe (order-preserving): re-resolving a stored resolved block feeds
    // the always-on stops back in as caller stops.
    const seen = new Set(resolved.stop);
    for (const stop of callerStops) {
      if (!seen.has(stop)) {
        seen.add(stop);
        resolved.stop.push(stop);
      }
    }
  }

  return resolved;
}

const SAMPLING_NUMBER_FIELDS = [
  'temperature',
  'top_k',
  'repetitionPenalty',
  'top_p',
] as const;

/**
 * Reads the sampling block stashed in a job's `usageMetrics` JSONB at
 * creation (see `createPendingJob`) back into a resolved sampling object for
 * the worker accept response.
 *
 * Returns `undefined` — meaning "omit the field", so the worker falls back
 * to its own defaults — when metrics is not an object, the `sampling` key is
 * absent or not an object, any present numeric field is non-number or
 * non-finite, or `stop` is not an array of strings. It must never return a
 * malformed block: the worker's accept parser fails closed with a protocol
 * error on present-but-malformed sampling. A shape-valid block is re-run
 * through `resolveSampling` (defense in depth: re-clamped, always-on ChatML
 * stops guaranteed first).
 */
export function samplingFromUsageMetrics(
  metrics: unknown,
): ResolvedSampling | undefined {
  if (typeof metrics !== 'object' || metrics === null) {
    return undefined;
  }
  const sampling = (metrics as Record<string, unknown>).sampling;
  if (
    typeof sampling !== 'object' ||
    sampling === null ||
    Array.isArray(sampling)
  ) {
    return undefined;
  }
  const record = sampling as Record<string, unknown>;
  for (const field of SAMPLING_NUMBER_FIELDS) {
    const value = record[field];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isFinite(value))
    ) {
      return undefined;
    }
  }
  if (
    record.stop !== undefined &&
    (!Array.isArray(record.stop) ||
      record.stop.some((entry) => typeof entry !== 'string'))
  ) {
    return undefined;
  }
  return resolveSampling({
    temperature: record.temperature as number | undefined,
    top_p: record.top_p as number | undefined,
    top_k: record.top_k as number | undefined,
    repetitionPenalty: record.repetitionPenalty as number | undefined,
    stop: record.stop as string[] | undefined,
  });
}

/** Removes `<think>…</think>` blocks, including an unterminated trailing one. */
export function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/g, '');
}

/**
 * Renders messages with the LFM3 ChatML template. Each message content is
 * PII-redacted; prior assistant contents are additionally thinking-stripped
 * so a leaked reasoning block is never fed back as history. No default
 * system prompt is injected (callers may send a `system` message).
 */
export function renderChatPrompt(messages: readonly ChatMessage[]): string {
  const turns = messages.map((message) => {
    const redacted = redactPii(message.content);
    const content =
      message.role === 'assistant' ? stripThinking(redacted) : redacted;
    return `<|im_start|>${message.role}\n${content}<|im_end|>\n`;
  });
  return (
    '<|startoftext|>' +
    turns.join('') +
    '<|im_start|>assistant\n<think></think>'
  );
}

/**
 * Defense-in-depth for completed chat output: cuts at the first
 * `<|im_start|>` occurrence or the first line-start lowercase
 * `user:`/`assistant:`/`system:` marker (the legacy transcript-leak format),
 * whichever is earlier, then strips thinking from the remainder and trims
 * trailing whitespace at the cut. A mid-sentence "user:" is not a cut.
 */
export function truncateLeakedTurns(text: string): string {
  const markerIndex = text.indexOf('<|im_start|>');
  const lineMarker = /^(?:user|assistant|system):/m.exec(text);
  const lineIndex = lineMarker ? lineMarker.index : -1;

  const cutIndex =
    markerIndex === -1
      ? lineIndex
      : lineIndex === -1
        ? markerIndex
        : Math.min(markerIndex, lineIndex);

  if (cutIndex === -1) {
    return stripThinking(text);
  }
  return stripThinking(text.slice(0, cutIndex)).trimEnd();
}
