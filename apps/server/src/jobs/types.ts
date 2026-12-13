/**
 * Job orchestration contracts (Task 7).
 *
 * `ExecutorPort` is the mockable boundary between the control plane and a
 * worker-side executor. The state and failure enums mirror the brief and the
 * `inference_jobs`/`job_assignments` check constraints; the additive migration
 * `0002_job_lifecycle_states.sql` extends the job constraint with the five
 * explicit PENDING…STREAMING states.
 */

export interface TokenChunk {
  token: string;
  index: number;
}

/**
 * Streaming executor. `prompt` is already PII-redacted by the caller; the
 * executor must never persist or log it.
 *
 * `signal` is aborted when the caller's stage deadline or cancellation wins.
 * Executors that wait on an external source (a worker's Redis stream) must
 * stop iterating once it aborts, and must not swallow the signal: otherwise
 * `iterator.return()` in `executeJob`'s cleanup can wait forever on a stalled
 * stream.
 */
export interface ExecutorPort {
  streamTokens(
    assignmentId: string,
    prompt: string,
    signal?: AbortSignal,
  ): AsyncIterable<TokenChunk>;
}

export const JOB_STATUSES = [
  'PENDING',
  'RESERVED',
  'ASSIGNED',
  'READY',
  'STREAMING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

export const FAILURE_CODES = [
  'WORKER_LOST',
  'STAGE_TIMEOUT',
  'PREPARE_TIMEOUT',
  'NO_CAPACITY',
  'LEASE_EXPIRED',
  'CANCELLED',
  'DEADLINE_EXCEEDED',
  'VALIDATION_FAILED',
  'INTERNAL',
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/**
 * Caller-supplied sampling knobs. Every field is optional; invalid or
 * out-of-range values are clamped/dropped by `resolveSampling`, never
 * rejected, so the public API stays forward-compatible.
 */
export interface ChatSampling {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  repetitionPenalty?: number;
  stop?: string[];
}

/** Sampling after defaults and clamps; what `SubmittedJob` always carries. */
export interface ResolvedSampling {
  temperature: number;
  top_k: number;
  repetitionPenalty: number;
  top_p?: number;
  stop: string[];
}

export interface ChatCompletionInput {
  userId: string;
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  sampling?: ChatSampling;
  /**
   * Job purpose. Defaults to `user`, preserving every existing caller. Only the
   * worker chat route sets `worker_chat`; public HTTP input never carries it.
   *
   * Billing is derived from this field alone: `user` is billable and
   * `worker_chat` is free. There is no independent billing flag.
   */
  purpose?: 'user' | 'worker_chat';
}

export interface JobErrorCode {
  readonly code: string;
}

/** Structured route/service failure; routes map `statusCode` + `code` 1:1. */
export class JobError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'JobError';
  }
}

export interface JobOutcome {
  jobId: string;
  status: 'completed';
  output: string;
  tokens: TokenChunk[];
  inputTokens: number;
  outputTokens: number;
}

export interface ReplanOutcome {
  jobId: string;
  status: 'READY' | 'FAILED';
  attempt: number;
  failureCode?: FailureCode;
  assignments?: import('../scheduler/reserver.js').AssignmentRow[];
  taskTokens?: ReadonlyMap<string, string>;
}

export interface SubmittedJob {
  jobId: string;
  userId: string;
  modelId: string;
  modelKey: string;
  planId: string;
  prompt: string;
  /** Always resolved by `submitJob` (defaults + clamps + always-on stops). */
  sampling: ResolvedSampling;
  inputTokens: number;
  holdUnits: number;
  attempt: number;
  assignments: import('../scheduler/reserver.js').AssignmentRow[];
  taskTokens: ReadonlyMap<string, string>;
}
