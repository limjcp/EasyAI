import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notExists,
  notInArray,
  sql,
} from 'drizzle-orm';
import { db } from '../db/client.js';
import {
  hardwareProfiles,
  inferenceJobs,
  jobAssignments,
  workerReputation,
  workers,
} from '../db/schema.js';
import { getRedis, type RedisStore } from '../redis/client.js';
import { hbKey } from '../redis/keys.js';
import { PROTOCOL_VERSION, isProtocolCompatible } from '../workers/registry.js';

/**
 * Hard eligibility filters (SCHEDULER_DESIGN §3). Every check is fail-closed
 * and independent: no weighted score may compensate for a failed filter.
 */

/** Heartbeats older than this are unusable; Redis TTL is 30 s. */
export const HEARTBEAT_FRESH_MS = 15_000;

/** Tolerance for worker/control-plane clock skew when reading observedAt. */
export const HEARTBEAT_FUTURE_SKEW_MS = 5_000;

/** Memory safety margin demanded over the plan estimate. */
export const MEMORY_SAFETY_FACTOR = 1.15;

/** Failure budget for abuse quarantine. */
export const FAILURE_WINDOW_MS = 60 * 60 * 1000;
export const MAX_FAILURES_PER_WINDOW = 5;

/** LAN-only network floor. */
export const MAX_RTT_MS = 20;
export const MIN_BANDWIDTH_MBPS = 100;

export interface PlanRequest {
  modelKey: string;
  requireVramMb: number;
  requireRamMb?: number;
  /** Workers never eligible for this request (e.g. verification shadow targets). */
  excludeWorkerIds?: readonly string[];
  /** Exact `backend_capabilities.backend` match; absent means "no constraint". */
  requireBackend?: string;
  /** Exact `backend_capabilities.llamacppBuild` match; absent means "no constraint". */
  requireLlamacppBuild?: string;
}

/**
 * One pipeline-parallel plan stage's worker requirements.
 *
 * `workerGroup` (the role: `front` or `rpc`) and `backend` are mandatory for a
 * pipeline stage: a stage that cannot state them matches no worker at all
 * (fail closed). `llamacppBuild` is optional; absent means "no build
 * constraint".
 */
export interface StageRequirements {
  workerGroup: string;
  backend: string;
  llamacppBuild?: string;
  requiredVramMb: number;
  requiredRamMb?: number;
}

/** Raw heartbeat sample written by Task 4's registry. */
export interface HeartbeatSnapshot {
  workerId?: string;
  availableRamMb: number;
  availableVramMb: number;
  gpuUtilization?: number;
  temperatureC?: number;
  observedAt: string;
}

/**
 * An eligible worker enriched with the fields scoring and reservation need.
 * `workerId` is the DB primary key; `heartbeat` is the raw Redis sample.
 */
export interface WorkerRow {
  workerId: string;
  status: string;
  protocolVersion: string;
  regionCode: string | null;
  lastSeenAt: Date | null;
  hardwareProfileId: string;
  profileObservedAt: Date;
  backendCapabilities: Record<string, unknown> | null;
  benchmarkJson: Record<string, unknown> | null;
  heartbeat: HeartbeatSnapshot;
  availableVramMb: number;
  availableRamMb: number;
  /** min(heartbeat VRAM, GPU budget reported by the contributor). */
  vramBudgetMb: number;
  /** min(heartbeat RAM, contributor RAM budget from the hardware profile). */
  ramBudgetMb: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function parseHeartbeat(raw: string): HeartbeatSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) {
    return null;
  }
  const availableRamMb = finiteNonNegative(record.availableRamMb);
  const availableVramMb = finiteNonNegative(record.availableVramMb);
  if (availableRamMb === null || availableVramMb === null) {
    return null;
  }
  if (typeof record.observedAt !== 'string') {
    return null;
  }
  if (Number.isNaN(Date.parse(record.observedAt))) {
    return null;
  }
  return record as unknown as HeartbeatSnapshot;
}

async function readHeartbeat(
  redis: RedisStore,
  workerId: string,
): Promise<HeartbeatSnapshot | null> {
  const raw = await redis.get(hbKey(workerId));
  return raw === null ? null : parseHeartbeat(raw);
}

function tokenList(value: unknown): string[] | null {
  if (typeof value === 'string') {
    const token = value.trim();
    return token.length > 0 ? [token] : [];
  }
  if (Array.isArray(value)) {
    const tokens: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') {
        return null;
      }
      const token = item.trim();
      if (token.length > 0) {
        tokens.push(token);
      }
    }
    return tokens;
  }
  const record = asRecord(value);
  if (record) {
    return Object.keys(record).filter((key) => key.trim().length > 0);
  }
  return null;
}

function capabilityTokens(
  capabilities: Record<string, unknown>,
  keys: readonly string[],
): string[] | null {
  for (const key of keys) {
    if (capabilities[key] === undefined || capabilities[key] === null) {
      continue;
    }
    return tokenList(capabilities[key]);
  }
  return null;
}

const MODEL_CAPABILITY_FIELDS = [
  'models',
  'modelKeys',
  'supportedModels',
  'model',
  'supportedModel',
] as const;

const BACKEND_CAPABILITY_FIELDS = [
  'backends',
  'runtimes',
  'supportedBackends',
  'backend',
  'runtime',
  'engines',
  'engine',
] as const;

/**
 * The latest hardware profile must prove model and backend support.
 * Accepted JSON shapes (documented contract for workers):
 *   { "models": ["m27"], "backends": ["llama.cpp"] }
 *   { "modelKeys": ["m27"], "runtimes": ["llama.cpp"] }
 *   { "cuda": "12.4" }                       // backend-only legacy workers
 * Arrays and object maps (`{ "m27": {...} }`) are both accepted.
 *
 * A model inventory is mandatory: an unknown model is a hard failure, never
 * silently treated as compatible. Backend names may live in an explicit
 * field or, for compact profiles, at the top level alongside the inventory
 * (`{ "models": ["m27"], "cuda": "12.4" }`).
 */
export function matchesCapabilities(
  capabilities: Record<string, unknown> | null,
  modelKey: string,
): boolean {
  if (!capabilities) {
    return false;
  }

  const models = capabilityTokens(capabilities, MODEL_CAPABILITY_FIELDS);
  if (models === null || !models.includes(modelKey)) {
    return false;
  }

  const backends = capabilityTokens(capabilities, BACKEND_CAPABILITY_FIELDS);
  if (backends !== null) {
    return backends.length > 0;
  }

  // Compact profiles name backends at the top level. Ignore model-inventory
  // keys so a profile that only lists models still fails the backend check.
  const modelFields = new Set<string>(MODEL_CAPABILITY_FIELDS);
  return Object.keys(capabilities).some(
    (key) => key.trim().length > 0 && !modelFields.has(key),
  );
}

/**
 * Verification pins an exact backend/build. The worker client advertises these
 * as explicit `backend` / `llamacppBuild` keys in the latest hardware profile.
 *
 * A requirement is only a mismatch when the worker advertises the same field
 * with a different value; a worker that does not advertise it stays eligible
 * (fail open), matching the design's shadow-execution fallback.
 */
function matchesBackendRequirement(
  capabilities: Record<string, unknown> | null,
  requireBackend: string | undefined,
  requireLlamacppBuild: string | undefined,
): boolean {
  if (requireBackend === undefined && requireLlamacppBuild === undefined) {
    return true;
  }
  if (!capabilities) {
    return true;
  }
  if (
    requireBackend !== undefined &&
    capabilities.backend !== undefined &&
    capabilities.backend !== null &&
    capabilities.backend !== requireBackend
  ) {
    return false;
  }
  if (
    requireLlamacppBuild !== undefined &&
    capabilities.llamacppBuild !== undefined &&
    capabilities.llamacppBuild !== null &&
    capabilities.llamacppBuild !== requireLlamacppBuild
  ) {
    return false;
  }
  return true;
}

/**
 * The field and the legacy positional argument are both accepted and unioned;
 * neither form weakens the other.
 */
function mergeExcludeWorkerIds(
  ...groups: Array<readonly string[] | undefined>
): string[] {
  const ids = new Set<string>();
  for (const group of groups) {
    for (const id of group ?? []) {
      if (typeof id === 'string' && id.length > 0) {
        ids.add(id);
      }
    }
  }
  return [...ids];
}

function optionalNumber(
  record: Record<string, unknown>,
  key: string,
): { present: boolean; value: number | null } {
  const raw = record[key];
  if (raw === undefined || raw === null) {
    return { present: false, value: null };
  }
  return { present: true, value: finiteNonNegative(raw) };
}

/**
 * `benchmarkJson` is optional for early workers: absent fields pass. A field
 * that is present but malformed fails closed.
 */
export function networkWithinLimits(benchmark: unknown): boolean {
  if (benchmark === null || benchmark === undefined) {
    return true;
  }
  const record = asRecord(benchmark);
  if (!record) {
    return false;
  }

  const rtt = optionalNumber(record, 'rttMs');
  if (rtt.present && (rtt.value === null || rtt.value >= MAX_RTT_MS)) {
    return false;
  }

  for (const key of ['downMbps', 'upMbps'] as const) {
    const bandwidth = optionalNumber(record, key);
    if (
      bandwidth.present &&
      (bandwidth.value === null || bandwidth.value < MIN_BANDWIDTH_MBPS)
    ) {
      return false;
    }
  }

  return true;
}

/** Contributor-side GPU budget when the profile reports one. */
function gpuVramBudget(gpuJson: unknown): number | null {
  const record = asRecord(gpuJson);
  if (!record) {
    return null;
  }
  for (const key of [
    'vramAvailableMb',
    'vramTotalMb',
    'memoryAvailableMb',
    'memoryTotalMb',
    'memoryMb',
  ]) {
    const value = finiteNonNegative(record[key]);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

async function loadLatestProfiles(
  workerIds: string[],
): Promise<Map<string, typeof hardwareProfiles.$inferSelect>> {
  const latest = new Map<string, typeof hardwareProfiles.$inferSelect>();
  if (workerIds.length === 0) {
    return latest;
  }
  const profiles = await db
    .select()
    .from(hardwareProfiles)
    .where(inArray(hardwareProfiles.workerId, workerIds))
    .orderBy(
      desc(hardwareProfiles.observedAt),
      desc(hardwareProfiles.id),
    );
  for (const profile of profiles) {
    if (!latest.has(profile.workerId)) {
      latest.set(profile.workerId, profile);
    }
  }
  return latest;
}

async function loadFailureCounts(
  workerIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (workerIds.length === 0) {
    return counts;
  }
  const cutoff = new Date(Date.now() - FAILURE_WINDOW_MS);
  const rows = await db
    .select({
      workerId: jobAssignments.workerId,
      failures: sql<number>`count(*)::int`,
    })
    .from(jobAssignments)
    .innerJoin(
      inferenceJobs,
      eq(jobAssignments.jobId, inferenceJobs.id),
    )
    .where(
      and(
        eq(jobAssignments.status, 'FAILED'),
        inArray(jobAssignments.workerId, workerIds),
        sql`coalesce(${jobAssignments.releasedAt}, ${inferenceJobs.completedAt}, ${inferenceJobs.createdAt}) >= ${cutoff}`,
      ),
    )
    .groupBy(jobAssignments.workerId);
  for (const row of rows) {
    counts.set(row.workerId, Number(row.failures));
  }
  return counts;
}

function assertPlanRequest(planReq: PlanRequest): void {
  if (
    !planReq ||
    typeof planReq.modelKey !== 'string' ||
    planReq.modelKey.trim().length === 0
  ) {
    throw new TypeError('modelKey must be a non-empty string');
  }
  const vram = finiteNonNegative(planReq.requireVramMb);
  if (vram === null) {
    throw new TypeError('requireVramMb must be a finite non-negative number');
  }
  if (
    planReq.requireRamMb !== undefined &&
    finiteNonNegative(planReq.requireRamMb) === null
  ) {
    throw new TypeError('requireRamMb must be a finite non-negative number');
  }
}

interface CandidateRow {
  id: string;
  status: string;
  protocolVersion: string;
  regionCode: string | null;
  lastSeenAt: Date | null;
}

interface CandidatePool {
  candidates: CandidateRow[];
  profiles: Map<string, typeof hardwareProfiles.$inferSelect>;
  heartbeats: Map<string, HeartbeatSnapshot>;
  failures: Map<string, number>;
  /** One clock sample per snapshot, matching the original single-worker run. */
  now: number;
}

/**
 * Loads every active/compatible worker and its latest profile, heartbeat, and
 * failure count once. Both eligibility entry points share this snapshot so the
 * single-worker path keeps its exact query and check order.
 *
 * Exclusions and quarantine are SQL predicates on the candidate query:
 * `excludeWorkerIds` is a `NOT IN` filter and a quarantined reputation row is a
 * `NOT EXISTS`, so a worker without any reputation row stays eligible.
 */
async function loadCandidatePool(
  excludeWorkerIds: readonly string[] = [],
): Promise<CandidatePool> {
  const conditions = [
    eq(workers.status, 'active'),
    eq(workers.protocolVersion, PROTOCOL_VERSION),
    isNull(workers.revokedAt),
  ];
  if (excludeWorkerIds.length > 0) {
    conditions.push(notInArray(workers.id, [...excludeWorkerIds]));
  }
  conditions.push(
    notExists(
      db
        .select({ workerId: workerReputation.workerId })
        .from(workerReputation)
        .where(
          and(
            eq(workerReputation.workerId, workers.id),
            isNotNull(workerReputation.quarantinedAt),
          ),
        ),
    ),
  );

  const candidates = await db
    .select({
      id: workers.id,
      status: workers.status,
      protocolVersion: workers.protocolVersion,
      regionCode: workers.regionCode,
      lastSeenAt: workers.lastSeenAt,
    })
    .from(workers)
    .where(and(...conditions));

  if (candidates.length === 0) {
    return {
      candidates,
      profiles: new Map(),
      heartbeats: new Map(),
      failures: new Map(),
      now: Date.now(),
    };
  }

  const candidateIds = candidates.map((candidate) => candidate.id);
  const [profiles, failures, redis] = await Promise.all([
    loadLatestProfiles(candidateIds),
    loadFailureCounts(candidateIds),
    getRedis(),
  ]);
  const heartbeats = new Map<string, HeartbeatSnapshot>();
  const samples = await Promise.all(
    candidateIds.map(async (workerId) => {
      const heartbeat = await readHeartbeat(redis, workerId);
      return [workerId, heartbeat] as const;
    }),
  );
  for (const [workerId, heartbeat] of samples) {
    if (heartbeat) {
      heartbeats.set(workerId, heartbeat);
    }
  }

  return { candidates, profiles, heartbeats, failures, now: Date.now() };
}

/**
 * Applies the role-independent hard filters from SCHEDULER_DESIGN §3. Returns
 * `null` when any filter fails, otherwise the enriched worker row.
 */
function baseEligibleWorker(
  pool: CandidatePool,
  candidate: CandidateRow,
  modelKey: string,
  requiredVramMb: number,
  requiredRamMb: number,
): WorkerRow | null {
  if (!isProtocolCompatible(candidate.protocolVersion)) {
    return null;
  }
  const profile = pool.profiles.get(candidate.id);
  if (!profile) {
    return null;
  }
  if (!matchesCapabilities(profile.backendCapabilities, modelKey)) {
    return null;
  }

  const heartbeat = pool.heartbeats.get(candidate.id);
  if (!heartbeat) {
    return null;
  }
  const age = pool.now - Date.parse(heartbeat.observedAt);
  if (
    !Number.isFinite(age) ||
    age >= HEARTBEAT_FRESH_MS ||
    age < -HEARTBEAT_FUTURE_SKEW_MS
  ) {
    return null;
  }

  const availableVram = finiteNonNegative(heartbeat.availableVramMb);
  const availableRam = finiteNonNegative(heartbeat.availableRamMb);
  if (availableVram === null || availableRam === null) {
    return null;
  }

  const vramBudget = Math.min(
    availableVram,
    gpuVramBudget(profile.gpuJson) ?? availableVram,
  );
  const profileRam = finiteNonNegative(profile.ramAvailableMb);
  const ramBudget =
    profileRam === null ? availableRam : Math.min(availableRam, profileRam);

  if (
    requiredVramMb * MEMORY_SAFETY_FACTOR > vramBudget ||
    requiredRamMb * MEMORY_SAFETY_FACTOR > ramBudget
  ) {
    return null;
  }
  if (!networkWithinLimits(profile.benchmarkJson)) {
    return null;
  }
  if (
    (pool.failures.get(candidate.id) ?? 0) >= MAX_FAILURES_PER_WINDOW
  ) {
    return null;
  }

  return {
    workerId: candidate.id,
    status: candidate.status,
    protocolVersion: candidate.protocolVersion,
    regionCode: candidate.regionCode,
    lastSeenAt: candidate.lastSeenAt,
    hardwareProfileId: profile.id,
    profileObservedAt: profile.observedAt,
    backendCapabilities: profile.backendCapabilities,
    benchmarkJson: profile.benchmarkJson,
    heartbeat,
    availableVramMb: availableVram,
    availableRamMb: availableRam,
    vramBudgetMb: vramBudget,
    ramBudgetMb: ramBudget,
  };
}

function sortEligible(eligible: WorkerRow[]): WorkerRow[] {
  eligible.sort((left, right) =>
    left.workerId < right.workerId
      ? -1
      : left.workerId > right.workerId
        ? 1
        : 0,
  );
  return eligible;
}

/**
 * Applies every hard filter. Ordering is deterministic (worker UUID asc) so
 * repeated scheduler runs produce the same candidate list for a given state.
 *
 * `excludeWorkerIds` accepts the legacy positional form; it is unioned with
 * `planReq.excludeWorkerIds`.
 */
export async function findEligibleWorkers(
  planReq: PlanRequest,
  excludeWorkerIds?: readonly string[],
): Promise<WorkerRow[]> {
  assertPlanRequest(planReq);

  const pool = await loadCandidatePool(
    mergeExcludeWorkerIds(planReq.excludeWorkerIds, excludeWorkerIds),
  );
  const eligible: WorkerRow[] = [];
  for (const candidate of pool.candidates) {
    const worker = baseEligibleWorker(
      pool,
      candidate,
      planReq.modelKey,
      planReq.requireVramMb,
      planReq.requireRamMb ?? 0,
    );
    if (!worker) {
      continue;
    }
    if (
      !matchesBackendRequirement(
        worker.backendCapabilities,
        planReq.requireBackend,
        planReq.requireLlamacppBuild,
      )
    ) {
      continue;
    }
    eligible.push(worker);
  }
  return sortEligible(eligible);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A pipeline stage is only usable when it declares both its role and backend;
 * a malformed requirement can never be satisfied by "no constraint".
 */
function validStageRequirements(stage: StageRequirements): boolean {
  return (
    nonEmptyString(stage.workerGroup) &&
    nonEmptyString(stage.backend) &&
    finiteNonNegative(stage.requiredVramMb) !== null &&
    (stage.llamacppBuild === undefined ||
      nonEmptyString(stage.llamacppBuild))
  );
}

/**
 * Pipeline-parallel stage matching. On top of the shared hard filters this
 * requires the worker's advertised role/backend/build to match the stage and
 * its VRAM budget to cover the stage requirement with the 1.15 margin.
 *
 * `role` and `backend` are mandatory for a pipeline stage (fail closed: an
 * unstated requirement returns no workers). `llamacppBuild` is enforced only
 * when the stage pins it.
 */
export async function stageEligibleWorkers(
  stage: StageRequirements,
  modelKey: string,
  excludeWorkerIds?: readonly string[],
): Promise<WorkerRow[]> {
  if (typeof modelKey !== 'string' || modelKey.trim().length === 0) {
    throw new TypeError('modelKey must be a non-empty string');
  }
  if (!stage || !validStageRequirements(stage)) {
    return [];
  }

  const pool = await loadCandidatePool(mergeExcludeWorkerIds(excludeWorkerIds));
  const eligible: WorkerRow[] = [];
  for (const candidate of pool.candidates) {
    const worker = baseEligibleWorker(
      pool,
      candidate,
      modelKey,
      stage.requiredVramMb,
      stage.requiredRamMb ?? 0,
    );
    if (!worker) {
      continue;
    }

    const capabilities = worker.backendCapabilities ?? {};
    if (capabilities.role !== stage.workerGroup) {
      continue;
    }
    if (capabilities.backend !== stage.backend) {
      continue;
    }
    if (
      stage.llamacppBuild !== undefined &&
      capabilities.llamacppBuild !== stage.llamacppBuild
    ) {
      continue;
    }
    eligible.push(worker);
  }
  return sortEligible(eligible);
}
