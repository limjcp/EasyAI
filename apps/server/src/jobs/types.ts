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
 */
export interface ExecutorPort {
  streamTokens(
    assignmentId: string,
    prompt: string,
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
