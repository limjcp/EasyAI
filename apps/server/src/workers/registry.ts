import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  executionPlans,
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  modelShards,
  models,
  users,
  workerSessions,
  workers,
} from '../db/schema.js';
import { mintRefreshToken, mintSessionToken, verifyRefreshToken } from '../auth/workerAuth.js';
import {
  accrueUptimeBonus,
  ensureWorkerCreditAccount,
} from '../credits/workerCredits.js';
import { samplingFromUsageMetrics } from '../jobs/chatTemplate.js';
import { isPipelinePlan } from '../jobs/service.js';
import type { ResolvedSampling } from '../jobs/types.js';
import {
  consumeWorkerEnrollToken,
  isPublicEnrollToken,
  lockWorkerEnrollToken,
  type WorkerEnrollTransaction,
} from './enrollTokens.js';
import { createWorkerRecoveryCode } from './recoveryCodes.js';
import { getRedis } from '../redis/client.js';
import {
  CAPACITY_TTL_SECONDS,
  HEARTBEAT_TTL_SECONDS,
  capacityKey,
  hbKey,
  leaseKey,
} from '../redis/keys.js';

/** Wire protocol version accepted by this control-plane build. */
export const PROTOCOL_VERSION = '1.0';

/** Bytes in one mebibyte; `estimatedVramMb` divides shard bytes by this. */
const BYTES_PER_MIB = 1_048_576;

/** Development enrollment token namespace (single-use, in-memory consume). */
export const SEED_ENROLL_TOKEN_PREFIX = 'seed-enroll-';

const SEED_OWNER_ID = '01900000-0000-7000-8000-000000000001';
const SEED_OWNER_EMAIL = 'seed@easyai.local';
const ENROLL_TOKEN_PATTERN = /^seed-enroll-[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;

/** Assignment states a worker is still allowed to reject. */
const REJECTABLE_ASSIGNMENT_STATUSES = [
  'PENDING',
  'RESERVED',
  'ASSIGNED',
  'ACCEPTED',
  'READY',
] as const;

/**
 * Assignment states the poll endpoint offers to their owning worker. The
 * current-attempt filter is applied separately via `currentAttemptPredicate`.
 */
const CLAIMABLE_ASSIGNMENT_STATUSES = [
  'ASSIGNED',
  'ACCEPTED',
  'READY',
] as const;

/**
 * Assignment states a first accept may transition from. The scheduler
 * dispatches every row as `READY` with `accepted_at` pre-set
 * (`jobs/service.ts:1024-1035`), so `READY` must stay acceptable; `ACCEPTED`
 * is deliberately absent so a second accept fails closed on status alone.
 */
const ACCEPTABLE_ASSIGNMENT_STATUSES = ['ASSIGNED', 'READY'] as const;

/** Assignment states that may produce token chunks or complete. */
const EXECUTABLE_ASSIGNMENT_STATUSES = ['ACCEPTED', 'READY'] as const;

export class WorkerRegistryError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'WorkerRegistryError';
  }
}

/**
 * Seed tokens actually consumed during this process lifetime. The dev-only
 * `seed-enroll-*` namespace has no database table, so single-use enforcement
 * is process-local and deliberately fails closed after a restart: a client
 * must request a new token, never replay an old one. Public `enr_` tokens are
 * single-use in `worker_enroll_tokens` instead.
 */
const consumedEnrollTokens = new Set<string>();

export function isProtocolCompatible(
  version: unknown,
): version is typeof PROTOCOL_VERSION {
  return version === PROTOCOL_VERSION;
}

/**
 * Seed enroll tokens are enabled outside production by default. Production
 * must mint real tokens; the env flag exists only for controlled test
 * deployments and can also force the dev path off.
 */
export function seedEnrollTokensEnabled(): boolean {
  if (process.env.ALLOW_SEED_ENROLL_TOKENS === 'false') {
    return false;
  }
  if (process.env.ALLOW_SEED_ENROLL_TOKENS === 'true') {
    return true;
  }
  return process.env.NODE_ENV !== 'production';
}

export function isSeedEnrollToken(token: string): boolean {
  return ENROLL_TOKEN_PATTERN.test(token);
}

export interface RegisterWorkerInput {
  protocolVersion: unknown;
  devicePublicKey: string;
  enrollToken?: string;
}

export interface RegisteredWorker {
  workerId: string;
  sessionToken: string;
  refreshToken: string;
  /** Returned once on fresh registration; absent when resuming/recovering. */
  recoveryCode?: string;
}

/**
 * Resolves (creating if needed) the development seed owner inside the caller's
 * transaction so registration never needs a second pool client while a
 * transaction is open.
 */
async function resolveSeedOwnerId(
  tx: WorkerEnrollTransaction,
): Promise<string> {
  const [byId] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, SEED_OWNER_ID))
    .limit(1);
  if (byId) {
    return byId.id;
  }

  const [byEmail] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, SEED_OWNER_EMAIL))
    .limit(1);
  if (byEmail) {
    return byEmail.id;
  }

  const [created] = await tx
    .insert(users)
    .values({
      id: SEED_OWNER_ID,
      email: SEED_OWNER_EMAIL,
      status: 'active',
    })
    .onConflictDoNothing()
    .returning({ id: users.id });
  if (created) {
    return created.id;
  }

  // A concurrent registration inserted the owner between our select and insert.
  const [raced] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, SEED_OWNER_EMAIL))
    .limit(1);
  if (!raced) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'seed owner unavailable');
  }
  return raced.id;
}

/**
 * Creates the worker row and its opening session inside the caller's
 * transaction. Shared by seed-token and public-token enrollment so both paths
 * persist exactly the same shape. The device public key is stored verbatim;
 * no private key ever reaches the control plane.
 */
async function insertWorkerAndSession(
  tx: WorkerEnrollTransaction,
  input: {
    ownerUserId: string;
    devicePublicKey: string;
    protocolVersion: string;
  },
): Promise<{ workerId: string; sessionId: string; recoveryCode: string }> {
  const [worker] = await tx
    .insert(workers)
    .values({
      ownerUserId: input.ownerUserId,
      devicePublicKey: Buffer.from(input.devicePublicKey, 'utf8'),
      status: 'active',
      protocolVersion: input.protocolVersion,
      lastSeenAt: null,
      revokedAt: null,
    })
    .returning({ id: workers.id });
  if (!worker) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'worker insert failed');
  }

  const [session] = await tx
    .insert(workerSessions)
    .values({
      workerId: worker.id,
      // client_ip_prefix stays null until a privacy policy justifies it.
      clientIpPrefix: null,
    })
    .returning({ id: workerSessions.id });
  if (!session) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'session insert failed');
  }

  // Every registered worker gets its wallet in the same transaction as the
  // device/session rows, so a completed job can never pay into a missing
  // account and a failed registration never leaves an orphan wallet behind.
  await ensureWorkerCreditAccount(tx, worker.id);

  // One recovery code per fresh enrollment. The plaintext is returned to the
  // sidecar exactly once; only its peppered hash is stored.
  const recovery = await createWorkerRecoveryCode(tx, worker.id);

  return {
    workerId: worker.id,
    sessionId: session.id,
    recoveryCode: recovery.code,
  };
}

/**
 * Redeems a public `enr_` token. The token row is locked before anything else
 * in the transaction, so junk/expired/used tokens are rejected without
 * resolving the seed owner or touching unrelated tables. Concurrent
 * redemptions serialize on that lock, so exactly one succeeds; the losers see
 * the committed `consumed_at` and receive 403 `ENROLL_TOKEN_USED`.
 */
async function registerPublicWorker(
  token: string,
  protocolVersion: string,
  devicePublicKey: string,
): Promise<RegisteredWorker> {
  const { workerId, sessionId, recoveryCode } = await db.transaction(async (tx) => {
    const locked = await lockWorkerEnrollToken(tx, token);
    if (locked.status === 'used') {
      throw new WorkerRegistryError(
        403,
        'ENROLL_TOKEN_USED',
        'enroll token has already been consumed',
      );
    }
    if (locked.status !== 'active') {
      throw new WorkerRegistryError(
        401,
        'INVALID_ENROLL_TOKEN',
        'enroll token is missing, invalid, or expired',
      );
    }

    // Resolved only for an active token, and on the same transaction/client:
    // an unauthenticated junk token must never cost a second pool client.
    const ownerUserId = await resolveSeedOwnerId(tx);
    const created = await insertWorkerAndSession(tx, {
      ownerUserId,
      devicePublicKey,
      protocolVersion,
    });
    await consumeWorkerEnrollToken(tx, locked.tokenHash, created.workerId);
    return created;
  });

  return {
    workerId,
    sessionToken: await mintSessionToken(workerId, sessionId),
    refreshToken: await mintRefreshToken(workerId, sessionId),
    recoveryCode,
  };
}

/**
 * Registers a device: consumes the single-use enroll token, stores the device
 * public key (never a private key), opens a `worker_sessions` row, and mints a
 * short-lived session JWT plus a rotating refresh token.
 *
 * Two token families are accepted:
 * - `seed-enroll-*`: the dev namespace, consumed in-process (unchanged);
 * - `enr_*`: public beta tokens, hashed in `worker_enroll_tokens`.
 *
 * Protocol compatibility is checked before the enroll token so an incompatible
 * client gets the contract's 410 even if its token was already consumed.
 */
export async function registerWorker(
  input: RegisterWorkerInput,
): Promise<RegisteredWorker> {
  if (!isProtocolCompatible(input.protocolVersion)) {
    throw new WorkerRegistryError(
      410,
      'PROTOCOL_INCOMPATIBLE',
      `expected protocol_version ${PROTOCOL_VERSION}`,
    );
  }
  const protocolVersion = input.protocolVersion;

  const token = input.enrollToken?.trim();
  if (!token) {
    throw new WorkerRegistryError(
      401,
      'INVALID_ENROLL_TOKEN',
      'enroll token is missing or invalid',
    );
  }

  if (isPublicEnrollToken(token)) {
    return registerPublicWorker(token, protocolVersion, input.devicePublicKey);
  }

  if (!isSeedEnrollToken(token) || !seedEnrollTokensEnabled()) {
    throw new WorkerRegistryError(
      401,
      'INVALID_ENROLL_TOKEN',
      'enroll token is missing or invalid',
    );
  }
  if (consumedEnrollTokens.has(token)) {
    throw new WorkerRegistryError(
      403,
      'ENROLL_TOKEN_USED',
      'enroll token has already been consumed',
    );
  }

  // Consume before writing so a crash cannot leave a replayable token.
  consumedEnrollTokens.add(token);

  const { workerId, sessionId, recoveryCode } = await db.transaction(async (tx) => {
    // Same transaction-aware owner path as public tokens: no second pool
    // client while this transaction is open.
    const ownerUserId = await resolveSeedOwnerId(tx);
    return insertWorkerAndSession(tx, {
      ownerUserId,
      devicePublicKey: input.devicePublicKey,
      protocolVersion,
    });
  });

  return {
    workerId,
    sessionToken: await mintSessionToken(workerId, sessionId),
    refreshToken: await mintRefreshToken(workerId, sessionId),
    recoveryCode,
  };
}

export interface RefreshedSession {
  sessionToken: string;
  refreshToken: string;
}

/**
 * Exchanges a valid refresh token for a fresh session JWT and a rotated refresh
 * token. Revoked workers and ended session rows are rejected (401).
 */
export async function refreshWorkerSession(
  refreshToken: string,
): Promise<RefreshedSession> {
  let payload;
  try {
    payload = await verifyRefreshToken(refreshToken);
  } catch {
    throw new WorkerRegistryError(401, 'UNAUTHORIZED', 'invalid refresh token');
  }

  const [worker] = await db
    .select()
    .from(workers)
    .where(eq(workers.id, payload.wid))
    .limit(1);
  if (
    !worker ||
    worker.revokedAt !== null ||
    worker.status === 'revoked'
  ) {
    throw new WorkerRegistryError(401, 'UNAUTHORIZED', 'worker is revoked');
  }

  const [session] = payload.sid
    ? await db
        .select()
        .from(workerSessions)
        .where(
          and(
            eq(workerSessions.id, payload.sid),
            eq(workerSessions.workerId, worker.id),
          ),
        )
        .limit(1)
    : await db
        .select()
        .from(workerSessions)
        .where(
          and(
            eq(workerSessions.workerId, worker.id),
            isNull(workerSessions.endedAt),
          ),
        )
        .orderBy(desc(workerSessions.startedAt))
        .limit(1);

  if (!session || session.endedAt !== null) {
    throw new WorkerRegistryError(401, 'UNAUTHORIZED', 'session has ended');
  }

  return {
    sessionToken: await mintSessionToken(worker.id, session.id),
    refreshToken: await mintRefreshToken(worker.id, session.id),
  };
}

export interface RevokedWorkerSelf {
  workerId: string;
  status: 'revoked';
  revokedAt: Date;
}

/**
 * Self-revocation (native worker app, Task 3): the caller retires its own
 * device credential. Revocation is durable — every authenticated route and the
 * scheduler's candidate query reject `revoked_at IS NOT NULL` — and
 * idempotent, so a retried request returns the original revocation time
 * instead of moving it.
 */
export async function revokeWorkerSelf(
  workerId: string,
): Promise<RevokedWorkerSelf> {
  const revokedAt = new Date();
  const [updated] = await db
    .update(workers)
    .set({ status: 'revoked', revokedAt })
    .where(and(eq(workers.id, workerId), isNull(workers.revokedAt)))
    .returning({
      id: workers.id,
      revokedAt: workers.revokedAt,
    });

  if (updated) {
    return {
      workerId: updated.id,
      status: 'revoked',
      revokedAt: updated.revokedAt ?? revokedAt,
    };
  }

  const [existing] = await db
    .select({ id: workers.id, revokedAt: workers.revokedAt })
    .from(workers)
    .where(eq(workers.id, workerId))
    .limit(1);
  if (!existing) {
    throw new WorkerRegistryError(404, 'NOT_FOUND', 'worker not found');
  }
  if (existing.revokedAt === null) {
    // Lost a race with another revocation path; no durable state was written.
    throw new WorkerRegistryError(
      409,
      'REVOKE_FAILED',
      'worker revocation did not apply',
    );
  }
  return {
    workerId: existing.id,
    status: 'revoked',
    revokedAt: existing.revokedAt,
  };
}

export interface HeartbeatInput {
  availableRamMb: number;
  availableVramMb: number;
  gpuUtilization: number;
  temperatureC: number;
  requestId?: string;
}

export interface HeartbeatResult {
  workerId: string;
  sessionId: string;
  observedAt: Date;
}

export interface HeartbeatOptions {
  /**
   * Uptime accrual is best-effort: a ledger failure is reported here and must
   * never fail the heartbeat itself.
   */
  onUptimeError?: (error: unknown) => void;
}

async function ensureOpenSession(
  workerId: string,
  sessionId: string | undefined,
): Promise<string> {
  if (sessionId) {
    const [bound] = await db
      .select()
      .from(workerSessions)
      .where(
        and(
          eq(workerSessions.id, sessionId),
          eq(workerSessions.workerId, workerId),
        ),
      )
      .limit(1);
    if (bound && bound.endedAt === null) {
      return bound.id;
    }
  }

  const [latest] = await db
    .select()
    .from(workerSessions)
    .where(
      and(
        eq(workerSessions.workerId, workerId),
        isNull(workerSessions.endedAt),
      ),
    )
    .orderBy(desc(workerSessions.startedAt))
    .limit(1);
  if (latest) {
    return latest.id;
  }

  const [created] = await db
    .insert(workerSessions)
    .values({ workerId, clientIpPrefix: null })
    .returning({ id: workerSessions.id });
  if (!created) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'session insert failed');
  }
  return created.id;
}

/**
 * Records a heartbeat in Redis (`worker:heartbeat:{id}` EX 30 and
 * `worker:capacity:{id}` EX 30), touches `workers.last_seen_at`, ensures an
 * open `worker_sessions` row, and accrues the 10-minute uptime bonus.
 */
export async function recordHeartbeat(
  workerId: string,
  sessionId: string | undefined,
  input: HeartbeatInput,
  options: HeartbeatOptions = {},
): Promise<HeartbeatResult> {
  const observedAt = new Date();
  const observedAtIso = observedAt.toISOString();

  const sample = {
    workerId,
    availableRamMb: input.availableRamMb,
    availableVramMb: input.availableVramMb,
    gpuUtilization: input.gpuUtilization,
    temperatureC: input.temperatureC,
    observedAt: observedAtIso,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  };

  const redis = await getRedis();
  await Promise.all([
    redis.setWithTtl(
      hbKey(workerId),
      JSON.stringify(sample),
      HEARTBEAT_TTL_SECONDS,
    ),
    redis.setWithTtl(
      capacityKey(workerId),
      JSON.stringify(sample),
      CAPACITY_TTL_SECONDS,
    ),
  ]);

  const [updated] = await db
    .update(workers)
    .set({ lastSeenAt: observedAt })
    .where(eq(workers.id, workerId))
    .returning({ id: workers.id });
  if (!updated) {
    throw new WorkerRegistryError(401, 'UNAUTHORIZED', 'unknown worker');
  }

  const openSessionId = await ensureOpenSession(workerId, sessionId);

  try {
    await accrueUptimeBonus(workerId);
  } catch (error) {
    options.onUptimeError?.(error);
  }

  return { workerId, sessionId: openSessionId, observedAt };
}

export interface CapabilitiesInput {
  cpuJson?: Record<string, unknown>;
  gpuJson?: Record<string, unknown>;
  ramTotalMb?: number;
  ramAvailableMb?: number;
  backendCapabilities?: Record<string, unknown>;
  benchmarkJson?: Record<string, unknown>;
}

export interface AppendedHardwareProfile {
  hardwareProfileId: string;
  observedAt: Date;
}

/**
 * Appends a hardware profile. History is append-only by design: a newer
 * observation never overwrites an older one (scheduler benchmarks rely on the
 * time series).
 */
export async function appendHardwareProfile(
  workerId: string,
  input: CapabilitiesInput,
): Promise<AppendedHardwareProfile> {
  const [row] = await db
    .insert(hardwareProfiles)
    .values({
      workerId,
      cpuJson: input.cpuJson ?? null,
      gpuJson: input.gpuJson ?? null,
      ramTotalMb: input.ramTotalMb ?? null,
      ramAvailableMb: input.ramAvailableMb ?? null,
      backendCapabilities: input.backendCapabilities ?? null,
      benchmarkJson: input.benchmarkJson ?? null,
    })
    .returning({
      id: hardwareProfiles.id,
      observedAt: hardwareProfiles.observedAt,
    });
  if (!row) {
    throw new WorkerRegistryError(500, 'INTERNAL', 'hardware profile insert failed');
  }
  return { hardwareProfileId: row.id, observedAt: row.observedAt };
}

export interface RejectedAssignment {
  assignmentId: string;
  status: 'REJECTED';
}

/**
 * Worker-side over-budget rejection. Only assignments currently owned by the
 * authenticated worker and still in an accept/reject window may be rejected;
 * the Redis lease is cleared so the scheduler can replan immediately.
 */
export async function rejectAssignment(
  workerId: string,
  assignmentId: string,
  reason: string,
): Promise<RejectedAssignment> {
  const [updated] = await db
    .update(jobAssignments)
    .set({
      status: 'REJECTED',
      failureCode: reason,
      releasedAt: new Date(),
    })
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...REJECTABLE_ASSIGNMENT_STATUSES]),
      ),
    )
    .returning({ id: jobAssignments.id });

  if (!updated) {
    const [existing] = await db
      .select({ id: jobAssignments.id })
      .from(jobAssignments)
      .where(
        and(
          eq(jobAssignments.id, assignmentId),
          eq(jobAssignments.workerId, workerId),
        ),
      )
      .limit(1);
    if (!existing) {
      throw new WorkerRegistryError(404, 'NOT_FOUND', 'assignment not found');
    }
    throw new WorkerRegistryError(
      409,
      'ASSIGNMENT_NOT_REJECTABLE',
      'assignment is no longer rejectable',
    );
  }

  // Best-effort: leases are ephemeral and expire in 30s anyway.
  try {
    const redis = await getRedis();
    await redis.del(leaseKey(assignmentId));
  } catch {
    // Redis loss must not turn a durable rejection into a 500.
  }

  return { assignmentId: updated.id, status: 'REJECTED' };
}

export interface ClaimableAssignment {
  assignmentId: string;
  jobId: string;
  stageIndex: number;
  attempt: number;
  /**
   * `models.model_key` of the job's model. Omitted together with
   * `estimatedVramMb` when the model has no shard manifest rows, so an
   * unknown model stays fail-open in the worker's policy gate.
   */
  model?: string;
  /**
   * Weights-only VRAM estimate in MiB. Pipeline assignments get the estimate
   * for their own stage's shard; everything else — non-pipeline plans, unknown
   * stage indexes, a missing stage shard row, or a malformed plan — gets the
   * whole-model total (`ceil(sum(model_shards.size_bytes) / 1 MiB)`).
   */
  estimatedVramMb?: number;
}

export interface AcceptedAssignment {
  assignmentId: string;
  jobId: string;
  /** `inference_jobs.max_output_tokens`; null when the job did not set one. */
  maxOutputTokens: number | null;
  /**
   * Resolved sampling persisted on the job at creation (`usageMetrics`),
   * re-resolved on read. Absent when the stored block is missing/malformed,
   * so the accept response omits it and the worker applies its own defaults.
   */
  sampling?: ResolvedSampling;
}

export interface ExecutableAssignment {
  assignmentId: string;
  jobId: string;
}

/**
 * Accept context: the row's stage/attempt plus the execution plan JSON needed
 * to branch a pipeline accept by stage role. Read-only; the conditional update
 * in `acceptAssignment` is still the authoritative race gate.
 */
export interface AcceptableAssignment extends ExecutableAssignment {
  stageIndex: number;
  attempt: number;
  modelId: string;
  planJson: Record<string, unknown>;
}

/** Participant row used by the front worker's RPC-ready rendezvous. */
export interface SiblingAssignment {
  assignmentId: string;
  workerId: string;
  stageIndex: number;
  status: string;
}

/** Manifest row fields an accept response needs for its shard block. */
export interface ModelShardRecord {
  shardKey: string;
  firstLayer: number;
  lastLayer: number;
  sizeBytes: number | null;
  sha256: string;
}

export interface CompletedAssignment {
  assignmentId: string;
  jobId: string;
}

/**
 * Correlated `attempt = current attempt` predicate. `current_assignment` is a
 * distinct alias so the inner `max()` cannot be read as referencing the row
 * the UPDATE targets. Older attempts stay in the table for audit but must
 * never be claimable/executable again.
 */
function currentAttemptPredicate() {
  return sql`${jobAssignments.attempt} = (
    select max(current_assignment.attempt)
    from job_assignments current_assignment
    where current_assignment.job_id = ${jobAssignments.jobId}
  )`;
}

/**
 * 404 when the assignment is not visible to this worker, 409 when it exists
 * but is in a state that forbids the requested transition. Never echoes
 * assignment contents.
 */
async function throwAssignmentTransitionError(
  workerId: string,
  assignmentId: string,
): Promise<never> {
  const [existing] = await db
    .select({ id: jobAssignments.id })
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
      ),
    )
    .limit(1);
  if (!existing) {
    throw new WorkerRegistryError(404, 'NOT_FOUND', 'assignment not found');
  }
  throw new WorkerRegistryError(
    409,
    'ASSIGNMENT_NOT_READY',
    'assignment is not ready',
  );
}

/**
 * VRAM estimate for one assignment's own pipeline stage. Returns `undefined`
 * unless the plan is pipeline-parallel, the stage index exists, the stage
 * declares a shard key, and that shard's size is known — in which case the
 * caller falls back to the whole-model total or to its fail-open "unknown"
 * path. Malformed plans must never throw: the poll payload is best-effort.
 */
function stageEstimateMb(
  planJson: unknown,
  stageIndex: number,
  modelId: string,
  shardSizes: ReadonlyMap<string, number>,
): number | undefined {
  if (!isPipelinePlan(planJson)) {
    return undefined;
  }
  const stages = (planJson as Record<string, unknown>).stages;
  if (!Array.isArray(stages)) {
    return undefined;
  }
  for (const raw of stages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }
    const stage = raw as Record<string, unknown>;
    if (stage.stageIndex !== stageIndex) {
      continue;
    }
    const shardKey = stage.shardKey;
    if (typeof shardKey !== 'string' || shardKey.length === 0) {
      return undefined;
    }
    const sizeBytes = shardSizes.get(`${modelId}:${shardKey}`);
    return sizeBytes === undefined
      ? undefined
      : Math.ceil(sizeBytes / BYTES_PER_MIB);
  }
  return undefined;
}

/**
 * Poll view: this worker's ASSIGNED/ACCEPTED/READY assignments belonging to
 * each job's current (highest) replan attempt.
 */
export async function listClaimableAssignments(
  workerId: string,
): Promise<ClaimableAssignment[]> {
  const rows = await db
    .select({
      assignmentId: jobAssignments.id,
      jobId: jobAssignments.jobId,
      stageIndex: jobAssignments.stageIndex,
      attempt: jobAssignments.attempt,
    })
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...CLAIMABLE_ASSIGNMENT_STATUSES]),
      ),
    )
    .orderBy(jobAssignments.jobId, jobAssignments.stageIndex);

  if (rows.length === 0) {
    return [];
  }

  const jobIds = [...new Set(rows.map((row) => row.jobId))];
  const attempts = await db
    .select({
      jobId: jobAssignments.jobId,
      attempt: jobAssignments.attempt,
    })
    .from(jobAssignments)
    .where(inArray(jobAssignments.jobId, jobIds));
  const currentAttempt = new Map<string, number>();
  for (const row of attempts) {
    const seen = currentAttempt.get(row.jobId);
    if (seen === undefined || row.attempt > seen) {
      currentAttempt.set(row.jobId, row.attempt);
    }
  }

  const claimable = rows.filter(
    (row) => row.attempt === currentAttempt.get(row.jobId),
  );
  if (claimable.length === 0) {
    return [];
  }

  // Read-time join only (no migration): each job's model key, its execution
  // plan (needed for the per-stage estimate), and its weights-only shard
  // total. Missing shards leave both optional fields off.
  const claimableJobIds = [...new Set(claimable.map((row) => row.jobId))];
  const claimableAssignmentIds = claimable.map((row) => row.assignmentId);
  const jobModels = await db
    .select({
      jobId: inferenceJobs.id,
      modelId: inferenceJobs.modelId,
      modelKey: models.modelKey,
      planJson: executionPlans.planJson,
    })
    .from(inferenceJobs)
    .innerJoin(models, eq(models.id, inferenceJobs.modelId))
    .innerJoin(jobAssignments, eq(jobAssignments.jobId, inferenceJobs.id))
    .innerJoin(
      executionPlans,
      eq(executionPlans.id, jobAssignments.executionPlanId),
    )
    .where(
      and(
        inArray(inferenceJobs.id, claimableJobIds),
        inArray(jobAssignments.id, claimableAssignmentIds),
      ),
    );
  const jobModelById = new Map(jobModels.map((row) => [row.jobId, row]));

  // One batched read for both lookups: `${modelId}:${shardKey}` sizes for the
  // per-stage estimate and per-model totals for the whole-model fallback.
  const modelIds = [...new Set(jobModels.map((row) => row.modelId))];
  const shardSizes = new Map<string, number>();
  const shardTotals = new Map<string, number>();
  if (modelIds.length > 0) {
    const shards = await db
      .select({
        modelId: modelShards.modelId,
        shardKey: modelShards.shardKey,
        sizeBytes: modelShards.sizeBytes,
      })
      .from(modelShards)
      .where(inArray(modelShards.modelId, modelIds));
    for (const shard of shards) {
      if (shard.sizeBytes === null) {
        continue;
      }
      shardSizes.set(`${shard.modelId}:${shard.shardKey}`, shard.sizeBytes);
      shardTotals.set(
        shard.modelId,
        (shardTotals.get(shard.modelId) ?? 0) + shard.sizeBytes,
      );
    }
  }

  return claimable.map((row) => {
    const jobModel = jobModelById.get(row.jobId);
    const totalBytes = jobModel
      ? shardTotals.get(jobModel.modelId)
      : undefined;
    const wholeModelEstimateMb =
      totalBytes === undefined
        ? undefined
        : Math.ceil(totalBytes / BYTES_PER_MIB);
    const estimatedVramMb =
      jobModel === undefined
        ? undefined
        : (stageEstimateMb(
            jobModel.planJson,
            row.stageIndex,
            jobModel.modelId,
            shardSizes,
          ) ?? wholeModelEstimateMb);
    return {
      assignmentId: row.assignmentId,
      jobId: row.jobId,
      stageIndex: row.stageIndex,
      attempt: row.attempt,
      // Omit both keys rather than sending null/0: the worker treats an
      // absent estimate as "unknown" and keeps its gate open (fail-open).
      ...(jobModel && estimatedVramMb !== undefined
        ? { model: jobModel.modelKey, estimatedVramMb }
        : {}),
    };
  });
}

/**
 * Worker accept. The single conditional UPDATE is the race gate: status must
 * still be first-acceptable (`ASSIGNED` or `READY`; `ACCEPTED` is excluded so
 * a second accept fails closed) and the attempt must be the job's current one.
 * `accepted_at` is intentionally NOT part of the gate: the scheduler pre-sets
 * it when it dispatches a `READY` row (`jobs/service.ts:1024-1035`), so
 * requiring a null value would reject every production row. A worker that
 * loses the race gets `409 ASSIGNMENT_NOT_READY` (or 404 when the row is not
 * theirs).
 */
export async function acceptAssignment(
  workerId: string,
  assignmentId: string,
): Promise<AcceptedAssignment> {
  const [updated] = await db
    .update(jobAssignments)
    .set({ status: 'ACCEPTED', acceptedAt: new Date() })
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...ACCEPTABLE_ASSIGNMENT_STATUSES]),
        currentAttemptPredicate(),
      ),
    )
    .returning({ id: jobAssignments.id, jobId: jobAssignments.jobId });

  if (!updated) {
    return throwAssignmentTransitionError(workerId, assignmentId);
  }

  const [job] = await db
    .select({
      maxOutputTokens: inferenceJobs.maxOutputTokens,
      usageMetrics: inferenceJobs.usageMetrics,
    })
    .from(inferenceJobs)
    .where(eq(inferenceJobs.id, updated.jobId))
    .limit(1);

  const sampling = samplingFromUsageMetrics(job?.usageMetrics);
  return {
    assignmentId: updated.id,
    jobId: updated.jobId,
    maxOutputTokens: job?.maxOutputTokens ?? null,
    ...(sampling === undefined ? {} : { sampling }),
  };
}

/**
 * Ownership/current-attempt gate for a worker's assignment in one of the
 * given states. Keeps DB access in the registry while letting routes pick the
 * lifecycle phase they need. Never mutates; classification matches the
 * conditional updates (404 not visible to this worker, 409 wrong state).
 */
async function loadAssignmentForWorker(
  workerId: string,
  assignmentId: string,
  statuses: readonly string[],
): Promise<ExecutableAssignment> {
  const [row] = await db
    .select({
      assignmentId: jobAssignments.id,
      jobId: jobAssignments.jobId,
    })
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...statuses]),
        currentAttemptPredicate(),
      ),
    )
    .limit(1);

  if (!row) {
    return throwAssignmentTransitionError(workerId, assignmentId);
  }

  return { assignmentId: row.assignmentId, jobId: row.jobId };
}

/**
 * Read-only gate used by the accept route. It resolves the job id (and thus
 * the prompt hold) plus the stage/plan needed to branch a pipeline accept,
 * before any mutation. The conditional update in `acceptAssignment` remains
 * the authoritative race gate.
 */
export async function requireAcceptableAssignment(
  workerId: string,
  assignmentId: string,
): Promise<AcceptableAssignment> {
  const [row] = await db
    .select({
      assignmentId: jobAssignments.id,
      jobId: jobAssignments.jobId,
      stageIndex: jobAssignments.stageIndex,
      attempt: jobAssignments.attempt,
      modelId: executionPlans.modelId,
      planJson: executionPlans.planJson,
    })
    .from(jobAssignments)
    .innerJoin(
      executionPlans,
      eq(executionPlans.id, jobAssignments.executionPlanId),
    )
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...ACCEPTABLE_ASSIGNMENT_STATUSES]),
        currentAttemptPredicate(),
      ),
    )
    .limit(1);

  if (!row) {
    return throwAssignmentTransitionError(workerId, assignmentId);
  }

  return {
    assignmentId: row.assignmentId,
    jobId: row.jobId,
    stageIndex: row.stageIndex,
    attempt: row.attempt,
    modelId: row.modelId,
    planJson: row.planJson,
  };
}

/**
 * Every participant row for the job's current replan attempt, in stage order.
 * The accept route filters the plan's rpc stage indexes out of this list; the
 * scheduler writes one row per stage atomically, so a short list means the
 * group is not ready yet.
 */
export async function listAssignmentSiblings(
  jobId: string,
  attempt: number,
): Promise<SiblingAssignment[]> {
  return db
    .select({
      assignmentId: jobAssignments.id,
      workerId: jobAssignments.workerId,
      stageIndex: jobAssignments.stageIndex,
      status: jobAssignments.status,
    })
    .from(jobAssignments)
    .where(
      and(
        eq(jobAssignments.jobId, jobId),
        eq(jobAssignments.attempt, attempt),
      ),
    )
    .orderBy(jobAssignments.stageIndex);
}

/**
 * Latest `hardwareProfiles.backend_capabilities` per worker. The accept route
 * reads these fresh (never cached on the assignment row) for the build gate and
 * the RPC rendezvous address.
 */
export async function latestBackendCapabilities(
  workerIds: readonly string[],
): Promise<Map<string, Record<string, unknown> | null>> {
  const latest = new Map<string, Record<string, unknown> | null>();
  if (workerIds.length === 0) {
    return latest;
  }
  const rows = await db
    .select({
      workerId: hardwareProfiles.workerId,
      backendCapabilities: hardwareProfiles.backendCapabilities,
    })
    .from(hardwareProfiles)
    .where(inArray(hardwareProfiles.workerId, [...workerIds]))
    .orderBy(
      desc(hardwareProfiles.observedAt),
      desc(hardwareProfiles.id),
    );
  for (const row of rows) {
    if (!latest.has(row.workerId)) {
      latest.set(row.workerId, row.backendCapabilities ?? null);
    }
  }
  return latest;
}

/** Manifest shard looked up by the plan stage's `shardKey`. */
export async function loadModelShard(
  modelId: string,
  shardKey: string,
): Promise<ModelShardRecord | null> {
  const [row] = await db
    .select({
      shardKey: modelShards.shardKey,
      firstLayer: modelShards.firstLayer,
      lastLayer: modelShards.lastLayer,
      sizeBytes: modelShards.sizeBytes,
      sha256: modelShards.sha256,
    })
    .from(modelShards)
    .where(
      and(
        eq(modelShards.modelId, modelId),
        eq(modelShards.shardKey, shardKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Ownership/state gate shared by the tokens route. Does not mutate: index
 * continuity is validated afterwards.
 */
export async function requireExecutableAssignment(
  workerId: string,
  assignmentId: string,
): Promise<ExecutableAssignment> {
  return loadAssignmentForWorker(
    workerId,
    assignmentId,
    EXECUTABLE_ASSIGNMENT_STATUSES,
  );
}

/**
 * Marks the assignment done. Only an accepted/ready current-attempt row may
 * complete; repeating the call fails closed with `ASSIGNMENT_NOT_READY`.
 * The Redis lease is cleared best-effort so the worker can be rescheduled.
 */
export async function completeAssignment(
  workerId: string,
  assignmentId: string,
): Promise<CompletedAssignment> {
  const [updated] = await db
    .update(jobAssignments)
    .set({ status: 'COMPLETED', releasedAt: new Date() })
    .where(
      and(
        eq(jobAssignments.id, assignmentId),
        eq(jobAssignments.workerId, workerId),
        inArray(jobAssignments.status, [...EXECUTABLE_ASSIGNMENT_STATUSES]),
        currentAttemptPredicate(),
      ),
    )
    .returning({ id: jobAssignments.id, jobId: jobAssignments.jobId });

  if (!updated) {
    return throwAssignmentTransitionError(workerId, assignmentId);
  }

  try {
    const redis = await getRedis();
    await redis.del(leaseKey(assignmentId));
  } catch {
    // Leases expire in 30s; losing Redis must not fail a durable completion.
  }

  return { assignmentId: updated.id, jobId: updated.jobId };
}
