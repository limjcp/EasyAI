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

export interface ChatCompletionInput {
  userId: string;
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  /**
   * Job purpose. Defaults to `user`, preserving every existing caller. Only the
   * worker chat route sets `worker_chat`; public HTTP input never carries it.
   */
  purpose?: 'user' | 'worker_chat';
  /**
   * Whether submission reserves a credit hold. Defaults to `true`. A
   * non-billable job skips `reserveHold`, so `settleCredits` has no hold to
   * apply and no credits move.
   */
  billable?: boolean;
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
  inputTokens: number;
  holdUnits: number;
  attempt: number;
  assignments: import('../scheduler/reserver.js').AssignmentRow[];
  taskTokens: ReadonlyMap<string, string>;
}
