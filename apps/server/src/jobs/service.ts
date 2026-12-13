import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { mintTaskToken } from '../auth/workerAuth.js';
import { db } from '../db/client.js';
import {
  creditAccounts,
  creditTransactions,
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  jobMetrics,
  modelShards,
  models,
} from '../db/schema.js';
import { getRedis } from '../redis/client.js';
import { cancelKey, leaseKey } from '../redis/keys.js';
import {
  findEligibleWorkers,
  stageEligibleWorkers,
  type StageRequirements,
  type WorkerRow,
} from '../scheduler/eligibility.js';
import {
  ReservationError,
  reservePlan,
  type AssignmentRow,
  type ReserveStage,
} from '../scheduler/reserver.js';
import {
  renderChatPrompt,
  resolveSampling,
  truncateLeakedTurns,
} from './chatTemplate.js';
import { MockExecutor } from './mockExecutor.js';
import {
  FAILURE_CODES,
  JobError,
  TERMINAL_JOB_STATUSES,
  type ChatCompletionInput,
  type ChatMessage,
  type ExecutorPort,
  type FailureCode,
  type JobOutcome,
  type JobStatus,
  type ReplanOutcome,
  type ResolvedSampling,
  type SubmittedJob,
  type TokenChunk,
} from './types.js';

export { JobError } from './types.js';
// Redaction now lives with the ChatML render (single site); re-exported here
// so existing `redactPii` importers keep working.
export { redactPii } from './chatTemplate.js';
export type {
  ChatCompletionInput,
  ChatMessage,
  ChatSampling,
  ExecutorPort,
  JobOutcome,
  ReplanOutcome,
  SubmittedJob,
  TokenChunk,
} from './types.js';

/**
 * Job submission, dispatch, streaming, and accounting (Task 7).
 *
 * Invariants:
 * - prompt content is redacted and never persisted or logged;
 * - durable state lives in Postgres; Redis holds only leases/cancel flags;
 * - every terminal path releases the credit hold and leaves at least one
 *   `job_metrics` row;
 * - replans must use `attempt + 1` (Task 6 reservation idempotency is keyed by
 *   job/stage/attempt and is planId-blind).
 */

/** Plan Global Constraints: 30 s per stage; tests override via `deps`. */
export const STAGE_TIMEOUT_MS = 30_000;
export const MAX_REPLANS = 2;
export const CANCEL_POLL_MS = 500;
export const CREDIT_UNITS_PER_TOKEN = 1;
export const DEFAULT_MAX_OUTPUT_TOKENS = 512;
export const MAX_OUTPUT_TOKENS = 4_096;
export const MAX_MESSAGE_CHARS = 100_000;
export const JOB_DEADLINE_MS = 120_000;
export const DEFAULT_NEW_ACCOUNT_UNITS = 100_000;

/**
 * Pipeline-parallel stage budgets. Weight staging is multi-GB over volunteer
 * links, so a pipeline stage gets `base + per-GiB` instead of the flat 30 s
 * single-worker deadline (design: "Timeout budgets").
 */
export const PIPELINE_STAGE_BASE_MS = 60_000;
export const PIPELINE_STAGE_PER_GB_MS = 60_000;
export const PIPELINE_STAGE_BUDGET_FALLBACK_MS = 300_000;
const BYTES_PER_GIB = 1024 ** 3;

const ACTIVE_ASSIGNMENT_STATUSES = [
  'PENDING',
  'RESERVED',
  'ASSIGNED',
  'ACCEPTED',
  'READY',
  'RUNNING',
] as const;

const EXECUTABLE_ASSIGNMENT_STATUSES = [
  'ASSIGNED',
  'ACCEPTED',
  'READY',
] as const;

const ALLOWED_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  PENDING: ['RESERVED', 'FAILED', 'CANCELLED'],
  RESERVED: ['ASSIGNED', 'PENDING', 'FAILED', 'CANCELLED'],
  ASSIGNED: ['READY', 'PENDING', 'FAILED', 'CANCELLED'],
  READY: ['STREAMING', 'PENDING', 'FAILED', 'CANCELLED'],
  STREAMING: ['COMPLETED', 'PENDING', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

type JobRow = typeof inferenceJobs.$inferSelect;
type ModelRow = typeof models.$inferSelect;
type PlanRow = typeof executionPlans.$inferSelect;
type AccountRow = typeof creditAccounts.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface JobDeps {
  executor?: ExecutorPort;
  /** Test/host override; production uses the plan's 30 s per-stage timeout. */
  stageTimeoutMs?: number;
  /** Test override; production polls `job:cancel:{id}` every 500 ms. */
  cancelPollMs?: number;
  /**
   * Called for each generated token, in order, before it is committed to the
   * outcome. Task 8 uses this to write SSE chunks while accounting still runs
   * inside the jobs service.
   */
  onToken?: (chunk: TokenChunk) => void | Promise<void>;
  /**
   * Called after `submitJob` succeeds and before the first token. Task 8 uses
   * this to learn the job id early so a disconnected SSE client can cancel it.
   */
  onSubmitted?: (job: SubmittedJob) => void;
}

/**
 * A pre-built verification shadow job. The caller mints `jobId` so the prompt
 * hold (`job:prompt:{jobId}`) exists before dispatch; the prompt is used
 * verbatim (already built by the source submission) and no credits move.
 */
export interface PreparedJobInput {
  jobId: string;
  userId: string;
  modelId: string;
  /** Pinned source plan; the newest plan may have changed since the source job. */
  planId: string;
  prompt: string;
  maxOutputTokens: number;
  purpose: 'verification';
  verificationOfJobId: string;
  excludeWorkerIds: readonly string[];
  /** Optional backend matching for the shadow (R-C1-8); absent means no constraint. */
  requireBackend?: string;
  requireLlamacppBuild?: string;
}

interface PlanStage {
  stageIndex: number;
  requiredVramMb: number;
  requiredRamMb: number;
  /**
   * Pipeline-parallel passthrough fields. The contracts `PlanStageSchema` is a
   * passthrough object, so these arrive in `plan_json` unchanged. They are
   * optional: their absence keeps the single-worker path intact.
   */
  workerGroup?: string;
  backend?: string;
  llamacppBuild?: string;
  shardKey?: string;
  firstLayer?: number;
  lastLayer?: number;
}

function planRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A plan is pipeline-parallel when any stage declares the `front` worker
 * group. Tasks 2-4 use this exact predicate to branch accept/execution.
 */
export function isPipelinePlan(planJson: unknown): boolean {
  const plan = planRecord(planJson);
  const stages = plan?.stages;
  if (!Array.isArray(stages)) {
    return false;
  }
  return stages.some((raw) => planRecord(raw)?.workerGroup === 'front');
}

/**
 * Weight-scaled pipeline stage budget. Unknown (or zero) model bytes fall back
 * to a flat conservative budget rather than a too-short deadline.
 *
 * `stage` is part of the stable interface for a later per-stage refinement; the
 * current formula budgets the total staged bytes for every participant.
 */
export function stageBudgetMs(
  _stage: unknown,
  modelBytes: number | null | undefined,
): number {
  if (
    typeof modelBytes !== 'number' ||
    !Number.isFinite(modelBytes) ||
    modelBytes <= 0
  ) {
    return PIPELINE_STAGE_BUDGET_FALLBACK_MS;
  }
  return (
    PIPELINE_STAGE_BASE_MS +
    Math.ceil((modelBytes / BYTES_PER_GIB) * PIPELINE_STAGE_PER_GB_MS)
  );
}

interface JobContext {
  model: ModelRow;
  plan: PlanRow;
  stages: PlanStage[];
  requiredVramMb: number;
  requiredRamMb: number;
}

interface CreditHold {
  accountId: string;
  holdUnits: number;
}

export interface TransitionOptions {
  failureCode?: FailureCode;
  startedAt?: Date;
  completedAt?: Date;
  usageMetrics?: Record<string, unknown>;
}

class StageTimeoutError extends Error {
  constructor() {
    super('stage timed out');
    this.name = 'StageTimeoutError';
  }
}

class CancelledError extends Error {
  constructor() {
    super('job cancelled');
    this.name = 'CancelledError';
  }
}

function isTerminal(status: string): boolean {
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

function failureCodeForError(error: unknown): FailureCode {
  if (error instanceof JobError) {
    if (error.code === 'NO_CAPACITY') return 'NO_CAPACITY';
    if (error.code === 'STAGE_TIMEOUT') return 'STAGE_TIMEOUT';
    if (error.code === 'DEADLINE_EXCEEDED') return 'DEADLINE_EXCEEDED';
    if (error.code === 'CANCELLED') return 'CANCELLED';
  }
  return 'INTERNAL';
}

/** Whitespace/character estimate; never used for billing, only prechecks. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Renders the LFM3 ChatML prompt for `messages`. Thin delegate kept under the
 * historical name: `renderChatPrompt` redacts PII per message (single
 * redaction site), thinking-strips prior assistant turns, and appends the
 * assistant generation cue.
 */
export function buildPrompt(messages: readonly ChatMessage[]): string {
  return renderChatPrompt(messages);
}

/**
 * Validates chat input and returns the effective job purpose. Billing is a
 * pure function of purpose (`user` billable, `worker_chat` free), so a caller
 * that still sends the removed `billable` flag is rejected when it disagrees
 * rather than silently creating a free user job or a charged worker chat.
 */
function assertChatInput(input: ChatCompletionInput): 'user' | 'worker_chat' {
  if (
    !input ||
    typeof input.userId !== 'string' ||
    input.userId.trim().length === 0
  ) {
    throw new JobError(400, 'VALIDATION_FAILED', 'userId is required');
  }
  if (
    typeof input.model !== 'string' ||
    input.model.trim().length === 0 ||
    input.model.length > 200
  ) {
    throw new JobError(400, 'VALIDATION_FAILED', 'model is required');
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new JobError(400, 'VALIDATION_FAILED', 'messages are required');
  }
  if (input.messages.length > 64) {
    throw new JobError(400, 'VALIDATION_FAILED', 'too many messages');
  }
  for (const message of input.messages) {
    if (
      !message ||
      (message.role !== 'system' &&
        message.role !== 'user' &&
        message.role !== 'assistant') ||
      typeof message.content !== 'string' ||
      message.content.length === 0 ||
      message.content.length > MAX_MESSAGE_CHARS
    ) {
      throw new JobError(400, 'VALIDATION_FAILED', 'invalid message');
    }
  }
  if (input.maxTokens !== undefined) {
    if (
      !Number.isInteger(input.maxTokens) ||
      input.maxTokens < 1 ||
      input.maxTokens > MAX_OUTPUT_TOKENS
    ) {
      throw new JobError(400, 'VALIDATION_FAILED', 'invalid maxTokens');
    }
  }

  const purpose = input.purpose ?? 'user';
  if (purpose !== 'user' && purpose !== 'worker_chat') {
    throw new JobError(400, 'VALIDATION_FAILED', 'invalid purpose');
  }
  // Legacy callers may still supply the removed flag. Accept an agreeing value
  // (billing is still derived from purpose) and reject a divergence.
  const requestedBillable = (
    input as ChatCompletionInput & { billable?: unknown }
  ).billable;
  if (
    requestedBillable !== undefined &&
    requestedBillable !== (purpose === 'user')
  ) {
    throw new JobError(
      400,
      'VALIDATION_FAILED',
      'billable must match purpose',
    );
  }
  return purpose;
}

function optionalStageString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

/** Explicit `backend_capabilities` value; unadvertised means "no constraint". */
function advertisedString(
  capabilities: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  const value = capabilities?.[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function optionalLayer(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function parsePlanStages(plan: PlanRow): PlanStage[] {
  const planJson = plan.planJson as Record<string, unknown> | null;
  const rawStages = planJson?.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new JobError(400, 'VALIDATION_FAILED', 'execution plan has no stages');
  }

  const seen = new Set<number>();
  const stages: PlanStage[] = [];
  for (const raw of rawStages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new JobError(400, 'VALIDATION_FAILED', 'invalid plan stage');
    }
    const record = raw as Record<string, unknown>;
    const stageIndex = record.stageIndex;
    if (
      typeof stageIndex !== 'number' ||
      !Number.isInteger(stageIndex) ||
      stageIndex < 0 ||
      seen.has(stageIndex)
    ) {
      throw new JobError(400, 'VALIDATION_FAILED', 'invalid plan stage index');
    }
    seen.add(stageIndex);
    const vram = record.requiredVramMb;
    const ram = record.requiredRamMb;
    const workerGroup = optionalStageString(record, 'workerGroup');
    const backend = optionalStageString(record, 'backend');
    const llamacppBuild = optionalStageString(record, 'llamacppBuild');
    const shardKey = optionalStageString(record, 'shardKey');
    const firstLayer = optionalLayer(record, 'firstLayer');
    const lastLayer = optionalLayer(record, 'lastLayer');
    stages.push({
      stageIndex,
      requiredVramMb:
        typeof vram === 'number' && Number.isFinite(vram) && vram >= 0
          ? vram
          : 0,
      requiredRamMb:
        typeof ram === 'number' && Number.isFinite(ram) && ram >= 0 ? ram : 0,
      // Pipeline passthrough fields; absent keeps a single-worker stage shape.
      ...(workerGroup === undefined ? {} : { workerGroup }),
      ...(backend === undefined ? {} : { backend }),
      ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
      ...(shardKey === undefined ? {} : { shardKey }),
      ...(firstLayer === undefined ? {} : { firstLayer }),
      ...(lastLayer === undefined ? {} : { lastLayer }),
    });
  }

  return stages.sort((left, right) => left.stageIndex - right.stageIndex);
}

function contextFrom(model: ModelRow, plan: PlanRow): JobContext {
  const stages = parsePlanStages(plan);
  return {
    model,
    plan,
    stages,
    requiredVramMb: Math.max(0, ...stages.map((stage) => stage.requiredVramMb)),
    requiredRamMb: Math.max(0, ...stages.map((stage) => stage.requiredRamMb)),
  };
}

/**
 * Public model references accept either `modelKey` (`m27`) or the
 * revision-qualified `modelKey/revision` form (`m27/r1`). An exact key match
 * wins, so a model key containing a slash is never accidentally re-parsed.
 */
async function findActiveModel(
  reference: string,
): Promise<ModelRow | undefined> {
  const [exact] = await db
    .select()
    .from(models)
    .where(and(eq(models.modelKey, reference), eq(models.status, 'active')))
    .orderBy(desc(models.createdAt))
    .limit(1);
  if (exact) {
    return exact;
  }

  const slash = reference.lastIndexOf('/');
  if (slash <= 0 || slash === reference.length - 1) {
    return undefined;
  }
  const [qualified] = await db
    .select()
    .from(models)
    .where(
      and(
        eq(models.modelKey, reference.slice(0, slash)),
        eq(models.revision, reference.slice(slash + 1)),
        eq(models.status, 'active'),
      ),
    )
    .orderBy(desc(models.createdAt))
    .limit(1);
  return qualified;
}

async function loadJobContextForModel(
  modelReference: string,
): Promise<JobContext> {
  const model = await findActiveModel(modelReference);
  if (!model) {
    throw new JobError(400, 'VALIDATION_FAILED', 'unknown model');
  }

  const [plan] = await db
    .select()
    .from(executionPlans)
    .where(eq(executionPlans.modelId, model.id))
    .orderBy(desc(executionPlans.createdAt))
    .limit(1);
  if (!plan) {
    throw new JobError(400, 'VALIDATION_FAILED', 'model has no execution plan');
  }
  return contextFrom(model, plan);
}

async function loadJobContextForJob(job: JobRow): Promise<JobContext> {
  const [model] = await db
    .select()
    .from(models)
    .where(eq(models.id, job.modelId))
    .limit(1);
  if (!model) {
    throw new JobError(500, 'INTERNAL', 'job model is missing');
  }

  const [existingAssignment] = await db
    .select({ executionPlanId: jobAssignments.executionPlanId })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, job.id))
    .limit(1);

  const [plan] = existingAssignment
    ? await db
        .select()
        .from(executionPlans)
        .where(eq(executionPlans.id, existingAssignment.executionPlanId))
        .limit(1)
    : await db
        .select()
        .from(executionPlans)
        .where(eq(executionPlans.modelId, model.id))
        .orderBy(desc(executionPlans.createdAt))
        .limit(1);

  if (!plan) {
    throw new JobError(500, 'INTERNAL', 'job execution plan is missing');
  }
  return contextFrom(model, plan);
}

/**
 * Builds the execution context from the exact plan a prepared job was
 * submitted against. A missing model/plan or a plan that belongs to another
 * model is a server-side integrity failure, not a client error.
 */
async function loadJobContextForPlan(
  modelId: string,
  planId: string,
): Promise<JobContext> {
  const [model] = await db
    .select()
    .from(models)
    .where(eq(models.id, modelId))
    .limit(1);
  if (!model) {
    throw new JobError(500, 'INTERNAL', 'job model is missing');
  }

  const [plan] = await db
    .select()
    .from(executionPlans)
    .where(
      and(eq(executionPlans.id, planId), eq(executionPlans.modelId, modelId)),
    )
    .limit(1);
  if (!plan) {
    throw new JobError(500, 'INTERNAL', 'job execution plan is missing');
  }
  return contextFrom(model, plan);
}

async function loadJob(jobId: string): Promise<JobRow> {
  const [job] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  if (!job) {
    throw new JobError(404, 'JOB_NOT_FOUND', 'job not found');
  }
  return job;
}

async function currentAttempt(jobId: string): Promise<number> {
  const [row] = await db
    .select({ attempt: jobAssignments.attempt })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId))
    .orderBy(desc(jobAssignments.attempt))
    .limit(1);
  return row?.attempt ?? -1;
}

/**
 * Transactional, idempotent state transition. Repeating the current state is a
 * no-op (duplicate stage results are ignored); illegal edges throw.
 */
export async function transitionJob(
  jobId: string,
  to: JobStatus,
  options: TransitionOptions = {},
): Promise<JobRow> {
  if (!(FAILURE_CODES as readonly string[]).includes(options.failureCode ?? 'INTERNAL')) {
    throw new JobError(400, 'VALIDATION_FAILED', 'invalid failure code');
  }

  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(inferenceJobs)
      .where(eq(inferenceJobs.id, jobId))
      .for('update');
    if (!current) {
      throw new JobError(404, 'JOB_NOT_FOUND', 'job not found');
    }

    if (current.status === to) {
      return current;
    }

    const allowed = ALLOWED_TRANSITIONS[current.status as JobStatus];
    if (!allowed || !allowed.includes(to)) {
      throw new JobError(
        409,
        'INVALID_TRANSITION',
        `cannot transition ${current.status} -> ${to}`,
      );
    }

    const now = new Date();
    const terminal = to === 'COMPLETED' || to === 'FAILED' || to === 'CANCELLED';
    const [updated] = await tx
      .update(inferenceJobs)
      .set({
        status: to,
        ...(options.failureCode === undefined
          ? {}
          : { failureCode: options.failureCode }),
        ...(options.startedAt === undefined
          ? {}
          : { startedAt: options.startedAt }),
        ...(options.usageMetrics === undefined
          ? {}
          : { usageMetrics: options.usageMetrics }),
        ...(terminal
          ? { completedAt: options.completedAt ?? now }
          : {}),
      })
      .where(eq(inferenceJobs.id, jobId))
      .returning();

    if (!updated) {
      throw new JobError(500, 'INTERNAL', 'failed to update job');
    }
    return updated;
  });
}

async function ensureCreditAccount(
  tx: Transaction,
  userId: string,
): Promise<AccountRow> {
  const [existing] = await tx
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'user'),
        eq(creditAccounts.ownerId, userId),
      ),
    )
    .for('update');
  if (existing) {
    return existing;
  }

  const accountId = randomUUID();
  const [created] = await tx
    .insert(creditAccounts)
    .values({
      id: accountId,
      ownerType: 'user',
      ownerId: userId,
      availableUnits: DEFAULT_NEW_ACCOUNT_UNITS,
      reservedUnits: 0,
    })
    .onConflictDoNothing({
      target: [creditAccounts.ownerType, creditAccounts.ownerId],
    })
    .returning();

  if (created) {
    await tx
      .insert(creditTransactions)
      .values({
        accountId: created.id,
        transactionType: 'GRANT',
        amountUnits: DEFAULT_NEW_ACCOUNT_UNITS,
        referenceType: 'account',
        referenceId: created.id,
        idempotencyKey: `grant:${created.id}`,
      })
      .onConflictDoNothing({
        target: creditTransactions.idempotencyKey,
      });
    return created;
  }

  // A concurrent request created the account; lock and read it.
  const [raced] = await tx
    .select()
    .from(creditAccounts)
    .where(
      and(
        eq(creditAccounts.ownerType, 'user'),
        eq(creditAccounts.ownerId, userId),
      ),
    )
    .for('update');
  if (!raced) {
    throw new JobError(500, 'INTERNAL', 'failed to create credit account');
  }
  return raced;
}

async function reserveHold(
  tx: Transaction,
  userId: string,
  jobId: string,
  units: number,
): Promise<CreditHold> {
  const [existingHold] = await tx
    .select()
    .from(creditTransactions)
    .where(eq(creditTransactions.idempotencyKey, `hold:${jobId}`))
    .limit(1);
  if (existingHold) {
    return {
      accountId: existingHold.accountId,
      holdUnits: Math.abs(Number(existingHold.amountUnits)),
    };
  }

  const account = await ensureCreditAccount(tx, userId);
  const available = Number(account.availableUnits) - Number(account.reservedUnits);
  if (available < units) {
    throw new JobError(402, 'INSUFFICIENT_CREDITS', 'insufficient credits');
  }

  await tx
    .update(creditAccounts)
    .set({
      reservedUnits: sql`${creditAccounts.reservedUnits} + ${units}`,
      updatedAt: new Date(),
    })
    .where(eq(creditAccounts.id, account.id));

  await tx
    .insert(creditTransactions)
    .values({
      accountId: account.id,
      transactionType: 'HOLD',
      amountUnits: -units,
      referenceType: 'job',
      referenceId: jobId,
      idempotencyKey: `hold:${jobId}`,
    })
    .onConflictDoNothing({
      target: creditTransactions.idempotencyKey,
    });

  return { accountId: account.id, holdUnits: units };
}

/**
 * Sum of the model's manifest shard sizes. Any unknown/negative shard size
 * makes the total unknown (fall back to the conservative stage budget) rather
 * than under-budgeting the deadline.
 */
async function loadModelBytes(modelId: string): Promise<number | null> {
  const rows = await db
    .select({ sizeBytes: modelShards.sizeBytes })
    .from(modelShards)
    .where(eq(modelShards.modelId, modelId));
  if (rows.length === 0) {
    return null;
  }
  let total = 0;
  for (const row of rows) {
    if (
      row.sizeBytes === null ||
      !Number.isFinite(row.sizeBytes) ||
      row.sizeBytes < 0
    ) {
      return null;
    }
    total += row.sizeBytes;
  }
  return total > 0 ? total : null;
}

/**
 * Single-worker jobs return `undefined` so `createPendingJob` keeps its exact
 * original `now + JOB_DEADLINE_MS` placement. Pipeline jobs add the staged
 * weight budget so load time is not counted against the flat deadline.
 */
async function deadlineFor(context: JobContext): Promise<Date | undefined> {
  if (!isPipelinePlan(context.plan.planJson)) {
    return undefined;
  }
  const modelBytes = await loadModelBytes(context.model.id);
  const stageBudget = Math.max(
    0,
    ...context.stages.map((stage) => stageBudgetMs(stage, modelBytes)),
  );
  return new Date(Date.now() + stageBudget + JOB_DEADLINE_MS);
}

/**
 * Credit hold for a job, derived only from purpose and token bounds. A user
 * job always holds; a worker chat job never does.
 */
function holdUnitsFor(
  purpose: 'user' | 'worker_chat',
  inputTokens: number,
  maxTokens: number,
): number {
  return purpose === 'user'
    ? creditUnitsForTokens(inputTokens + maxTokens)
    : 0;
}

async function createPendingJob(params: {
  jobId: string;
  userId: string;
  modelId: string;
  inputTokens: number;
  maxTokens: number;
  purpose: 'user' | 'worker_chat';
  /** Pipeline override; absent keeps the flat 120 s single-worker deadline. */
  deadlineAt?: Date;
  /**
   * Resolved sampling to persist inside `usageMetrics` so `acceptAssignment`
   * can forward per-request overrides to the executing worker. Optional so
   * internal callers that don't resolve sampling still work (defaults are
   * stashed instead).
   */
  sampling?: ResolvedSampling;
}): Promise<CreditHold | null> {
  const holdUnits = holdUnitsFor(
    params.purpose,
    params.inputTokens,
    params.maxTokens,
  );
  return db.transaction(async (tx) => {
    // Billing is derived from purpose, never from a caller-supplied flag: a
    // worker chat request can never reserve a hold and a user request always
    // does.
    const hold =
      params.purpose === 'user'
        ? await reserveHold(tx, params.userId, params.jobId, holdUnits)
        : null;
    await tx.insert(inferenceJobs).values({
      id: params.jobId,
      userId: params.userId,
      modelId: params.modelId,
      status: 'PENDING',
      priority: 0,
      maxInputTokens: params.inputTokens,
      maxOutputTokens: params.maxTokens,
      deadlineAt: params.deadlineAt ?? new Date(Date.now() + JOB_DEADLINE_MS),
      usageMetrics: {
        inputTokens: params.inputTokens,
        outputTokens: 0,
        holdUnits,
        sampling: params.sampling ?? resolveSampling(),
      },
      purpose: params.purpose,
    });
    return hold;
  });
}

function creditUnitsForTokens(tokens: number): number {
  return Math.floor(tokens * CREDIT_UNITS_PER_TOKEN);
}

/**
 * Applies usage and releases the hold in one transaction. Idempotent per job:
 * `usage:{jobId}` and `hold-release:{jobId}` are unique ledger keys.
 * `usageUnits = null` releases without charging (failure/cancel).
 */
async function settleCredits(
  jobId: string,
  usageUnits: number | null,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [hold] = await tx
      .select()
      .from(creditTransactions)
      .where(eq(creditTransactions.idempotencyKey, `hold:${jobId}`))
      .limit(1);
    if (!hold) {
      return;
    }

    const [existingRelease] = await tx
      .select({ id: creditTransactions.id })
      .from(creditTransactions)
      .where(eq(creditTransactions.idempotencyKey, `hold-release:${jobId}`))
      .limit(1);
    if (existingRelease) {
      return;
    }

    const holdUnits = Math.abs(Number(hold.amountUnits));
    if (usageUnits !== null && usageUnits > 0) {
      const [usage] = await tx
        .insert(creditTransactions)
        .values({
          accountId: hold.accountId,
          transactionType: 'USAGE',
          amountUnits: -usageUnits,
          referenceType: 'job',
          referenceId: jobId,
          idempotencyKey: `usage:${jobId}`,
        })
        .onConflictDoNothing({
          target: creditTransactions.idempotencyKey,
        })
        .returning({ id: creditTransactions.id });
      if (usage) {
        await tx
          .update(creditAccounts)
          .set({
            availableUnits: sql`${creditAccounts.availableUnits} - ${usageUnits}`,
            updatedAt: new Date(),
          })
          .where(eq(creditAccounts.id, hold.accountId));
      }
    }

    const [release] = await tx
      .insert(creditTransactions)
      .values({
        accountId: hold.accountId,
        transactionType: 'HOLD_RELEASE',
        amountUnits: holdUnits,
        referenceType: 'job',
        referenceId: jobId,
        idempotencyKey: `hold-release:${jobId}`,
      })
      .onConflictDoNothing({
        target: creditTransactions.idempotencyKey,
      })
      .returning({ id: creditTransactions.id });

    if (release) {
      await tx
        .update(creditAccounts)
        .set({
          reservedUnits: sql`GREATEST(${creditAccounts.reservedUnits} - ${holdUnits}, 0)`,
          updatedAt: new Date(),
        })
        .where(eq(creditAccounts.id, hold.accountId));
    }
  });
}

async function clearLeases(jobId: string): Promise<void> {
  try {
    const rows = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(eq(jobAssignments.jobId, jobId));
    if (rows.length === 0) {
      return;
    }
    const redis = await getRedis();
    await Promise.all(
      rows.map((row) =>
        redis.del(leaseKey(row.id)).catch(() => undefined),
      ),
    );
  } catch {
    // Leases are ephemeral and expire after 30 s; never fail a job on Redis.
  }
}

async function clearCancel(jobId: string): Promise<void> {
  try {
    const redis = await getRedis();
    await redis.del(cancelKey(jobId));
  } catch {
    // Best effort, as required by the brief.
  }
}

async function closeAssignments(
  jobId: string,
  options: {
    status?: 'RELEASED' | 'FAILED';
    failureCode?: string;
    primaryId?: string;
    primaryStatus?: 'RELEASED' | 'FAILED';
    primaryFailureCode?: string;
  } = {},
): Promise<void> {
  const rows = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.jobId, jobId),
        inArray(jobAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
      ),
    );

  const primary = options.primaryId
    ? rows.filter((row) => row.id === options.primaryId)
    : [];
  const rest = rows.filter(
    (row) => !options.primaryId || row.id !== options.primaryId,
  );

  const status = options.status ?? 'RELEASED';
  if (rest.length > 0) {
    await db
      .update(jobAssignments)
      .set({
        status,
        failureCode: options.failureCode ?? null,
        releasedAt: new Date(),
      })
      .where(
        inArray(
          jobAssignments.id,
          rest.map((row) => row.id),
        ),
      );
  }

  if (primary.length > 0) {
    await db
      .update(jobAssignments)
      .set({
        status: options.primaryStatus ?? 'FAILED',
        failureCode:
          options.primaryFailureCode ?? options.failureCode ?? null,
        releasedAt: new Date(),
      })
      .where(
        inArray(
          jobAssignments.id,
          primary.map((row) => row.id),
        ),
      );
  }

  if (rows.length > 0) {
    try {
      const redis = await getRedis();
      await Promise.all(
        rows.map((row) =>
          redis.del(leaseKey(row.id)).catch(() => undefined),
        ),
      );
    } catch {
      // Expiry handles it.
    }
  }
}

async function recordJobMetrics(
  jobId: string,
  entries: Array<{
    name: string;
    value: number;
    unit?: string;
    assignmentId?: string | null;
  }>,
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  await db.insert(jobMetrics).values(
    entries.map((entry) => ({
      jobId,
      assignmentId: entry.assignmentId ?? null,
      metricName: entry.name,
      metricValue: entry.value,
      unit: entry.unit ?? null,
    })),
  );
}

function durationMs(job: JobRow): number {
  return Math.max(0, Date.now() - job.createdAt.getTime());
}

/**
 * Elapsed time from request acceptance to the first emitted token. The spec
 * defines p50 TTFT from request acceptance, so queue and scheduling time count;
 * `startedAt` is set only at STREAMING and would understate the wait. Negative
 * values (clock adjustment or a resumed job) clamp to zero so the public p50
 * never reports nonsense.
 */
export function timeToFirstTokenMs(
  acceptedAtMs: number,
  firstTokenAtMs: number,
): number {
  return Math.max(0, firstTokenAtMs - acceptedAtMs);
}

async function finalizeFailure(
  jobId: string,
  failureCode: FailureCode,
  options: {
    assignmentId?: string;
    assignmentStatus?: 'FAILED' | 'RELEASED';
  } = {},
): Promise<JobRow | null> {
  const [job] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  if (!job || isTerminal(job.status)) {
    return job ?? null;
  }

  await closeAssignments(jobId, {
    status: 'RELEASED',
    failureCode,
    ...(options.assignmentId === undefined
      ? {}
      : {
          primaryId: options.assignmentId,
          primaryStatus: options.assignmentStatus ?? 'FAILED',
        }),
  });
  const updated = await transitionJob(jobId, 'FAILED', { failureCode });
  await settleCredits(jobId, null);
  await recordJobMetrics(jobId, [
    {
      name: 'job_duration_ms',
      value: durationMs(job),
      unit: 'ms',
    },
  ]);
  await clearLeases(jobId);
  await clearCancel(jobId);
  return updated;
}

async function finalizeCancel(jobId: string): Promise<JobRow | null> {
  const [job] = await db
    .select()
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, jobId))
    .limit(1);
  if (!job || isTerminal(job.status)) {
    return job ?? null;
  }

  await closeAssignments(jobId, {
    status: 'RELEASED',
    failureCode: 'CANCELLED',
  });
  const updated = await transitionJob(jobId, 'CANCELLED', {
    failureCode: 'CANCELLED',
  });
  await settleCredits(jobId, null);
  await recordJobMetrics(jobId, [
    {
      name: 'job_duration_ms',
      value: durationMs(job),
      unit: 'ms',
    },
  ]);
  await clearLeases(jobId);
  await clearCancel(jobId);
  return updated;
}

async function busyWorkerIds(workerIds: string[]): Promise<Set<string>> {
  if (workerIds.length === 0) {
    return new Set();
  }
  const now = new Date();
  const rows = await db
    .select({ workerId: jobAssignments.workerId })
    .from(jobAssignments)
    .where(
      and(
        inArray(jobAssignments.workerId, workerIds),
        inArray(jobAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
        or(
          isNull(jobAssignments.leaseExpiresAt),
          gt(jobAssignments.leaseExpiresAt, now),
        ),
      ),
    );
  return new Set(rows.map((row) => row.workerId));
}

interface Scheduled {
  assignments: AssignmentRow[];
  taskTokens: ReadonlyMap<string, string>;
}

/**
 * Durable eligibility constraints for a dispatch. `excludeWorkerIds` keeps
 * specific workers out of both candidate pools; the optional backend/build
 * fields pin the shadow to the source worker's advertised runtime (R-C1-8).
 * Absent fields mean "no constraint".
 */
interface DispatchOptions {
  excludeWorkerIds?: readonly string[];
  requireBackend?: string;
  requireLlamacppBuild?: string;
}

/**
 * Combines a plan stage's declared role/backend/build with the dispatch
 * constraints. A verification shadow only runs on the same backend/build as
 * the source worker, so contradictory constraints fail closed (no candidates).
 */
function stageRequirementFor(
  stage: PlanStage,
  options: DispatchOptions,
): StageRequirements | null {
  const stageBackend = stage.backend ?? '';
  if (
    options.requireBackend !== undefined &&
    stageBackend.length > 0 &&
    options.requireBackend !== stageBackend
  ) {
    return null;
  }
  if (
    options.requireLlamacppBuild !== undefined &&
    stage.llamacppBuild !== undefined &&
    options.requireLlamacppBuild !== stage.llamacppBuild
  ) {
    return null;
  }
  const backend =
    stageBackend.length > 0 ? stageBackend : (options.requireBackend ?? '');
  const llamacppBuild =
    stage.llamacppBuild ?? options.requireLlamacppBuild;
  return {
    workerGroup: stage.workerGroup ?? '',
    backend,
    ...(llamacppBuild === undefined ? {} : { llamacppBuild }),
    requiredVramMb: stage.requiredVramMb,
    requiredRamMb: stage.requiredRamMb,
  };
}

/**
 * One distinct, role-compatible, currently-idle worker per pipeline stage, in
 * `stageIndex` order. Any stage without a candidate fails the whole request
 * with `503 NO_CAPACITY` naming the stage's role (fail closed; no queueing and
 * no fallback to a single-worker assignment).
 */
async function choosePipelineWorkers(
  context: JobContext,
  options: DispatchOptions = {},
): Promise<string[]> {
  const chosen: string[] = [];
  const chosenIds = new Set<string>();

  for (const stage of context.stages) {
    const requirement = stageRequirementFor(stage, options);
    let candidates: WorkerRow[];
    if (requirement === null) {
      candidates = [];
    } else {
      try {
        candidates = await stageEligibleWorkers(
          requirement,
          context.model.modelKey,
          options.excludeWorkerIds,
        );
      } catch (error) {
        throw new JobError(
          503,
          'SCHEDULER_UNAVAILABLE',
          error instanceof Error ? error.message : 'scheduler unavailable',
        );
      }
    }

    const busy = await busyWorkerIds(
      candidates.map((candidate) => candidate.workerId),
    );
    const selected = candidates.find(
      (candidate) =>
        !busy.has(candidate.workerId) && !chosenIds.has(candidate.workerId),
    );
    if (!selected) {
      const role = stage.workerGroup ?? 'unknown';
      throw new JobError(
        503,
        'NO_CAPACITY',
        `no eligible ${role} workers for pipeline stage ${stage.stageIndex}`,
      );
    }
    chosen.push(selected.workerId);
    chosenIds.add(selected.workerId);
  }

  return chosen;
}

async function scheduleAndReserve(
  jobId: string,
  context: JobContext,
  attempt: number,
  options: DispatchOptions = {},
): Promise<Scheduled> {
  const pipeline = isPipelinePlan(context.plan.planJson);

  let chosenWorkerIds: string[];
  if (pipeline) {
    chosenWorkerIds = await choosePipelineWorkers(context, options);
  } else {
    let eligible: WorkerRow[];
    try {
      eligible = await findEligibleWorkers(
        {
          modelKey: context.model.modelKey,
          requireVramMb: context.requiredVramMb,
          requireRamMb: context.requiredRamMb,
          ...(options.requireBackend === undefined
            ? {}
            : { requireBackend: options.requireBackend }),
          ...(options.requireLlamacppBuild === undefined
            ? {}
            : { requireLlamacppBuild: options.requireLlamacppBuild }),
        },
        options.excludeWorkerIds,
      );
    } catch (error) {
      throw new JobError(
        503,
        'SCHEDULER_UNAVAILABLE',
        error instanceof Error ? error.message : 'scheduler unavailable',
      );
    }

    const busy = await busyWorkerIds(
      eligible.map((worker) => worker.workerId),
    );
    const available = eligible.filter(
      (worker) => !busy.has(worker.workerId),
    );
    if (available.length < context.stages.length) {
      throw new JobError(503, 'NO_CAPACITY', 'no eligible workers');
    }

    // Deterministic eligibility order (worker UUID ascending) and one distinct
    // worker per stage: one active assignment per worker is the MVP policy.
    chosenWorkerIds = available
      .slice(0, context.stages.length)
      .map((worker) => worker.workerId);
  }

  const stages: ReserveStage[] = context.stages.map((stage) => ({
    stageIndex: stage.stageIndex,
  }));

  let rows: AssignmentRow[];
  try {
    rows = await reservePlan(
      jobId,
      context.plan.id,
      stages,
      chosenWorkerIds,
      { attempt },
    );
  } catch (error) {
    if (error instanceof ReservationError) {
      if (
        error.code === 'LEASE_UNAVAILABLE' ||
        error.code === 'RESERVATION_INCOMPLETE'
      ) {
        throw new JobError(503, 'NO_CAPACITY', error.message);
      }
      throw new JobError(500, 'INTERNAL', error.message);
    }
    throw error;
  }

  await transitionJob(jobId, 'RESERVED');

  const taskTokens = new Map<string, string>();
  for (const row of rows) {
    taskTokens.set(
      row.id,
      await mintTaskToken(jobId, context.plan.id, row.stageIndex),
    );
  }
  if (rows.length > 0) {
    await db
      .update(jobAssignments)
      .set({ status: 'ASSIGNED' })
      .where(
        inArray(
          jobAssignments.id,
          rows.map((row) => row.id),
        ),
      );
  }
  await transitionJob(jobId, 'ASSIGNED');

  if (rows.length > 0) {
    await db
      .update(jobAssignments)
      .set({ status: 'READY', acceptedAt: new Date() })
      .where(
        inArray(
          jobAssignments.id,
          rows.map((row) => row.id),
        ),
      );
  }
  await transitionJob(jobId, 'READY');

  const updatedRows = await db
    .select()
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, jobId))
    .orderBy(jobAssignments.stageIndex);
  const attemptRows = updatedRows.filter((row) => row.attempt === attempt);

  return { assignments: attemptRows, taskTokens };
}

/**
 * Scheduler seam used by job submission, replans, and verification shadow jobs.
 * `excludeWorkerIds` keeps specific workers out of both the single-worker and
 * pipeline candidate pools (verification never re-dispatches to its target);
 * `requireBackend`/`requireLlamacppBuild` pin the shadow to the source
 * worker's advertised runtime.
 */
export async function dispatchJob(
  jobId: string,
  context: JobContext,
  attempt: number,
  options: DispatchOptions = {},
): Promise<Scheduled> {
  try {
    return await scheduleAndReserve(jobId, context, attempt, options);
  } catch (error) {
    await finalizeFailure(jobId, failureCodeForError(error));
    throw error;
  }
}

/**
 * Validates, redacts, reserves credits, creates a PENDING job, schedules it,
 * reserves assignments (attempt 0), mints one task JWT per assignment, and
 * leaves the job READY for execution.
 */
export async function submitJob(
  input: ChatCompletionInput,
  _deps: JobDeps = {},
): Promise<SubmittedJob> {
  const purpose = assertChatInput(input);
  const context = await loadJobContextForModel(input.model);
  const prompt = buildPrompt(input.messages);
  // Sampling is clamped silently here (never rejected on the public API) and
  // always materialized on the submitted job for the worker accept path.
  const sampling = resolveSampling(input.sampling);
  const inputTokens = estimateTokens(prompt);
  const maxTokens = input.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  // Central billing invariant: only user-submitted jobs move credits.
  const holdUnits = holdUnitsFor(purpose, inputTokens, maxTokens);
  const jobId = randomUUID();
  const deadlineAt = await deadlineFor(context);

  try {
    await createPendingJob({
      jobId,
      userId: input.userId,
      modelId: context.model.id,
      inputTokens,
      maxTokens,
      purpose,
      deadlineAt,
      sampling,
    });

    const scheduled = await dispatchJob(jobId, context, 0);
    return {
      jobId,
      userId: input.userId,
      modelId: context.model.id,
      modelKey: context.model.modelKey,
      planId: context.plan.id,
      prompt,
      sampling,
      inputTokens,
      holdUnits,
      attempt: 0,
      assignments: scheduled.assignments,
      taskTokens: scheduled.taskTokens,
    };
  } catch (error) {
    // If the job row exists, fail it durably; errors before the transaction
    // committed (validation, credits) have nothing to clean up.
    try {
      await finalizeFailure(jobId, failureCodeForError(error));
    } catch {
      // Preserve the original failure; the job may not exist yet.
    }
    throw error;
  }
}

/**
 * Submission path for verification shadow jobs. The caller mints `jobId` so the
 * prompt hold can exist before dispatch; no credit account, hold, or settlement
 * is touched (`holdUnits: 0`). The context is pinned to the source plan, and
 * the prompt is returned verbatim (it was already built and redacted when the
 * source job was submitted).
 */
export async function submitPreparedJob(
  input: PreparedJobInput,
): Promise<SubmittedJob> {
  const context = await loadJobContextForPlan(input.modelId, input.planId);
  const inputTokens = estimateTokens(input.prompt);
  // Single-worker plans get the same flat deadline as `createPendingJob`;
  // pipeline plans keep their weight-scaled extra budget.
  const deadlineAt =
    (await deadlineFor(context)) ?? new Date(Date.now() + JOB_DEADLINE_MS);

  try {
    await db.insert(inferenceJobs).values({
      id: input.jobId,
      userId: input.userId,
      modelId: context.model.id,
      status: 'PENDING',
      priority: 0,
      maxInputTokens: inputTokens,
      maxOutputTokens: input.maxOutputTokens,
      deadlineAt,
      usageMetrics: {
        inputTokens,
        outputTokens: 0,
        // Shadows have no per-request override; stash the resolved defaults
        // so an accept can forward the same always-present shape.
        sampling: resolveSampling(),
      },
      purpose: input.purpose,
      verificationOfJobId: input.verificationOfJobId,
    });

    const scheduled = await dispatchJob(input.jobId, context, 0, {
      excludeWorkerIds: input.excludeWorkerIds,
      ...(input.requireBackend === undefined
        ? {}
        : { requireBackend: input.requireBackend }),
      ...(input.requireLlamacppBuild === undefined
        ? {}
        : { requireLlamacppBuild: input.requireLlamacppBuild }),
    });

    return {
      jobId: input.jobId,
      userId: input.userId,
      modelId: context.model.id,
      modelKey: context.model.modelKey,
      planId: context.plan.id,
      prompt: input.prompt,
      // Verification shadows reuse the source prompt verbatim; they carry the
      // resolved defaults so `SubmittedJob.sampling` stays always-present.
      sampling: resolveSampling(),
      inputTokens,
      holdUnits: 0,
      attempt: 0,
      assignments: scheduled.assignments,
      taskTokens: scheduled.taskTokens,
    };
  } catch (error) {
    // Same cleanup contract as `submitJob`: a job row may already exist, while
    // pre-insert failures are harmless to finalize again.
    try {
      await finalizeFailure(input.jobId, failureCodeForError(error));
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

/**
 * Replan guard for verification shadows (R-C1-9). A shadow replan must keep
 * excluding the source job's workers and keep matching the source worker's
 * latest advertised backend/build; any other job returns no constraints so
 * normal replans behave exactly as before.
 */
export async function verificationGuardFor(jobId: string): Promise<{
  excludeWorkerIds: string[];
  requireBackend?: string;
  requireLlamacppBuild?: string;
}> {
  const job = await loadJob(jobId);
  if (job.purpose !== 'verification' || job.verificationOfJobId === null) {
    return { excludeWorkerIds: [] };
  }

  const sourceAssignments = await db
    .select({ workerId: jobAssignments.workerId })
    .from(jobAssignments)
    .where(eq(jobAssignments.jobId, job.verificationOfJobId))
    .orderBy(desc(jobAssignments.attempt), jobAssignments.stageIndex);
  const excludeWorkerIds = [
    ...new Set(sourceAssignments.map((row) => row.workerId)),
  ];

  // The latest attempt's first stage is the source worker that produced the
  // output being verified (C1 samples only single-stage jobs).
  const sourceWorkerId = sourceAssignments[0]?.workerId;
  if (sourceWorkerId === undefined) {
    return { excludeWorkerIds };
  }

  const [profile] = await db
    .select({ backendCapabilities: hardwareProfiles.backendCapabilities })
    .from(hardwareProfiles)
    .where(eq(hardwareProfiles.workerId, sourceWorkerId))
    .orderBy(desc(hardwareProfiles.observedAt))
    .limit(1);
  const capabilities = profile?.backendCapabilities ?? null;
  const requireBackend = advertisedString(capabilities, 'backend');
  const requireLlamacppBuild = advertisedString(
    capabilities,
    'llamacppBuild',
  );
  return {
    excludeWorkerIds,
    ...(requireBackend === undefined ? {} : { requireBackend }),
    ...(requireLlamacppBuild === undefined ? {} : { requireLlamacppBuild }),
  };
}

function nextWithinDeadline(
  iterator: AsyncIterator<TokenChunk>,
  remainingMs: number,
  controller: AbortController,
): Promise<IteratorResult<TokenChunk>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        controller.abort();
        reject(new StageTimeoutError());
      },
      Math.max(1, remainingMs),
    );
    iterator.next().then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface PreparedExecution {
  submitted: SubmittedJob;
  /**
   * Pipeline jobs only. The front row is the sole source of worker tokens; RPC
   * rows host layers and never own a token stream (Task 2 accepts them without
   * one). Absent for single-worker plans, which keep the per-row loop.
   */
  pipeline?: {
    front: AssignmentRow;
    rpc: AssignmentRow[];
    /** Weight-scaled front stage budget (design: "Timeout budgets"). */
    frontBudgetMs: number;
  };
}

/**
 * If a worker rejected an assignment between `submitJob` and `executeJob`,
 * replan once before streaming. This keeps the brief's
 * "worker reject -> released + replan" rule true even when the caller simply
 * resumes execution instead of explicitly invoking the replan helper.
 *
 * For pipeline plans this also partitions the current attempt's rows by the
 * role declared on their plan stage. Exactly one `front` row is required
 * (Task 5's seed authors exactly one); anything else is a broken plan and
 * fails closed with `JobError(500, 'INTERNAL')`.
 */
async function prepareExecution(
  submitted: SubmittedJob,
): Promise<PreparedExecution> {
  const rows = await db
    .select()
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.jobId, submitted.jobId),
        eq(jobAssignments.attempt, submitted.attempt),
      ),
    )
    .orderBy(jobAssignments.stageIndex);
  if (rows.length === 0) {
    throw new JobError(500, 'INTERNAL', 'job has no assignments');
  }

  let current = submitted;
  const stale = rows.find(
    (row) =>
      !(EXECUTABLE_ASSIGNMENT_STATUSES as readonly string[]).includes(
        row.status,
      ),
  );
  if (stale) {
    if (stale.status === 'REJECTED' || stale.status === 'RELEASED') {
      const replanned = await replanJobAfterWorkerReject(
        submitted.jobId,
        stale.id,
        stale.failureCode ?? 'WORKER_LOST',
      );
      if (
        replanned.status === 'READY' &&
        replanned.assignments &&
        replanned.taskTokens
      ) {
        current = {
          ...submitted,
          attempt: replanned.attempt,
          assignments: replanned.assignments,
          taskTokens: replanned.taskTokens,
        };
      } else {
        throw new JobError(409, 'NO_CAPACITY', 'replan failed');
      }
    } else if (
      stale.status === 'COMPLETED' &&
      (await loadJob(submitted.jobId)).purpose === 'verification'
    ) {
      // Verification race (R-C1-12): the real worker may finish and call
      // `/complete` before the coordinator's executeJob reaches this point.
      // The token stream is already terminated, so fall through to the normal
      // completion path (stream drain, usage metrics, COMPLETED job status)
      // instead of recording a false SHADOW_FAILED.
    } else {
      throw new JobError(
        409,
        'ASSIGNMENT_NOT_READY',
        `assignment is ${stale.status}`,
      );
    }
  }

  const context = await loadJobContextForJob(await loadJob(current.jobId));
  if (!isPipelinePlan(context.plan.planJson)) {
    return { submitted: current };
  }

  const attemptRows = await db
    .select()
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.jobId, current.jobId),
        eq(jobAssignments.attempt, current.attempt),
      ),
    )
    .orderBy(jobAssignments.stageIndex);
  if (attemptRows.length === 0) {
    throw new JobError(
      500,
      'INTERNAL',
      'pipeline job has no current-attempt assignments',
    );
  }

  const roleByStage = new Map(
    context.stages.map((stage) => [stage.stageIndex, stage.workerGroup ?? '']),
  );
  const frontRows = attemptRows.filter(
    (row) => roleByStage.get(row.stageIndex) === 'front',
  );
  const rpcRows = attemptRows.filter(
    (row) => roleByStage.get(row.stageIndex) !== 'front',
  );
  if (frontRows.length !== 1) {
    // Fail closed: the plan must declare exactly one front stage.
    throw new JobError(
      500,
      'INTERNAL',
      'pipeline job must have exactly one front assignment',
    );
  }

  const front = frontRows[0]!;
  const frontStage = context.stages.find(
    (stage) => stage.stageIndex === front.stageIndex,
  );
  const modelBytes = await loadModelBytes(context.model.id);
  return {
    submitted: current,
    pipeline: {
      front,
      rpc: rpcRows,
      frontBudgetMs: stageBudgetMs(frontStage, modelBytes),
    },
  };
}

/**
 * Streams one assignment's tokens under its own deadline, aborting the
 * executor iterator on timeout/cancel. Shared by the single-worker path (flat
 * `stageTimeoutMs` per stage) and the pipeline front row (its weight-scaled
 * `stageBudgetMs`).
 */
async function streamAssignmentTokens(params: {
  executor: ExecutorPort;
  assignmentId: string;
  prompt: string;
  budgetMs: number;
  cancellationRequested: (force: boolean) => Promise<boolean>;
  onToken?: (chunk: TokenChunk) => void | Promise<void>;
  tokens: TokenChunk[];
}): Promise<void> {
  const controller = new AbortController();
  const iterator = params.executor
    .streamTokens(params.assignmentId, params.prompt, controller.signal)
    [Symbol.asyncIterator]();
  let stageFinished = false;
  try {
    const deadline = Date.now() + params.budgetMs;
    while (true) {
      if (Date.now() >= deadline) {
        controller.abort();
        throw new StageTimeoutError();
      }
      if (await params.cancellationRequested(false)) {
        controller.abort();
        throw new CancelledError();
      }
      const result = await nextWithinDeadline(
        iterator,
        deadline - Date.now(),
        controller,
      );
      if (result.done) {
        break;
      }
      params.tokens.push(result.value);
      if (params.onToken) {
        await params.onToken(result.value);
      }
    }
    stageFinished = true;
  } finally {
    if (!stageFinished) {
      try {
        await iterator.return?.();
      } catch {
        // Ignore executor cleanup failures; the job still fails.
      }
    }
  }
}

/**
 * Streams every stage through `ExecutorPort`, enforces the per-stage deadline
 * with an AbortController, polls the Redis cancel flag, and finalises the job
 * (completion/cancel/failure) with accounting and metrics.
 *
 * Pipeline jobs stream the front row only: RPC participants host layers and
 * are marked COMPLETED server-side once the front succeeds. Every failure path
 * stays on the existing `finalizeFailure`/cancel/`replanJob` machinery, which
 * tears the whole group down (RELEASED) for a later `attempt + 1` replan — Task
 * 3 adds no new teardown code.
 */
export async function executeJob(
  submittedJob: SubmittedJob,
  deps: JobDeps = {},
): Promise<JobOutcome> {
  let submitted = submittedJob;
  const executor = deps.executor ?? new MockExecutor();
  const stageTimeoutMs = deps.stageTimeoutMs ?? STAGE_TIMEOUT_MS;
  const cancelPollMs = deps.cancelPollMs ?? CANCEL_POLL_MS;
  const job = await loadJob(submitted.jobId);
  if (isTerminal(job.status)) {
    throw new JobError(409, 'INVALID_TRANSITION', 'job is already terminal');
  }
  if (job.deadlineAt && Date.now() > job.deadlineAt.getTime()) {
    await finalizeFailure(submitted.jobId, 'DEADLINE_EXCEEDED');
    throw new JobError(504, 'DEADLINE_EXCEEDED', 'job deadline exceeded');
  }

  let lastCancelCheck = 0;
  let cancellationUnavailable = false;
  const cancellationRequested = async (force: boolean): Promise<boolean> => {
    if (cancellationUnavailable) {
      return false;
    }
    if (!force && Date.now() - lastCancelCheck < cancelPollMs) {
      return false;
    }
    lastCancelCheck = Date.now();
    try {
      const redis = await getRedis();
      return (await redis.get(cancelKey(submitted.jobId))) !== null;
    } catch {
      cancellationUnavailable = true;
      return false;
    }
  };

  if (await cancellationRequested(true)) {
    await finalizeCancel(submitted.jobId);
    throw new JobError(409, 'CANCELLED', 'job cancelled');
  }

  const tokens: TokenChunk[] = [];
  // TTFT starts at request acceptance (`createdAt`), per §12.2 and §9.7:
  // queue and scheduling time are part of the contributor wait.
  const acceptedAtMs = job.createdAt.getTime();
  // The TTFT metric is per job, not per stage: the first token emitted by any
  // stage (only the pipeline front emits tokens) fixes the timestamp.
  let firstTokenAtMs: number | null = null;
  const captureFirstToken = async (chunk: TokenChunk): Promise<void> => {
    if (firstTokenAtMs === null) {
      firstTokenAtMs = Date.now();
    }
    if (deps.onToken) {
      await deps.onToken(chunk);
    }
  };
  const stageMetrics: Array<{
    name: string;
    value: number;
    unit: string;
    assignmentId: string;
  }> = [];
  let currentAssignmentId: string | undefined;

  try {
    const prepared = await prepareExecution(submitted);
    submitted = prepared.submitted;
    await transitionJob(submitted.jobId, 'STREAMING', {
      startedAt: job.startedAt ?? new Date(),
    });

    if (prepared.pipeline) {
      // Pipeline jobs: only the front worker produces tokens. The RPC rows are
      // participants whose layer hosts are already running; they are marked
      // COMPLETED here without ever being read by the executor.
      const { front, rpc, frontBudgetMs } = prepared.pipeline;
      currentAssignmentId = front.id;
      const frontStart = Date.now();
      await streamAssignmentTokens({
        executor,
        assignmentId: front.id,
        prompt: submitted.prompt,
        // Weight staging is multi-GB; the front gets its scaled budget rather
        // than the flat single-worker `stageTimeoutMs`.
        budgetMs: frontBudgetMs,
        cancellationRequested,
        onToken: captureFirstToken,
        tokens,
      });
      await db
        .update(jobAssignments)
        .set({ status: 'COMPLETED', releasedAt: new Date() })
        .where(eq(jobAssignments.id, front.id));
      stageMetrics.push({
        name: 'stage_duration_ms',
        value: Date.now() - frontStart,
        unit: 'ms',
        assignmentId: front.id,
      });

      for (const row of rpc) {
        // Same update shape as the per-stage COMPLETED write above. No tokens
        // flow through RPC rows, so their metric is reservation-to-completion
        // wall time.
        await db
          .update(jobAssignments)
          .set({ status: 'COMPLETED', releasedAt: new Date() })
          .where(eq(jobAssignments.id, row.id));
        const reservedAt = row.acceptedAt?.getTime() ?? frontStart;
        stageMetrics.push({
          name: 'stage_duration_ms',
          value: Math.max(0, Date.now() - reservedAt),
          unit: 'ms',
          assignmentId: row.id,
        });
      }
    } else {
      const ordered = [...submitted.assignments].sort(
        (left, right) => left.stageIndex - right.stageIndex,
      );
      for (const assignment of ordered) {
        currentAssignmentId = assignment.id;
        const stageStart = Date.now();
        await streamAssignmentTokens({
          executor,
          assignmentId: assignment.id,
          prompt: submitted.prompt,
          budgetMs: stageTimeoutMs,
          cancellationRequested,
          onToken: captureFirstToken,
          tokens,
        });

        await db
          .update(jobAssignments)
          .set({ status: 'COMPLETED', releasedAt: new Date() })
          .where(eq(jobAssignments.id, assignment.id));
        stageMetrics.push({
          name: 'stage_duration_ms',
          value: Date.now() - stageStart,
          unit: 'ms',
          assignmentId: assignment.id,
        });
      }
    }

    const joinedOutput = tokens.map((token) => token.token).join(' ');
    // Chat-scoped output hygiene: only user-facing chat jobs (`user` /
    // `worker_chat` purposes, read from the loaded job row) get leaked-turn
    // truncation; verification shadows and any future non-chat purpose keep
    // their joined output byte-for-byte.
    const output =
      job.purpose === 'user' || job.purpose === 'worker_chat'
        ? truncateLeakedTurns(joinedOutput)
        : joinedOutput;
    const outputTokens = tokens.length;
    const usageUnits = creditUnitsForTokens(outputTokens);
    await transitionJob(submitted.jobId, 'COMPLETED', {
      completedAt: new Date(),
      usageMetrics: {
        inputTokens: submitted.inputTokens,
        outputTokens,
        stageCount: submitted.assignments.length,
        attempt: submitted.attempt,
      },
    });
    await settleCredits(submitted.jobId, usageUnits);
    await recordJobMetrics(submitted.jobId, [
      {
        name: 'output_tokens',
        value: outputTokens,
        unit: 'tokens',
      },
      {
        name: 'job_duration_ms',
        value: Math.max(0, Date.now() - job.createdAt.getTime()),
        unit: 'ms',
      },
      ...stageMetrics,
      // Jobs that emitted no token have no TTFT sample to report.
      ...(firstTokenAtMs === null
        ? []
        : [
            {
              name: 'time_to_first_token_ms',
              value: timeToFirstTokenMs(acceptedAtMs, firstTokenAtMs),
              unit: 'ms',
            },
          ]),
    ]);
    await clearLeases(submitted.jobId);
    await clearCancel(submitted.jobId);

    return {
      jobId: submitted.jobId,
      status: 'completed',
      output,
      tokens,
      inputTokens: submitted.inputTokens,
      outputTokens,
    };
  } catch (error) {
    if (
      error instanceof CancelledError ||
      (error instanceof JobError && error.code === 'CANCELLED') ||
      (await cancellationRequested(true))
    ) {
      await finalizeCancel(submitted.jobId);
      throw new JobError(409, 'CANCELLED', 'job cancelled');
    }
    if (error instanceof StageTimeoutError) {
      await finalizeFailure(submitted.jobId, 'STAGE_TIMEOUT', {
        assignmentId: currentAssignmentId,
        assignmentStatus: 'FAILED',
      });
      throw new JobError(504, 'STAGE_TIMEOUT', 'stage timed out');
    }
    if (error instanceof JobError) {
      await finalizeFailure(submitted.jobId, failureCodeForError(error), {
        assignmentId: currentAssignmentId,
      });
      throw error;
    }
    await finalizeFailure(submitted.jobId, 'INTERNAL', {
      assignmentId: currentAssignmentId,
    });
    throw new JobError(500, 'INTERNAL', 'execution failed');
  }
}

/** Non-streaming convenience used by `POST /v1/chat/completions`. */
export async function runChatCompletion(
  input: ChatCompletionInput,
  deps: JobDeps = {},
): Promise<JobOutcome> {
  const submitted = await submitJob(input, deps);
  return executeJob(submitted, deps);
}

/**
 * Streaming convenience for the Task 8 gateway. The route consumes tokens via
 * `deps.onToken`; accounting, cancellation, and failure handling remain inside
 * `executeJob`, so the SSE transport is a pure view over the jobs service.
 */
export async function streamChatCompletion(
  input: ChatCompletionInput,
  deps: JobDeps = {},
): Promise<JobOutcome> {
  const submitted = await submitJob(input, deps);
  deps.onSubmitted?.(submitted);
  return executeJob(submitted, deps);
}

/**
 * Bounded replan. Closes the current attempt's active assignments (status
 * RELEASED), then reserves attempt+1. After MAX_REPLANS the job fails with the
 * supplied failure code.
 */
export async function replanJob(
  jobId: string,
  failureCode: FailureCode = 'WORKER_LOST',
): Promise<ReplanOutcome> {
  const job = await loadJob(jobId);
  if (job.status === 'COMPLETED' || job.status === 'CANCELLED') {
    throw new JobError(409, 'INVALID_TRANSITION', 'job is terminal');
  }
  if (job.status === 'FAILED') {
    return {
      jobId,
      status: 'FAILED',
      attempt: await currentAttempt(jobId),
      failureCode: (job.failureCode as FailureCode | null) ?? failureCode,
    };
  }

  await closeAssignments(jobId, {
    status: 'RELEASED',
    failureCode,
  });

  return replanAfterClose(job, failureCode);
}

/**
 * Worker-rejection entry point: the rejected assignment (and its sibling
 * stages from the same attempt) is released, then the job replans with a new
 * attempt. A Task 4 `REJECTED` row is preserved for audit; active siblings
 * become RELEASED.
 */
export async function replanJobAfterWorkerReject(
  jobId: string,
  assignmentId: string,
  reason = 'WORKER_LOST',
): Promise<ReplanOutcome> {
  const job = await loadJob(jobId);
  const [assignment] = await db
    .select()
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.jobId, jobId),
      ),
    )
    .limit(1);
  if (!assignment) {
    throw new JobError(404, 'ASSIGNMENT_NOT_FOUND', 'assignment not found');
  }

  if (job.status === 'COMPLETED' || job.status === 'CANCELLED') {
    throw new JobError(409, 'INVALID_TRANSITION', 'job is terminal');
  }
  if (job.status === 'FAILED') {
    return {
      jobId,
      status: 'FAILED',
      attempt: await currentAttempt(jobId),
      failureCode: (job.failureCode as FailureCode | null) ?? 'WORKER_LOST',
    };
  }

  await closeAssignments(jobId, {
    status: 'RELEASED',
    failureCode: reason,
    primaryId: assignmentId,
    primaryStatus: 'RELEASED',
    primaryFailureCode: reason,
  });

  // Task 4 may already have marked this row REJECTED (its endpoint contract).
  // Once the job replans, the assignment is released; the rejection reason is
  // preserved in failure_code for audit.
  await db
    .update(jobAssignments)
    .set({
      status: 'RELEASED',
      failureCode: reason,
      releasedAt: new Date(),
    })
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.status, 'REJECTED'),
      ),
    );

  return replanAfterClose(job, 'WORKER_LOST');
}

async function replanAfterClose(
  job: JobRow,
  failureCode: FailureCode,
): Promise<ReplanOutcome> {
  const attempt = await currentAttempt(job.id);
  if (attempt >= MAX_REPLANS) {
    const failed = await finalizeFailure(job.id, failureCode);
    return {
      jobId: job.id,
      status: 'FAILED',
      attempt: attempt + 1,
      failureCode: (failed?.failureCode as FailureCode | null) ?? failureCode,
    };
  }

  const context = await loadJobContextForJob(job);
  // Resolve the shadow guard before leaving the job dispatcher-idle: a guard
  // failure must not strand a normal job in PENDING.
  const guard = await verificationGuardFor(job.id);
  await transitionJob(job.id, 'PENDING');
  const scheduled = await dispatchJob(job.id, context, attempt + 1, guard);
  return {
    jobId: job.id,
    status: 'READY',
    attempt: attempt + 1,
    assignments: scheduled.assignments,
    taskTokens: scheduled.taskTokens,
  };
}

/** Sets `job:cancel:{id}` so a streaming job stops at its next poll. */
export async function requestCancellation(jobId: string): Promise<void> {
  try {
    const redis = await getRedis();
    await redis.setWithTtl(cancelKey(jobId), '1', Math.ceil(JOB_DEADLINE_MS / 1000));
  } catch {
    // Best effort: durable cancellation below still wins when callable.
  }
}

/** Durable cancel (also sets the best-effort Redis flag). */
export async function cancelJob(jobId: string): Promise<JobRow> {
  await requestCancellation(jobId);
  const job = await loadJob(jobId);
  if (isTerminal(job.status)) {
    return job;
  }
  const cancelled = await finalizeCancel(jobId);
  return cancelled ?? job;
}
